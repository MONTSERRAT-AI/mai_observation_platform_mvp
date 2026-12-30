import type { PoolClient } from 'pg';
import { isDeadlock, isExclusionViolation, isUniqueViolation, query, withTransaction } from '../db/client.js';
import { logger } from '../logger.js';
import { linkConversationToContactIfUnlinked, registerDataAuthorizationPolicy, setContactConsent, setContactDataAuthorization, type MessagingConsent } from '../db/repositories/contacts.js';
import { resolveContactByIdentity, contactBelongsToClient, findContactIdsByIdentity, classifyIdentity, type ResolveIdentityInput } from '../db/repositories/contactIdentities.js';
import { setContactOrigin } from '../db/repositories/attribution.js';
import { getOrCreateConversation } from '../db/repositories/handoff.js';
import { normalizeE164, dialingRegionForTimezone } from './phone.js';
import {
  isSlotAvailable,
  loadAvailability,
  loadExplainExceptions,
  prepareAvailability,
  resolveEffectivePrice,
} from '../db/repositories/scheduling/availabilityData.js';
import {
  countActiveFutureForPhoneAtSite,
  getAppointmentById,
  getAppointmentForUpdate,
  findByIdempotencyKey,
  insertAppointment,
  listStaffAppointmentsOverlapping,
  moveInterval,
  changeServiceColumns,
  recordAppointmentEvent,
  setStatus,
  type AppointmentRow,
  type AppointmentStatus,
  type AppointmentOrigin,
  type ActorType,
} from '../db/repositories/scheduling/appointments.js';
import { BOT_VALUE, isBotValue } from './botValues.js';
import { recordSchedulingEvent } from '../db/repositories/scheduling/events.js';
import { isImmediateStart } from './immediate.js';
import { isOnGrid } from './availability.js';
import { checkPastInterval, type PastProblem } from './pastAttendance.js';
import { isSchedulingBookable, isSchedulingEnabledForUpdate } from '../db/repositories/clientModules.js';
import { pipelineOnAppointmentStatusChanged, pipelineOnBookingCreated } from '../pipeline/hooks.js';
import { occupancyOnAppointmentMoved, occupancyOnAppointmentWritten, type OccupancyApptRef } from '../occupancy/hooks.js';
import { cancelledByFor, emitAppointmentEvent, sourceForActor, sourceForOrigin } from '../outbound/emit.js';

/** The pre-move (staff, day) of an appointment, for occupancy dirty-marking. A move keeps the same
 *  site, so the old ref borrows tenant/client/site from the moved row and the old staff + start. */
function beforeRef(moved: { tenant_id: string; client_id: string; site_id: string }, before: { staffId: string; startAt: Date }): OccupancyApptRef {
  return { tenant_id: moved.tenant_id, client_id: moved.client_id, site_id: moved.site_id, staff_id: before.staffId, start_at: before.startAt };
}

/**
 * The booking domain service — the single engine BOTH n8n and the public page use.
 * All mutations run in one transaction (revalidate → insert/update → audit event),
 * rely on the appointments GiST exclusion constraint for the anti-double-book
 * guarantee (SQLSTATE 23P01 → a 'conflict_slot' result → the API's HTTP 409), and
 * emit the realtime scheduling_event ONLY AFTER the commit succeeds.
 */

const MS_PER_MIN = 60_000;

export type BookingError =
  | 'not_found' // site/service not bookable together
  | 'no_staff' // no qualified staff, or requested staff can't do it
  | 'unavailable' // slot not offered by the engine
  | 'conflict_slot' // lost the concurrency race (exclusion constraint)
  | 'conflict_idempotency' // same key, different payload
  | 'invalid_transition' // illegal status change / reschedule from terminal
  | 'module_disabled' // the client's scheduling module is off (incl. concurrent disable)
  | 'contact_conflict' // explicit contact_id disagrees with the typed identity (C-4.1)
  | 'invalid_phone' // customer_phone can't be normalized for the site's region (QA-3)
  | 'active_limit' // the phone already holds the max future active bookings here (public cap)
  | 'price_changed' // the price the customer was shown is no longer the price (zero writes)
  | 'stale' // reschedule: the appointment moved since the operator read it (agenda UI only)
  | 'not_immediate' // immediate walk-in asked for a start outside "now" (agenda UI only)
  | 'not_past' // a walk-in registered as ALREADY DONE whose service has not ended yet (agenda UI only)
  | 'past_overlap' // that past walk-in overlaps another appointment of the professional (agenda UI only)
  | 'not_started' // "completed" asked before the appointment starts (agenda UI only)
  | 'already_started' // confirm asked once the appointment has started (bot reminder confirm, rem-2)
  // JP-4 — editing an existing appointment:
  | 'service_not_performed' // the appointment's staff doesn't perform the requested new service
  | 'payment_recorded'; // a recorded payment blocks this edit — void it first (service/artist change)

export type BookingResult<T> =
  | { ok: true; value: T; deduped?: boolean }
  | {
      ok: false;
      error: BookingError;
      message: string;
      /** price_changed only: the current price. */
      price?: string | null;
      /** PAST WALK-IN only: each schedule rule the interval ran into (hours, break, block…). */
      problems?: PastProblem[];
      /** invalid_transition from a status change: the status the appointment is in. */
      from?: AppointmentStatus;
      /** unavailable only (bot / public page): the start is not on the site's booking grid. */
      offGrid?: true;
    };

export interface CreateAppointmentInput {
  tenantId: string;
  siteId: string;
  serviceId: string;
  staffId?: string | null; // null/undefined = "any"
  startAt: Date;
  /** EXPLICIT contact to attach to (C-4.1), an ALTERNATIVE to identity resolution — when
   *  set, the contact is validated to belong to (tenant, scopeClientId) and is NEVER
   *  created or mutated. If identity strings are ALSO supplied and resolve to a different
   *  existing contact, the booking is refused (contact_conflict). */
  contactId?: string | null;
  // Identity (all optional — a walk-in may have none).
  workflowRef?: string | null;
  conversationRef?: string | null;
  channel?: string | null;
  channelUserId?: string | null;
  customerName?: string | null;
  /** Contact from the engine's scoped conversation, only for a verified self-declaration. */
  verifiedSelfContactId?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  /** A walk-in the operator chose NOT to save as a contact: what they typed is kept on the
   *  appointment (shown again on reopen), never resolved into a contact. Ignored when the
   *  booking ends up linked to a contact. */
  guest?: { name: string | null; phone: string | null; email: string | null } | null;
  /** IMMEDIATE WALK-IN (src/scheduling/immediate.ts): waive ONLY the minimum notice, and
   *  only for a start inside the immediate window. Set by the agenda's walk-in action for
   *  an authorised login — never by the bot API or the public page. */
  immediateWalkIn?: boolean;
  /** PAST WALK-IN («Registrar atención realizada»): reception recording a service that ALREADY
   *  happened — today or any earlier day; no retroactive limit. The EXACT start is checked
   *  (planPastAttendance: not the slot grid, no minimum notice) against the professional's
   *  services, the site's and their hours that day, breaks, blocks and absences, and it is
   *  refused unless the whole service ENDED before now. It also refuses an overlap with an
   *  ACTIVE or COMPLETED appointment of that professional — a no-show does not block, since
   *  someone else may have been attended in that time — and never moves or changes another
   *  appointment. Requires a professional. Walk-in origin only; set by the agenda's walk-in
   *  action for an authorised login — never by the bot API or the public page. */
  pastWalkIn?: boolean;
  /** I-1: additional identities the booking declares for the appointment's contact (the
   *  attendee) — attached through the same identity chokepoint as everything else. Applies to
   *  the resolve paths (customer_phone / channel_user_id); the EXPLICIT-contact path (contactId)
   *  never mutates the contact, so identities are ignored there. */
  identities?: ResolveIdentityInput['identities'];
  // Consent (C-2, STORE-ONLY): an automation may record an opt-in/opt-out on the contact.
  messagingConsent?: MessagingConsent | null;
  consentSource?: string | null;
  /** PHASE 2 §4 (B-02): the data-processing authorization accepted on the PUBLIC BOOKING PAGE. Only
   *  the public route sets it; the bot never does. Written on the attendee's contact (first wins).
   *  `policyText` is the exact text shown — stored once (by hash) so it stays recoverable later. */
  dataAuthorization?: { source: string; policyHash: string | null; policyVersion: string | null; policyText?: string | null } | null;
  // Provenance.
  origin: AppointmentOrigin;
  createdByType: ActorType;
  createdByUserId?: string | null;
  idempotencyKey?: string | null;
  /** PUBLIC-BOOKING CAP: when set, refuse (active_limit, zero writes) if the normalized
   *  customer_phone already holds this many ACTIVE (scheduled/confirmed) future
   *  appointments at THIS site. Enforced inside the booking transaction under a per-phone
   *  advisory lock, so concurrent requests can't race past it. Only the public route sets
   *  it; staff, n8n and walk-in paths are unaffected. Requires customerPhone — a public
   *  booking without one is refused rather than left uncapped. */
  maxActiveFuturePerPhone?: number | null;
  /** PRICE GUARD: the price the customer was SHOWN for this booking (numeric string, or
   *  null for "no price published"). When set (not undefined), the booking is refused with
   *  price_changed — before any write — if the effective price at commit differs, so a
   *  price edited between selection and confirmation is never charged silently. The
   *  engine still decides the price; this only compares. Only the public route sets it. */
  expectedPrice?: string | null;
  /** REQUIRED authorization scope: the site's client MUST equal this, else
   * not_found. Every production caller (n8n API, public booking, internal
   * actions, seed) resolves and passes it — there is no scope-less path. */
  scopeClientId: string;
  now?: Date;
}

