import { can, isSchedulingStaff, canAccessSchedulingSite } from "./access";
import { resolveClientModuleContext } from "./clientModuleAccess";
import { listSites } from "@worker/db/repositories/scheduling/sites.js";
import { listStaff } from "@worker/db/repositories/scheduling/staff.js";
import {
  freeMinutesByStaff,
  occupancySeriesByStaff,
  occupancyTotalsByStaff,
  occupancyCalculatedAt,
} from "@worker/db/repositories/scheduling/occupancyReads.js";
import { buildOccupancyHeatmap, type OccupancyHeatmap } from "@worker/occupancy/heatmap.js";
import { localDayKey } from "@worker/occupancy/compute.js";
import {
  assembleRows,
  periodRange,
  siteTotalRow,
  trendBucketStarts,
  type OccupancyGranularity,
  type OccupancyRow,
  type Period,
  type RawBucket,
  type RawTotals,
} from "./occupancyView";
import { occupancyBusyDays, occupancyBusyHours, occupancyDailyFromHeatmap, type OccupancyResultsData, occupancyHistoryBuckets } from './occupancyResults';

/**
 * JP-8 §3/§4 — the server loader for the Ocupación screen. ALL permission enforcement lives here
 * (the page and the panel only render what this returns):
 *   - gate: `agenda.view` under the scheduling module (agency / owner / setter / staff). A failure is
 *     indistinguishable 404 at the page.
 *   - a STAFF login sees ONLY its own site + its own row (payload contains no other professional).
 *   - MONEY (collected + sales per available hour) is attached ONLY when `analytics.view` holds
 *     (owner/agency) — a Setter/staff payload carries none.
 */

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const GRAN: Record<string, OccupancyGranularity> = { dia: "day", semana: "week", mes: "month" };
const TREND_PERIODS = 6;
const FREE_WINDOW_DAYS = 7;

export interface OccupancyView {
  granularity: OccupancyGranularity;
  period: Period;
  today: string;
  canMoney: boolean;
  isStaff: boolean;
  sites: Array<{ id: string; name: string }>;
  selectedSiteId: string | null;
  rows: OccupancyRow[];
  siteTotal: OccupancyRow | null;
  trendStarts: string[];
  heatmap: OccupancyHeatmap | null;
  /** The professional the heatmap is focused on, or null for the whole site. */
  heatmapStaffId: string | null;
  results?: OccupancyResultsData;
}

export type OccupancyResult =
  | { ok: true; clientId: string; clientName: string; canSites: boolean; view: OccupancyView }
  | { ok: false };

export interface OccupancyParams {
  g?: string; // dia | semana | mes
  d?: string; // anchor day YYYY-MM-DD (site-local)
  site?: string;
  staff?: string; // heatmap focus
  /** Server-only QA may reduce a capability, never grant it. */
  hideMoney?: boolean;
}

