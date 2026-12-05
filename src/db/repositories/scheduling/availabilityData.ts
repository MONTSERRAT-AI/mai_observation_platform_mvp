import type { PoolClient } from 'pg';
import { query } from '../../client.js';
import { computeAvailability, isOnGrid, nearestSlots } from '../../../scheduling/availability.js';
import { utcToZonedParts, zonedPartsToUtc } from '../../../scheduling/timezone.js';
import { teamStepMin, type AvailabilityRequest, type SchedulingConfig, type Slot, type WeeklyHours } from '../../../scheduling/types.js';
import type { ExplainException, PublicAbsenceReason } from '../../../scheduling/availabilityExplain.js';
import { loadOccurrences } from './series.js';

/**
 * Assembles the pure availability engine's input from the DB and runs it. THE
 * single loader shared by the availability API, the public booking page, and the
 * booking service's revalidation — so every path uses identical rules.
 *
 * PER-STAFF DURATION: each staff's effective service duration is
 *   COALESCE(staff_services.duration_override_min, site_services.duration_override_min,
 *            services.duration_min)
 * so two barbers can offer the same service at different durations — the engine
 * reshapes only that staff's slots. Buffers are service-level (or the site
 * defaults when the service leaves them at 0) and apply to every staff.
 */

export interface EffectiveTiming {
  duration_min: number;
  buffer_before_min: number;
  buffer_after_min: number;
}

export interface LoadAvailabilityParams {
  tenantId: string;
  siteId: string;
  serviceId: string;
  staffId?: string | null;
  from: Date;
  to: Date;
  now: Date;
  /** C-2: exclude one appointment from the busy set — the appointment being
   * rescheduled must not block its own new slot (so "move my 11:45 to 12:15" works). */
  excludeAppointmentId?: string | null;
  /** Use THIS timing instead of the service's current one — a reschedule checks the slot
   *  with the appointment's own snapshot (the interval it will actually occupy), so a later
   *  catalogue change can neither block a valid move nor let an invalid one through. */
  timingOverride?: { durationMin: number; bufferBeforeMin: number; bufferAfterMin: number } | null;
  /** IMMEDIATE WALK-IN only (src/scheduling/immediate.ts): drop the site's minimum notice.
   *  Every other rule stays. Only the agenda's walk-in path sets it — never the bot or the
   *  public page. */
  ignoreMinNotice?: boolean;
  /** Which start grid: 'booking' (DEFAULT) = the site's «Intervalo de horarios», what the bot
   *  and the public page offer and accept; 'team' = the Agenda's lists (teamStepMin — never
   *  coarser than 15 min). Every other rule is identical. */
  grid?: 'booking' | 'team';
  /** Test ONLY this start, at any minute (team booking/reschedule — see AvailabilityRequest
   *  .exactStarts). Overrides `grid`. */
  exactStart?: Date | null;
}

export interface AvailabilityResult {
  site: { id: string; tenant_id: string; client_id: string; timezone: string; slug: string; name: string };
  /** Buffers applied to every staff (service-level / site defaults). */
  buffers: { before_min: number; after_min: number };
  /** The step (minutes) the slots were computed on — the immediate walk-in window is derived
   *  from it. Equals bookingGridMin unless grid='team'. */
  slotIntervalMin: number;
  /** The site's «Intervalo de horarios» (the bot / public booking grid), whatever grid ran. */
  bookingGridMin: number;
  slots: Slot[];
}

interface SiteConfigRow {
  id: string;
  tenant_id: string;
  client_id: string;
  slug: string;
  name: string;
  timezone: string;
  opening_hours: WeeklyHours;
  scheduling_config: SchedulingConfig;
  base_duration_min: number;
  site_duration_override_min: number | null;
  buffer_before_min: number;
  buffer_after_min: number;
}

/** Resolve the site (incl. client) + the service's base timing at that site. */
export async function resolveSiteService(
  tenantId: string,
  siteId: string,
  serviceId: string,
): Promise<SiteConfigRow | null> {
  const r = await query<SiteConfigRow>(
    `SELECT si.id, si.tenant_id, si.client_id, si.slug, si.name, si.timezone,
            si.opening_hours, si.scheduling_config,
            sv.duration_min AS base_duration_min,
            ss.duration_override_min AS site_duration_override_min,
            sv.buffer_before_min, sv.buffer_after_min
       FROM sites si
       JOIN site_services ss
         ON ss.site_id = si.id AND ss.tenant_id = si.tenant_id AND ss.active = true
       JOIN services sv
         ON sv.id = ss.service_id AND sv.tenant_id = si.tenant_id
        AND sv.client_id = si.client_id AND sv.active = true
      WHERE si.tenant_id = $1 AND si.id = $2 AND sv.id = $3 AND si.active = true`,
    [tenantId, siteId, serviceId],
  );
  return r.rows[0] ?? null;
}

