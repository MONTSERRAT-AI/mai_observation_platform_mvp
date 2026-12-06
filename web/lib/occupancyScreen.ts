import { can, isSchedulingStaff, canAccessSchedulingSite, type AccessScope } from "./access";
import { resolveClientModuleContext } from "./clientModuleAccess";
import { periodMonthOptions, resolvePeriod, type Period, type PeriodOption } from "./pipelinePeriod";
import { staffView } from "./ficha/build";
import type { StaffView } from "./ficha/model";
import { listSites } from "@worker/db/repositories/scheduling/sites.js";
import { listStaff, type StaffRow } from "@worker/db/repositories/scheduling/staff.js";
import { earliestAppointmentAt } from "@worker/db/repositories/salesByService.js";
import { occupancyDays, sumOccupancyByStaff, type OccupancyDays } from "@worker/db/repositories/scheduling/occupancyReads.js";
import { buildOccupancyHeatmap, type OccupancyHeatmap } from "@worker/occupancy/heatmap.js";
import { freeMinutesAhead, occupancyDayTimeline, type StaffDayTimeline } from "@worker/occupancy/timeline.js";
import { isValidDay } from "@worker/metrics/period.js";
import { teamCards, type DayMinutes, type StaffTotals, type TeamCard } from "./occupancyModel";

/**
 * fase-5 B — the server loader of the Ocupación screen (docs/ux/occupancy.md). ALL enforcement is
 * here; the panel only draws what this returns:
 *   - gate: `agenda.view` under the scheduling module (Dueño, agencia, recepción, profesional). Any
 *     failure is an indistinguishable 404 at the page; the day action returns null.
 *   - a PROFESSIONAL login is pinned to its site and sees ONLY itself: no site card, no other
 *     professional, whatever the URL says (their rows are never even sent).
 *   - money (Cobrado en servicios por quien cobró, Cobrado por hora de horario) only with
 *     `analytics.view`, and only in «Avanzada».
 * Every figure is a sum of `occupancyDays` (docs/data/metrics.md §2.7), the read «Mi rendimiento»
 * uses too.
 */

export type OccupancyTab = "general" | "avanzada";

export interface OccupancyScreenParams {
  period?: string;
  from?: string;
  to?: string;
  site?: string;
  pro?: string;
  tab?: string;
}

export interface OccupancyAdvanced {
  /** Per professional in scope: schedule from now to the end of the 7th day with no appointment. */
  free: Array<{ staffId: string; freeMin: number }>;
  freeFrom: string;
  freeTo: string;
  heatmap: OccupancyHeatmap | null;
}

export interface OccupancyScreenView {
  clientId: string;
  state: "normal" | "no_sites" | "error";
  canSites: boolean;
  isStaff: boolean;
  canMoney: boolean;
  timezone: string;
  today: string;
  /** «Actualizado …»: the oldest stored calculation used, else now (everything computed live). */
  updatedAt: string;
  period: Period;
  periodMonths: PeriodOption[];
  tab: OccupancyTab;
  sites: Array<{ id: string; name: string }>;
  siteId: string | null;
  /** Everyone the screen may name (a professional login: only itself). */
  professionals: Array<StaffView & { id: string }>;
  /** The professional filter (always the login's own for a professional). */
  pro: string | null;
  /** Site card first (not for a professional login), then everyone, fullest first. */
  cards: TeamCard[];
  totals: StaffTotals[];
  days: DayMinutes[];
  unavailable: Array<{ staffId: string; day: string }>;
  advanced: OccupancyAdvanced | null;
}

export type OccupancyScreenResult = { ok: true; view: OccupancyScreenView } | { ok: false };

export const OCCUPANCY_DEFAULT_PERIOD = "this_month";

interface Scope {
  scope: AccessScope;
  tenantId: string;
  clientId: string;
  isStaff: boolean;
  canMoney: boolean;
  canSites: boolean;
  sites: Array<{ id: string; name: string; timezone: string }>;
  site: { id: string; name: string; timezone: string } | null;
  /** The professionals this login may see, by id (every staff row of the business, or only itself). */
  allowed: Map<string, StaffRow>;
}