export async function loadOccupancyView(clientId: string, params: OccupancyParams): Promise<OccupancyResult> {
  const res = await resolveClientModuleContext(clientId, "scheduling", "agenda.view");
  if (!res.ok) return { ok: false };
  const { scope, client } = res.context;
  const tenantId = scope.tenantId;

  const canMoney = can(scope, "analytics.view", client.id) && !params.hideMoney;
  const staffLogin = isSchedulingStaff(scope);

  // Sites this login may see (a professional is pinned to their own site).
  const allSites = await listSites(tenantId, { clientId: client.id });
  const sites = allSites.filter((s) => canAccessSchedulingSite(scope, s.id));
  const granularity = GRAN[params.g ?? ""] ?? "week";

  if (sites.length === 0) {
    const today = "1970-01-01";
    return {
      ok: true,
      clientId: client.id,
      clientName: client.name,
      canSites: can(scope, "settings.sites", client.id),
      view: {
        granularity,
        period: periodRange(granularity, today),
        today,
        canMoney,
        isStaff: staffLogin,
        sites: [],
        selectedSiteId: null,
        rows: [],
        siteTotal: null,
        trendStarts: [],
        heatmap: null,
        heatmapStaffId: null,
      },
    };
  }

  // A staff login is forced to its own site; everyone else may pick (defaulting to the first).
  const selectedSite =
    (staffLogin && scope.schedulingSiteId ? sites.find((s) => s.id === scope.schedulingSiteId) : null) ??
    (params.site ? sites.find((s) => s.id === params.site) : null) ??
    sites[0];
  const tz = selectedSite.timezone;
  const today = localDayKey(new Date(), tz);
  const anchor = params.d && DAY_RE.test(params.d) ? params.d : today;
  const period = periodRange(granularity, anchor);

  // Bookable professionals of the site; a staff login is narrowed to its own row.
  const allStaff = await listStaff(tenantId, { clientId: client.id, siteId: selectedSite.id, bookableOnly: true });
  const staff = staffLogin ? allStaff.filter((s) => s.id === scope.schedulingStaffId) : allStaff;
  const staffList = staff.map((s) => ({ id: s.id, name: s.name }));

  const trendStarts = trendBucketStarts(granularity, anchor, TREND_PERIODS);
  const freeTo = addDaysStr(today, FREE_WINDOW_DAYS - 1);
  const weekStarts = trendBucketStarts('week', anchor, 7);
  const monthStarts = trendBucketStarts('month', anchor, 6);
  // Keep historical buckets separate from the chosen period and next-seven-day
  // window. A missing historical calculation must not become a fabricated zero.
  const reads = await Promise.allSettled([
    occupancyTotalsByStaff(tenantId, client.id, period.from, period.to, selectedSite.id),
    freeMinutesByStaff(tenantId, client.id, today, freeTo, selectedSite.id),
    occupancySeriesByStaff(tenantId, client.id, trendStarts[0] ?? period.from, period.to, granularity, selectedSite.id),
    occupancySeriesByStaff(tenantId, client.id, monthStarts[0], period.to, 'day', selectedSite.id),
    occupancyCalculatedAt(tenantId, client.id, selectedSite.id, staffList.map(s=>s.id), period.from, period.to),
  ]);
  const totals = reads[0].status === 'fulfilled' ? reads[0].value as RawTotals[] : [];
  const free = reads[1].status === 'fulfilled' ? reads[1].value as Array<{staff_id:string;free_min:number}> : [];
  const buckets = reads[2].status === 'fulfilled' ? reads[2].value as RawBucket[] : [];
  const historical = reads[3].status === 'fulfilled' ? reads[3].value as RawBucket[] : [];
  const calculatedAt = reads[4].status === 'fulfilled' ? reads[4].value as string | null : null;

  const allowedIds = new Set(staffList.map((s) => s.id));
  const totalsMap = new Map<string, RawTotals>(totals.filter((t) => allowedIds.has(t.staff_id)).map((t) => [t.staff_id, t]));
  const freeMap = new Map<string, number>(free.filter((f) => allowedIds.has(f.staff_id)).map((f) => [f.staff_id, f.free_min]));
  const bucketsMap = new Map<string, RawBucket[]>();
  for (const b of buckets) {
    if (!allowedIds.has(b.staff_id)) continue;
    bucketsMap.set(b.staff_id, [...(bucketsMap.get(b.staff_id) ?? []), b]);
  }

  const rows = assembleRows(staffList, totalsMap, freeMap, bucketsMap, trendStarts, canMoney);
  const siteTotal = staffLogin ? null : siteTotalRow(rows, canMoney);

  // Heatmap: the whole site, or a chosen professional (a staff login = always only itself).
  const heatmapStaffId = staffLogin
    ? (scope.schedulingStaffId ?? null)
    : params.staff && allowedIds.has(params.staff)
      ? params.staff
      : null;
  const heatmapStaffIds = heatmapStaffId ? [heatmapStaffId] : staffList.map((s) => s.id);
  let heatmap: OccupancyHeatmap | null = null;
  let heatmapFailed = false;
  try {
    heatmap = heatmapStaffIds.length
      ? await buildOccupancyHeatmap({ tenantId, clientId: client.id, siteId: selectedSite.id, staffIds: heatmapStaffIds, fromDay: period.from, toDay: period.to })
      : null;
  } catch { heatmapFailed = true; }
  const scopedHistory = historical.filter(b=>allowedIds.has(b.staff_id) && (!heatmapStaffId || b.staff_id===heatmapStaffId));
  const missingStaffIds = staffList.filter(s=>!totalsMap.has(s.id)).map(s=>s.id);
  const nextMissingStaffIds = staffList.filter(s=>!freeMap.has(s.id)).map(s=>s.id);
  const failed = reads.some(r=>r.status==='rejected') || heatmapFailed;
  const weeks = occupancyHistoryBuckets(scopedHistory, weekStarts, 'week');
  const months = occupancyHistoryBuckets(scopedHistory, monthStarts, 'month');
  const notes: string[] = [];
  if(missingStaffIds.length) notes.push('Falta el cálculo guardado de '+missingStaffIds.length+' profesional(es) en el periodo; sus cifras aparecen sin dato.');
  if(weeks.some(w=>w.missing)||months.some(m=>m.missing)) notes.push('El histórico no tiene cálculos guardados para todos los periodos. Sin dato no significa 0 %.');
  if(nextMissingStaffIds.length) notes.push('El cálculo de los próximos siete días está incompleto; el tiempo mostrado incluye solo los cálculos disponibles.');
  // Changing only the map's focus must not empty an otherwise populated site.
  const noCapacity = !failed && (staffList.length===0 || (rows.every(r=>r.availableMin===0) && !!heatmap && heatmap.grid.every(row=>row.every(c=>c.availableMin===0))));
  const results: OccupancyResultsData = {
    state: failed ? 'error' : noCapacity ? 'empty' : notes.length ? 'partial' : 'normal', timezone: tz, calculatedAt,
    daily: occupancyDailyFromHeatmap(heatmap, period.from), weeks, months,
    weekBusyDays: occupancyBusyDays(scopedHistory,weekStarts[0],period.to), monthBusyDays: occupancyBusyDays(scopedHistory,monthStarts[0],period.to),
    busyHours: occupancyBusyHours(heatmap), missingStaffIds, nextMissingStaffIds, notes, nextFrom: today, nextTo: freeTo,
  };

  return {
    ok: true,
    clientId: client.id,
    clientName: client.name,
    canSites: can(scope, "settings.sites", client.id),
    view: {
      granularity,
      period,
      today,
      canMoney,
      isStaff: staffLogin,
      sites: sites.map((s) => ({ id: s.id, name: s.name })),
      selectedSiteId: selectedSite.id,
      rows,
      siteTotal,
      trendStarts,
      heatmap,
      heatmapStaffId,
      results,
    },
  };
}

function addDaysStr(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const u = new Date(Date.UTC(y, m - 1, d + n, 12));
  return `${u.getUTCFullYear()}-${String(u.getUTCMonth() + 1).padStart(2, "0")}-${String(u.getUTCDate()).padStart(2, "0")}`;
}