function siteBuffers(row: SiteConfigRow): { before_min: number; after_min: number } {
  const cfg = row.scheduling_config;
  return {
    before_min: row.buffer_before_min > 0 ? row.buffer_before_min : cfg.default_buffer_before_min,
    after_min: row.buffer_after_min > 0 ? row.buffer_after_min : cfg.default_buffer_after_min,
  };
}

/** The price to snapshot for a concrete (staff, site, service): staff override →
 * site override → service base. Returns a numeric string or null. */
export async function resolveEffectivePrice(
  tenantId: string,
  siteId: string,
  serviceId: string,
  staffId: string,
): Promise<string | null> {
  // Hardened: the effective price is computed ONLY over a fully consistent, active
  // chain (site → site_service → service, and staff → staff_service, all same-tenant
  // and active). Overrides are COALESCEd on top. An inconsistent/foreign chain
  // yields no row → null (fail closed); valid bookings always have the chain (the
  // slot already passed availability), so the price is correct.
  const r = await query<{ price: string | null }>(
    `SELECT COALESCE(sts.price_override, ss.price_override, sv.price) AS price
       FROM sites si
       JOIN site_services ss
         ON ss.site_id = si.id AND ss.tenant_id = si.tenant_id AND ss.service_id = $3 AND ss.active = true
       JOIN services sv
         ON sv.id = ss.service_id AND sv.tenant_id = si.tenant_id
        AND sv.client_id = si.client_id AND sv.active = true
       JOIN staff st
         ON st.id = $4 AND st.site_id = si.id AND st.tenant_id = si.tenant_id AND st.active = true
       JOIN staff_services sts
         ON sts.staff_id = st.id AND sts.service_id = sv.id AND sts.tenant_id = si.tenant_id AND sts.active = true
      WHERE si.id = $2 AND si.tenant_id = $1 AND si.active = true`,
    [tenantId, siteId, serviceId, staffId],
  );
  return r.rows[0]?.price ?? null;
}

/** The engine's input for a request window, plus the site/buffers the result carries.
 *  `request` is null when no professional qualifies (the result is then no slots). */
export interface PreparedAvailability {
  site: AvailabilityResult['site'];
  buffers: AvailabilityResult['buffers'];
  slotIntervalMin: number;
  bookingGridMin: number;
  request: AvailabilityRequest | null;
}

/** Full availability computation for a request window. */
export async function loadAvailability(params: LoadAvailabilityParams): Promise<AvailabilityResult | null> {
  const prepared = await prepareAvailability(params);
  if (!prepared) return null;
  const slots = prepared.request ? computeAvailability(prepared.request) : [];
  return { site: prepared.site, buffers: prepared.buffers, slotIntervalMin: prepared.slotIntervalMin, bookingGridMin: prepared.bookingGridMin, slots };
}

/**
 * Assemble the engine input (the reads loadAvailability always did, unchanged). Split out
 * so the availability EXPLAINER reads exactly what the engine computed from.
 */
