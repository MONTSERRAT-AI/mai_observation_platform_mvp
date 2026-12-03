import { query } from '../client.js';
import { appointmentOutcomes, type MetricsWindow } from './metrics.js';

/**
 * PHASE 4 §3 — WHAT SELLS, by service and by professional. data-2: no SQL of its own any more — the
 * dictionary metrics come from the metrics module (src/db/repositories/metrics.ts), so «Citas»,
 * «Atendidas», «Sin cerrar», «Cobrado en servicios» and the test rule mean here exactly what they
 * mean on every other screen (docs/data/metrics.md §2.1). This file only shapes them for Ventas.
 *
 *  CITAS (bookings) = not cancelled = attended + no-shows + sin cerrar + próximas.
 *  COBRADO          = Σ service lines of the RECORDED payment (voided never counts).
 *  PAGADAS (paid)   = appointments charged for a service (the ticket's denominator).
 * The professional of a row is the appointment's professional.
 */

export type SalesWindow = MetricsWindow;

export interface ServiceStaffSalesRow {
  service_id: string;
  service_name: string;
  staff_id: string;
  staff_name: string | null;
  bookings: number;
  attended: number;
  no_shows: number;
  /** D3: past and nobody closed them. */
  unclosed: number;
  /** Not yet happened. */
  upcoming: number;
  /** numeric text, "0" when none */
  cobrado: string;
  paid: number;
}

/** One row per active (service, professional): a non-cancelled visit or a recorded service payment.
 * Cancelled-only groups without payment are absence of activity, not a zero-valued chart row. */
export async function salesByServiceStaff(tenantId: string, clientId: string, w: SalesWindow, staffId?: string, now = new Date()): Promise<ServiceStaffSalesRow[]> {
  const rows = await appointmentOutcomes(tenantId, clientId, w, now, { basis: 'start', staffId, groupBy: ['service', 'staff'] });
  return rows
    .filter((r) => r.booked > 0 || r.paid_visits > 0)
    .map((r) => ({
      service_id: r.service_id!,
      service_name: r.service_name ?? '',
      staff_id: r.staff_id!,
      staff_name: r.staff_name ?? null,
      bookings: r.booked,
      attended: r.attended,
      no_shows: r.no_show,
      unclosed: r.unclosed,
      upcoming: r.upcoming,
      cobrado: String(r.collected_services),
      paid: r.paid_visits,
    }));
}

export {
  hasUnallocatedRecordedPayments,
  productSalesBySeller as productSales,
  productSalesSummary,
  type ProductSalesRow,
  type ProductSummaryRow as ProductSalesSummaryRow,
} from './metrics.js';

/** The first appointment of the client (the period menu's earliest month). */
export async function earliestAppointmentAt(tenantId: string, clientId: string): Promise<Date | null> {
  const r = await query<{ first: Date | null }>(`SELECT MIN(start_at) AS first FROM appointments WHERE tenant_id = $1 AND client_id = $2`, [tenantId, clientId]);
  return r.rows[0]?.first ?? null;
}
