import { utcToZonedParts, zonedPartsToUtc } from '../scheduling/timezone.js';
import type { OutboundScheduledType } from './registry.js';

/**
 * SCHEDULED TRIGGERS — the ANCHOR REGISTRY and the pure rules of an occurrence (hooks-3).
 *
 * A scheduled trigger fires "N minutes before/after a moment in the data". That moment is an ANCHOR:
 * an entity + a timestamp column. An OCCURRENCE is (trigger, entity row, anchor value); it fires at
 * fire_at = anchor + offset and must be delivered before its deadline. Everything the scheduler
 * (scheduler.ts) and the send-time check (scheduled.ts) need to know about an anchor lives in its
 * entry here — adding an anchor (a contact's last visit, a conversation's last unanswered message)
 * = an entry here + its entity source in scheduler.ts; the loop itself never changes.
 *
 * PURE: no DB. Times are instants (Date); local-time rules (quiet hours) take the site timezone.
 */

export type AnchorKey = 'appointment.starts_at' | 'appointment.completed_at';
export type ScheduledEntity = 'appointment';

export interface QuietHours {
  /** Local "HH:MM" in the site's timezone; the window may wrap midnight (21:00–08:00). */
  start: string;
  end: string;
  /** defer = send when the window ends (if still before the deadline); skip = do not send. */
  mode: 'defer' | 'skip';
}

export interface AnchorDef {
  key: AnchorKey;
  /** Spanish, completes "60 minutos …": "antes de que empiece la cita". */
  label: string;
  entity: ScheduledEntity;
  /** The entity's timestamp column the anchor reads. */
  column: 'start_at' | 'completed_at';
  /** The envelope `type` of its deliveries. */
  payloadType: OutboundScheduledType;
  /** before = negative offsets only; after = positive only. */
  direction: 'before' | 'after';
  /** The entity is still worth messaging about only in these statuses. */
  validStatuses: readonly string[];
  /** The delivery deadline: the anchor itself (a reminder never goes out once the appointment began)
   *  or fire_at + ms. */
  deadline: { kind: 'anchor' } | { kind: 'after_fire'; ms: number };
  defaultOffsetMinutes: number;
  defaultSkipIfCreatedAfterFire: boolean;
  defaultQuietHours: QuietHours | null;
}

const H24 = 24 * 60 * 60 * 1000;

export const ANCHORS: readonly AnchorDef[] = [
  {
    key: 'appointment.starts_at',
    label: 'antes de que empiece la cita',
    entity: 'appointment',
    column: 'start_at',
    payloadType: 'appointment.reminder',
    direction: 'before',
    validStatuses: ['scheduled', 'confirmed'],
    deadline: { kind: 'anchor' },
    defaultOffsetMinutes: -60,
    defaultSkipIfCreatedAfterFire: true,
    defaultQuietHours: null,
  },
  {
    key: 'appointment.completed_at',
    label: 'después de que la cita se completa',
    entity: 'appointment',
    column: 'completed_at',
    payloadType: 'appointment.after_completed',
    direction: 'after',
    validStatuses: ['completed'],
    deadline: { kind: 'after_fire', ms: H24 },
    defaultOffsetMinutes: 120,
    defaultSkipIfCreatedAfterFire: false,
    defaultQuietHours: { start: '21:00', end: '08:00', mode: 'defer' },
  },
];

const BY_KEY: ReadonlyMap<string, AnchorDef> = new Map(ANCHORS.map((a) => [a.key, a]));
export const anchorDef = (key: unknown): AnchorDef | null => (typeof key === 'string' ? (BY_KEY.get(key) ?? null) : null);
export const anchorForPayloadType = (type: string | null | undefined): AnchorDef | null => ANCHORS.find((a) => a.payloadType === type) ?? null;

/** Offsets: 5 minutes to 7 days, either side. */
export const MIN_OFFSET_MINUTES = 5;
export const MAX_OFFSET_MINUTES = 7 * 24 * 60;

/** Occurrences whose deadline passed less than this long ago, and were never recorded (the worker
 *  was down, the destination was paused), are written to the log as expired with their reason
 *  instead of vanishing. Older ones are not looked at. */
export const MISSED_LOOKBACK_MS = H24;
export const DEFAULT_SCHEDULER_INTERVAL_SECONDS = 60;
export const SCHEDULER_BATCH_PER_TRIGGER = 500;