export async function prepareAvailability(params: LoadAvailabilityParams): Promise<PreparedAvailability | null> {
  const site = await resolveSiteService(params.tenantId, params.siteId, params.serviceId);
  if (!site) return null;
  const buffers = siteBuffers(site);

  // Candidate staff (+ their per-staff duration override). Specific staff if
  // requested and qualified, else all active qualified staff at the site.
  const staffParams: unknown[] = [params.tenantId, params.siteId, params.serviceId];
  // takes_bookings: a professional who does not take bookings (front desk, or someone
  // whose online booking is off) is never a candidate — on ANY surface (agenda, public
  // page, bot), because all three book through this engine. It used to be honoured only by
  // the public page's display, so "any professional" could still be assigned to them.
  let staffWhere = 's.tenant_id = $1 AND s.site_id = $2 AND s.active = true AND s.takes_bookings = true';
  if (params.staffId) {
    staffParams.push(params.staffId);
    staffWhere += ` AND s.id = $${staffParams.length}`;
  }
  // staff_services joined with explicit tenant consistency (ss.tenant_id = s.tenant_id)
  // so a cross-tenant staff_services row can never qualify a barber for the service.
  const staffRows = await query<{ id: string; working_hours: WeeklyHours; staff_duration_override_min: number | null; closing_margin_min: number }>(
    `SELECT s.id, s.working_hours, ss.duration_override_min AS staff_duration_override_min,
            CASE WHEN s.closing_margin_enabled THEN s.closing_margin_min ELSE 0 END AS closing_margin_min
       FROM staff s
       JOIN staff_services ss
         ON ss.staff_id = s.id AND ss.tenant_id = s.tenant_id AND ss.service_id = $3 AND ss.active = true
      WHERE ${staffWhere}
      ORDER BY s.id`,
    staffParams,
  );
  const resultSite = {
    id: site.id,
    tenant_id: site.tenant_id,
    client_id: site.client_id,
    timezone: site.timezone,
    slug: site.slug,
    name: site.name,
  };
  const bookingGridMin = site.scheduling_config.slot_interval_min;
  const slotIntervalMin = params.grid === 'team' ? teamStepMin(site.scheduling_config) : bookingGridMin;
  if (staffRows.rows.length === 0) return { site: resultSite, buffers, slotIntervalMin, bookingGridMin, request: null };
  const staffIds = staffRows.rows.map((s) => s.id);

  const busyRows = await query<{ staff_id: string; blocked_from: Date; blocked_until: Date }>(
    `SELECT staff_id, blocked_from, blocked_until
       FROM appointments
      WHERE tenant_id = $1 AND site_id = $2 AND staff_id = ANY($3::uuid[])
        AND status IN ('scheduled','confirmed')
        AND blocked_until > $4 AND blocked_from < $5
        AND ($6::uuid IS NULL OR id <> $6)`,
    [params.tenantId, params.siteId, staffIds, params.from, params.to, params.excludeAppointmentId ?? null],
  );

  const excRows = await query<{ staff_id: string | null; starts_at: Date; ends_at: Date }>(
    `SELECT staff_id, starts_at, ends_at
       FROM schedule_exceptions
      WHERE tenant_id = $1 AND site_id = $2 AND ends_at > $3 AND starts_at < $4
        AND (staff_id IS NULL OR staff_id = ANY($5::uuid[]))`,
    [params.tenantId, params.siteId, params.from, params.to, staffIds],
  );

  // Usual breaks and recurring blocks (schedule_series, migration 1819) are blocked time
  // exactly like a dated block: a site row applies to every professional, a staff row to
  // that one. Same subtraction, so agenda, bot and public page can never diverge.
  const occurrences = await loadOccurrences({
    tenantId: params.tenantId,
    siteId: params.siteId,
    timeZone: site.timezone,
    from: params.from,
    to: params.to,
    staffIds,
  });

  const siteExceptions = [
    ...excRows.rows.filter((e) => e.staff_id === null).map((e) => ({ from: e.starts_at, until: e.ends_at })),
    ...occurrences.filter((o) => o.staff_id === null).map((o) => ({ from: o.from, until: o.until })),
  ];

  const staff = staffRows.rows.map((s) => ({
    id: s.id,
    working_hours: s.working_hours,
    timing: params.timingOverride
      ? {
          duration_min: params.timingOverride.durationMin,
          buffer_before_min: params.timingOverride.bufferBeforeMin,
          buffer_after_min: params.timingOverride.bufferAfterMin,
        }
      : {
          duration_min: s.staff_duration_override_min ?? site.site_duration_override_min ?? site.base_duration_min,
          buffer_before_min: buffers.before_min,
          buffer_after_min: buffers.after_min,
        },
    busy: busyRows.rows.filter((b) => b.staff_id === s.id).map((b) => ({ from: b.blocked_from, until: b.blocked_until })),
    exceptions: [
      ...excRows.rows.filter((e) => e.staff_id === s.id).map((e) => ({ from: e.starts_at, until: e.ends_at })),
      ...occurrences.filter((o) => o.staff_id === s.id).map((o) => ({ from: o.from, until: o.until })),
    ],
    // FASE 3 · PR B: the professional's closing margin (0 = off → exactly the old rule).
    closing_margin_min: s.closing_margin_min,
  }));

  const request: AvailabilityRequest = {
    site: {
      id: site.id,
      timezone: site.timezone,
      opening_hours: site.opening_hours,
      scheduling_config: {
        ...site.scheduling_config,
        slot_interval_min: slotIntervalMin,
        ...(params.ignoreMinNotice ? { min_notice_min: 0 } : {}),
      },
    },
    staff,
    siteExceptions,
    from: params.from,
    to: params.to,
    now: params.now,
    exactStarts: params.exactStart ? [params.exactStart] : null,
  };
  return { site: resultSite, buffers, slotIntervalMin, bookingGridMin, request };
}

