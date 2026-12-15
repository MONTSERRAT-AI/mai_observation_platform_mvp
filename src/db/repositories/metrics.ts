import { query } from '../client.js';
import {
  APPT_NOT_TEST,
  AUTOMATION_ORIGINS,
  originGroupSql,
  BASIS_COLUMN,
  NOT_TEST,
  OPENED_AT,
  RESOLVED_TOUCH,
  appointmentMoneyLateral,
  appointmentStateSql,
  appointmentTestJoins,
  isUnclosedSql,
  paymentTrackedSql,
  paymentTrackingJoins,
  recordedPaymentSql,
  windowWhere,
  type AppointmentBasis,
  type AppointmentState,
} from '../../metrics/sql.js';

/**
 * data-2 — THE metrics reads (docs/data/metrics.md). Money-agnostic: the caller decides who sees
 * cobrado. Every screen that shows a dictionary metric reads it through these functions (or builds
 * its query from src/metrics/sql.ts), so «cobrado», «sin cerrar», the test rule and the period
 * mean the same thing everywhere.
 */

export interface MetricsWindow {
  fromIso?: string | null;
  toIso?: string | null;
}

export type OutcomeGroup = 'service' | 'staff' | 'origin' | 'day' | 'state';

export interface OutcomeFilter {
  /** Which date puts an appointment in the window: the visit (start) or when it was booked (created). */
  basis: AppointmentBasis;
  /** Only these appointment origins (e.g. the automation: n8n + public). */
  origins?: readonly string[];
  staffId?: string;
  siteId?: string;
  groupBy?: OutcomeGroup[];
  /** Needed for groupBy 'day' (local day in this IANA zone). */
  tz?: string;
}

/** One group of appointments, every dictionary count and money figure of it. */
export interface OutcomeRow {
  service_id?: string;
  service_name?: string | null;
  /** fase-4: the service's colour key (services.color) and family, for the colour resolver. */
  service_color?: string | null;
  service_category?: string | null;
  staff_id?: string;
  staff_name?: string | null;
  origin?: string;
  day?: string;
  /** groupBy 'state': attended · no_show · unclosed · upcoming · cancelled (D3). */
  state?: AppointmentState;
  /** «Citas» = not cancelled = attended + no_show + unclosed + upcoming. */
  booked: number;
  attended: number;
  no_show: number;
  unclosed: number;
  upcoming: number;
  cancelled: number;
  /** All appointments of the group, cancelled included («reservas creadas» counts them). */
  with_cancelled: number;
  /** List price (price_snapshot) of ALL the group's appointments (cancelled included) and how many have one. */
  list_price: number;
  with_price: number;
  /** List price (price_snapshot) of the unclosed / upcoming ones — a reference, never «cobrado». */
  unclosed_list_price: number;
  upcoming_list_price: number;
  upcoming_with_price: number;
  /** Attended BEFORE the payment-tracking start: no charge could be recorded; list price = «estimado». */
  attended_untracked: number;
  attended_untracked_list_price: number;
  /** Cobrado: recorded payments of the group's appointments (voided never count). */
  collected_total: number;
  collected_services: number;
  collected_products: number;
  /** Appointments charged for a service (the ticket's denominator). */
  paid_visits: number;
  /** fase-1 C: appointments that already happened (not cancelled, not upcoming) with at least one
   * recorded payment (any line kind) — «N de M citas cobradas», M = attended + no_show + unclosed. */
  charged_visits: number;
}

/** The D3 state of `a`, with the read's `now` bound as $3. */
const STATE = appointmentStateSql('a', '$3');