/** FASE 3 · «Intervalo de horarios»: the booking grid binds AUTOMATION and the PUBLIC page —
 * the bot (n8n / machine API) and the booking page offer and accept only its ticks (14:00,
 * 14:30…). The team in the Agenda («Nueva cita», walk-in, drag / reschedule) may book any
 * minute: their start is checked exactly, under every other rule. */
export function bookingGridApplies(origin: AppointmentOrigin | ActorType): boolean {
  return isBotValue(origin) || origin === 'public'; // saas-3.2: either bot value
}

/** The booking grid of the site an appointment is at (for the off-grid message). */
async function bookingGridFor(tenantId: string, appointmentId: string): Promise<number> {
  const r = await query<{ step: number | null }>(
    `SELECT (si.scheduling_config->>'slot_interval_min')::int AS step
       FROM appointments a JOIN sites si ON si.id = a.site_id AND si.tenant_id = a.tenant_id
      WHERE a.tenant_id = $1 AND a.id = $2`,
    [tenantId, appointmentId],
  );
  return r.rows[0]?.step ?? 0;
}

function offGridMessage(stepMin: number): string {
  return `That time is not on the booking grid: appointments start every ${stepMin} minutes.`;
}

/** Two prices as the customer would read them: equal amounts ("60000" = "60000.00"), or
 * both unpublished. */
function samePrice(a: string | null, b: string | null): boolean {
  if (a == null || b == null) return a == null && b == null;
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 0.005;
}

/** True when a required scope value is present (non-empty string). Callers may be
 * untyped JS, so we fail closed at runtime rather than trust the type. */
function hasScope(scopeClientId: unknown): scopeClientId is string {
  return typeof scopeClientId === 'string' && scopeClientId.length > 0;
}

/** Structural idempotency comparison: same key + same (site, service, start, and
 * staff-if-specified) ⇒ the same booking (return it); otherwise it's a reuse with
 * a different payload ⇒ conflict. */
function samePayload(existing: AppointmentRow, input: CreateAppointmentInput): boolean {
  return (
    existing.site_id === input.siteId &&
    existing.service_id === input.serviceId &&
    existing.start_at.getTime() === input.startAt.getTime() &&
    (input.staffId == null || existing.staff_id === input.staffId)
  );
}

/**
 * Decide the outcome for an idempotency-key hit. Guards, in order:
 *  - CROSS-CLIENT collision (Idempotency-Key is tenant-scoped): if scopeClientId
 *    is set and the existing appointment belongs to a DIFFERENT client, never
 *    project it — treat as a key reused with a different payload (conflict).
 *  - different payload → conflict.
 *  - scheduling disabled for the existing appointment's client → module_disabled
 *    (a replay must not succeed once the module is off).
 *  - otherwise → the deduped replay.
 */
async function replayOrConflict(
  existing: AppointmentRow,
  input: CreateAppointmentInput,
): Promise<BookingResult<AppointmentRow>> {
  // Unconditional cross-client guard: a key hit for a DIFFERENT client's
  // appointment is never projected — treated as a key reused with a different
  // payload. (scopeClientId is guaranteed present by the caller's fail-closed check.)
  if (existing.client_id !== input.scopeClientId) {
    return { ok: false, error: 'conflict_idempotency', message: 'Idempotency-Key reused with a different payload.' };
  }
  if (!samePayload(existing, input)) {
    return { ok: false, error: 'conflict_idempotency', message: 'Idempotency-Key reused with a different payload.' };
  }
  if (!(await isSchedulingBookable(input.tenantId, existing.client_id))) {
    return { ok: false, error: 'module_disabled', message: 'Scheduling is disabled for this client.' };
  }
  return { ok: true, value: existing, deduped: true };
}