/** The gate + who/where this login may see. Shared by the page loader and the day action. */
async function occupancyScope(clientId: string, siteParam: string | undefined): Promise<Scope | null> {
  const res = await resolveClientModuleContext(clientId, "scheduling", "agenda.view");
  if (!res.ok) return null;
  const { scope, client } = res.context;
  const tenantId = scope.tenantId;
  const isStaff = isSchedulingStaff(scope);
  const sites = (await listSites(tenantId, { clientId: client.id })).filter((s) => canAccessSchedulingSite(scope, s.id));
  const site =
    (isStaff && scope.schedulingSiteId ? sites.find((s) => s.id === scope.schedulingSiteId) : null) ??
    (siteParam ? sites.find((s) => s.id === siteParam) : null) ??
    sites[0] ??
    null;
  const staff = site ? await listStaff(tenantId, { clientId: client.id, includeInactive: true }) : [];
  const visible = isStaff ? staff.filter((s) => s.id === scope.schedulingStaffId) : staff;
  return {
    scope,
    tenantId,
    clientId: client.id,
    isStaff,
    canMoney: can(scope, "analytics.view", client.id),
    canSites: can(scope, "settings.sites", client.id),
    sites: sites.map((s) => ({ id: s.id, name: s.name, timezone: s.timezone })),
    site: site ? { id: site.id, name: site.name, timezone: site.timezone } : null,
    allowed: new Map(visible.map((s) => [s.id, s])),
  };
}

const onlyAllowed = (d: OccupancyDays, allowed: Map<string, StaffRow>): OccupancyDays => ({
  rows: d.rows.filter((r) => allowed.has(r.staff_id)),
  unavailable: d.unavailable.filter((u) => allowed.has(u.staff_id)),
  storedAt: d.storedAt,
});

