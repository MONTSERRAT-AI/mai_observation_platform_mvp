import "server-only";
import { can } from "./access";
import { resolveClientModuleContext } from "./clientModuleAccess";
import { performanceAccess, performanceStaffId } from "./performanceAccess";
import { periodMonthOptions, resolvePeriod, type Period, type PeriodOption } from "./pipelinePeriod";
import { serviceColorOf, type ServiceColor } from "./serviceColor";
import { getClientTimezone } from "@worker/db/repositories/pipeline.js";
import { listStaff } from "@worker/db/repositories/scheduling/staff.js";
import { earliestAppointmentAt } from "@worker/db/repositories/salesByService.js";
import { performanceReads } from "@worker/db/repositories/performance.js";
import {
  performanceDayBuckets,
  performanceGranularities,
  performanceServiceRows,
  performanceTeam,
  performanceTotals,
  performanceWeekBuckets,
  type PerformanceBucket,
  type PerformanceGranularity,
  type PerformanceServiceRow,
  type PerformanceTeamRow,
  type PerformanceTotals,
} from "@worker/metrics/performance.js";

/**
 * fase-4 — the server loader of «Mi rendimiento» (a professional) and «Rendimiento por profesional»
 * (Dueño, agency). ALL enforcement is here; the page only renders what this returns:
 *   - gate: the scheduling module + performance.own or analytics.view; then THE rule
 *     (performanceAccess): a professional login reads only its own staff id, whatever the URL says;
 *     anyone else needs analytics.view. Any failure is an indistinguishable 404 at the page.
 *   - an own-mode payload names no other professional and carries no team figures (they are never
 *     even read: performanceReads runs the team queries only in team mode).
 *   - money = cobrado en servicios of his own appointments; no commissions anywhere.
 * Period: THE resolver (default this month vs the previous one; Hoy vs ayer; a week vs the previous).
 */

export interface PerformanceParams {
  period?: string;
  from?: string;
  to?: string;
  pro?: string;
}

export interface PerformanceServiceView extends PerformanceServiceRow {
  colorKey: ServiceColor;
}

export interface PerformanceView {
  clientId: string;
  mode: "own" | "team";
  period: Period;
  periodMonths: PeriodOption[];
  defaultPeriodKey: string;
  timezone: string;
  asOf: string;
  /** Own mode: only the professional itself. Team mode: every professional of the business. */
  professionals: Array<{ id: string; name: string }>;
  selected: { id: string; name: string } | null;
  totals: PerformanceTotals | null;
  previous: PerformanceTotals | null;
  services: PerformanceServiceView[];
  days: PerformanceBucket[];
  weeks: PerformanceBucket[];
  granularities: PerformanceGranularity[];
  /** Team mode only. */
  team: { rows: PerformanceTeamRow[]; total: PerformanceTotals } | null;
  /** Some recorded payment is not fully split into lines: cobrado is partial. */
  incomplete: boolean;
  state: "normal" | "no_professionals" | "error";
}

export type PerformanceResult = ({ ok: true } & PerformanceView) | { ok: false };

export const PERFORMANCE_DEFAULT_PERIOD = "this_month";

export async function loadPerformanceView(clientId: string, params: PerformanceParams, now = new Date()): Promise<PerformanceResult> {
  const res = await resolveClientModuleContext(clientId, "scheduling", ["performance.own", "analytics.view"]);
  if (!res.ok) return { ok: false };
  const { scope, client } = res.context;
  const access = performanceAccess({
    boundStaffId: scope.schedulingStaffId,
    canOwn: can(scope, "performance.own", client.id),
    canTeam: can(scope, "analytics.view", client.id),
  });
  if (!access.ok) return { ok: false };
  const tenantId = scope.tenantId;

  let tz = "America/Bogota";
  let period = resolvePeriod(params, now, tz);
  const base = {
    clientId: client.id,
    mode: access.mode,
    defaultPeriodKey: PERFORMANCE_DEFAULT_PERIOD,
    asOf: now.toISOString(),
    totals: null,
    previous: null,
    services: [],
    days: [],
    weeks: [],
    granularities: [],
    team: null,
    incomplete: false,
  } satisfies Partial<PerformanceView>;
  let professionals: PerformanceView["professionals"] = [];
  let selected: PerformanceView["selected"] = null;
  try {
    tz = await getClientTimezone(tenantId, client.id);
    period = resolvePeriod(params, now, tz);
    const allStaff = await listStaff(tenantId, { clientId: client.id, includeInactive: true });
    // Own mode: the bound profile only (an unbound or foreign id finds nothing → 404).
    // Team mode: any professional of the business may be asked for (an inactive one who worked in
    // the period too); the default is the first bookable one.
    const bookable = allStaff.filter((s) => s.active && s.takes_bookings);
    const visible = access.mode === "own" ? allStaff.filter((s) => s.id === access.staffId) : [...bookable, ...allStaff.filter((s) => !bookable.includes(s))];
    if (access.mode === "own" && visible.length === 0) return { ok: false };
    const toRef = (s: { id: string; name: string }) => ({ id: s.id, name: s.name });
    professionals = (access.mode === "own" ? visible : bookable).map(toRef);
    const staffId = performanceStaffId(access, params.pro, visible.map((s) => s.id));
    const earliest = await earliestAppointmentAt(tenantId, client.id);
    const periodMonths = periodMonthOptions(earliest, now, tz);
    if (!staffId || !period.window) {
      return { ok: true, ...base, period, periodMonths, timezone: tz, professionals, selected: null, state: "no_professionals" };
    }
    const chosen = visible.find((s) => s.id === staffId);
    selected = chosen ? toRef(chosen) : null;
    const win = (w: NonNullable<Period["window"]>) => ({ fromIso: w.fromIso, toIso: w.toIso, fromDay: w.fromDay, toDay: w.toDay });
    const reads = await performanceReads({
      tenantId,
      clientId: client.id,
      now,
      tz,
      window: win(period.window),
      compare: period.compare ? win(period.compare) : null,
      staffId,
      team: access.mode === "team",
    });
    const days = performanceDayBuckets(reads.days, period.window.fromDay, period.window.toDay);
    let team: PerformanceView["team"] = null;
    if (reads.team) {
      // Every bookable professional, plus anyone (inactive now) who worked in the period.
      const worked = new Set([...reads.team.outcomes.filter((o) => o.booked || o.collected_services).map((o) => o.staff_id), ...reads.team.occupancy.filter((o) => o.available_min || o.booked_min).map((o) => o.staff_id)]);
      const roster = allStaff.filter((s) => (s.active && s.takes_bookings) || worked.has(s.id) || s.id === staffId).map(toRef);
      team = performanceTeam(roster, reads.team.outcomes, reads.team.occupancy);
      professionals = roster;
    }
    return {
      ok: true,
      ...base,
      period,
      periodMonths,
      timezone: tz,
      professionals,
      selected,
      totals: performanceTotals(reads.current, reads.occupancy),
      previous: reads.previous ? performanceTotals(reads.previous, reads.previousOccupancy) : null,
      services: performanceServiceRows(reads.services).map((s) => ({ ...s, colorKey: serviceColorOf({ color: s.color, category: s.category, name: s.name }) })),
      days,
      weeks: performanceWeekBuckets(days),
      granularities: performanceGranularities(period.window.days),
      team,
      incomplete: reads.incomplete,
      state: "normal",
    };
  } catch {
    // Access already succeeded: say the calculation is unavailable, never show fabricated zeroes.
    return { ok: true, ...base, period, periodMonths: periodMonthOptions(null, now, tz), timezone: tz, professionals, selected, state: "error" };
  }
}