export async function createAppointment(
  input: CreateAppointmentInput,
): Promise<BookingResult<AppointmentRow>> {
  // 0. FAIL CLOSED: a missing/empty scope (an untyped JS caller) is rejected
  //    before touching idempotency, availability or any write — no reads, no leak.
  if (!hasScope(input.scopeClientId)) {
    return { ok: false, error: 'not_found', message: 'Service is not offered at this site.' };
  }
  const now = input.now ?? new Date();
  if (input.pastWalkIn && (input.origin !== 'walk_in' || input.immediateWalkIn || input.startAt.getTime() >= now.getTime())) {
    return { ok: false, error: 'not_past', message: 'A past walk-in must be a walk-in that already happened.' };
  }

  // 1. Idempotency short-circuit (before any writes) — with the cross-client +
  //    module-disabled guards.
  if (input.idempotencyKey) {
    const existing = await findByIdempotencyKey(input.tenantId, input.idempotencyKey);
    if (existing) return replayOrConflict(existing, input);
  }

  // 2. Resolve timing + choose a concrete staff: the availability engine's own starts, or —
  //    for a service that already happened — the exact interval (planPastAttendance).
  let plan: { clientId: string; timezone: string; buffers: { before_min: number; after_min: number }; staffId: string; serviceEnd: Date };
  if (input.pastWalkIn) {
    const past = await planPastAttendance({
      tenantId: input.tenantId,
      siteId: input.siteId,
      serviceId: input.serviceId,
      staffId: input.staffId ?? null,
      startAt: input.startAt,
      now,
    });
    if (!past.ok) {
      return past.error === 'no_staff'
        ? { ok: false, error: 'no_staff', message: 'That professional does not offer this service.' }
        : { ok: false, error: 'not_found', message: 'Service is not offered at this site.' };
    }
    if (past.plan.problems.length > 0) {
      const notEnded = past.plan.problems.some((p) => p.code === 'not_ended');
      return notEnded
        ? { ok: false, error: 'not_past', message: 'The service has not ended yet.', problems: past.plan.problems }
        : { ok: false, error: 'unavailable', message: 'The professional was not available at that time.', problems: past.plan.problems };
    }
    plan = { clientId: past.plan.clientId, timezone: past.plan.timezone, buffers: past.plan.buffers, staffId: past.plan.staffId, serviceEnd: past.plan.serviceEnd };
  } else {
    const avail = await loadAvailability({
      tenantId: input.tenantId,
      siteId: input.siteId,
      serviceId: input.serviceId,
      staffId: input.staffId ?? null,
      from: new Date(input.startAt.getTime() - 60 * MS_PER_MIN),
      // The upper bound must exceed startAt + serviceDuration, else availability.ts
      // (`s + durMs > rangeEnd` → skip) filters out the requested start for any service
      // LONGER than this window and the booking 409s `unavailable` even though the wide-
      // window availability endpoint offered it (C-1: a 60-min window silently blocked
      // every 75-min "Corte + barba"). Any single-day service fits within 24h; the free
      // interval + min-notice + horizon remain the real gates. We only .find() the exact
      // start, so the extra candidates are harmless.
      to: new Date(input.startAt.getTime() + 24 * 60 * MS_PER_MIN),
      now,
      ignoreMinNotice: input.immediateWalkIn === true,
      // FASE 3 · the bot and the public page book only on the site's «Intervalo de horarios»;
      // the team (agenda, walk-in) books the EXACT minute it chose, under every other rule.
      exactStart: bookingGridApplies(input.origin) ? null : input.startAt,
    });
    if (!avail) return { ok: false, error: 'not_found', message: 'Service is not offered at this site.' };
    if (input.immediateWalkIn && !isImmediateStart(input.startAt, now, avail.slotIntervalMin)) {
      return { ok: false, error: 'not_immediate', message: 'An immediate walk-in must start now.' };
    }
    const slot = avail.slots.find((s) => s.start_at.getTime() === input.startAt.getTime());
    if (!slot) {
      if (bookingGridApplies(input.origin) && !isOnGrid(input.startAt, avail.site.timezone, avail.bookingGridMin)) {
        return { ok: false, error: 'unavailable', offGrid: true, message: offGridMessage(avail.bookingGridMin) };
      }
      return { ok: false, error: 'unavailable', message: 'That time is no longer available.' };
    }
    const candidate = slot.candidates.find((c) => c.staff_id === (input.staffId ?? slot.staff_id));
    if (!candidate) {
      return { ok: false, error: 'no_staff', message: 'The requested staff is not available for that time.' };
    }
    plan = { clientId: avail.site.client_id, timezone: avail.site.timezone, buffers: avail.buffers, staffId: candidate.staff_id, serviceEnd: candidate.service_end_at };
  }
  const chosenStaffId = plan.staffId;

  const clientId = plan.clientId;
  // Unconditional: the resolved site's client MUST match the required scope.
  if (clientId !== input.scopeClientId) {
    return { ok: false, error: 'not_found', message: 'Service is not offered at this site.' };
  }
  const priceSnapshot = await resolveEffectivePrice(input.tenantId, input.siteId, input.serviceId, chosenStaffId);
  if (input.expectedPrice !== undefined && !samePrice(input.expectedPrice, priceSnapshot)) {
    return { ok: false, error: 'price_changed', message: 'The price changed since it was shown.', price: priceSnapshot };
  }
  const serviceName = await serviceNameFor(input.tenantId, clientId, input.serviceId);
  if (serviceName == null) return { ok: false, error: 'not_found', message: 'Service not found.' };

  // Per-staff service window (the chosen staff's own duration), plus service-level buffers.
  const serviceEnd = plan.serviceEnd;
  const durationMinSnapshot = Math.round((serviceEnd.getTime() - input.startAt.getTime()) / MS_PER_MIN);
  const blockedFrom = new Date(input.startAt.getTime() - plan.buffers.before_min * MS_PER_MIN);
  const blockedUntil = new Date(serviceEnd.getTime() + plan.buffers.after_min * MS_PER_MIN);

  // 2b. §2: a customer_phone typed in chat may be LOCAL (no country code). Normalize it
  //     against the SITE's dialing region (derived from its timezone) BEFORE any write, so
  //     "3058830676", "573058830676" and "+57 305 883 0676" all resolve to ONE contact.
  //     Ambiguous → reject (ask for the country code) rather than guess a wrong country.
  //     channel_user_id (the wa_id) is NOT touched — it already carries its country code.
  let normalizedCustomerPhone: string | null = null;
  if (typeof input.customerPhone === 'string' && input.customerPhone.trim() !== '') {
    normalizedCustomerPhone = normalizeE164(input.customerPhone, {
      defaultRegion: dialingRegionForTimezone(plan.timezone),
    });
    if (!normalizedCustomerPhone) {
      return {
        ok: false,
        error: 'invalid_phone',
        message: `Could not read the phone number “${input.customerPhone.trim()}”. Send it with the country code, e.g. +57 300 123 4567.`,
      };
    }
  }

  // 3. Transaction: RE-CHECK the scheduling module (FOR SHARE, so a concurrent
  //    disable serializes with us), then resolve identity, insert
  //    (exclusion-guarded), audit event — all or nothing.
  try {
    const created = await withTransaction(async (client) => {
      // Transactional module gate: if scheduling is off for this client (or was
      // just turned off concurrently), write NOTHING.
      if (!(await isSchedulingEnabledForUpdate(client, input.tenantId, clientId))) {
        return { kind: 'module_disabled' as const };
      }
      // PAST WALK-IN — before ANY write: the DB exclusion only holds ACTIVE appointments, so an
      // overlap with one this professional already COMPLETED is checked here too, serialized per
      // professional (a concurrent past registration for the same person waits, then sees the
      // committed one). A NO-SHOW never blocks: someone else may have been attended in its place.
      if (input.pastWalkIn) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`past-walk-in:${chosenStaffId}`]);
        // The same form sent twice at once (a double click, a network retry): the one that
        // waited sees the other's committed row and replays it instead of calling it an overlap.
        if (input.idempotencyKey) {
          const existing = await findByIdempotencyKey(input.tenantId, input.idempotencyKey, client);
          if (existing) return { kind: 'replay' as const, existing };
        }
        const overlapping = await listStaffAppointmentsOverlapping(input.tenantId, input.siteId, chosenStaffId, blockedFrom, blockedUntil, client);
        if (overlapping.some((a) => blocksPastAttendance(a.status))) {
          return { kind: 'past_overlap' as const };
        }
      }
      // Public cap — checked BEFORE any contact is resolved/created, so a refusal writes
      // nothing at all (not even a new contact).
      if (input.maxActiveFuturePerPhone != null) {
        if (!normalizedCustomerPhone) return { kind: 'active_limit' as const };
        const active = await countActiveFutureForPhoneAtSite(client, {
          tenantId: input.tenantId,
          clientId,
          siteId: input.siteId,
          phoneE164: normalizedCustomerPhone,
          now,
        });
        if (active >= input.maxActiveFuturePerPhone) return { kind: 'active_limit' as const };
      }
      let contactId: string | null = null;
      // AT-1: the id of a contact CREATED by this booking (null = matched existing / explicit),
      // so origin is set only for a genuinely new booking contact.
      let newContactId: string | null = null;
      // QA-3: may the conversation be linked to the appointment contact? ONLY when that
      // contact owns the conversation's OWN identity (channel_user_id) — never when the
      // appointment is for a different customer_phone (a third party). Set per branch.
      let contactOwnsConversation = false;
      // PHASE 2 §2 (G-12): the contact who MADE the booking, when ≠ the attendee (third-party).
      let bookedByContactId: string | null = null;

      if (input.contactId) {
        // C-4.1: an EXPLICIT contact (e.g. booked from the contact record). Validate it
        // belongs to this client — fail closed — and NEVER create or mutate it.
        if (!(await contactBelongsToClient(input.tenantId, clientId, input.contactId, client))) {
          return { kind: 'contact_not_found' as const };
        }
        // If identity strings were ALSO supplied, they must not point at a DIFFERENT
        // existing contact (read-only check — no resolution/creation). contact_id wins.
        if (input.channel && input.channelUserId) {
          const mapped = await findContactIdsByIdentity(
            { tenantId: input.tenantId, clientId, channelUserId: input.channelUserId, phone: normalizedCustomerPhone, email: input.customerEmail },
            client,
          );
          if (mapped.some((id) => id !== input.contactId)) {
            return { kind: 'contact_conflict' as const };
          }
        }
        contactId = input.contactId;
        // The conflict check proved channel_user_id maps to this contact (or to nobody), so
        // the explicit contact owns the conversation identity — safe to link.
        contactOwnsConversation = true;
        // NB: no consent write here — recording consent would mutate the contact, which
        // the explicit-contact path must not do.
      } else if (normalizedCustomerPhone) {
        // §1b: customer_phone identifies WHO THE APPOINTMENT IS FOR. Resolve/create THAT
        // contact from the PHONE ALONE — never mixing in the writer's channel_user_id, which
        // would merge two different people into one contact. This contact owns the booking.
        const forWhom = await resolveContactByIdentity(
          {
            tenantId: input.tenantId,
            clientId,
            channel: input.channel ?? 'booking',
            channelUserId: normalizedCustomerPhone,
            name: input.customerName,
            phone: normalizedCustomerPhone,
            email: input.customerEmail,
            // I-1: the declared identities describe WHO the appointment is for → the attendee.
            identities: input.identities,
          },
          client,
        );
        contactId = forWhom.contact.id;
        if (forWhom.created) newContactId = contactId;
        if (input.messagingConsent) {
          await setContactConsent(input.tenantId, clientId, contactId, input.messagingConsent, input.consentSource ?? null, client);
        }
        // The conversation belongs to the WRITER (channel_user_id), NOT to this phone —
        // unless the phone IS the writer's own number (self-booking with a redundant phone),
        // in which case they resolve to the same identity and linking is correct.
        const convIdent = classifyIdentity(input.channelUserId)?.value;
        const phoneIdent = classifyIdentity(normalizedCustomerPhone)?.value;
        contactOwnsConversation = !!convIdent && convIdent === phoneIdent;
      } else if (input.channel && input.channelUserId) {
        // Normal case (no customer_phone): the WRITER is the customer. Unchanged — resolve
        // through the identity spine from the conversation's own identity.
        const resolved = await resolveContactByIdentity(
          {
            tenantId: input.tenantId,
            clientId,
            channel: input.channel,
            channelUserId: input.channelUserId,
            name: input.customerName,
            email: input.customerEmail,
            // I-1: the writer is the customer — attach every identity they declared.
            identities: input.identities,
          },
          client,
        );
        contactId = resolved.contact.id;
        if (resolved.created) newContactId = contactId;
        if (input.messagingConsent) {
          await setContactConsent(input.tenantId, clientId, contactId, input.messagingConsent, input.consentSource ?? null, client);
        }
        contactOwnsConversation = true;
      }

      // PHASE 2 §2 (G-12) — durable third-party capture. A machine booking FOR a customer_phone
      // (the attendee) carries the SENDER's own identity (channel_user_id): a DIFFERENT person who
      // already has a contact from their inbound message. Resolve them by LOOKUP, never create.
      // Found and different from the attendee → this is a third-party booking by that contact. We
      // capture the booker on the APPOINTMENT (below) regardless of whether the attendee was new, so
      // a returning attendee re-booked by someone else is no longer lost.
      if (contactId && normalizedCustomerPhone && input.channelUserId) {
        const senderMatches = await findContactIdsByIdentity(
          { tenantId: input.tenantId, clientId, channelUserId: input.channelUserId },
          client,
        );
        bookedByContactId = senderMatches.find((id) => id !== contactId) ?? null;
      }

      // Origin as a FACT (setContactOrigin no-ops if an origin is already present — a returning
      // customer keeps theirs). A NEW attendee is always stamped; an EXISTING attendee booked by
      // someone else is stamped booked_by_contact too (no-op if it already has an origin). The
      // explicit-contact path never creates and is never stamped here.
      if (newContactId) {
        await setContactOrigin(
          {
            tenantId: input.tenantId,
            clientId,
            contactId: newContactId,
            originKind: bookedByContactId ? 'booked_by_contact' : input.origin === 'public' ? 'booking_page' : 'unknown',
            originRefContactId: bookedByContactId,
            setBy: 'system',
            overwritable: [],
          },
          client,
        );
      } else if (bookedByContactId && contactId) {
        await setContactOrigin(
          {
            tenantId: input.tenantId,
            clientId,
            contactId,
            originKind: 'booked_by_contact',
            originRefContactId: bookedByContactId,
            setBy: 'system',
            overwritable: [],
          },
          client,
        );
      }

      // PHASE 2 §4 (B-02): persist the booking-page data authorization on the attendee's contact.
      // Only the public route sets input.dataAuthorization; the bot never does. First acceptance wins.
      // The exact policy text is stored ONCE (by hash) so it stays recoverable after the policy changes.
      if (contactId && input.dataAuthorization) {
        if (input.dataAuthorization.policyHash && input.dataAuthorization.policyText) {
          await registerDataAuthorizationPolicy(
            {
              hash: input.dataAuthorization.policyHash,
              version: input.dataAuthorization.policyVersion ?? '',
              text: input.dataAuthorization.policyText,
            },
            client,
          );
        }
        await setContactDataAuthorization(
          input.tenantId,
          clientId,
          contactId,
          {
            source: input.dataAuthorization.source,
            policyHash: input.dataAuthorization.policyHash,
            policyVersion: input.dataAuthorization.policyVersion,
          },
          client,
        );
      }

      let sourceConversationId: string | null = null;
      if (input.workflowRef && input.conversationRef) {
        const conv = await getOrCreateConversation(input.tenantId, input.workflowRef, input.conversationRef, client);
        // Attribution is UNCONDITIONAL — the appointment records where the request came from.
        sourceConversationId = conv.id;
        // Linking the conversation to the contact is NULL-GUARDED (never overwrites) AND only
        // when that contact owns the conversation's own identity — so a third-party booking
        // records attribution without ever re-pointing the writer's conversation.
        if (contactId && contactOwnsConversation) {
          await linkConversationToContactIfUnlinked(input.tenantId, conv.id, contactId, client);
        }
      }

      const appt = await insertAppointment(client, {
        tenantId: input.tenantId,
        clientId,
        siteId: input.siteId,
        contactId,
        sourceConversationId,
        staffId: chosenStaffId,
        serviceId: input.serviceId,
        startAt: input.startAt,
        serviceEndAt: serviceEnd,
        blockedFrom,
        blockedUntil,
        serviceNameSnapshot: serviceName,
        durationMinSnapshot,
        priceSnapshot,
        bufferBeforeMinSnapshot: plan.buffers.before_min,
        bufferAfterMinSnapshot: plan.buffers.after_min,
        origin: input.origin,
        createdByType: input.createdByType,
        createdByUserId: input.createdByUserId ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        bookedByContactId,
        guest: input.guest ?? null,
      });

      // The agenda displays contacts.name. Correct the profile alias atomically with a NEW
      // booking, never on a retry, explicit-contact booking, or for a third party.
      if (input.origin === BOT_VALUE && input.verifiedSelfContactId && contactId === input.verifiedSelfContactId &&
          !input.contactId && !normalizedCustomerPhone && contactOwnsConversation && input.customerName?.trim()) {
        await client.query(
          `UPDATE contacts SET name=$4, updated_at=now()
            WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND name IS DISTINCT FROM $4`,
          [input.tenantId, clientId, contactId, input.customerName.trim()],
        );
      }

      await recordAppointmentEvent(
        {
          tenantId: input.tenantId,
          appointmentId: appt.id,
          eventType: 'appointment_created',
          actorType: input.createdByType,
          actorUserId: input.createdByUserId ?? null,
          detail: {
            origin: input.origin,
            staff_id: appt.staff_id,
            requested_staff_id: input.staffId ?? null,
            start_at: appt.start_at,
            service_end_at: appt.service_end_at,
          },
        },
        client,
      );
      // HOOKS-1: the outbound event, in THIS transaction (outbox) — committed with the booking or not at all.
      await emitAppointmentEvent(client, { tenantId: input.tenantId, appointmentId: appt.id, type: 'appointment.created', source: sourceForOrigin(input.origin) });
      // PAST WALK-IN: completed in the SAME transaction — created and completed, or neither.
      // The same status write and audit event as the «Completar» transition; no payment.
      if (input.pastWalkIn) {
        const done = await setStatus(client, input.tenantId, appt.id, 'completed');
        await recordAppointmentEvent(
          {
            tenantId: input.tenantId,
            appointmentId: appt.id,
            eventType: EVENT_FOR.completed,
            actorType: input.createdByType,
            actorUserId: input.createdByUserId ?? null,
            detail: { from: 'scheduled', to: 'completed', reason: null, already_done: true },
          },
          client,
        );
        await emitAppointmentEvent(client, { tenantId: input.tenantId, appointmentId: appt.id, type: 'appointment.completed', source: sourceForOrigin(input.origin) });
        return { kind: 'ok' as const, appt: done };
      }
      return { kind: 'ok' as const, appt };
    });

    // Scheduling was disabled (possibly concurrently) → zero writes, module_disabled.
    if (created.kind === 'module_disabled') {
      return { ok: false, error: 'module_disabled', message: 'Scheduling is disabled for this client.' };
    }
    if (created.kind === 'active_limit') {
      return {
        ok: false,
        error: 'active_limit',
        message: 'This phone already has the maximum number of upcoming bookings at this site.',
      };
    }
    // C-4.1 explicit-contact guards (zero writes — the tx returned before insert).
    if (created.kind === 'contact_not_found') {
      return { ok: false, error: 'not_found', message: 'Contact not found for this client.' };
    }
    if (created.kind === 'contact_conflict') {
      return { ok: false, error: 'contact_conflict', message: 'The provided identity belongs to a different contact.' };
    }
    if (created.kind === 'past_overlap') {
      return { ok: false, error: 'past_overlap', message: 'It overlaps another appointment of this professional.' };
    }
    if (created.kind === 'replay') return replayOrConflict(created.existing, input);
    const appt = created.appt;

    // 4. Realtime AFTER commit.
    await recordSchedulingEvent({
      tenantId: appt.tenant_id,
      clientId: appt.client_id,
      siteId: appt.site_id,
      eventType: 'appointment.created',
      payload: { appointment_id: appt.id, staff_id: appt.staff_id, start_at: appt.start_at, contact_id: appt.contact_id },
    });
    // PL-1 §2: link the booking to its sale (fail-safe — never fails the booking, which has committed).
    await pipelineOnBookingCreated(appt, input.createdByType, input.createdByUserId ?? null);
    if (input.pastWalkIn && appt.status === 'completed') {
      // The same post-commit work as a «Completar» transition (realtime refresh, the sale).
      await recordSchedulingEvent({
        tenantId: appt.tenant_id,
        clientId: appt.client_id,
        siteId: appt.site_id,
        eventType: 'appointment.status_changed',
        payload: { appointment_id: appt.id, status: 'completed', staff_id: appt.staff_id, start_at: appt.start_at, already_done: true },
      });
      // The sale was linked just above (post-commit), so the row read inside the transaction
      // has no opportunity_id yet: read it again, or the sale would stay «booked» forever.
      const linked = (await getAppointmentById(appt.tenant_id, appt.id)) ?? appt;
      await pipelineOnAppointmentStatusChanged(linked, 'completed', input.createdByType, input.createdByUserId ?? null);
    }
    // JP-8: the day this appointment lands on changed capacity usage (fail-safe, post-commit).
    await occupancyOnAppointmentWritten(appt);
    return { ok: true, value: appt };
  } catch (err) {
    if (isExclusionViolation(err)) {
      return { ok: false, error: 'conflict_slot', message: 'That time was just booked. Please pick another.' };
    }
    if (isDeadlock(err)) {
      // The per-staff advisory lock should prevent this; preserve the original
      // error internally before mapping to a conflict (defense-in-depth).
      logger.warn({ err, staffId: chosenStaffId, startAt: input.startAt }, 'createAppointment: deadlock mapped to conflict_slot');
      return { ok: false, error: 'conflict_slot', message: 'That time was just booked. Please pick another.' };
    }
    if (isUniqueViolation(err) && input.idempotencyKey) {
      // Concurrent same-key insert won the race: fetch and apply the same replay
      // guards (cross-client + module-disabled), never projecting a foreign appt.
      const existing = await findByIdempotencyKey(input.tenantId, input.idempotencyKey);
      if (existing) return replayOrConflict(existing, input);
    }
    throw err;
  }
}