export async function loadOccupancyScreen(clientId: string, params: OccupancyScreenParams, now = new Date()): Promise<OccupancyScreenResult> {
  const s = await occupancyScope(clientId, params.site);
  if (!s) return { ok: false };
  const tab: OccupancyTab = params.tab === "avanzada" ? "avanzada" : "general";
  const tz = s.site?.timezone ?? "America/Bogota";
  const period = resolvePeriod(params, now, tz);
  const today = period.window ? new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now) : "";
  const base: OccupancyScreenView = {
    clientId: s.clientId,
    state: "normal",
    canSites: s.canSites,
    isStaff: s.isStaff,
    canMoney: s.canMoney,
    timezone: tz,
    today,
    updatedAt: now.toISOString(),
    period,
    periodMonths: periodMonthOptions(null, now, tz),
    tab,
    sites: s.sites.map(({ id, name }) => ({ id, name })),
    siteId: s.site?.id ?? null,
    professionals: [],
    pro: null,
    cards: [],
    totals: [],
    days: [],
    unavailable: [],
    advanced: null,
  };
  if (!s.site) return { ok: true, view: { ...base, state: "no_sites" } };
  const site = s.site;

  try {
    const w = period.window!;
    const [earliest, curAll, prevAll] = await Promise.all([
      earliestAppointmentAt(s.tenantId, s.clientId),
      occupancyDays(s.tenantId, s.clientId, w.fromDay, w.toDay, { siteId: site.id }),
      period.compare ? occupancyDays(s.tenantId, s.clientId, period.compare.fromDay, period.compare.toDay, { siteId: site.id }) : Promise.resolve(null),
    ]);
    const cur = onlyAllowed(curAll, s.allowed);
    const prev = prevAll ? onlyAllowed(prevAll, s.allowed) : null;

    // Who appears: every professional of this site who takes bookings, plus anyone (gone now, or
    // moved) with minutes here in the period. A professional login: only itself.
    const worked = new Set(cur.rows.filter((r) => r.available_min || r.booked_min).map((r) => r.staff_id));
    const roster = [...s.allowed.values()].filter((st) => (st.site_id === site.id && st.active && st.takes_bookings) || worked.has(st.id));
    const professionals = roster.map((st) => ({ ...staffView(st.name, st.public_photo_url, st.id)!, id: st.id }));
    const rosterIds = new Set(roster.map((st) => st.id));
    const pro = s.isStaff ? (roster[0]?.id ?? null) : params.pro && rosterIds.has(params.pro) ? params.pro : null;

    const sum = sumOccupancyByStaff(cur.rows.filter((r) => rosterIds.has(r.staff_id)));
    const totals: StaffTotals[] = sum.map((t) => ({
      staffId: t.staff_id,
      availableMin: t.available_min,
      bookedMin: t.booked_min,
      attendedMin: t.attended_min,
      noShowMin: t.no_show_min,
      outsideMin: t.outside_hours_min,
      ...(s.canMoney ? { collected: Number(t.collected_amount) } : {}),
    }));
    const prevTotals = prev ? sumOccupancyByStaff(prev.rows).map((t) => ({ staffId: t.staff_id, availableMin: t.available_min, bookedMin: t.booked_min })) : null;
    const cards = teamCards(roster, totals, prevTotals, !s.isStaff);

    let advanced: OccupancyAdvanced | null = null;
    if (tab === "avanzada") {
      const inScope = pro ? [pro] : roster.map((st) => st.id);
      const bookable = inScope.filter((id) => {
        const st = s.allowed.get(id);
        return !!st && st.active && st.takes_bookings && st.site_id === site.id;
      });
      // The heatmap covers exactly the (professional, day) pairs the totals count.
      const daysByStaff = new Map<string, Set<string>>();
      for (const r of cur.rows) if (inScope.includes(r.staff_id) && r.site_id === site.id) daysByStaff.set(r.staff_id, (daysByStaff.get(r.staff_id) ?? new Set()).add(r.day));
      const [free, heatmap] = await Promise.all([
        freeMinutesAhead({ tenantId: s.tenantId, clientId: s.clientId, siteId: site.id, staffIds: bookable, now, tz }),
        buildOccupancyHeatmap({ tenantId: s.tenantId, clientId: s.clientId, siteId: site.id, staffIds: [...daysByStaff.keys()], fromDay: w.fromDay, toDay: w.toDay, daysByStaff }).catch(() => null),
      ]);
      const [y, m, d] = today.split("-").map(Number);
      const last = new Date(Date.UTC(y, m - 1, d + 6, 12)).toISOString().slice(0, 10);
      advanced = { free: bookable.map((id) => ({ staffId: id, freeMin: free.get(id) ?? 0 })), freeFrom: today, freeTo: last, heatmap };
    }

    return {
      ok: true,
      view: {
        ...base,
        updatedAt: cur.storedAt ?? now.toISOString(),
        periodMonths: periodMonthOptions(earliest, now, tz),
        professionals,
        pro,
        cards,
        totals,
        days: cur.rows.filter((r) => rosterIds.has(r.staff_id)).map((r) => ({ staffId: r.staff_id, day: r.day, availableMin: r.available_min, bookedMin: r.booked_min })),
        unavailable: cur.unavailable.map((u) => ({ staffId: u.staff_id, day: u.day })),
        advanced,
      },
    };
  } catch {
    // Access already succeeded: say the calculation is unavailable, never show fabricated zeroes.
    return { ok: true, view: { ...base, state: "error" } };
  }
}

export interface OccupancyDayDetail {
  day: string;
  /** Per professional in scope: that day's minutes (the same rows as the calendar) + the timeline. */
  staff: Array<{ staffId: string; availableMin: number; bookedMin: number; timeline: StaffDayTimeline | null }>;
}

/** The day detail: the same gate and scope as the screen; null when the login may not see it. */
export async function loadOccupancyDay(clientId: string, p: { day: string; site?: string; pro?: string }): Promise<OccupancyDayDetail | null> {
  if (!isValidDay(p.day)) return null;
  const s = await occupancyScope(clientId, p.site);
  if (!s?.site) return null;
  const rows = onlyAllowed(await occupancyDays(s.tenantId, s.clientId, p.day, p.day, { siteId: s.site.id }), s.allowed).rows;
  const pro = s.isStaff ? s.scope.schedulingStaffId : p.pro && s.allowed.has(p.pro) ? p.pro : null;
  const inScope = rows.filter((r) => !pro || r.staff_id === pro);
  const ids = inScope.map((r) => r.staff_id).filter((id) => s.allowed.get(id)?.site_id === s.site!.id);
  const timelines = await occupancyDayTimeline({ tenantId: s.tenantId, clientId: s.clientId, siteId: s.site.id, staffIds: ids, day: p.day });
  return {
    day: p.day,
    staff: inScope.map((r) => ({ staffId: r.staff_id, availableMin: r.available_min, bookedMin: r.booked_min, timeline: timelines.find((t) => t.staffId === r.staff_id) ?? null })),
  };
}
