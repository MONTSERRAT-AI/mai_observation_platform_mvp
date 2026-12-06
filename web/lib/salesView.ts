/**
 * PHASE 4 §3 — the PURE shaping of «Qué se vende» (no DB, no React). The repo returns one row per
 * (service, professional) and per (product, seller); this rolls them up and attaches money ONLY for
 * a money viewer (the key is absent otherwise, so a Setter/Staff payload has no cobrado or ticket).
 *
 *   Ticket promedio = cobrado ÷ citas pagadas (null → "—" when none was paid).
 */
import type { ProductSalesRow, ProductSalesSummaryRow, ServiceStaffSalesRow } from "@worker/db/repositories/salesByService.js";
import { safeDiv } from "./campaignMetrics";

export interface SalesMoney {
  cobrado: number;
  /** cobrado ÷ paid appointments */
  ticket: number | null;
}

export interface ServiceCounts {
  bookings: number;
  attended: number;
  noShows: number;
  /** D3 «Sin cerrar»: past, still scheduled/confirmed — nobody closed them. */
  unclosed: number;
  /** «Próximas»: not yet happened. bookings = attended + noShows + unclosed + upcoming. */
  upcoming: number;
  /** appointments with a recorded payment (the ticket's denominator) */
  paid: number;
}

export interface ServiceSalesRow extends ServiceCounts {
  serviceId: string;
  service: string;
  money?: SalesMoney;
}

export interface ServiceProSalesRow extends ServiceSalesRow {
  staffId: string;
  professional: string;
}

export interface ProductSalesViewRow {
  key: string;
  product: string;
  sellerId: string | null;
  seller: string;
  quantity: number;
  sales: number;
  money?: { cobrado: number };
}

export interface ProductSummaryRow {
  key: string;
  product: string;
  quantity: number;
  /** Distinct recorded payments including this product; not additive between products. */
  sales: number | null;
  money?: { cobrado: number };
}

export interface ProfessionalSalesRow extends ServiceCounts {
  staffId: string;
  professional: string;
  services: ServiceSalesRow[];
  money?: SalesMoney;
}

export function productSummaryRows(rows: ProductSalesSummaryRow[], canMoney: boolean): ProductSummaryRow[] {
  return rows.map((r) => ({
    key: r.product_id ?? `snapshot:${r.product_name}`,
    product: r.product_name,
    quantity: r.quantity,
    sales: r.sales,
    ...(canMoney ? { money: { cobrado: Number(r.cobrado) } } : {}),
  }));
}

/** Real professional totals, without duplicating a professional for each service. */
export function professionalTotals(rows: ServiceProSalesRow[], canMoney: boolean): ProfessionalSalesRow[] {
  const by = new Map<string, ServiceProSalesRow[]>();
  for (const row of rows) by.set(row.staffId, [...(by.get(row.staffId) ?? []), row]);
  return [...by.entries()].map(([staffId, services]) => ({
    staffId,
    professional: services[0].professional,
    services: services.map((row) => ({ serviceId: row.serviceId, service: row.service, bookings: row.bookings, attended: row.attended, noShows: row.noShows, unclosed: row.unclosed, upcoming: row.upcoming, paid: row.paid, ...(canMoney && row.money ? { money: row.money } : {}) })),
    ...servicesTotal(services, canMoney),
  }));
}

const money = (cobrado: number, paid: number): SalesMoney => ({ cobrado, ticket: safeDiv(cobrado, paid) });
const hasActivity = (row: ServiceStaffSalesRow) => row.bookings > 0 || row.paid > 0;

/** Per service × professional. */
export function serviceProRows(rows: ServiceStaffSalesRow[], canMoney: boolean): ServiceProSalesRow[] {
  return rows.filter(hasActivity).map((r) => {
    const base: ServiceProSalesRow = {
      serviceId: r.service_id,
      service: r.service_name,
      staffId: r.staff_id,
      professional: r.staff_name ?? "Profesional sin nombre",
      bookings: r.bookings,
      attended: r.attended,
      noShows: r.no_shows,
      unclosed: r.unclosed,
      upcoming: r.upcoming,
      paid: r.paid,
    };
    return canMoney ? { ...base, money: money(Number(r.cobrado), r.paid) } : base;
  });
}

/** Rolled up per service (over the professionals in `rows`). */
export function serviceRows(rows: ServiceStaffSalesRow[], canMoney: boolean): ServiceSalesRow[] {
  const by = new Map<string, { service: string; c: ServiceCounts; cobrado: number }>();
  for (const r of rows) {
    if (!hasActivity(r)) continue;
    const cur = by.get(r.service_id) ?? { service: r.service_name, c: { bookings: 0, attended: 0, noShows: 0, unclosed: 0, upcoming: 0, paid: 0 }, cobrado: 0 };
    cur.c.bookings += r.bookings;
    cur.c.attended += r.attended;
    cur.c.noShows += r.no_shows;
    cur.c.unclosed += r.unclosed;
    cur.c.upcoming += r.upcoming;
    cur.c.paid += r.paid;
    cur.cobrado += Number(r.cobrado);
    by.set(r.service_id, cur);
  }
  return [...by.entries()].map(([serviceId, v]) => {
    const base: ServiceSalesRow = { serviceId, service: v.service, ...v.c };
    return canMoney ? { ...base, money: money(Math.round(v.cobrado * 100) / 100, v.c.paid) } : base;
  });
}

export function productRows(rows: ProductSalesRow[], canMoney: boolean): ProductSalesViewRow[] {
  return rows.map((r) => {
    const base: ProductSalesViewRow = {
      key: `${r.product_id ?? r.product_name}:${r.seller_id ?? "none"}`,
      product: r.product_name,
      sellerId: r.seller_id,
      seller: r.seller_name ?? "Sin vendedor",
      quantity: r.quantity,
      sales: r.sales,
    };
    return canMoney ? { ...base, money: { cobrado: Number(r.cobrado) } } : base;
  });
}

/** The totals line of the services table (ticket recomputed from sums). */
export function servicesTotal(rows: ServiceSalesRow[], canMoney: boolean): ServiceCounts & { money?: SalesMoney } {
  const c = rows.reduce(
    (t, r) => ({ bookings: t.bookings + r.bookings, attended: t.attended + r.attended, noShows: t.noShows + r.noShows, unclosed: t.unclosed + r.unclosed, upcoming: t.upcoming + r.upcoming, paid: t.paid + r.paid }),
    { bookings: 0, attended: 0, noShows: 0, unclosed: 0, upcoming: 0, paid: 0 },
  );
  if (!canMoney) return c;
  const cobrado = Math.round(rows.reduce((s, r) => s + (r.money?.cobrado ?? 0), 0) * 100) / 100;
  return { ...c, money: money(cobrado, c.paid) };
}