export interface Schedule {
  anchor: AnchorKey;
  offset_minutes: number;
  skip_if_created_after_fire: boolean;
  quiet_hours: QuietHours | null;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutesOf = (hhmm: string) => {
  const m = HHMM.exec(hhmm)!;
  return Number(m[1]) * 60 + Number(m[2]);
};

/** Validate a schedule (server-side, on every create/update). Defaults fill what is omitted. */
export function parseSchedule(raw: unknown): { ok: true; value: Schedule } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Falta el momento del envío.' };
  const r = raw as Record<string, unknown>;
  const def = anchorDef(r.anchor);
  if (!def) return { ok: false, error: 'Elige un momento de la lista.' };
  const offset = r.offset_minutes === undefined ? def.defaultOffsetMinutes : r.offset_minutes;
  if (typeof offset !== 'number' || !Number.isInteger(offset)) return { ok: false, error: 'El tiempo debe ser un número entero de minutos.' };
  if (def.direction === 'before' && offset >= 0) return { ok: false, error: 'Este aviso solo puede ir antes de la cita.' };
  if (def.direction === 'after' && offset <= 0) return { ok: false, error: 'Este aviso solo puede ir después de la cita.' };
  const abs = Math.abs(offset);
  if (abs < MIN_OFFSET_MINUTES || abs > MAX_OFFSET_MINUTES) return { ok: false, error: 'El tiempo debe estar entre 5 minutos y 7 días.' };
  const skip = r.skip_if_created_after_fire === undefined ? def.defaultSkipIfCreatedAfterFire : r.skip_if_created_after_fire;
  if (typeof skip !== 'boolean') return { ok: false, error: 'Valor no válido para «No enviar si la cita se reservó después».' };
  // Omitted = the anchor's default; an explicit null = no quiet hours.
  let quiet: QuietHours | null = r.quiet_hours === undefined && def.defaultQuietHours ? { ...def.defaultQuietHours } : null;
  if (r.quiet_hours != null) {
    const q = r.quiet_hours as Record<string, unknown>;
    if (typeof q !== 'object' || Array.isArray(q)) return { ok: false, error: 'El horario de silencio no tiene un formato válido.' };
    if (typeof q.start !== 'string' || typeof q.end !== 'string' || !HHMM.test(q.start) || !HHMM.test(q.end)) {
      return { ok: false, error: 'El horario de silencio necesita una hora de inicio y de fin (HH:MM).' };
    }
    if (q.start === q.end) return { ok: false, error: 'El horario de silencio debe empezar y terminar a horas distintas.' };
    if (q.mode !== 'defer' && q.mode !== 'skip') return { ok: false, error: 'Elige qué hacer en el horario de silencio.' };
    quiet = { start: q.start, end: q.end, mode: q.mode };
  }
  return { ok: true, value: { anchor: def.key, offset_minutes: offset, skip_if_created_after_fire: skip, quiet_hours: quiet } };
}

// ── occurrence math ───────────────────────────────────────────────────────────

export function fireAt(anchor: Date, offsetMinutes: number): Date {
  return new Date(anchor.getTime() + offsetMinutes * 60_000);
}

export function deadlineFor(def: AnchorDef, anchor: Date, fire: Date): Date {
  return def.deadline.kind === 'anchor' ? new Date(anchor) : new Date(fire.getTime() + def.deadline.ms);
}

/** Is this instant inside the quiet window (site-local time)? Start inclusive, end exclusive. */
export function inQuietHours(at: Date, q: QuietHours, timeZone: string): boolean {
  const p = utcToZonedParts(at, timeZone);
  const m = p.hour * 60 + p.minute;
  const s = minutesOf(q.start);
  const e = minutesOf(q.end);
  return s < e ? m >= s && m < e : m >= s || m < e;
}

/** The first instant after `at` whose local time is the window's end (DST-correct). */
export function quietHoursEnd(at: Date, q: QuietHours, timeZone: string): Date {
  const p = utcToZonedParts(at, timeZone);
  const e = minutesOf(q.end);
  for (let addDays = 0; addDays <= 2; addDays += 1) {
    const day = new Date(Date.UTC(p.year, p.month - 1, p.day + addDays));
    const candidate = zonedPartsToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), Math.floor(e / 60), e % 60, timeZone);
    if (candidate.getTime() > at.getTime()) return candidate;
  }
  throw new Error('quietHoursEnd: no end found');
}

/** Human Spanish window, "21:00–08:00". */
export const quietHoursLabel = (q: QuietHours) => `${q.start}–${q.end}`;

// ── classification of a due occurrence ────────────────────────────────────────

