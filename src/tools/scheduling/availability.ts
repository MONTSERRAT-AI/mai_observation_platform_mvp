import { toolOk, type ToolOutcome, type ToolScope } from "../outcome.js";
import { parseIsoDate, resolveLabels, resolveOwnedSite, schedulingFailure } from "./common.js";
import { resolveServiceParam, resolveStaffParam } from "./params.js";
import { computeFreeBlocks, computeHasAvailability } from "../lib/availabilityView.js";
import { computeStartWindows } from "../lib/startWindows.js";
import { localClock24, localDay, localTimeFields, timeLabel } from "../lib/localTime.js";
import { prepareAvailability } from "../../db/repositories/scheduling/availabilityData.js";
import { computeAvailability, isOnGrid, nearestSlots } from "../../scheduling/availability.js";
import { projectAlternatives, type AlternativeStart } from "../lib/bookingAlternatives.js";
import { buildExplanation, type ExplanationJson } from "../lib/availabilityExplainBuild.js";
import { EXPLANATION_VERSION } from "../lib/availabilityExplanation.js";
import { listStaff, listStaffForService } from "../../db/repositories/scheduling/staff.js";
import { getServiceById } from "../../db/repositories/scheduling/services.js";
import { localDaysInWindow, utcToZonedParts, zonedPartsToUtc } from "../../scheduling/timezone.js";

/**
 * ver_disponibilidad / ver_disponibilidad_barbero — real availability from the shared engine
 * (identical rules to the public page), GET /api/scheduling/v1/availability. See that route's header
 * and docs/machine-api-v1.md §1.12a for the full contract (free_blocks, has_availability, compact,
 * start_windows, exact_time, explain). saas-3.1: moved here verbatim from the route.
 */
export interface AvailabilityInput {
  site_id: string | null;
  service_id?: string | null;
  service?: string | null;
  staff_id?: string | null;
  staff?: string | null;
  /** ISO-8601 instants; the window is end-exclusive, at most 45 days. */
  from: string | null;
  to: string | null;
  compact?: string | null;
  explain?: string | null;
  /** HH:MM (24h), resolved against from's local day. */
  at?: string | null;
  tz?: string | null;
  locale?: string | null;
}

const MAX_WINDOW_MS = 45 * 24 * 60 * 60 * 1000; // hard cap on a single query span
// Defensive cap on start_windows (never reached for a real ≤45-day request — a staff rarely has
// more than a few windows a day). If exceeded we drop the extra and set start_windows_truncated
// instead of silently cutting. See computeStartWindows.
const MAX_START_WINDOWS = 1000;
const AT_RE = /^([01]?\d|2[0-3]):[0-5]\d$/; // exact-time check: HH:MM (24h)

// Only the engine opts in. Never treat a compact slot's default assignee as the full team.
export function firstNextOpening(staff: ExplanationJson["staff"]) {
  const choices = staff.flatMap(({ staff_name, next_available }) =>
    staff_name && next_available ? [{ name: staff_name, slot: next_available }] : []);
  choices.sort((a, b) => Date.parse(a.slot.start_at) - Date.parse(b.slot.start_at));
  const first = choices[0]?.slot;
  if (!first) return null;
  return {
    day: first.day, time: first.time, start_label: first.start_label,
    staff_options: choices.filter(c => c.slot.start_at === first.start_at).map(c => c.name),
  };
}

