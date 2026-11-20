import { query } from '../client.js';

/**
 * PHASE 4 §3 — WHAT SELLS, by service and by professional. Money-agnostic reads (the caller decides
 * who sees cobrado / ticket). The period is the APPOINTMENT's start (the day of the visit), in
 * [from, to) — business-tz boundaries are built by the caller (resolvePeriod). Definitions:
 *
 *  RESERVAS   = appointments in the period that were not cancelled.
 *  ASISTIDAS  = appointments with status 'completed'.
 *  NO-SHOWS   = appointments with status 'no_show'.
 *  COBRADO    = Σ line_total of the SERVICE lines of the RECORDED payment of those appointments
 *               (what was charged, never the list price; voided payments never count).
 *  PAGADAS    = appointments whose recorded payment has a service line (the ticket's denominator).
 *  TICKET     = cobrado ÷ pagadas (computed by the caller; null when none was paid).
 *  PRODUCTS   = the PRODUCT lines of recorded payments on appointments in the period, by product and
 *               by the line's seller (payment_lines.staff_id; null = no seller recorded).
 *
 * The professional of a service row is the appointment's professional. Test data is excluded with
 * the shared contact-level rule (a contact literally named "TEST"); walk-ins without a contact count.
 */

export interface SalesWindow {
  fromIso?: string;
  toIso?: string;
}

export interface ServiceStaffSalesRow {
  service_id: string;
  service_name: string;
  staff_id: string;
  staff_name: string | null;
  bookings: number;
  attended: number;
  no_shows: number;
  /** numeric text, "0" when none */
  cobrado: string;
  paid: number;
}

const NOT_TEST_CONTACT = `upper(btrim(ct.name)) IS DISTINCT FROM 'TEST'`;

function windowWhere(w: SalesWindow, params: unknown[], col: string): string[] {
  const out: string[] = [];
  if (w.fromIso) {
    params.push(w.fromIso);
    out.push(`${col} >= $${params.length}::timestamptz`);
  }
  if (w.toIso) {
    params.push(w.toIso);
    out.push(`${col} < $${params.length}::timestamptz`);
  }
  return out;
}

/** One row per active (service, professional): a non-cancelled visit or recorded service payment.
 * Cancelled-only groups without payment are absence of activity, not a zero-valued chart row. */
export async function salesByServiceStaff(tenantId: string, clientId: string, w: SalesWindow, staffId?: string): Promise<ServiceStaffSalesRow[]> {
  const params: unknown[] = [tenantId, clientId];
  const where = ['a.tenant_id = $1', 'a.client_id = $2', NOT_TEST_CONTACT, ...windowWhere(w, params, 'a.start_at')];
  if (staffId) {
    params.push(staffId);
    where.push(`a.staff_id = $${params.length}`);
  }
  const r = await query<ServiceStaffSalesRow>(
    `SELECT a.service_id, COALESCE(max(sv.name), max(a.service_name_snapshot)) AS service_name,
            a.staff_id, max(st.name) AS staff_name,
            count(*) FILTER (WHERE a.status <> 'cancelled')::int AS bookings,
            count(*) FILTER (WHERE a.status = 'completed')::int AS attended,
            count(*) FILTER (WHERE a.status = 'no_show')::int AS no_shows,
            COALESCE(SUM(pl.svc_total), 0)::text AS cobrado,
            count(pl.svc_total)::int AS paid
       FROM appointments a
       LEFT JOIN contacts ct ON ct.id = a.contact_id AND ct.tenant_id = a.tenant_id
       LEFT JOIN services sv ON sv.id = a.service_id AND sv.tenant_id = a.tenant_id
       LEFT JOIN staff st ON st.id = a.staff_id AND st.tenant_id = a.tenant_id
       LEFT JOIN LATERAL (
         SELECT SUM(l.line_total) AS svc_total
           FROM payments p
           JOIN payment_lines l ON l.payment_id = p.id AND l.tenant_id = p.tenant_id AND l.kind = 'service'
          WHERE p.tenant_id = a.tenant_id AND p.appointment_id = a.id AND p.status = 'recorded'
       ) pl ON true
      WHERE ${where.join(' AND ')}
      GROUP BY a.service_id, a.staff_id
     HAVING count(*) FILTER (WHERE a.status <> 'cancelled') > 0 OR count(pl.svc_total) > 0`,
    params,
  );
  return r.rows;
}

export interface ProductSalesRow {
  /** product id, or null when the catalogue row was deleted (the snapshot still names it). */
  product_id: string | null;
  product_name: string;
  seller_id: string | null;
  seller_name: string | null;
  quantity: number;
  /** distinct payments that carried this product */
  sales: number;
  cobrado: string;
}