/** Plain-Spanish reasons the Entregas log shows («¿por qué no recibió el recordatorio?»). */
export const REASON = {
  cancelled: 'La cita se canceló.',
  no_show: 'La cita se marcó como inasistencia.',
  completed: 'La cita ya se completó.',
  notCompleted: 'La cita ya no está completada.',
  moved: 'La cita cambió de hora.',
  gone: 'La cita ya no existe.',
  testData: 'Es un contacto de prueba; no se envía.',
  bookedLate: 'La cita se reservó después del momento del aviso.',
  startedBeforeSend: 'La cita ya empezó; el aviso no alcanzó a salir a tiempo.',
  windowPassed: 'Pasó el plazo de envío; el aviso no alcanzó a salir a tiempo.',
  quietSkip: (q: QuietHours) => `Caía en el horario de silencio (${quietHoursLabel(q)}).`,
  quietTooLate: (q: QuietHours) => `Caía en el horario de silencio (${quietHoursLabel(q)}) y al terminar ya era tarde.`,
} as const;

export function invalidStatusReason(def: AnchorDef, status: string): string | null {
  if (def.validStatuses.includes(status)) return null;
  if (status === 'cancelled') return REASON.cancelled;
  if (status === 'no_show') return REASON.no_show;
  if (status === 'completed') return REASON.completed;
  return REASON.notCompleted;
}

export interface OccurrenceFacts {
  status: string;
  createdAt: Date;
  anchor: Date;
  isTestData: boolean;
  timeZone: string;
}

export type OccurrenceDecision =
  | { kind: 'send'; fireAt: Date; sendAt: Date; deadline: Date }
  | { kind: 'cancelled'; fireAt: Date; deadline: Date; reason: string }
  | { kind: 'expired'; fireAt: Date; deadline: Date; reason: string };

/**
 * What to do with an occurrence that is due (fire_at ≤ now) and was never recorded. Order matters:
 * the most specific human reason wins (a cancelled appointment reads "se canceló", not "venció").
 */
export function decideOccurrence(def: AnchorDef, schedule: Schedule, f: OccurrenceFacts, now: Date): OccurrenceDecision {
  const fire = fireAt(f.anchor, schedule.offset_minutes);
  const deadline = deadlineFor(def, f.anchor, fire);
  const invalid = invalidStatusReason(def, f.status);
  if (invalid) return { kind: 'cancelled', fireAt: fire, deadline, reason: invalid };
  if (f.isTestData) return { kind: 'cancelled', fireAt: fire, deadline, reason: REASON.testData };
  if (schedule.skip_if_created_after_fire && f.createdAt.getTime() >= fire.getTime()) {
    return { kind: 'cancelled', fireAt: fire, deadline, reason: REASON.bookedLate };
  }
  if (deadline.getTime() <= now.getTime()) {
    return { kind: 'expired', fireAt: fire, deadline, reason: def.deadline.kind === 'anchor' ? REASON.startedBeforeSend : REASON.windowPassed };
  }
  // Catch-up after downtime sends NOW, so quiet hours are judged at the real send time.
  let sendAt = fire.getTime() > now.getTime() ? fire : now;
  const q = schedule.quiet_hours;
  if (q && inQuietHours(sendAt, q, f.timeZone)) {
    if (q.mode === 'skip') return { kind: 'cancelled', fireAt: fire, deadline, reason: REASON.quietSkip(q) };
    sendAt = quietHoursEnd(sendAt, q, f.timeZone);
    if (sendAt.getTime() >= deadline.getTime()) return { kind: 'cancelled', fireAt: fire, deadline, reason: REASON.quietTooLate(q) };
  }
  return { kind: 'send', fireAt: fire, sendAt, deadline };
}

/** "<entity>:<id>:<anchor µs UTC text>". The anchor text comes from SQL (µs precision) — never from
 *  a JS Date, which would truncate to ms and make a different key for the same occurrence. */
export function occurrenceKey(entity: ScheduledEntity, entityId: string, anchorText: string): string {
  return `${entity}:${entityId}:${anchorText}`;
}

// ── plain-Spanish sentence ────────────────────────────────────────────────────

/** "60 minutos", "2 horas", "1 día" — the largest exact unit, but an hour reads "60 minutos"
 *  (how a reminder is usually said). */
export function offsetAmountLabel(offsetMinutes: number): string {
  const abs = Math.abs(offsetMinutes);
  if (abs % 1440 === 0) return `${abs / 1440} ${abs === 1440 ? 'día' : 'días'}`;
  if (abs % 60 === 0 && abs >= 120) return `${abs / 60} horas`;
  return `${abs} ${abs === 1 ? 'minuto' : 'minutos'}`;
}

/** "60 minutos antes de que empiece la cita". */
export function scheduleSentence(s: Pick<Schedule, 'anchor' | 'offset_minutes'>): string {
  const def = anchorDef(s.anchor);
  return def ? `${offsetAmountLabel(s.offset_minutes)} ${def.label}` : offsetAmountLabel(s.offset_minutes);
}