/** Which appointments of the professional a past attendance may NOT overlap: the active ones
 *  and the completed ones. A no-show does not block — the time was free after all. */
export function blocksPastAttendance(status: string): boolean {
  return status === 'scheduled' || status === 'confirmed' || status === 'completed';
}

export interface PastAttendancePlan {
  clientId: string;
  timezone: string;
  staffId: string;
  buffers: { before_min: number; after_min: number };
  /** The professional's own duration for the service (staff → site → service). */
  durationMin: number;
  serviceEnd: Date;
  blockedFrom: Date;
  blockedUntil: Date;
  /** Every schedule rule the exact interval runs into (empty = it fits). */
  problems: PastProblem[];
  /** The professional's non-cancelled appointments it overlaps (no-shows included, flagged by
   *  status: the caller decides with blocksPastAttendance). */
  overlapping: Array<{ id: string; start_at: Date; service_end_at: Date; status: string; service_name: string; customer_name: string | null }>;
}

/**
 * The EXACT interval a past attendance would occupy and what stands in its way — read-only,
 * shared by createAppointment (pastWalkIn) and the agenda's check before confirming, so the
 * form and the write always agree. Same inputs as the availability engine (prepareAvailability:
 * the professional must offer the service at this site and take bookings), but no slot grid,
 * no minimum notice and no horizon: a service that happened at 10:07 is recorded at 10:07.
 */