/**
 * The blocks behind an explanation, with their PUBLIC reason only (migration 1803) — the
 * internal `reason` text is not selected. Same site/window/staff filter as the engine's
 * read. Separate from prepareAvailability on purpose: booking and plain availability never
 * depend on the new column.
 */
export async function loadExplainExceptions(params: {
  tenantId: string;
  siteId: string;
  from: Date;
  to: Date;
  staffIds: string[];
}): Promise<{
  site: ExplainException[];
  staff: Map<string, ExplainException[]>;
  /** Usual breaks (schedule_series kind=break): time the schedule does not work — read like
   *  the gaps in weekly hours they replace (off shift), never as an absence or a closure. */
  siteBreaks: Array<{ from: Date; until: Date }>;
  staffBreaks: Map<string, Array<{ from: Date; until: Date }>>;
}> {
  const r = await query<{ staff_id: string | null; starts_at: Date; ends_at: Date; public_reason: PublicAbsenceReason | null }>(
    `SELECT staff_id, starts_at, ends_at, public_reason
       FROM schedule_exceptions
      WHERE tenant_id = $1 AND site_id = $2 AND ends_at > $3 AND starts_at < $4
        AND (staff_id IS NULL OR staff_id = ANY($5::uuid[]))`,
    [params.tenantId, params.siteId, params.from, params.to, params.staffIds],
  );
  const tz = await query<{ timezone: string }>(`SELECT timezone FROM sites WHERE tenant_id = $1 AND id = $2`, [
    params.tenantId,
    params.siteId,
  ]);
  const occurrences = tz.rows[0]
    ? await loadOccurrences({
        tenantId: params.tenantId,
        siteId: params.siteId,
        timeZone: tz.rows[0].timezone,
        from: params.from,
        to: params.to,
        staffIds: params.staffIds,
      })
    : [];
  const staff = new Map<string, ExplainException[]>();
  const site: ExplainException[] = [];
  const push = (staffId: string | null, x: ExplainException) => {
    if (staffId === null) site.push(x);
    else staff.set(staffId, [...(staff.get(staffId) ?? []), x]);
  };
  for (const e of r.rows) push(e.staff_id, { from: e.starts_at, until: e.ends_at, public_reason: e.public_reason });
  const siteBreaks: Array<{ from: Date; until: Date }> = [];
  const staffBreaks = new Map<string, Array<{ from: Date; until: Date }>>();
  for (const o of occurrences) {
    if (o.kind === 'block') {
      push(o.staff_id, { from: o.from, until: o.until, public_reason: o.public_reason });
    } else if (o.staff_id === null) {
      siteBreaks.push({ from: o.from, until: o.until });
    } else {
      staffBreaks.set(o.staff_id, [...(staffBreaks.get(o.staff_id) ?? []), { from: o.from, until: o.until }]);
    }
  }
  return { site, staff, siteBreaks, staffBreaks };
}

/** Whether a specific (start, staff) is currently bookable — used by the booking
 * service to REVALIDATE just before insert. Returns the chosen staff's service
 * window (end) so the caller can snapshot the exact duration. */
