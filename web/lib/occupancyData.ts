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
import { occupancyBusyDays, occupancyBusyHours, occupancyDailyFromHeatmap, occupancyHoursForDay, type OccupancyResultsData, occupancyHistoryBuckets } from './occupancyResults';
import {resolveOccupancyNavigation,occupancyMonthWeekBuckets,occupancyYearMonthStarts,occupancyHasMissingDays} from './occupancyNavigation';
import { resolveMetricsPeriod } from "@worker/metrics/period.js";
import { occupancyPct } from "./occupancyView";

/**
 * JP-8 §3/§4 — the server loader for the Ocupación screen. ALL permission enforcement lives here
 * (the page and the panel only render what this returns):
 *   - gate: `agenda.view` under the scheduling module (agency / owner / setter / staff). A failure is
 *     indistinguishable 404 at the page.
 *   - a STAFF login sees ONLY its own site + its own row (payload contains no other professional).
 *   - MONEY (collected + sales per available hour) is attached ONLY when `analytics.view` holds
 *     (owner/agency) — a Setter/staff payload carries none.
 */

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
  vista?: string; // meses | semanas | semana | dia
  month?: string; // calendar context, YYYY-MM, preserved while drilling down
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

  if (sites.length === 0) {
    const today = "1970-01-01";
    const {period}=resolveOccupancyNavigation(params,today),granularity=period.granularity;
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
  const navigation=resolveOccupancyNavigation(params,today),{period}=navigation;
  const {anchor,granularity}=period;

  // Bookable professionals of the site; a staff login is narrowed to its own row.
  const allStaff = await listStaff(tenantId, { clientId: client.id, siteId: selectedSite.id, bookableOnly: true });
  const staff = staffLogin ? allStaff.filter((s) => s.id === scope.schedulingStaffId) : allStaff;
  const staffList = staff.map((s) => ({ id: s.id, name: s.name }));

  const trendStarts = granularity==='year'?occupancyYearMonthStarts(anchor):trendBucketStarts(granularity, anchor, TREND_PERIODS);
  const freeTo = addDaysStr(today, FREE_WINDOW_DAYS - 1);
  const monthAnchor=(navigation.contextMonth??anchor.slice(0,7))+'-01';
  const monthScope=periodRange('month',monthAnchor),yearScope=periodRange('year',anchor);
  const monthStarts=occupancyYearMonthStarts(anchor);
  // The month level's comparison comes from THE period resolver (src/metrics/period.ts), so «Nov 2026
  // vs Oct 2026» and the previous month's window are the ones every other results screen uses.
  const monthPeriod = navigation.level==='weeks' ? resolveMetricsPeriod({ period: monthAnchor.slice(0,7) }, new Date(), tz) : null;
  const prevMonth = monthPeriod?.compare ?? null;
  // Keep historical buckets separate from the chosen period and next-seven-day
  // window. A missing historical calculation must not become a fabricated zero.
  const reads = await Promise.allSettled([
    occupancyTotalsByStaff(tenantId, client.id, period.from, period.to, selectedSite.id),
    freeMinutesByStaff(tenantId, client.id, today, freeTo, selectedSite.id),
    occupancySeriesByStaff(tenantId, client.id, trendStarts[0] ?? period.from, period.to, granularity==='year'?'month':granularity, selectedSite.id),
    occupancySeriesByStaff(tenantId, client.id, yearScope.from, yearScope.to, 'day', selectedSite.id),
    occupancyCalculatedAt(tenantId, client.id, selectedSite.id, staffList.map(s=>s.id), period.from, period.to),
    prevMonth ? occupancyTotalsByStaff(tenantId, client.id, prevMonth.fromDay, prevMonth.toDay, selectedSite.id) : Promise.resolve(null),
  ]);
  const totals = reads[0].status === 'fulfilled' ? reads[0].value as RawTotals[] : [];
  const free = reads[1].status === 'fulfilled' ? reads[1].value as Array<{staff_id:string;free_min:number}> : [];
  const buckets = reads[2].status === 'fulfilled' ? reads[2].value as RawBucket[] : [];
  const historical = reads[3].status === 'fulfilled' ? reads[3].value as RawBucket[] : [];
  const calculatedAt = reads[4].status === 'fulfilled' ? reads[4].value as string | null : null;
  const prevTotals = reads[5].status === 'fulfilled' ? reads[5].value as RawTotals[] | null : null;

  const allowedIds = new Set(staffList.map((s) => s.id));
  const totalsMap = new Map<string, RawTotals>(totals.filter((t) => allowedIds.has(t.staff_id)).map((t) => [t.staff_id, t]));
  const freeMap = new Map<string, number>(free.filter((f) => allowedIds.has(f.staff_id)).map((f) => [f.staff_id, f.free_min]));
  const bucketsMap = new Map<string, RawBucket[]>();
  for (const b of buckets) {
    if (!allowedIds.has(b.staff_id)) continue;
    bucketsMap.set(b.staff_id, [...(bucketsMap.get(b.staff_id) ?? []), b]);
  }

  let compare: OccupancyResultsData['compare'];
  if (monthPeriod && prevMonth) {
    // The same scope as the visible total: the whole site, or a staff login's own row.
    const prev = (prevTotals ?? []).filter((t) => allowedIds.has(t.staff_id));
    const avail = prev.reduce((n, t) => n + t.available_min, 0), booked = prev.reduce((n, t) => n + t.booked_min, 0);
    compare = { line: monthPeriod.compareLine, label: prevMonth.label, percent: prev.length ? occupancyPct(booked, avail) : null };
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
  const weeks = occupancyMonthWeekBuckets(scopedHistory, monthAnchor);
  const months = occupancyHistoryBuckets(scopedHistory, monthStarts, 'month');
  const notes: string[] = [];
  if(missingStaffIds.length) notes.push('Falta el cálculo guardado de '+missingStaffIds.length+' profesional(es) en el periodo; sus cifras aparecen sin dato.');
  if((navigation.level==='weeks'&&weeks.some(w=>w.missing))||(navigation.level==='months'&&months.some(m=>m.missing))) notes.push('Hay periodos sin cálculo guardado. Sus cifras aparecen sin dato; no significan 0 %.');
  if((navigation.level==='weeks'||navigation.level==='months')&&occupancyHasMissingDays(historical,staffList.map(s=>s.id),period.from,period.to)) notes.push('El resumen y el histórico usan sólo los días con cálculo guardado; no cubren todo el periodo. El mapa consulta los horarios y citas del periodo seleccionado.');
  if(nextMissingStaffIds.length) notes.push('El cálculo de los próximos siete días está incompleto; el tiempo mostrado incluye solo los cálculos disponibles.');
  // Changing only the map's focus must not empty an otherwise populated site.
  const noCapacity = !failed && (staffList.length===0 || (rows.every(r=>r.availableMin===0) && !!heatmap && heatmap.grid.every(row=>row.every(c=>c.availableMin===0))));
  const results: OccupancyResultsData = {
    level:navigation.level,contextMonth:navigation.contextMonth,
    state: failed ? 'error' : noCapacity ? 'empty' : notes.length ? 'partial' : 'normal', timezone: tz, calculatedAt,
    daily: occupancyDailyFromHeatmap(heatmap, period.from,period.to), weeks, months,
    ...(navigation.level==='day'?{hourly:occupancyHoursForDay(heatmap,period.from)}:{}),
    weekBusyDays: occupancyBusyDays(scopedHistory,monthScope.from,monthScope.to), monthBusyDays: occupancyBusyDays(scopedHistory,yearScope.from,yearScope.to),
    busyHours: occupancyBusyHours(heatmap), missingStaffIds, nextMissingStaffIds, notes, nextFrom: today, nextTo: freeTo,
    ...(compare ? { compare } : {}),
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