export async function planPastAttendance(params: {
  tenantId: string;
  siteId: string;
  serviceId: string;
  staffId: string | null;
  startAt: Date;
  now: Date;
}): Promise<{ ok: true; plan: PastAttendancePlan } | { ok: false; error: 'not_found' | 'no_staff' }> {
  if (!params.staffId) return { ok: false, error: 'no_staff' };
  const prepared = await prepareAvailability({
    tenantId: params.tenantId,
    siteId: params.siteId,
    serviceId: params.serviceId,
    staffId: params.staffId,
    from: new Date(params.startAt.getTime() - 24 * 60 * MS_PER_MIN),
    to: new Date(params.startAt.getTime() + 24 * 60 * MS_PER_MIN),
    now: params.startAt,
  });
  if (!prepared) return { ok: false, error: 'not_found' };
  const staff = prepared.request?.staff.find((s) => s.id === params.staffId);
  if (!prepared.request || !staff) return { ok: false, error: 'no_staff' };
  const durationMin = staff.timing.duration_min;
  const serviceEnd = new Date(params.startAt.getTime() + durationMin * MS_PER_MIN);
  const blockedFrom = new Date(params.startAt.getTime() - staff.timing.buffer_before_min * MS_PER_MIN);
  const blockedUntil = new Date(serviceEnd.getTime() + staff.timing.buffer_after_min * MS_PER_MIN);
  const blocks = await loadExplainExceptions({ tenantId: params.tenantId, siteId: params.siteId, from: blockedFrom, to: blockedUntil, staffIds: [staff.id] });
  const problems = checkPastInterval({
    timezone: prepared.site.timezone,
    siteHours: prepared.request.site.opening_hours,
    staffHours: staff.working_hours,
    siteBreaks: blocks.siteBreaks,
    staffBreaks: blocks.staffBreaks.get(staff.id) ?? [],
    siteBlocks: blocks.site,
    staffBlocks: blocks.staff.get(staff.id) ?? [],
    from: blockedFrom,
    until: blockedUntil,
    serviceEnd,
    now: params.now,
    startAt: params.startAt,
    closingMarginMin: staff.closing_margin_min ?? 0,
  });
  const overlapping = await listStaffAppointmentsOverlapping(params.tenantId, params.siteId, staff.id, blockedFrom, blockedUntil);
  return {
    ok: true,
    plan: {
      clientId: prepared.site.client_id,
      timezone: prepared.site.timezone,
      staffId: staff.id,
      buffers: { before_min: staff.timing.buffer_before_min, after_min: staff.timing.buffer_after_min },
      durationMin,
      serviceEnd,
      blockedFrom,
      blockedUntil,
      problems,
      overlapping,
    },
  };
}

async function serviceNameFor(tenantId: string, clientId: string, serviceId: string): Promise<string | null> {
  const r = await query<{ name: string }>(
    `SELECT name FROM services WHERE id = $1 AND tenant_id = $2 AND client_id = $3`,
    [serviceId, tenantId, clientId],
  );
  return r.rows[0]?.name ?? null;
}

// ── Status transitions (state machine) ─────────────────────────────────────────

const TERMINAL: AppointmentStatus[] = ['completed', 'cancelled', 'no_show'];

const LEGAL_STATUS: Record<AppointmentStatus, AppointmentStatus[]> = {
  scheduled: ['confirmed', 'completed', 'cancelled', 'no_show'],
  confirmed: ['completed', 'cancelled', 'no_show'],
  completed: [],
  cancelled: [],
  no_show: [],
};

const EVENT_FOR: Record<Exclude<AppointmentStatus, 'scheduled'>, 'appointment_confirmed' | 'appointment_completed' | 'appointment_cancelled' | 'appointment_no_show'> = {
  confirmed: 'appointment_confirmed',
  completed: 'appointment_completed',
  cancelled: 'appointment_cancelled',
  no_show: 'appointment_no_show',
};

/** Status → outbound event type (src/outbound/registry.ts). `confirmed` has none. */
const OUTBOUND_FOR: Record<Exclude<AppointmentStatus, 'scheduled'>, 'appointment.completed' | 'appointment.cancelled' | 'appointment.no_show' | null> = {
  confirmed: null,
  completed: 'appointment.completed',
  cancelled: 'appointment.cancelled',
  no_show: 'appointment.no_show',
};

export interface TransitionInput {
  /** Engine cancellation only. Consent cannot follow a booking that changed after the question. */
  unchangedSince?: Date;
  tenantId: string;
  appointmentId: string;
  actorType: ActorType;
  actorUserId?: string | null;
  reason?: string | null;
  /** REQUIRED: the appointment must belong to this client, else not-found (no
   * cross-client action, no existence leak). */
  scopeClientId: string;
  /**
   * The agenda's rule: an appointment is COMPLETED only once it has started (start_at ≤
   * now, the exact start included). Checked here, under the row lock, so the desktop panel,
   * the phone sheet and any other agenda caller get the same answer. Opt-in so the bot
   * API's existing `POST …/complete` contract is not changed silently.
   */
  requireStartedToComplete?: boolean;
  /**
   * rem-2 (the bot's «Confirmo» button): asking for the status the appointment ALREADY has is a
   * success with `deduped: true` — no write, no new history entry — instead of invalid_transition.
   * Opt-in, so every other caller keeps the strict state machine.
   */
  idempotentRepeat?: boolean;
  /**
   * rem-2: refuse (`already_started`) when the appointment has already started (start_at ≤ now).
   * Checked under the row lock, after the status rules. Opt-in (the agenda may confirm late).
   */
  refuseIfStarted?: boolean;
  /** The clock for those checks (tests); defaults to now. */
  now?: Date;
  /** PY-1: extra work to run INSIDE the transition's transaction, AFTER the status + event are
   *  written and BEFORE commit — e.g. recording the payment atomically with completion. Throwing
   *  here rolls the whole transition back (nothing completes). The standard post-commit hooks
   *  (realtime event + pipeline) still fire afterward on success. */
  within?: (client: PoolClient, updated: AppointmentRow) => Promise<void>;
}