export async function isSlotAvailable(
  params: {
    tenantId: string;
    siteId: string;
    serviceId: string;
    staffId: string;
    startAt: Date;
    now: Date;
    /** C-2: the appointment being rescheduled — excluded from its own busy check. */
    excludeAppointmentId?: string | null;
    /** The appointment's own snapshot timing (reschedule). */
    timingOverride?: LoadAvailabilityParams["timingOverride"];
    /** true = check this exact minute (a team reschedule); false/absent = the booking grid
     *  (the bot): an off-grid start is never available. */
    exact?: boolean;
  },
  client?: PoolClient,
): Promise<{ available: boolean; serviceEndAt: Date | null; buffers: { before_min: number; after_min: number } | null; offGrid?: true }> {
  void client; // availability reads use the pool; the insert (next step) holds the txn
  const windowStart = new Date(params.startAt.getTime() - 60 * 60 * 1000);
  // 24h upper bound (was 6h): availability.ts filters a candidate when
  // `startAt + serviceDuration > windowEnd`, so a too-narrow window silently makes a
  // long service un-reschedulable (same class of bug as createAppointment's window).
  // Any single-day service fits within 24h; the free interval is the real gate.
  const windowEnd = new Date(params.startAt.getTime() + 24 * 60 * 60 * 1000);
  const avail = await loadAvailability({
    tenantId: params.tenantId,
    siteId: params.siteId,
    serviceId: params.serviceId,
    staffId: params.staffId,
    from: windowStart,
    to: windowEnd,
    now: params.now,
    excludeAppointmentId: params.excludeAppointmentId ?? null,
    timingOverride: params.timingOverride ?? null,
    exactStart: params.exact ? params.startAt : null,
  });
  if (!avail) return { available: false, serviceEndAt: null, buffers: null };
  const slot = avail.slots.find((s) => s.start_at.getTime() === params.startAt.getTime());
  const candidate = slot?.candidates.find((c) => c.staff_id === params.staffId);
  const offGrid = !candidate && !params.exact && !isOnGrid(params.startAt, avail.site.timezone, avail.bookingGridMin);
  return {
    available: Boolean(candidate),
    serviceEndAt: candidate?.service_end_at ?? null,
    buffers: avail.buffers,
    ...(offGrid ? { offGrid: true as const } : {}),
  };
}

/** The nearest bookable alternatives to a requested start, on the BOOKING grid. */
export interface NearestAlternatives {
  /** Whether the requested start is a tick of the booking grid. */
  onGrid: boolean;
  /** The site's «Intervalo de horarios» (minutes). */
  stepMin: number;
  timezone: string;
  /** Latest valid start strictly before the requested one, that local day (null = none). */
  before: Slot | null;
  /** Earliest valid start strictly after it, that local day (null = none). */
  after: Slot | null;
}

/**
 * The nearest valid starts on the booking grid around `at`, before and after, on at's local
 * day — for `staffId` when given, else any professional. Computed by the SAME engine over the
 * whole local day, so each alternative passed every rule (hours, breaks, time off,
 * appointments, buffers, notice, horizon, duration, closing margin). For a reschedule, pass the
 * appointment (excluded from busy) and its snapshot timing, exactly as the move is checked.
 * Returns null when the site/service does not resolve.
 */
export async function loadNearestAlternatives(params: {
  tenantId: string;
  siteId: string;
  serviceId: string;
  staffId?: string | null;
  at: Date;
  now: Date;
  excludeAppointmentId?: string | null;
  timingOverride?: LoadAvailabilityParams['timingOverride'];
}): Promise<NearestAlternatives | null> {
  const tzRow = await query<{ timezone: string }>(`SELECT timezone FROM sites WHERE tenant_id = $1 AND id = $2`, [
    params.tenantId,
    params.siteId,
  ]);
  const tz = tzRow.rows[0]?.timezone;
  if (!tz) return null;
  const p = utcToZonedParts(params.at, tz);
  const dayStart = zonedPartsToUtc(p.year, p.month, p.day, 0, 0, tz);
  const dayEnd = zonedPartsToUtc(p.year, p.month, p.day + 1, 0, 0, tz);
  const avail = await loadAvailability({
    tenantId: params.tenantId,
    siteId: params.siteId,
    serviceId: params.serviceId,
    staffId: params.staffId ?? null,
    from: dayStart,
    // A service that starts late may end after midnight; the engine needs the whole service
    // inside [from, to], so read a few hours past the day (starts stay on that day).
    to: new Date(dayEnd.getTime() + 6 * 60 * 60 * 1000),
    now: params.now,
    excludeAppointmentId: params.excludeAppointmentId ?? null,
    timingOverride: params.timingOverride ?? null,
  });
  if (!avail) return null;
  const near = nearestSlots(avail.slots, params.at, tz);
  return {
    onGrid: isOnGrid(params.at, tz, avail.bookingGridMin),
    stepMin: avail.bookingGridMin,
    timezone: tz,
    before: near.before,
    after: near.after,
  };
}