/** Product lines of recorded payments on appointments in the window, by product × seller. */
export async function productSales(tenantId: string, clientId: string, w: SalesWindow, sellerId?: string): Promise<ProductSalesRow[]> {
  const params: unknown[] = [tenantId, clientId];
  const where = ["l.tenant_id = $1", "l.client_id = $2", "l.kind = 'product'", NOT_TEST_CONTACT, ...windowWhere(w, params, 'a.start_at')];
  if (sellerId) {
    params.push(sellerId);
    where.push(`l.staff_id = $${params.length}`);
  }
  const r = await query<ProductSalesRow>(
    `SELECT l.product_id, COALESCE(max(pr.name), max(l.description)) AS product_name,
            l.staff_id AS seller_id, max(st.name) AS seller_name,
            SUM(l.quantity)::int AS quantity,
            count(DISTINCT p.id)::int AS sales,
            SUM(l.line_total)::text AS cobrado
       FROM payment_lines l
       JOIN payments p ON p.id = l.payment_id AND p.tenant_id = l.tenant_id AND p.status = 'recorded'
       JOIN appointments a ON a.id = p.appointment_id AND a.tenant_id = p.tenant_id
       LEFT JOIN contacts ct ON ct.id = a.contact_id AND ct.tenant_id = a.tenant_id
       LEFT JOIN products pr ON pr.id = l.product_id AND pr.tenant_id = l.tenant_id
       LEFT JOIN staff st ON st.id = l.staff_id AND st.tenant_id = l.tenant_id
      WHERE ${where.join(' AND ')}
      GROUP BY l.product_id, CASE WHEN l.product_id IS NULL THEN l.description END, l.staff_id`,
    params,
  );
  return r.rows;
}

export interface ProductSalesSummaryRow {
  product_id: string | null;
  product_name: string;
  quantity: number;
  sales: number;
  cobrado: string;
}

/** A product can occur under several sellers, or alongside another product in one payment.
 * Count distinct payments at each requested grain; neither count can be summed from seller rows. */
export async function productSalesSummary(tenantId: string, clientId: string, w: SalesWindow, sellerId?: string): Promise<{ rows: ProductSalesSummaryRow[]; payments: number }> {
  const params: unknown[] = [tenantId, clientId];
  const where = ["l.tenant_id = $1", "l.client_id = $2", "l.kind = 'product'", NOT_TEST_CONTACT, ...windowWhere(w, params, 'a.start_at')];
  if (sellerId) {
    params.push(sellerId);
    where.push(`l.staff_id = $${params.length}`);
  }
  const r = await query<ProductSalesSummaryRow & { payments: number }>(
    `WITH scoped AS (
       SELECT l.product_id, COALESCE(pr.name, l.description) AS product_name,
              l.quantity, l.line_total, p.id AS payment_id
         FROM payment_lines l
         JOIN payments p ON p.id = l.payment_id AND p.tenant_id = l.tenant_id AND p.status = 'recorded'
         JOIN appointments a ON a.id = p.appointment_id AND a.tenant_id = p.tenant_id
         LEFT JOIN contacts ct ON ct.id = a.contact_id AND ct.tenant_id = a.tenant_id
         LEFT JOIN products pr ON pr.id = l.product_id AND pr.tenant_id = l.tenant_id
        WHERE ${where.join(' AND ')}
     )
     SELECT product_id, max(product_name) AS product_name, SUM(quantity)::int AS quantity,
            count(DISTINCT payment_id)::int AS sales, SUM(line_total)::text AS cobrado,
            (SELECT count(DISTINCT payment_id)::int FROM scoped) AS payments
       FROM scoped
      GROUP BY product_id, CASE WHEN product_id IS NULL THEN product_name END`,
    params,
  );
  return { rows: r.rows.map(({ payments: _payments, ...row }) => row), payments: r.rows[0]?.payments ?? 0 };
}

/** Legacy recorded payments can have a total without its complete service/product breakdown.
 * Return only a quality signal: never guess which service owns the unallocated amount. A fully
 * allocated product-only payment is complete, even though it has no service line. */
export async function hasUnallocatedRecordedPayments(tenantId: string, clientId: string, w: SalesWindow, staffId?: string): Promise<boolean> {
  const params: unknown[] = [tenantId, clientId];
  const where = ["p.tenant_id = $1", "p.client_id = $2", "a.client_id = $2", "p.status = 'recorded'", NOT_TEST_CONTACT, ...windowWhere(w, params, 'a.start_at')];
  if (staffId) {
    params.push(staffId);
    where.push(`a.staff_id = $${params.length}`);
  }
  const r = await query<{ incomplete: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM payments p
         JOIN appointments a ON a.id = p.appointment_id AND a.tenant_id = p.tenant_id
         LEFT JOIN contacts ct ON ct.id = a.contact_id AND ct.tenant_id = a.tenant_id
         LEFT JOIN LATERAL (
           SELECT SUM(l.line_total) AS allocated
             FROM payment_lines l
            WHERE l.payment_id = p.id AND l.tenant_id = p.tenant_id AND l.client_id = p.client_id
         ) lines ON true
        WHERE ${where.join(' AND ')} AND p.total > COALESCE(lines.allocated, 0)
     ) AS incomplete`,
    params,
  );
  return r.rows[0]?.incomplete ?? false;
}

/** The first appointment of the client (the period menu's earliest month). */
export async function earliestAppointmentAt(tenantId: string, clientId: string): Promise<Date | null> {
  const r = await query<{ first: Date | null }>(`SELECT MIN(start_at) AS first FROM appointments WHERE tenant_id = $1 AND client_id = $2`, [tenantId, clientId]);
  return r.rows[0]?.first ?? null;
}