/** Apply a status transition (confirm/complete/cancel/no_show) under a row lock,
 * validating the state machine. Never physically deletes (cancel = status change). */
export async function transitionStatus(
  target: Exclude<AppointmentStatus, 'scheduled'>,
  input: TransitionInput,
): Promise<BookingResult<AppointmentRow>> {
  // FAIL CLOSED: no scope → not_found before locking/reading the appointment.
  if (!hasScope(input.scopeClientId)) return { ok: false, error: 'not_found', message: 'Appointment not found.' };
  try {
    const result = await withTransaction(async (client) => {
      const current = await getAppointmentForUpdate(client, input.tenantId, input.appointmentId);
      if (!current) return { kind: 'not_found' as const };
      if (current.client_id !== input.scopeClientId) return { kind: 'not_found' as const };
      if (input.unchangedSince && current.updated_at > input.unchangedSince) return { kind: 'not_found' as const };
      // Transactional module gate (after scope): a disabled client can't be
      // mutated, even by a concurrent disable — no status/version/event change.
      if (!(await isSchedulingEnabledForUpdate(client, input.tenantId, current.client_id))) {
        return { kind: 'module_disabled' as const };
      }
      if (input.idempotentRepeat && current.status === target) {
        return { kind: 'already' as const, current };
      }
      if (!LEGAL_STATUS[current.status].includes(target)) {
        return { kind: 'invalid' as const, from: current.status };
      }
      if (target === 'completed' && input.requireStartedToComplete && current.start_at.getTime() > (input.now ?? new Date()).getTime()) {
        return { kind: 'not_started' as const };
      }
      if (input.refuseIfStarted && current.start_at.getTime() <= (input.now ?? new Date()).getTime()) {
        return { kind: 'started' as const };
      }
      const updated = await setStatus(client, input.tenantId, input.appointmentId, target);
      await recordAppointmentEvent(
        {
          tenantId: input.tenantId,
          appointmentId: input.appointmentId,
          eventType: EVENT_FOR[target],
          actorType: input.actorType,
          actorUserId: input.actorUserId ?? null,
          detail: { from: current.status, to: target, reason: input.reason ?? null },
        },
        client,
      );
      // HOOKS-1: outbound event in THIS transaction. `confirmed` is not in the outbound catalog.
      const outboundType = OUTBOUND_FOR[target];
      if (outboundType) {
        await emitAppointmentEvent(client, {
          tenantId: input.tenantId,
          appointmentId: input.appointmentId,
          type: outboundType,
          source: sourceForActor(input.actorType),
          extras: target === 'cancelled' ? { cancelledBy: cancelledByFor(input.actorType), cancellationReason: input.reason ?? null } : undefined,
        });
      }
      // PY-1: atomic side-work (e.g. the payment). A throw here rolls back the status change.
      if (input.within) await input.within(client, updated);
      return { kind: 'ok' as const, updated };
    });

    if (result.kind === 'not_found') return { ok: false, error: 'not_found', message: 'Appointment not found.' };
    if (result.kind === 'module_disabled') {
      return { ok: false, error: 'module_disabled', message: 'Scheduling is disabled for this client.' };
    }
    if (result.kind === 'already') return { ok: true, value: result.current, deduped: true };
    if (result.kind === 'invalid') {
      return { ok: false, error: 'invalid_transition', message: `Cannot move a ${result.from} appointment to ${target}.`, from: result.from };
    }
    if (result.kind === 'not_started') {
      return { ok: false, error: 'not_started', message: 'An appointment can only be completed once it has started.' };
    }
    if (result.kind === 'started') {
      return { ok: false, error: 'already_started', message: 'The appointment has already started.' };
    }
    await recordSchedulingEvent({
      tenantId: result.updated.tenant_id,
      clientId: result.updated.client_id,
      siteId: result.updated.site_id,
      eventType: target === 'cancelled' ? 'appointment.cancelled' : 'appointment.status_changed',
      payload: { appointment_id: result.updated.id, status: target, staff_id: result.updated.staff_id, start_at: result.updated.start_at },
    });
    // PL-1 §2: drive the linked sale (completed→won, no_show→lost, cancel→qualified). Fail-safe.
    await pipelineOnAppointmentStatusChanged(result.updated, target, input.actorType, input.actorUserId ?? null);
    // JP-8: the status change moves minutes between buckets on this day (fail-safe, post-commit).
    await occupancyOnAppointmentWritten(result.updated);
    return { ok: true, value: result.updated };
  } catch (err) {
    throw err;
  }
}

// ── Reschedule ─────────────────────────────────────────────────────────────────

export interface RescheduleInput {
  tenantId: string;
  appointmentId: string;
  startAt: Date;
  staffId?: string | null; // null = keep current staff
  actorType: ActorType;
  actorUserId?: string | null;
  /** REQUIRED: the appointment must belong to this client, else not-found. */
  scopeClientId: string;
  now?: Date;
  /** Optional optimistic check for the agenda and the engine. A proposal can also pin the version.
   *  If the appointment moved meanwhile, nothing is written ('stale'). Checked under the
   *  row lock, so it cannot race with another reschedule. */
  expected?: { startAt: Date; staffId: string; version?: number } | null;
}

/** Reschedule keeps the SAME appointment id, revalidates availability for the new
 * interval, moves it in a transaction (exclusion-guarded), bumps version, and
 * writes an event with old + new values. Only non-terminal appointments move. */
export async function rescheduleAppointment(input: RescheduleInput): Promise<BookingResult<AppointmentRow>> {
  // FAIL CLOSED: no scope → not_found before locking/reading the appointment.
  if (!hasScope(input.scopeClientId)) return { ok: false, error: 'not_found', message: 'Appointment not found.' };
  const now = input.now ?? new Date();
  try {
    const outcome = await withTransaction(async (client) => {
      const current = await getAppointmentForUpdate(client, input.tenantId, input.appointmentId);
      if (!current) return { kind: 'not_found' as const };
      if (current.client_id !== input.scopeClientId) return { kind: 'not_found' as const };
      // Transactional module gate (after scope): disabled → no interval/version/event.
      if (!(await isSchedulingEnabledForUpdate(client, input.tenantId, current.client_id))) {
        return { kind: 'module_disabled' as const };
      }
      if (TERMINAL.includes(current.status)) return { kind: 'invalid' as const, from: current.status };
      if (
        input.expected &&
        (new Date(current.start_at).getTime() !== input.expected.startAt.getTime() || current.staff_id !== input.expected.staffId ||
          (input.expected.version !== undefined && current.version !== input.expected.version))
      ) {
        return { kind: 'stale' as const };
      }

      const targetStaff = input.staffId ?? current.staff_id;

      // Revalidate the new slot with the engine, EXCLUDING this appointment's own block
      // from the busy set (C-2) — otherwise a small move that overlaps its current time
      // ("11:45 → 12:15") would be blocked by itself. Use the snapshot timing so a later
      // catalogue change never reshapes an existing booking.
      const check = await isSlotAvailable(
        {
          tenantId: input.tenantId,
          siteId: current.site_id,
          serviceId: current.service_id,
          staffId: targetStaff,
          startAt: input.startAt,
          now,
          excludeAppointmentId: input.appointmentId,
          // The bot moves only onto the booking grid; the team moves to the exact minute.
          exact: !bookingGridApplies(input.actorType),
          // The SNAPSHOT, not the service's current timing: the check must test the very
          // interval moveInterval writes below (it used to test the current duration).
          timingOverride: {
            durationMin: current.duration_min_snapshot,
            bufferBeforeMin: current.buffer_before_min_snapshot,
            bufferAfterMin: current.buffer_after_min_snapshot,
          },
        },
      );
      // New interval from the SNAPSHOT duration/buffers (for moveInterval below).
      const dur = current.duration_min_snapshot;
      const bBefore = current.buffer_before_min_snapshot;
      const bAfter = current.buffer_after_min_snapshot;
      const serviceEnd = new Date(input.startAt.getTime() + dur * MS_PER_MIN);
      const blockedFrom = new Date(input.startAt.getTime() - bBefore * MS_PER_MIN);
      const blockedUntil = new Date(serviceEnd.getTime() + bAfter * MS_PER_MIN);

      if (!check.available) {
        return { kind: 'unavailable' as const, offGrid: check.offGrid === true };
      }

      const moved = await moveInterval(client, input.tenantId, input.appointmentId, {
        staffId: targetStaff,
        startAt: input.startAt,
        serviceEndAt: serviceEnd,
        blockedFrom,
        blockedUntil,
      });
      await recordAppointmentEvent(
        {
          tenantId: input.tenantId,
          appointmentId: input.appointmentId,
          eventType: 'appointment_rescheduled',
          actorType: input.actorType,
          actorUserId: input.actorUserId ?? null,
          detail: {
            from: { staff_id: current.staff_id, start_at: current.start_at, service_end_at: current.service_end_at },
            to: { staff_id: moved.staff_id, start_at: moved.start_at, service_end_at: moved.service_end_at },
          },
        },
        client,
      );
      // HOOKS-1: outbound event in THIS transaction, carrying where it was before.
      await emitAppointmentEvent(client, {
        tenantId: input.tenantId,
        appointmentId: input.appointmentId,
        type: 'appointment.rescheduled',
        source: sourceForActor(input.actorType),
        extras: { previousStartAt: current.start_at },
      });
      return { kind: 'ok' as const, moved, before: { staffId: current.staff_id, startAt: current.start_at } };
    });

    if (outcome.kind === 'not_found') return { ok: false, error: 'not_found', message: 'Appointment not found.' };
    if (outcome.kind === 'module_disabled') {
      return { ok: false, error: 'module_disabled', message: 'Scheduling is disabled for this client.' };
    }
    if (outcome.kind === 'invalid') {
      return { ok: false, error: 'invalid_transition', message: `Cannot reschedule a ${outcome.from} appointment.` };
    }
    if (outcome.kind === 'unavailable') {
      if (outcome.offGrid) {
        const grid = await bookingGridFor(input.tenantId, input.appointmentId);
        return { ok: false, error: 'unavailable', offGrid: true, message: offGridMessage(grid) };
      }
      return { ok: false, error: 'unavailable', message: 'The new time is not available.' };
    }
    if (outcome.kind === 'stale') {
      return { ok: false, error: 'stale', message: 'The appointment changed since it was read.' };
    }
    await recordSchedulingEvent({
      tenantId: outcome.moved.tenant_id,
      clientId: outcome.moved.client_id,
      siteId: outcome.moved.site_id,
      eventType: 'appointment.rescheduled',
      payload: { appointment_id: outcome.moved.id, staff_id: outcome.moved.staff_id, start_at: outcome.moved.start_at },
    });
    // JP-8: a move changes BOTH the old and new (staff, day) — mark each (fail-safe, post-commit).
    await occupancyOnAppointmentMoved(beforeRef(outcome.moved, outcome.before), outcome.moved);
    return { ok: true, value: outcome.moved };
  } catch (err) {
    if (isExclusionViolation(err)) {
      return { ok: false, error: 'conflict_slot', message: 'That time was just booked. Please pick another.' };
    }
    if (isDeadlock(err)) {
      logger.warn({ err, appointmentId: input.appointmentId, startAt: input.startAt }, 'rescheduleAppointment: deadlock mapped to conflict_slot');
      return { ok: false, error: 'conflict_slot', message: 'That time was just booked. Please pick another.' };
    }
    throw err;
  }
}

