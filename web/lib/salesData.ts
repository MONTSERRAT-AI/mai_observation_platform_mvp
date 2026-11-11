import "server-only";
import { can, isSchedulingStaff } from "./access";
import { resolveClientModuleContext } from "./clientModuleAccess";
import { MONEY_PERMISSION, SALES_READ } from "./campaignMetricsAccess";
import { lastClosedMonthKey } from "./campaignMetrics";
import { periodMonthOptions, resolvePeriod, type Period, type PeriodOption } from "./pipelinePeriod";
import {
  productRows,
  serviceProRows,
  serviceRows,
  servicesTotal,
  type ProductSalesViewRow,
  type SalesMoney,
  type ServiceCounts,
  type ServiceProSalesRow,
  type ServiceSalesRow,
} from "./salesView";
import { getClientTimezone } from "@worker/db/repositories/pipeline.js";
import { listStaff } from "@worker/db/repositories/scheduling/staff.js";
import { earliestAppointmentAt, productSales, salesByServiceStaff } from "@worker/db/repositories/salesByService.js";

/**
 * PHASE 4 §3 — the server loader for «Qué se vende». ALL enforcement is here:
 *   - gate: agenda.view under the scheduling module (agency / Dueño / Setter / Staff); any failure is
 *     an indistinguishable 404 at the page.
 *   - a STAFF login sees ONLY its own rows (its appointments, the products it sold): the professional
 *     filter is forced to itself and the payload names no other professional.
 *   - MONEY (cobrado, ticket) only with analytics.view (agency, Dueño). A Setter gets counts only.
 * Period: the pipeline's control, applied to the appointment's start; default = the last closed month.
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
  byProfessional: ServiceProSalesRow[];
  products: ProductSalesViewRow[];
}

export type SalesResult = ({ ok: true } & SalesView) | { ok: false };

export async function loadSalesView(clientId: string, params: SalesParams, now = new Date()): Promise<SalesResult> {
  const res = await resolveClientModuleContext(clientId, "scheduling", SALES_READ);
  if (!res.ok) return { ok: false };
  const { scope, client } = res.context;
  const tenantId = scope.tenantId;
  const canMoney = can(scope, MONEY_PERMISSION, client.id);
  const staffLogin = isSchedulingStaff(scope);

  const tz = await getClientTimezone(tenantId, client.id);
  const defaultPeriodKey = lastClosedMonthKey(now, tz);
  const period = resolvePeriod({ period: params.period || defaultPeriodKey, from: params.from, to: params.to }, now, tz);
  const window = { fromIso: period.fromIso, toIso: period.toIso };

  // The professionals of this client (inactive ones too — they may have sold in the period).
  const allStaff = await listStaff(tenantId, { clientId: client.id, includeInactive: true });
  const professionals = staffLogin
    ? allStaff.filter((s) => s.id === scope.schedulingStaffId).map((s) => ({ id: s.id, name: s.name }))
    : allStaff.map((s) => ({ id: s.id, name: s.name }));
  // A staff login is forced to itself (an unbound staff login sees nothing); anyone else may filter.
  const selectedPro = staffLogin
    ? (scope.schedulingStaffId ?? null)
    : params.pro && professionals.some((p) => p.id === params.pro)
      ? params.pro
      : null;
  if (staffLogin && !selectedPro) return { ok: false };

  const [svc, prod, earliest] = await Promise.all([
    salesByServiceStaff(tenantId, client.id, window, selectedPro ?? undefined),
    productSales(tenantId, client.id, window, selectedPro ?? undefined),
    earliestAppointmentAt(tenantId, client.id),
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
    byProfessional: serviceProRows(svc, canMoney),
    products: productRows(prod, canMoney),
  };
}
