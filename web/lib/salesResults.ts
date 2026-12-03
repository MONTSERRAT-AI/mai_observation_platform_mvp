import type { SalesView } from "./salesData";
import { professionalTotals, type ProductSummaryRow, type ServiceSalesRow } from "./salesView";

export type SalesTab = "servicios" | "productos" | "profesionales";
export type SalesMetric = "cobrado" | "attended" | "bookings" | "quantity";
export interface SalesResultRow {
  key: string;
  name: string;
  bookings: number;
  attended: number;
  noShows: number;
  /** D3 «Sin cerrar» and «Próximas»: bookings = attended + noShows + unclosed + upcoming. */
  unclosed: number;
  upcoming: number;
  quantity: number;
  sales: number | null;
  money?: { cobrado: number; ticket?: number | null };
  services?: ServiceSalesRow[];
}

/** The graph and table share the same real aggregation. There is no monetary sort fallback for a
 * count-only viewer, and product payment counts never come from adding seller-level counts. */
export function salesResultRows(view: SalesView, tab: SalesTab): SalesResultRow[] {
  if (tab === "productos") return (view.productSummary ?? []).map((p: ProductSummaryRow) => ({
    key: p.key, name: p.product, quantity: p.quantity, sales: p.sales,
    bookings: 0, attended: 0, noShows: 0, unclosed: 0, upcoming: 0,
    ...(view.canMoney && p.money ? { money: p.money } : {}),
  }));
  if (tab === "profesionales") return professionalTotals(view.byProfessional, view.canMoney).map((p) => ({
    key: p.staffId, name: p.professional, bookings: p.bookings, attended: p.attended, noShows: p.noShows, unclosed: p.unclosed, upcoming: p.upcoming,
    quantity: 0, sales: null, services: p.services,
    ...(view.canMoney && p.money ? { money: p.money } : {}),
  }));
  return view.services.map((s) => ({
    key: s.serviceId, name: s.service, bookings: s.bookings, attended: s.attended, noShows: s.noShows, unclosed: s.unclosed, upcoming: s.upcoming,
    quantity: 0, sales: null,
    ...(view.canMoney && s.money ? { money: s.money } : {}),
  }));
}

export function salesMetricValue(row: SalesResultRow, metric: SalesMetric): number {
  return metric === "cobrado" ? row.money?.cobrado ?? 0 : row[metric];
}

export function salesRowsSorted(rows: SalesResultRow[], metric: SalesMetric, canMoney: boolean): SalesResultRow[] {
  const safeMetric = metric === "cobrado" && !canMoney ? "attended" : metric;
  return [...rows].sort((a, b) => salesMetricValue(b, safeMetric) - salesMetricValue(a, safeMetric));
}

export const salesAttendance = (row: { bookings: number; attended: number }) => row.bookings ? `${Math.round(row.attended / row.bookings * 100)} %` : "—";
/** How a row's reservas break down (D3): never a catch-all «otros estados» — each state by name. */
export const SALES_BREAKDOWN = [
  { key: "attended", label: "Atendidas", color: "var(--sales-attended)" },
  { key: "noShows", label: "No llegaron", color: "var(--sales-no-show)" },
  { key: "unclosed", label: "Sin cerrar", color: "var(--sales-unclosed)" },
  { key: "upcoming", label: "Próximas", color: "var(--sales-other-state)" },
] as const;

/** Used only to reduce an existing permission for local QA. Strip values before serialization. */
export function salesWithoutMoney(view: SalesView): SalesView {
  const strip = <T extends { money?: unknown }>(row: T): Omit<T, "money"> => {
    const { money: _money, ...counts } = row;
    void _money;
    return counts;
  };
  return { ...view, canMoney: false, services: view.services.map(strip), servicesTotal: strip(view.servicesTotal), byProfessional: view.byProfessional.map(strip), products: view.products.map(strip), productSummary: view.productSummary.map(strip) };
}

export function salesCsv(rows: SalesResultRow[], tab: SalesTab, canMoney: boolean): string {
  const heading = tab === "productos"
    ? ["Producto", "Unidades", ...(canMoney ? ["Cobrado en productos (COP)"] : [])]
    : [tab === "profesionales" ? "Profesional" : "Servicio", "Reservas", "Atendidas", "No llegaron", ...(tab === "servicios" ? ["Sin cerrar", "Próximas"] : []), "% atendidas", ...(canMoney ? ["Cobrado en servicios (COP)", ...(tab === "servicios" ? ["Ticket promedio (COP)"] : [])] : [])];
  const total: SalesResultRow = { key: "total", name: "Total", bookings: 0, attended: 0, noShows: 0, unclosed: 0, upcoming: 0, quantity: 0, sales: null, ...(canMoney ? { money: { cobrado: 0, ticket: null } } : {}) };
  for (const r of rows) {
    total.bookings += r.bookings; total.attended += r.attended; total.noShows += r.noShows; total.unclosed += r.unclosed; total.upcoming += r.upcoming; total.quantity += r.quantity;
    if (total.money) total.money.cobrado += r.money?.cobrado ?? 0;
  }
  const body = [...rows, total].map((r) => tab === "productos"
    ? [r.name, r.quantity, ...(canMoney ? [r.money?.cobrado ?? ""] : [])]
    : [r.name, r.bookings, r.attended, r.noShows, ...(tab === "servicios" ? [r.unclosed, r.upcoming] : []), salesAttendance(r), ...(canMoney ? [r.money?.cobrado ?? "", ...(tab === "servicios" ? [r.money?.ticket ?? ""] : [])] : [])]);
  const cell = (v: string | number) => `"${(typeof v === "string" && /^[=+\-@]/.test(v) ? `'${v}` : String(v)).replaceAll('"', '""')}"`;
  return "\uFEFF" + [heading, ...body].map((r) => r.map(cell).join(";")).join("\r\n");
}