const GROUP_COLS: Record<OutcomeGroup, { select: (tzParam: string, basisCol: string) => string; group: (basisCol: string, tzParam: string) => string }> = {
  service: {
    select: () => `a.service_id, COALESCE(max(sv.name), max(a.service_name_snapshot)) AS service_name, max(sv.color) AS service_color, max(sv.category) AS service_category`,
    group: () => 'a.service_id',
  },
  staff: { select: () => `a.staff_id, max(st.name) AS staff_name`, group: () => 'a.staff_id' },
  // saas-3.2: both bot values group as ONE origin ('bot').
  origin: { select: () => `${originGroupSql('a.origin')} AS origin`, group: () => originGroupSql('a.origin') },
  state: { select: () => `${STATE} AS state`, group: () => STATE },
  day: {
    select: (tz, col) => `to_char(a.${col} AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day`,
    group: (col, tz) => `to_char(a.${col} AT TIME ZONE ${tz}, 'YYYY-MM-DD')`,
  },
};

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

/**
 * Appointments of the client in the window, by the chosen date basis, test data excluded with the
 * ONE rule, grouped as asked. Each row carries the five states (D3) and the money (cobrado).
 */
export async function appointmentOutcomes(tenantId: string, clientId: string, w: MetricsWindow, now: Date, f: OutcomeFilter): Promise<OutcomeRow[]> {
  const params: unknown[] = [tenantId, clientId, now.toISOString()];
  const col = BASIS_COLUMN[f.basis];
  const where = ['a.tenant_id = $1', 'a.client_id = $2', APPT_NOT_TEST, ...windowWhere(w, params, `a.${col}`)];
  if (f.origins) {
    params.push([...f.origins]);
    where.push(`a.origin = ANY($${params.length}::text[])`);
  }
  if (f.staffId) {
    params.push(f.staffId);
    where.push(`a.staff_id = $${params.length}`);
  }
  if (f.siteId) {
    params.push(f.siteId);
    where.push(`a.site_id = $${params.length}`);
  }
  const groups = f.groupBy ?? [];
  let tzParam = 'NULL';
  if (groups.includes('day')) {
    if (!f.tz) throw new Error('appointmentOutcomes: groupBy day needs tz');
    params.push(f.tz);
    tzParam = `$${params.length}`;
  }
  const state = STATE;
  const selects = groups.map((g) => GROUP_COLS[g].select(tzParam, col));
  const groupBy = groups.map((g) => GROUP_COLS[g].group(col, tzParam));
  const r = await query<Record<string, unknown>>(
    `SELECT ${[...selects, ''].join(', ')}
            count(*) FILTER (WHERE ${state} <> 'cancelled')::int AS booked,
            count(*) FILTER (WHERE ${state} = 'attended')::int AS attended,
            count(*) FILTER (WHERE ${state} = 'no_show')::int AS no_show,
            count(*) FILTER (WHERE ${state} = 'unclosed')::int AS unclosed,
            count(*) FILTER (WHERE ${state} = 'upcoming')::int AS upcoming,
            count(*) FILTER (WHERE ${state} = 'cancelled')::int AS cancelled,
            count(*)::int AS with_cancelled,
            COALESCE(SUM(a.price_snapshot), 0)::text AS list_price,
            count(a.price_snapshot)::int AS with_price,
            COALESCE(SUM(a.price_snapshot) FILTER (WHERE ${state} = 'unclosed'), 0)::text AS unclosed_list_price,
            COALESCE(SUM(a.price_snapshot) FILTER (WHERE ${state} = 'upcoming'), 0)::text AS upcoming_list_price,
            count(a.price_snapshot) FILTER (WHERE ${state} = 'upcoming')::int AS upcoming_with_price,
            count(*) FILTER (WHERE ${state} = 'attended' AND NOT ${paymentTrackedSql('a')})::int AS attended_untracked,
            COALESCE(SUM(a.price_snapshot) FILTER (WHERE ${state} = 'attended' AND NOT ${paymentTrackedSql('a')}), 0)::text AS attended_untracked_list_price,
            COALESCE(SUM(money.collected_total), 0)::text AS collected_total,
            COALESCE(SUM(money.collected_services), 0)::text AS collected_services,
            COALESCE(SUM(money.collected_products), 0)::text AS collected_products,
            count(*) FILTER (WHERE money.has_service_line)::int AS paid_visits,
            count(*) FILTER (WHERE ${state} NOT IN ('cancelled', 'upcoming') AND money.collected_total IS NOT NULL)::int AS charged_visits
       FROM appointments a
       ${appointmentTestJoins('a')}
       ${paymentTrackingJoins('a')}
       LEFT JOIN services sv ON sv.id = a.service_id AND sv.tenant_id = a.tenant_id
       LEFT JOIN staff st ON st.id = a.staff_id AND st.tenant_id = a.tenant_id
       ${appointmentMoneyLateral('a')}
      WHERE ${where.join(' AND ')}
      ${groupBy.length ? `GROUP BY ${groupBy.join(', ')}` : ''}`,
    params,
  );
  return r.rows.map((x) => ({
    ...(groups.includes('service')
      ? {
          service_id: x.service_id as string,
          service_name: (x.service_name as string | null) ?? null,
          service_color: (x.service_color as string | null) ?? null,
          service_category: (x.service_category as string | null) ?? null,
        }
      : {}),
    ...(groups.includes('staff') ? { staff_id: x.staff_id as string, staff_name: (x.staff_name as string | null) ?? null } : {}),
    ...(groups.includes('origin') ? { origin: x.origin as string } : {}),
    ...(groups.includes('day') ? { day: x.day as string } : {}),
    ...(groups.includes('state') ? { state: x.state as AppointmentState } : {}),
    booked: num(x.booked),
    attended: num(x.attended),
    no_show: num(x.no_show),
    unclosed: num(x.unclosed),
    upcoming: num(x.upcoming),
    cancelled: num(x.cancelled),
    with_cancelled: num(x.with_cancelled),
    list_price: num(x.list_price),
    with_price: num(x.with_price),
    unclosed_list_price: num(x.unclosed_list_price),
    upcoming_list_price: num(x.upcoming_list_price),
    upcoming_with_price: num(x.upcoming_with_price),
    attended_untracked: num(x.attended_untracked),
    attended_untracked_list_price: num(x.attended_untracked_list_price),
    collected_total: num(x.collected_total),
    collected_services: num(x.collected_services),
    collected_products: num(x.collected_products),
    paid_visits: num(x.paid_visits),
    charged_visits: num(x.charged_visits),
  }));
}

