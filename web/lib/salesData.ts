import "server-only";
import { can, isSchedulingStaff } from "./access";
import { resolveClientModuleContext } from "./clientModuleAccess";
import { MONEY_PERMISSION, SALES_READ } from "./campaignMetricsAccess";
import { periodMonthOptions, resolvePeriod, type Period, type PeriodOption } from "./pipelinePeriod";
import {
  productRows,
  productSummaryRows,
  serviceProRows,
  serviceRows,
  servicesTotal,
  type ProductSalesViewRow,
  type ProductSummaryRow,
  type SalesMoney,
  type ServiceCounts,
  type ServiceProSalesRow,
  type ServiceSalesRow,
} from "./salesView";
import { getClientTimezone } from "@worker/db/repositories/pipeline.js";
import { listStaff } from "@worker/db/repositories/scheduling/staff.js";
import { earliestAppointmentAt, hasUnallocatedRecordedPayments, productSales, productSalesSummary, salesByServiceStaff } from "@worker/db/repositories/salesByService.js";

/**
 * PHASE 4 §3 — the server loader for «Qué se vende». ALL enforcement is here:
 *   - gate: agenda.view under the scheduling module (agency / Dueño / Setter / Staff); any failure is
 *     an indistinguishable 404 at the page.
 *   - a STAFF login sees ONLY its own rows (its appointments, the products it sold): the professional
 *     filter is forced to itself and the payload names no other professional.
 *   - MONEY (cobrado, ticket) only with analytics.view (agency, Dueño). A Setter gets counts only.
 * Period (data-2 / D2): the shared resolver, applied to the appointment's start; default = the current
 * calendar month, compared with the previous one (the KPI cards show the comparison window's totals).
 */

export interface SalesParams {
  period?: string;
  from?: string;
  to?: string;
  /** professional filter (a staff id of this client) */
  pro?: string;
}

export interface SalesView {
  clientId: string;
  period: Period;
  periodMonths: PeriodOption[];
  defaultPeriodKey: string;
  canMoney: boolean;
  isStaff: boolean;
  professionals: Array<{ id: string; name: string }>;
  selectedPro: string | null;
  services: ServiceSalesRow[];
  servicesTotal: ServiceCounts & { money?: SalesMoney };
  /** The comparison window's totals («Oct 2026»), same filters; null for a custom range without one. */
  compare: { label: string; total: ServiceCounts & { money?: SalesMoney } } | null;
  byProfessional: ServiceProSalesRow[];
  products: ProductSalesViewRow[];
  productSummary: ProductSummaryRow[];
  productPaymentCount: number | null;
  asOf: string;
  timezone: string;
  /** QA states can only be supplied by the explicitly gated local reference fixture. */
  state?: "normal" | "empty" | "partial" | "error" | "loading";
  referenceExample?: boolean;
  periodDescription?: string;
  updatedLabel?: string;
  /** No saved calculation exists: empty arrays are unavailable, never measured zeroes. */
  dataUnavailable?: boolean;
  /** A quality explanation, without a monetary amount or a guessed service allocation. */
  partialReason?: string;
}

export type SalesResult = ({ ok: true } & SalesView) | { ok: false };

export async function loadSalesView(clientId: string, params: SalesParams, now = new Date()): Promise<SalesResult> {
  const res = await resolveClientModuleContext(clientId, "scheduling", SALES_READ);
  if (!res.ok) return { ok: false };
  const { scope, client } = res.context;
  const tenantId = scope.tenantId;
  const canMoney = can(scope, MONEY_PERMISSION, client.id);
  const staffLogin = isSchedulingStaff(scope);
  if (staffLogin && !scope.schedulingStaffId) return { ok: false };

  // These initial labels are for an unavailable configuration only; no query uses fallback dates.
  let tz = "America/Bogota";
  const defaultPeriodKey = "this_month";
  let period = resolvePeriod({ period: params.period, from: params.from, to: params.to }, now, tz);
  let professionals: SalesView["professionals"] = [];
  let selectedPro: string | null = staffLogin ? scope.schedulingStaffId ?? null : null;
  let configured = false;
  try {
    tz = await getClientTimezone(tenantId, client.id);
    period = resolvePeriod({ period: params.period, from: params.from, to: params.to }, now, tz);
    const window = { fromIso: period.fromIso, toIso: period.toIso };

    // The professionals of this client (inactive ones too — they may have sold in the period).
    const allStaff = await listStaff(tenantId, { clientId: client.id, includeInactive: true });
    professionals = staffLogin
      ? allStaff.filter((s) => s.id === scope.schedulingStaffId).map((s) => ({ id: s.id, name: s.name }))
      : allStaff.map((s) => ({ id: s.id, name: s.name }));
    // A staff login is forced to itself (an unbound staff login sees nothing); anyone else may filter.
    selectedPro = staffLogin
      ? (scope.schedulingStaffId ?? null)
      : params.pro && professionals.some((p) => p.id === params.pro)
        ? params.pro
        : null;
    if (staffLogin && !selectedPro) return { ok: false };
    configured = true;

    const prevWindow = period.compare ? { fromIso: period.compare.fromIso, toIso: period.compare.toIso } : null;
    const [svc, prod, productSummary, earliest, incomplete, prevSvc] = await Promise.all([
      salesByServiceStaff(tenantId, client.id, window, selectedPro ?? undefined, now),
      productSales(tenantId, client.id, window, selectedPro ?? undefined),
      productSalesSummary(tenantId, client.id, window, selectedPro ?? undefined),
      earliestAppointmentAt(tenantId, client.id),
      hasUnallocatedRecordedPayments(tenantId, client.id, window, selectedPro ?? undefined),
      prevWindow ? salesByServiceStaff(tenantId, client.id, prevWindow, selectedPro ?? undefined, now) : Promise.resolve(null),
    ]);
    const services = serviceRows(svc, canMoney);
    return {
      ok: true,
      clientId: client.id,
      period,
      periodMonths: periodMonthOptions(earliest, now, tz),
      defaultPeriodKey,
      canMoney,
      isStaff: staffLogin,
      professionals,
      selectedPro,
      services,
      servicesTotal: servicesTotal(services, canMoney),
      compare: prevSvc && period.compare ? { label: period.compare.label, total: servicesTotal(serviceRows(prevSvc, canMoney), canMoney) } : null,
      byProfessional: serviceProRows(svc, canMoney),
      products: productRows(prod, canMoney),
      productSummary: productSummaryRows(productSummary.rows, canMoney),
      productPaymentCount: productSummary.payments,
      asOf: now.toISOString(),
      timezone: tz,
      ...(incomplete ? { state: "partial" as const, partialReason: "Hay cobros registrados con importes sin desglosar en líneas. El cobrado por servicio es parcial; no se atribuyó el total del cobro a un servicio." } : {}),
    };
  } catch {
    // Access and Staff scoping have already succeeded. There is no persistent results cache:
    // retain the selected scope, but do not present fabricated zeroes or a saved/updated timestamp.
    return {
      ok: true, clientId: client.id, period, periodMonths: periodMonthOptions(null, now, tz), defaultPeriodKey,
      canMoney, isStaff: staffLogin, professionals, selectedPro,
      services: [], servicesTotal: servicesTotal([], false), compare: null, byProfessional: [], products: [], productSummary: [], productPaymentCount: null,
      asOf: now.toISOString(), timezone: tz, state: "error", dataUnavailable: true,
      ...(!configured ? { periodDescription: "No se pudo consultar la configuración del periodo" } : {}),
    };
  }
}