// ── JP-4: edit an existing appointment (service change + time/staff correction) ──────────────

/** Does this appointment carry a RECORDED (non-voided) payment? Gates the edits that would desync
 *  the payment's own snapshots (service, artist, commission) — those must go via void → re-charge. */
async function hasRecordedPayment(client: PoolClient, tenantId: string, appointmentId: string): Promise<boolean> {
  const r = await client.query<{ has: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM payments WHERE tenant_id = $1 AND appointment_id = $2 AND status = 'recorded') AS has`,
    [tenantId, appointmentId],
  );
  return r.rows[0]?.has ?? false;
}

/** A named appointment this edit would collide with (same staff, overlapping interval). */
export interface EditConflict { id: string; start_at: Date; service_end_at: Date; service_name: string; customer_name: string | null }

export interface ChangeServiceInput {
  tenantId: string;
  appointmentId: string;
  newServiceId: string;
  scopeClientId: string;
  actorType: ActorType;
  actorUserId?: string | null;
}

/**
 * JP-4 — change the SERVICE of an existing appointment (e.g. "Corte + barba" → "Corte"), keeping the
 * same staff and start. Allowed for scheduled/confirmed/in-progress AND completed-WITHOUT-a-recorded-
 * payment (D3); a completed appointment WITH a recorded payment is refused ('payment_recorded') —
 * the service must change via void → re-charge so payment_lines/commissions stay consistent (D1).
 *
 * Re-validates the new service's effective timing for the same staff (the engine's own resolution via
 * prepareAvailability; the staff must perform it → else 'service_not_performed'), recomputes the end +
 * blocked window from the SAME start, and refuses only if the new (longer) interval OVERLAPS another
 * active appointment of that staff — named in the result. Updates the service + snapshots + price and
 * writes an `appointment_service_changed` audit event. The value dashboard reflects the new
 * price_snapshot automatically.
 */
export async function changeAppointmentService(
  input: ChangeServiceInput,
): Promise<BookingResult<AppointmentRow> & { conflict?: EditConflict }> {
  if (!hasScope(input.scopeClientId)) return { ok: false, error: 'not_found', message: 'Appointment not found.' };
  try {
    const outcome = await withTransaction(async (client) => {
      const current = await getAppointmentForUpdate(client, input.tenantId, input.appointmentId);
      if (!current || current.client_id !== input.scopeClientId) return { kind: 'not_found' as const };
      if (!(await isSchedulingEnabledForUpdate(client, input.tenantId, current.client_id))) return { kind: 'module_disabled' as const };
      if (current.status === 'cancelled' || current.status === 'no_show') return { kind: 'invalid' as const, from: current.status };
      if (current.status === 'completed' && (await hasRecordedPayment(client, input.tenantId, input.appointmentId))) {
        return { kind: 'payment' as const };
      }
      if (current.service_id === input.newServiceId) return { kind: 'ok' as const, updated: current };

      // The new service's effective timing for THIS staff — the engine's own resolution.
      const prepared = await prepareAvailability({
        tenantId: input.tenantId, siteId: current.site_id, serviceId: input.newServiceId,
        staffId: current.staff_id,
        from: new Date(current.start_at.getTime() - 24 * 60 * MS_PER_MIN),
        to: new Date(current.start_at.getTime() + 24 * 60 * MS_PER_MIN),
        now: new Date(),
      });
      const staff = prepared?.request?.staff.find((s) => s.id === current.staff_id);
      if (!prepared || !staff) return { kind: 'service_mismatch' as const };

      const start = new Date(current.start_at);
      const serviceEnd = new Date(start.getTime() + staff.timing.duration_min * MS_PER_MIN);
      const blockedFrom = new Date(start.getTime() - staff.timing.buffer_before_min * MS_PER_MIN);
      const blockedUntil = new Date(serviceEnd.getTime() + staff.timing.buffer_after_min * MS_PER_MIN);

      const overlaps = (await listStaffAppointmentsOverlapping(input.tenantId, current.site_id, current.staff_id, blockedFrom, blockedUntil, client))
        .filter((a) => a.id !== input.appointmentId);
      if (overlaps.length > 0) return { kind: 'overlap' as const, conflict: overlaps[0] };

      const price = await resolveEffectivePrice(input.tenantId, current.site_id, input.newServiceId, current.staff_id);
      const name = (await serviceNameFor(input.tenantId, current.client_id, input.newServiceId)) ?? 'Servicio';
      const updated = await changeServiceColumns(client, input.tenantId, input.appointmentId, {
        serviceId: input.newServiceId, serviceNameSnapshot: name,
        durationMinSnapshot: staff.timing.duration_min,
        bufferBeforeMinSnapshot: staff.timing.buffer_before_min,
        bufferAfterMinSnapshot: staff.timing.buffer_after_min,
        priceSnapshot: price, serviceEndAt: serviceEnd, blockedFrom, blockedUntil,
      });
      await recordAppointmentEvent({
        tenantId: input.tenantId, appointmentId: input.appointmentId,
        eventType: 'appointment_service_changed', actorType: input.actorType, actorUserId: input.actorUserId ?? null,
        detail: {
          from: { service_id: current.service_id, name: current.service_name_snapshot, price: current.price_snapshot },
          to: { service_id: input.newServiceId, name, price },
        },
      }, client);
      return { kind: 'ok' as const, updated };
    });

    if (outcome.kind === 'not_found') return { ok: false, error: 'not_found', message: 'Appointment not found.' };
    if (outcome.kind === 'module_disabled') return { ok: false, error: 'module_disabled', message: 'Scheduling is disabled for this client.' };
    if (outcome.kind === 'invalid') return { ok: false, error: 'invalid_transition', message: `Cannot change the service of a ${outcome.from} appointment.` };
    if (outcome.kind === 'payment') return { ok: false, error: 'payment_recorded', message: 'This appointment has a recorded payment. Void the charge first, then change the service and re-charge.' };
    if (outcome.kind === 'service_mismatch') return { ok: false, error: 'service_not_performed', message: 'The assigned professional does not perform that service.' };
    if (outcome.kind === 'overlap') return { ok: false, error: 'unavailable', message: `The new duration overlaps «${outcome.conflict.service_name}»${outcome.conflict.customer_name ? ` (${outcome.conflict.customer_name})` : ''}. Shorten the service, pick another, or move the other booking.`, conflict: outcome.conflict };
    await recordSchedulingEvent({
      tenantId: outcome.updated.tenant_id, clientId: outcome.updated.client_id, siteId: outcome.updated.site_id,
      eventType: 'appointment.rescheduled',
      payload: { appointment_id: outcome.updated.id, staff_id: outcome.updated.staff_id, start_at: outcome.updated.start_at },
    });
    // JP-8: the duration changed (same staff + day) → recompute that day (fail-safe, post-commit).
    await occupancyOnAppointmentWritten(outcome.updated);
    return { ok: true, value: outcome.updated };
  } catch (err) {
    if (isExclusionViolation(err) || isDeadlock(err)) {
      return { ok: false, error: 'conflict_slot', message: 'That time was just booked. Please pick another.' };
    }
    throw err;
  }
}

export interface CorrectTimeInput {
  tenantId: string;
  appointmentId: string;
  /** The time it REALLY started (may be in the past). */
  startAt: Date;
  /** Optional artist correction ("it was actually Paola"). Omit to keep the same staff. */
  staffId?: string | null;
  scopeClientId: string;
  actorType: ActorType;
  actorUserId?: string | null;
  reason?: string | null;
  /** Clock seam (tests). Decides whether this edit is really a reschedule (see below). */
  now?: Date;
}

/** A correction of a NOT-YET-ATTENDED appointment (scheduled / confirmed) to a FUTURE start is a
 *  reschedule for the customer: it is delegated to rescheduleAppointment. Same rule as the agenda's
 *  `isReschedule` (web/lib/appointmentEdit.ts), which picks the TimeCorrectionEditor's wording. */
export function correctionIsReschedule(status: AppointmentStatus, newStartAt: Date, now: Date): boolean {
  return !TERMINAL.includes(status) && newStartAt.getTime() > now.getTime();
}

/**
 * JP-4 — CORRECT the time (and optionally the artist) of an existing appointment. This is NOT a
 * reschedule: it is allowed on PAST and COMPLETED appointments, applies NO booking-window / lead-time
 * / availability-hours rule, and sends no customer notification. The ONE hard rule is that the
 * corrected interval must not OVERLAP another active appointment of the target staff (named on
 * refusal). The interval is recomputed from the appointment's own SNAPSHOT duration/buffers (a
 * correction preserves what was booked). A no_show/scheduled/confirmed/completed appointment can be
 * corrected; a cancelled one cannot (it never happened). Changing the ARTIST on an appointment with a
 * recorded payment is refused ('payment_recorded') — the payment snapshots the artist + commission, so
 * that goes via void → re-charge (D5). Writes an `appointment_time_corrected` audit event; the
 * pipeline is untouched (no status change) and the value dashboard re-buckets by the corrected start.
 *
 * HOOKS-1 — EXCEPT a not-yet-attended appointment (scheduled / confirmed) moved to a FUTURE start:
 * the customer now has a new appointment time, so that is a RESCHEDULE. It is delegated to
 * rescheduleAppointment (same availability / hours / overlap rules, the `appointment_rescheduled`
 * history entry and the single `appointment.rescheduled` outbound emit) and the result says
 * `rescheduled: true` so the caller words its refusals as a reschedule's. A past start, or an
 * attended / no-show appointment, stays a correction exactly as before.
 */
export async function correctAppointmentTime(
  input: CorrectTimeInput,
): Promise<BookingResult<AppointmentRow> & { conflict?: EditConflict; rescheduled?: true }> {
  if (!hasScope(input.scopeClientId)) return { ok: false, error: 'not_found', message: 'Appointment not found.' };
  const now = input.now ?? new Date();
  try {
    const outcome = await withTransaction(async (client) => {
      const current = await getAppointmentForUpdate(client, input.tenantId, input.appointmentId);
      if (!current || current.client_id !== input.scopeClientId) return { kind: 'not_found' as const };
      if (!(await isSchedulingEnabledForUpdate(client, input.tenantId, current.client_id))) return { kind: 'module_disabled' as const };
      if (current.status === 'cancelled') return { kind: 'invalid' as const, from: current.status };

      const targetStaff = input.staffId ?? current.staff_id;
      const changingStaff = targetStaff !== current.staff_id;
      if (changingStaff && (await hasRecordedPayment(client, input.tenantId, input.appointmentId))) {
        return { kind: 'payment' as const };
      }
      // A reschedule in disguise → nothing written here; rescheduleAppointment re-locks the row and
      // re-checks the status itself (an appointment closed in between is refused there, not moved).
      if (correctionIsReschedule(current.status, input.startAt, now)) return { kind: 'reschedule' as const };

      // Preserve the booked duration/buffers (a correction never reshapes the service).
      const serviceEnd = new Date(input.startAt.getTime() + current.duration_min_snapshot * MS_PER_MIN);
      const blockedFrom = new Date(input.startAt.getTime() - current.buffer_before_min_snapshot * MS_PER_MIN);
      const blockedUntil = new Date(serviceEnd.getTime() + current.buffer_after_min_snapshot * MS_PER_MIN);

      const overlaps = (await listStaffAppointmentsOverlapping(input.tenantId, current.site_id, targetStaff, blockedFrom, blockedUntil, client))
        .filter((a) => a.id !== input.appointmentId);
      if (overlaps.length > 0) return { kind: 'overlap' as const, conflict: overlaps[0] };

      const moved = await moveInterval(client, input.tenantId, input.appointmentId, {
        staffId: targetStaff, startAt: input.startAt, serviceEndAt: serviceEnd, blockedFrom, blockedUntil,
      });
      await recordAppointmentEvent({
        tenantId: input.tenantId, appointmentId: input.appointmentId,
        eventType: 'appointment_time_corrected', actorType: input.actorType, actorUserId: input.actorUserId ?? null,
        detail: {
          from: { staff_id: current.staff_id, start_at: current.start_at, service_end_at: current.service_end_at },
          to: { staff_id: moved.staff_id, start_at: moved.start_at, service_end_at: moved.service_end_at },
          reason: input.reason ?? null,
        },
      }, client);
      return { kind: 'ok' as const, moved, before: { staffId: current.staff_id, startAt: current.start_at } };
    });

    if (outcome.kind === 'reschedule') {
      const r = await rescheduleAppointment({
        tenantId: input.tenantId,
        appointmentId: input.appointmentId,
        startAt: input.startAt,
        staffId: input.staffId ?? null,
        actorType: input.actorType,
        actorUserId: input.actorUserId ?? null,
        scopeClientId: input.scopeClientId,
        now,
      });
      return { ...r, rescheduled: true };
    }
    if (outcome.kind === 'not_found') return { ok: false, error: 'not_found', message: 'Appointment not found.' };
    if (outcome.kind === 'module_disabled') return { ok: false, error: 'module_disabled', message: 'Scheduling is disabled for this client.' };
    if (outcome.kind === 'invalid') return { ok: false, error: 'invalid_transition', message: 'A cancelled appointment cannot be time-corrected.' };
    if (outcome.kind === 'payment') return { ok: false, error: 'payment_recorded', message: 'This appointment has a recorded payment that records the artist and commission. Void the charge first, then change the artist and re-charge.' };
    if (outcome.kind === 'overlap') return { ok: false, error: 'unavailable', message: `That time overlaps «${outcome.conflict.service_name}»${outcome.conflict.customer_name ? ` (${outcome.conflict.customer_name})` : ''} for this professional.`, conflict: outcome.conflict };
    await recordSchedulingEvent({
      tenantId: outcome.moved.tenant_id, clientId: outcome.moved.client_id, siteId: outcome.moved.site_id,
      eventType: 'appointment.rescheduled',
      payload: { appointment_id: outcome.moved.id, staff_id: outcome.moved.staff_id, start_at: outcome.moved.start_at },
    });
    // JP-8: a correction can change the time AND the artist → mark both old and new (staff, day).
    await occupancyOnAppointmentMoved(beforeRef(outcome.moved, outcome.before), outcome.moved);
    return { ok: true, value: outcome.moved };
  } catch (err) {
    if (isExclusionViolation(err) || isDeadlock(err)) {
      return { ok: false, error: 'conflict_slot', message: 'That time was just booked. Please pick another.' };
    }
    throw err;
  }
}