/** The totals of `appointmentOutcomes` without grouping (an empty window = all zeroes, measured). */
export async function appointmentTotals(tenantId: string, clientId: string, w: MetricsWindow, now: Date, f: Omit<OutcomeFilter, 'groupBy'>): Promise<OutcomeRow> {
  const [row] = await appointmentOutcomes(tenantId, clientId, w, now, { ...f, groupBy: [] });
  return row;
}

export const sumOutcomes = (rows: OutcomeRow[]): OutcomeRow => {
  const z: OutcomeRow = {
    booked: 0, attended: 0, no_show: 0, unclosed: 0, upcoming: 0, cancelled: 0, with_cancelled: 0, list_price: 0, with_price: 0,
    unclosed_list_price: 0, upcoming_list_price: 0, upcoming_with_price: 0, attended_untracked: 0, attended_untracked_list_price: 0,
    collected_total: 0, collected_services: 0, collected_products: 0, paid_visits: 0, charged_visits: 0,
  };
  for (const r of rows) for (const k of Object.keys(z) as Array<keyof OutcomeRow>) (z[k] as number) += r[k] as number;
  return z;
};

/* ───────────────────────────────────────────────────────────── products ── */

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

/** Product lines of recorded payments on appointments dated in the window, by product × the line's seller. */
export async function productSalesBySeller(tenantId: string, clientId: string, w: MetricsWindow, sellerId?: string): Promise<ProductSalesRow[]> {
  const params: unknown[] = [tenantId, clientId];
  const where = ['l.tenant_id = $1', 'l.client_id = $2', "l.kind = 'product'", APPT_NOT_TEST, ...windowWhere(w, params, 'a.start_at')];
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
       JOIN payments p ON p.id = l.payment_id AND p.tenant_id = l.tenant_id AND ${recordedPaymentSql('p')}
       JOIN appointments a ON a.id = p.appointment_id AND a.tenant_id = p.tenant_id
       ${appointmentTestJoins('a')}
       LEFT JOIN products pr ON pr.id = l.product_id AND pr.tenant_id = l.tenant_id
       LEFT JOIN staff st ON st.id = l.staff_id AND st.tenant_id = l.tenant_id
      WHERE ${where.join(' AND ')}
      GROUP BY l.product_id, CASE WHEN l.product_id IS NULL THEN l.description END, l.staff_id`,
    params,
  );
  return r.rows;
}

export interface ProductSummaryRow {
  product_id: string | null;
  product_name: string;
  quantity: number;
  sales: number;
  cobrado: string;
}

/** A product can occur under several sellers, or alongside another product in one payment. Count
 *  distinct payments at each grain; neither count can be summed from the seller rows. */
export async function productSalesSummary(tenantId: string, clientId: string, w: MetricsWindow, sellerId?: string): Promise<{ rows: ProductSummaryRow[]; payments: number }> {
  const params: unknown[] = [tenantId, clientId];
  const where = ['l.tenant_id = $1', 'l.client_id = $2', "l.kind = 'product'", APPT_NOT_TEST, ...windowWhere(w, params, 'a.start_at')];
  if (sellerId) {
    params.push(sellerId);
    where.push(`l.staff_id = $${params.length}`);
  }
  const r = await query<ProductSummaryRow & { payments: number }>(
    `WITH scoped AS (
       SELECT l.product_id, COALESCE(pr.name, l.description) AS product_name, l.quantity, l.line_total, p.id AS payment_id
         FROM payment_lines l
         JOIN payments p ON p.id = l.payment_id AND p.tenant_id = l.tenant_id AND ${recordedPaymentSql('p')}
         JOIN appointments a ON a.id = p.appointment_id AND a.tenant_id = p.tenant_id
         ${appointmentTestJoins('a')}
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
  return { rows: r.rows.map(({ payments: _p, ...row }) => row), payments: r.rows[0]?.payments ?? 0 };
}

/** Legacy recorded payments can carry a total without its full service/product breakdown. A quality
 *  signal only: never guess which service owns the unallocated amount. */
export async function hasUnallocatedRecordedPayments(tenantId: string, clientId: string, w: MetricsWindow, staffId?: string): Promise<boolean> {
  const params: unknown[] = [tenantId, clientId];
  const where = ['p.tenant_id = $1', 'p.client_id = $2', 'a.client_id = $2', recordedPaymentSql('p'), APPT_NOT_TEST, ...windowWhere(w, params, 'a.start_at')];
  if (staffId) {
    params.push(staffId);
    where.push(`a.staff_id = $${params.length}`);
  }
  const r = await query<{ incomplete: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM payments p
         JOIN appointments a ON a.id = p.appointment_id AND a.tenant_id = p.tenant_id
         ${appointmentTestJoins('a')}
         LEFT JOIN LATERAL (
           SELECT SUM(l.line_total) AS allocated FROM payment_lines l
            WHERE l.payment_id = p.id AND l.tenant_id = p.tenant_id AND l.client_id = p.client_id
         ) lines ON true
        WHERE ${where.join(' AND ')} AND p.total > COALESCE(lines.allocated, 0)
     ) AS incomplete`,
    params,
  );
  return r.rows[0]?.incomplete ?? false;
}

/* ──────────────────────────────────────────────── occupancy money (seller) ── */

/**
 * «Servicios cobrados» of Ocupación: service lines of recorded payments on appointments dated in
 * [from, to), attributed to the line's SELLER (payment_lines.staff_id), by local day. Test data
 * excluded with the one rule, so the month's sum equals Ventas' «cobrado en servicios» whenever the
 * seller of each line is the appointment's professional.
 */
export async function collectedServiceBySellerDay(tenantId: string, clientId: string, staffId: string, from: Date, to: Date, tz: string): Promise<Map<string, string>> {
  const r = await query<{ day: string; collected: string }>(
    `SELECT to_char((a.start_at AT TIME ZONE $6)::date, 'YYYY-MM-DD') AS day,
            COALESCE(SUM(l.line_total), 0)::text AS collected
       FROM payment_lines l
       JOIN payments p ON p.id = l.payment_id AND p.tenant_id = l.tenant_id AND ${recordedPaymentSql('p')}
       JOIN appointments a ON a.id = p.appointment_id AND a.tenant_id = p.tenant_id
       ${appointmentTestJoins('a')}
      WHERE l.tenant_id = $1 AND l.client_id = $2 AND l.kind = 'service' AND l.staff_id = $3
        AND a.start_at >= $4 AND a.start_at < $5 AND ${APPT_NOT_TEST}
      GROUP BY 1`,
    [tenantId, clientId, staffId, from, to, tz],
  );
  return new Map(r.rows.map((x) => [x.day, x.collected]));
}

/* ─────────────────────────────────────────────────────────────── cohort ── */

export interface CohortMoney {
  /** Sales that entered in the window (test excluded). */
  sales: number;
  /** Σ recorded payments.total of all their appointments (any date, any stage). */
  collected: number;
  /** The part of it on sales that are in Pagó now (the Pipeline's Pagó heading). */
  collected_paid_stage: number;
}

export async function cohortMoney(tenantId: string, clientId: string, w: MetricsWindow): Promise<CohortMoney> {
  const params: unknown[] = [tenantId, clientId];
  const where = ['o.tenant_id = $1', 'o.client_id = $2', NOT_TEST, ...windowWhere(w, params, OPENED_AT)];
  const r = await query<{ sales: number; collected: string; collected_paid_stage: string }>(
    `SELECT count(*)::int AS sales,
            COALESCE(SUM(pay.total), 0)::text AS collected,
            COALESCE(SUM(pay.total) FILTER (WHERE o.status <> 'lost' AND o.stage = 'paid'), 0)::text AS collected_paid_stage
       FROM opportunities o
       JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
       LEFT JOIN attribution_touches ft ON ft.id = ${RESOLVED_TOUCH} AND ft.tenant_id = o.tenant_id
       LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = o.tenant_id
       LEFT JOIN LATERAL (
         SELECT SUM(p.total) AS total FROM appointments ap
           JOIN payments p ON p.appointment_id = ap.id AND p.tenant_id = ap.tenant_id AND ${recordedPaymentSql('p')}
          WHERE ap.tenant_id = o.tenant_id AND ap.opportunity_id = o.id
       ) pay ON true
      WHERE ${where.join(' AND ')}`,
    params,
  );
  const x = r.rows[0];
  return { sales: x.sales, collected: num(x.collected), collected_paid_stage: num(x.collected_paid_stage) };
}

/* ─────────────────────────────────────────────────────────────── bridges ── */

/**
 * The money bridge «Cobrado de las citas del periodo» (Ventas, by appointment date, every source)
 * → «Cobrado de las ventas que entraron» (Pipeline and Campañas, cohort). Every recorded payment is
 * classified once, so the identity is exact:
 *   byDate − noSale − otherCohort + cohortOutsideWindow = cohortCollected
 * and, toward Valor de la automatización:
 *   byDate − team = automation
 * `cohortNotInPaid` (part of cohortCollected on sales not in Pagó today) and `pipelinePaid` (the
 * part on sales in Pagó) are informative.
 */
export interface MoneyBridge {
  byDate: number;
  byDateServices: number;
  byDateProducts: number;
  noSale: number;
  otherCohort: number;
  cohortNotInPaid: number;
  cohortOutsideWindow: number;
  cohortCollected: number;
  pipelinePaid: number;
  team: number;
  automation: number;
}

export async function moneyBridge(tenantId: string, clientId: string, w: { fromIso: string; toIso: string }): Promise<MoneyBridge> {
  const r = await query<Record<string, string>>(
    `WITH pay AS (
       SELECT p.total,
              (SELECT COALESCE(SUM(l.line_total), 0) FROM payment_lines l WHERE l.payment_id = p.id AND l.tenant_id = p.tenant_id AND l.kind = 'service') AS services,
              (SELECT COALESCE(SUM(l.line_total), 0) FROM payment_lines l WHERE l.payment_id = p.id AND l.tenant_id = p.tenant_id AND l.kind = 'product') AS products,
              a.origin,
              (a.start_at >= $3::timestamptz AND a.start_at < $4::timestamptz AND ${APPT_NOT_TEST}) AS in_window,
              a.opportunity_id IS NOT NULL AS has_sale,
              co.in_cohort, co.paid_stage
         FROM payments p
         JOIN appointments a ON a.id = p.appointment_id AND a.tenant_id = p.tenant_id
         ${appointmentTestJoins('a')}
         LEFT JOIN LATERAL (
           SELECT (${OPENED_AT} >= $3::timestamptz AND ${OPENED_AT} < $4::timestamptz AND ${NOT_TEST}) AS in_cohort,
                  (o.status <> 'lost' AND o.stage = 'paid') AS paid_stage
             FROM opportunities o
             JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
             LEFT JOIN attribution_touches ft ON ft.id = ${RESOLVED_TOUCH} AND ft.tenant_id = o.tenant_id
             LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = o.tenant_id
            WHERE o.id = a.opportunity_id AND o.tenant_id = a.tenant_id
       ) co ON true
        WHERE p.tenant_id = $1 AND p.client_id = $2 AND a.client_id = $2 AND ${recordedPaymentSql('p')}
     )
     SELECT COALESCE(SUM(total) FILTER (WHERE in_window), 0)::text AS by_date,
            COALESCE(SUM(services) FILTER (WHERE in_window), 0)::text AS by_date_services,
            COALESCE(SUM(products) FILTER (WHERE in_window), 0)::text AS by_date_products,
            COALESCE(SUM(total) FILTER (WHERE in_window AND NOT has_sale), 0)::text AS no_sale,
            COALESCE(SUM(total) FILTER (WHERE in_window AND has_sale AND in_cohort IS NOT TRUE), 0)::text AS other_cohort,
            COALESCE(SUM(total) FILTER (WHERE in_window AND in_cohort AND NOT paid_stage), 0)::text AS cohort_not_in_paid,
            COALESCE(SUM(total) FILTER (WHERE NOT in_window AND in_cohort), 0)::text AS cohort_outside_window,
            COALESCE(SUM(total) FILTER (WHERE in_cohort), 0)::text AS cohort_collected,
            COALESCE(SUM(total) FILTER (WHERE in_cohort AND paid_stage), 0)::text AS pipeline_paid,
            COALESCE(SUM(total) FILTER (WHERE in_window AND origin <> ALL($5::text[])), 0)::text AS team,
            COALESCE(SUM(total) FILTER (WHERE in_window AND origin = ANY($5::text[])), 0)::text AS automation
       FROM pay`,
    [tenantId, clientId, w.fromIso, w.toIso, [...AUTOMATION_ORIGINS]],
  );
  const x = r.rows[0];
  return {
    byDate: num(x.by_date),
    byDateServices: num(x.by_date_services),
    byDateProducts: num(x.by_date_products),
    noSale: num(x.no_sale),
    otherCohort: num(x.other_cohort),
    cohortNotInPaid: num(x.cohort_not_in_paid),
    cohortOutsideWindow: num(x.cohort_outside_window),
    cohortCollected: num(x.cohort_collected),
    pipelinePaid: num(x.pipeline_paid),
    team: num(x.team),
    automation: num(x.automation),
  };
}

/**
 * The count bridge «Citas del periodo» (Ventas: not cancelled, by appointment date, every source)
 * → «Reservas creadas por el bot o la página en el periodo» (Valor: by creation date, cancelled
 * included). Exact:
 *   citas − team − automationCreatedBefore + automationDatedLater + automationCancelled = reservasCreadas
 * where the three automation terms are about appointments created in the window (or, for
 * `automationCreatedBefore`, dated in the window but created outside it).
 */
export interface CountBridge {
  citas: number;
  team: number;
  automationCreatedOutside: number;
  automationDatedOutside: number;
  automationCancelled: number;
  reservasCreadas: number;
}

export async function countBridge(tenantId: string, clientId: string, w: { fromIso: string; toIso: string }): Promise<CountBridge> {
  const r = await query<Record<string, number>>(
    `WITH x AS (
       SELECT a.status <> 'cancelled' AS live,
              a.origin = ANY($5::text[]) AS auto,
              (a.start_at >= $3::timestamptz AND a.start_at < $4::timestamptz) AS dated_in,
              (a.created_at >= $3::timestamptz AND a.created_at < $4::timestamptz) AS created_in
         FROM appointments a
         ${appointmentTestJoins('a')}
        WHERE a.tenant_id = $1 AND a.client_id = $2 AND ${APPT_NOT_TEST}
     )
     SELECT count(*) FILTER (WHERE dated_in AND live)::int AS citas,
            count(*) FILTER (WHERE dated_in AND live AND NOT auto)::int AS team,
            count(*) FILTER (WHERE dated_in AND live AND auto AND NOT created_in)::int AS automation_created_outside,
            count(*) FILTER (WHERE created_in AND live AND auto AND NOT dated_in)::int AS automation_dated_outside,
            count(*) FILTER (WHERE created_in AND NOT live AND auto)::int AS automation_cancelled,
            count(*) FILTER (WHERE created_in AND auto)::int AS reservas_creadas
       FROM x`,
    [tenantId, clientId, w.fromIso, w.toIso, [...AUTOMATION_ORIGINS]],
  );
  const x = r.rows[0];
  return {
    citas: x.citas,
    team: x.team,
    automationCreatedOutside: x.automation_created_outside,
    automationDatedOutside: x.automation_dated_outside,
    automationCancelled: x.automation_cancelled,
    reservasCreadas: x.reservas_creadas,
  };
}

/** The closing residuals of both bridges — 0 when the identities hold. */
export function bridgeResiduals(m: MoneyBridge, c: CountBridge): { ventasPipeline: number; ventasValor: number; citasReservas: number } {
  return {
    ventasPipeline: m.byDate - m.noSale - m.otherCohort + m.cohortOutsideWindow - m.cohortCollected,
    ventasValor: m.byDate - m.team - m.automation,
    citasReservas: c.citas - c.team - c.automationCreatedOutside + c.automationDatedOutside + c.automationCancelled - c.reservasCreadas,
  };
}

/* ───────────────────────────────────────────────── «Sin cerrar» list (D3) ── */

export interface UnclosedAppointmentRow {
  appointment_id: string;
  start_at: Date;
  service_name: string;
  site_id: string;
  staff_id: string;
  staff_name: string | null;
  contact_name: string | null;
  guest_name: string | null;
}

/** D3 — the appointments the Agenda reminds the team to close: scheduled/confirmed and already
 * ended (`isUnclosedSql`, the same predicate every «Sin cerrar» count uses), newest first (like «Cobros pendientes»), bounded.
 * Every site and professional of the client: the caller filters by the viewer's reach. Read-only —
 * nothing here (or anywhere) closes them by itself. Test appointments are listed too: closing them
 * is the team's job as much as any other. */
export async function listUnclosedAppointments(tenantId: string, clientId: string, now: Date, limit = 200): Promise<UnclosedAppointmentRow[]> {
  const r = await query<UnclosedAppointmentRow>(
    `SELECT a.id AS appointment_id, a.start_at, a.service_name_snapshot AS service_name, a.site_id, a.staff_id,
            st.name AS staff_name, ct.name AS contact_name, a.guest_name
       FROM appointments a
       LEFT JOIN staff st ON st.id = a.staff_id AND st.tenant_id = a.tenant_id
       LEFT JOIN contacts ct ON ct.id = a.contact_id AND ct.tenant_id = a.tenant_id
      WHERE a.tenant_id = $1 AND a.client_id = $2 AND ${isUnclosedSql('a', '$3')}
      ORDER BY a.start_at DESC, a.id DESC
      LIMIT ${Math.max(1, Math.min(500, Math.trunc(limit)))}`,
    [tenantId, clientId, now.toISOString()],
  );
  return r.rows;
}
