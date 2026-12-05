import { loadNearestAlternatives, type NearestAlternatives } from "@worker/db/repositories/scheduling/availabilityData.js";
import type { Slot } from "@worker/scheduling/types.js";
import { localClock24, localDay, timeLabel } from "@/lib/localTime";

/**
 * FASE 3 · the nearest valid starts on the site's «Intervalo de horarios», before and after a
 * requested time — the ADDITIVE `alternatives` block of the machine API (availability
 * `exact_time`, a refused booking / reschedule) and of the public booking page's refusal.
 *
 * Each alternative is a start the SAME engine computed over that local day (every rule
 * already passed), for the requested professional when the call names one, else any.
 * `before` / `after` are null when there is none that day. Existing response fields are never
 * changed — this block is only added.
 */
export interface AlternativeStart {
  /** UTC instant — pass back verbatim as start_at to book. */
  start_at: string;
  /** Local day (YYYY-MM-DD) and 24-hour time (HH:MM) — pass back as day + time to book. */
  day: string;
  time: string;
  /** Read-aloud label ("2:30 p. m."). */
  start_label: string;
  /** Who can take it: the requested professional, or every professional free then. */
  staff: Array<{ id: string; name: string | null }>;
}

export interface AlternativesBlock {
  /** The time that was asked for, local to the site (or the ?tz override). */
  requested: { day: string; time: string; start_label: string };
  /** Whether the requested time is a tick of the booking grid. */
  on_grid: boolean;
  /** The site's «Intervalo de horarios», in minutes. */
  step_minutes: number;
  before: AlternativeStart | null;
  after: AlternativeStart | null;
}

export function projectAlternatives(
  near: NearestAlternatives,
  at: Date,
  opts: { staffId: string | null; nameById: Map<string, string | null>; tz: string; locale: string },
): AlternativesBlock {
  const one = (s: Slot | null): AlternativeStart | null => {
    if (!s) return null;
    const ids = opts.staffId ? [opts.staffId] : s.available_staff_ids;
    return {
      start_at: s.start_at.toISOString(),
      day: localDay(s.start_at, opts.tz),
      time: localClock24(s.start_at, opts.tz),
      start_label: timeLabel(s.start_at, opts.tz, opts.locale),
      staff: ids.map((id) => ({ id, name: opts.nameById.get(id) ?? null })),
    };
  };
  return {
    requested: { day: localDay(at, opts.tz), time: localClock24(at, opts.tz), start_label: timeLabel(at, opts.tz, opts.locale) },
    on_grid: near.onGrid,
    step_minutes: near.stepMin,
    before: one(near.before),
    after: one(near.after),
  };
}

/** Load + project in one call. Never throws: an alternatives failure must not turn a clean
 *  409 into a 500 — the block is then simply omitted (null). */
export async function buildAlternatives(params: {
  tenantId: string;
  siteId: string;
  serviceId: string;
  staffId: string | null;
  at: Date;
  now?: Date;
  excludeAppointmentId?: string | null;
  timingOverride?: { durationMin: number; bufferBeforeMin: number; bufferAfterMin: number } | null;
  nameById: Map<string, string | null>;
  tz?: string | null;
  locale: string;
}): Promise<AlternativesBlock | null> {
  try {
    const near = await loadNearestAlternatives({
      tenantId: params.tenantId,
      siteId: params.siteId,
      serviceId: params.serviceId,
      staffId: params.staffId,
      at: params.at,
      now: params.now ?? new Date(),
      excludeAppointmentId: params.excludeAppointmentId ?? null,
      timingOverride: params.timingOverride ?? null,
    });
    if (!near) return null;
    return projectAlternatives(near, params.at, {
      staffId: params.staffId,
      nameById: params.nameById,
      tz: params.tz ?? near.timezone,
      locale: params.locale,
    });
  } catch {
    return null;
  }
}

/** A short spoken suffix for the error message when the time is off the grid. */
export function offGridHint(block: AlternativesBlock | null): string {
  if (!block || block.on_grid) return "";
  const near = [block.before, block.after].filter((x): x is AlternativeStart => x !== null).map((x) => x.time);
  return near.length > 0 ? ` Nearest valid times: ${near.join(" and ")}.` : "";
}