export async function availabilityTool(scope: ToolScope, input: AvailabilityInput, options: { availabilityFirst?: boolean; concreteAlternatives?: boolean } = {}): Promise<ToolOutcome> {
  // C-6 presentation params (validated before any work; invalid tz/locale → bad_request, never a
  // silent UTC fallback).
  const labelsStep = resolveLabels(input.tz, input.locale);
  if (!labelsStep.ok) return labelsStep;
  const labels = labelsStep.value;
  const siteId = input.site_id;
  const explainRaw = input.explain ?? null;
  if (explainRaw !== null && explainRaw !== "true" && explainRaw !== "false") {
    return schedulingFailure("bad_request", "invalid_request", "explain must be true or false.");
  }
  const explain = explainRaw === "true";
  // AV-1 §2 exact-time check: ?at=HH:MM answers "can the service start exactly then (and with whom)?"
  // Resolved against the local day of `from`. Recommended over a narrow from/to range, which can't
  // work here — the engine requires the whole service to fit inside [from,to], so a 1-minute range
  // would reject every start, and the caller would have to know the duration/buffers (exactly what
  // the bot must not compute).
  const atRaw = input.at ?? null;
  if (atRaw !== null && !AT_RE.test(atRaw)) {
    return schedulingFailure("bad_request", "invalid_request", "at must be a 24-hour time, HH:MM (e.g. 14:30).");
  }
  const from = parseIsoDate(input.from);
  const to = parseIsoDate(input.to);
  if (!siteId) return schedulingFailure("bad_request", "invalid_request", "site_id is required.");
  if (!from || !to) return schedulingFailure("bad_request", "invalid_request", "from and to must be ISO-8601 datetimes.");
  if (to.getTime() <= from.getTime()) return schedulingFailure("bad_request", "invalid_request", "to must be after from.");
  if (to.getTime() - from.getTime() > MAX_WINDOW_MS) {
    return schedulingFailure("bad_request", "invalid_request", "Requested window is too large (max 45 days).");
  }
  // requireActive: availability is a NEW-booking read, so a deactivated site returns
  // site_inactive (409), not a misleading not_found — this was the operator's dead end.
  const owned = await resolveOwnedSite(scope, siteId, { requireActive: true });
  if (!owned.ok) return owned;

  // service_id|service and staff_id|staff resolve BEFORE the engine — a bad name → 400 with
  // the valid names, an ambiguous name → ambiguous_match, a bad id → the specific 404.
  const svc = await resolveServiceParam(scope, owned.site.id, input.service_id ?? null, input.service ?? null);
  if (!svc.ok) return svc;
  const stf = await resolveStaffParam(scope, owned.site.id, input.staff_id ?? null, input.staff ?? null);
  if (!stf.ok) return stf;

  // Staff name map for the slot labels (ids in slots are always active staff of the site).
  const staffRows = await listStaff(scope.tenantId, { siteId: owned.site.id, includeInactive: true });
  const nameById = new Map(staffRows.map((s) => [s.id, s.name] as const));

  // If a specific staff was requested, verify they actually PERFORM this service. A barber
  // who doesn't do the service is a real business case; returning it as an empty slot list
  // is indistinguishable from "no availability", so answer with a distinct, readable error.
  if (stf.value) {
    const qualified = await listStaffForService(scope.tenantId, owned.site.id, svc.value);
    if (!qualified.some((q) => q.id === stf.value)) {
      const staffName = nameById.get(stf.value) ?? "That staff member";
      const service = await getServiceById(scope.tenantId, scope.clientId, svc.value);
      const who = qualified.map((q) => q.name).join(", ") || "no one at this site";
      const message = `${staffName} doesn’t perform ${service?.name ?? "that service"}. Staff who do: ${who}. Omit the staff filter to see all availability, or pick a service ${staffName} performs.`;
      if (!explain) return schedulingFailure("conflict", "staff_service_mismatch", message);
      // Same 409 and code; explain=true adds WHY — a professional who does not take bookings
      // is not the same as one who does not perform the service.
      const row = staffRows.find((s) => s.id === stf.value);
      const notBookable = row ? !row.takes_bookings : false;
      const name = nameById.get(stf.value) ?? "El profesional";
      return {
        ok: false,
        kind: "conflict",
        body: {
          error: { code: "staff_service_mismatch", message },
          explanation: {
            version: EXPLANATION_VERSION,
            staff: [
              {
                staff_id: stf.value,
                staff_name: nameById.get(stf.value) ?? null,
                status: "unavailable",
                summary: notBookable ? "not_bookable" : "staff_does_not_perform_service",
                public_reason: null,
                public_reason_label: null,
                customer_message: notBookable
                  ? `${name} no tiene reservas disponibles por este medio.`
                  : `${name} no realiza ${service?.name ?? "ese servicio"}.`,
                days: [],
                next_available: null,
              },
            ],
            // NAMES ONLY — who performs the service, NOT who has time: slots_checked=false means
            // a caller must query /availability for that professional before offering any hour.
            alternatives: qualified.map((q) => ({ staff_id: q.id, staff_name: q.name, slots_checked: false })),
          },
        },
      };
    }
  }

  const now = new Date();
  // prepare + compute IS loadAvailability (same reads, same engine); split here so the
  // explanation reads exactly what the slots were computed from.
  const prepared = await prepareAvailability({
    tenantId: scope.tenantId,
    siteId: owned.site.id,
    serviceId: svc.value,
    staffId: stf.value,
    from,
    to,
    now,
  });
  const result = prepared ? { site: prepared.site, slots: prepared.request ? computeAvailability(prepared.request) : [] } : null;
  if (!result || !prepared) return schedulingFailure("not_found", "service_not_found", "That service isn’t offered at this site. Call GET /api/scheduling/v1/services?site_id=… to get valid service ids.");

  // Label timezone: the ?tz override, else the site's own timezone (the physical place).
  const tz = labels.tzOverride ?? result.site.timezone;
  const compact = input.compact === "true";

  // E-3 §2a: collapse free slots into read-aloud ranges (per day + staff), server-side.
  const freeBlocks = computeFreeBlocks(
    result.slots.map((s) => ({ start_at: s.start_at, service_end_at: s.service_end_at, staff_id: s.staff_id, staff_name: nameById.get(s.staff_id) ?? null })),
    tz,
    labels.locale,
    owned.site.scheduling_config.slot_interval_min * 60_000,
  );
  // E-3 §2c: yes/no per requested local day, so a caller answers "¿hay cupo mañana?" by index.
  // The window is END-EXCLUSIVE: `to` at a local midnight does not add the day starting there
  // (it used to: a one-day query answered {day: false, nextDay: false}).
  const requestedDays = localDaysInWindow(from, to, tz);
  const hasAvailability = computeHasAvailability(requestedDays, result.slots.map((s) => localDay(s.start_at, tz)));

  // AV-1 §1: contiguous runs of VALID STARTS (until = last start, not the free-block end), straight
  // from the engine's slots. A staff filter → that staff's windows (with staff_name); "any staff" →
  // the union of all bookable staff's valid starts (one slot per time already), staff_name=null.
  // Complete for the requested range (slots are never capped); truncated only on the defensive cap.
  const stepMs = owned.site.scheduling_config.slot_interval_min * 60_000;
  const { windows: startWindows, truncated: startWindowsTruncated } = computeStartWindows(
    result.slots.map((s) => s.start_at),
    tz,
    labels.locale,
    stepMs,
    stf.value ? (nameById.get(stf.value) ?? null) : null,
    MAX_START_WINDOWS,
  );

  // AV-1 §2: resolve ?at against from's local day and answer "can the service start exactly then?"
  // using the SAME engine + the SAME membership test booking uses (start_at === a computed slot), so
  // the check and booking agree. Computed over at's full local day so the service-fit never fails at
  // a range edge (mirrors booking.ts, which widens its window past startAt + duration).
  let exactTime: {
    at: string; at_label: string; at_start_at: string; can_start: boolean;
    staff: Array<{ id: string; name: string | null }>;
    on_grid: boolean; step_minutes: number; alternatives: { before: AlternativeStart | null; after: AlternativeStart | null };
  } | undefined;
  if (atRaw) {
    const [hh, mm] = atRaw.split(":").map(Number);
    const fromParts = utcToZonedParts(from, tz);
    const atInstant = zonedPartsToUtc(fromParts.year, fromParts.month, fromParts.day, hh, mm, tz);
    // The engine grids and fits in the SITE timezone; compute at's whole site-local day.
    const atSite = utcToZonedParts(atInstant, result.site.timezone);
    const atDayStart = zonedPartsToUtc(atSite.year, atSite.month, atSite.day, 0, 0, result.site.timezone);
    const atDayEnd = zonedPartsToUtc(atSite.year, atSite.month, atSite.day + 1, 0, 0, result.site.timezone);
    const atPrepared = await prepareAvailability({
      tenantId: scope.tenantId,
      siteId: owned.site.id,
      serviceId: svc.value,
      staffId: stf.value,
      from: atDayStart,
      to: atDayEnd,
      now,
    });
    const atSlots = atPrepared?.request ? computeAvailability(atPrepared.request) : [];
    const match = atSlots.find((s) => s.start_at.getTime() === atInstant.getTime());
    const staff = !match
      ? []
      : stf.value
        ? [{ id: stf.value, name: nameById.get(stf.value) ?? null }]
        : match.available_staff_ids.map((id) => ({ id, name: nameById.get(id) ?? null }));
    // FASE 3 (ADDITIVE): is `at` on the site's «Intervalo de horarios», and the nearest valid
    // starts before / after it that day (this professional, or any) — from the same slots.
    const gridMin = owned.site.scheduling_config.slot_interval_min;
    const near = nearestSlots(atSlots, atInstant, result.site.timezone);
    const alt = projectAlternatives(
      { onGrid: isOnGrid(atInstant, result.site.timezone, gridMin), stepMin: gridMin, timezone: result.site.timezone, before: near.before, after: near.after },
      atInstant,
      { staffId: stf.value, nameById, tz, locale: labels.locale },
    );
    exactTime = {
      at: atRaw,
      at_label: timeLabel(atInstant, tz, labels.locale),
      at_start_at: atInstant.toISOString(),
      can_start: Boolean(match),
      staff,
      on_grid: alt.on_grid,
      step_minutes: alt.step_minutes,
      alternatives: { before: alt.before, after: alt.after },
    };
  }

  // E-3 §2b: compact trims each slot to what a conversational caller needs to choose + book.
  const slots = result.slots.map((s) =>
    compact
      ? {
          day: localDay(s.start_at, tz),
          start_label: localTimeFields(s.start_at, s.service_end_at, tz, labels.locale).start_label,
          end_label: localTimeFields(s.start_at, s.service_end_at, tz, labels.locale).end_label,
          time: localClock24(s.start_at, tz),
          staff_name: nameById.get(s.staff_id) ?? null,
          ...(options.availabilityFirst ? {
            staff_options: s.available_staff_ids.flatMap(id => nameById.get(id) ?? []),
          } : {}),
        }
      : {
          start_at: s.start_at,
          service_end_at: s.service_end_at,
          ...localTimeFields(s.start_at, s.service_end_at, tz, labels.locale),
          staff_id: s.staff_id,
          // Additive (E-1 addendum): names so an agent can say "with Padre G" without mapping
          // ids. The id fields above are unchanged for programmatic callers.
          staff_name: nameById.get(s.staff_id) ?? null,
          available_staff_ids: s.available_staff_ids,
          available_staff: s.available_staff_ids.map((id) => ({ id, name: nameById.get(id) ?? null })),
          candidates: s.candidates,
        },
  );

  const explanation = explain
    ? await buildExplanation({
        includeVerifiedTimes: compact && options.concreteAlternatives === true && requestedDays.length === 1,
        tenantId: scope.tenantId,
        siteId: owned.site.id,
        serviceId: svc.value,
        staffId: stf.value,
        from,
        to,
        now,
        prepared,
        slots: result.slots,
        nameById,
        tz,
        locale: labels.locale,
      })
    : undefined;

  return toolOk({
    // `timezone` is the site's own tz; `timezone_used` is what the *_label/*_local fields
    // were formatted in (differs only when ?tz was passed).
    site: { id: result.site.id, timezone: result.site.timezone, timezone_used: tz },
    has_availability: hasAvailability,
    free_blocks: freeBlocks,
    // AV-1: contiguous runs of valid START times (until = last valid start). COMPLETE for the range.
    start_windows: startWindows,
    start_windows_truncated: startWindowsTruncated,
    ...(exactTime ? { exact_time: exactTime } : {}),
    // start_at/service_end_at stay UTC (pass start_at back verbatim to book); the *_local
    // and *_label fields are display-only. Duration can differ per staff, so the window is
    // carried per slot rather than a single value.
    slots,
    ...(explanation ? { explanation } : {}),
    ...(compact && options.availabilityFirst && explanation && !slots.length
      ? { first_next: firstNextOpening(explanation.staff) } : {}),
  });
}
