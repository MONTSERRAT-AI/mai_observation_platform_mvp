import { parseClockTime } from '../scheduling/timezone.js';

/**
 * saas-3.6 — CANCELLING IS AN ENGINE RULE, not a prompt wish (operator decision, 2026-12-14).
 *
 * cancelar_cita runs ONLY when both hold:
 *   1. the bot's previous message (the newest message before the customer's current one, and it is
 *      the bot's) asked to confirm cancelling THAT appointment: a question that talks about
 *      cancelling and points at that appointment — by its time and/or day, unambiguously among the
 *      customer's active appointments (with a single active appointment, «tu cita» is enough);
 *   2. the customer's current message is a yes.
 * Otherwise the engine does not cancel: the model reads `confirmation_required` with the exact
 * question to ask, and asks. Pure functions: the engine (src/engine/tools.ts) gathers the inputs.
 */

/** One active appointment as ver_mis_citas (compact) returns it: local day + 24 h time. */
export interface GuardAppointment {
  day: string;   // YYYY-MM-DD, the site's local day
  time: string;  // HH:MM, 24 h
}

export interface CancelGuardInput {
  /** The appointment the model wants to cancel (its args, matched to an active appointment). */
  target: GuardAppointment;
  /** All the customer's active appointments (the target among them). */
  active: GuardAppointment[];
  /** The text of the newest message before the current customer text, when the bot sent it; else null. */
  previousBotText: string | null;
  /** The customer's current message (a burst: every text, one per line). */
  currentText: string;
  /** Today in the site's time zone, YYYY-MM-DD (for «hoy», «mañana», «pasado mañana»). */
  today: string;
}

export type CancelGuardResult =
  | { ok: true }
  | { ok: false; reason: 'no_previous_question' | 'not_this_appointment' | 'not_a_yes' };

const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/** Lowercase, no accents, «p. m.» → «pm», «a. m.» → «am», single spaces. */
export function normalizeForGuard(text: string): string {
  return text
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/(?<![a-z])([ap])\s*\.?\s*m\b\.?/g, ' $1m ')
    .replace(/\s+/g, ' ')
    .trim();
}

const addDays = (day: string, n: number): string => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// An explicit clock overrides the fuzzy spoken forms, even for a single active
// appointment. A different or invalid time must never count as an unspecified one.
function explicitTimes(text: string): Array<string | null> {
  const normalized = text.replace(/\b(\d{1,2}(?::\d{2})?) de la (manana|tarde|noche)\b/g,
    (_, hour, period) => hour + (period === 'manana' ? ' am' : ' pm'));
  const clocks = normalized.match(/\b(?:\d{1,2}:\d{2}(?:\s*[ap]m)?|\d{1,2}\s*[ap]m)\b/g) ?? [];
  return clocks.map(parseClockTime);
}

/** Does the (normalized) text point at this time? «15:00», «3:00 pm», «3 pm», «a las 3», «3 de la tarde», «3 y media». */
export function mentionsTime(t: string, time: string): boolean {
  const clocks = explicitTimes(t);
  if (clocks.length) return clocks.includes(time);
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) return false;
  const h24 = Number(m[1]);
  const mm = m[2];
  const h12 = h24 % 12 || 12;
  const pats: string[] = [];
  if (mm === '00') {
    pats.push(`\\blas? ${h12}\\b(?!:)`);
    if (h24 === 12) pats.push('\\bmediodia\\b');
  }
  if (mm === '30') pats.push(`\\b${h12} y media\\b`);
  return pats.some((p) => new RegExp(p).test(t));
}

/** Does the (normalized) text point at this day? weekday, «16 de diciembre», «el 16», «hoy», «mañana», «pasado mañana». */
export function mentionsDay(t: string, day: string, today: string): boolean {
  const d = new Date(`${day}T12:00:00Z`);
  if (!Number.isFinite(d.getTime())) return false;
  const dom = d.getUTCDate();
  if (new RegExp(`\\b${WEEKDAYS[d.getUTCDay()]}\\b`).test(t)) return true;
  if (new RegExp(`\\b${dom} de ${MONTHS[d.getUTCMonth()]}\\b`).test(t) || new RegExp(`\\bel ${dom}\\b(?!:)`).test(t)) return true;
  if (day === today && /\bhoy\b/.test(t)) return true;
  const pasado = /\bpasado manana\b/.test(t);
  if (day === addDays(today, 2) && pasado) return true;
  // «mañana» the day — not «de/en/por la mañana» (the morning) nor «pasado mañana».
  const tomorrow = t.replace(/\b(de|en|por|esta|la) manana\b/g, ' ').replace(/\bpasado manana\b/g, ' ');
  if (day === addDays(today, 1) && /\bmanana\b/.test(tomorrow)) return true;
  return false;
}

/** Condition 1: the bot's previous message asked to confirm cancelling exactly this appointment. */
export function askedToCancel(previousBotText: string | null, target: GuardAppointment, active: GuardAppointment[], today: string): boolean | 'other' {
  if (!previousBotText) return false;
  const t = normalizeForGuard(previousBotText);
  if (!t.includes('?') || !/\b(cancel|anul)/.test(t)) return false;
  const clocks = explicitTimes(t);
  if (clocks.some(time => time !== target.time)) return 'other';
  const same = (a: GuardAppointment) => a.day === target.day && a.time === target.time;
  const list = active.some(same) ? active : [...active, target];
  // Score each appointment: its time counts more than its day (two the same day differ by time).
  const scored = list.map((a) => ({ a, s: (mentionsTime(t, a.time) ? 2 : 0) + (mentionsDay(t, a.day, today) ? 1 : 0) }));
  const best = Math.max(...scored.map((x) => x.s));
  if (best === 0) return list.length === 1; // «¿Confirmas que cancelo tu cita?» with a single active appointment
  const top = scored.filter((x) => x.s === best);
  if (top.length !== 1) return 'other';
  return same(top[0].a) ? true : 'other';
}

const AFFIRM = new Set([
  'si', 'sii', 'siii', 'sip', 'dale', 'ok', 'okay', 'okey', 'oki', 'listo', 'confirmo', 'confirmado', 'confirmada', 'correcto',
  'claro', 'exacto', 'vale', 'perfecto', 'hagale', 'hazlo', 'afirmativo', 'porfa', 'yes',
  // Only the forms that point back at the appointment asked about («cancélala»), never a fresh
  // request («cancela mi cita del…» must be asked first).
  'cancelala', 'cancelalo', 'cancelela', 'cancelarla',
]);
const AFFIRM_PHRASES = [/\bde una\b/, /\basi es\b/, /\bpor favor\b/, /👍|✅|👌/];
const NEGATIVE = [/\bno\b/, /\bnop\b/, /\bnel\b/, /\bespera\b/, /\bespere\b/, /\bmejor no\b/, /\btodavia no\b/, /\baun no\b/, /\bno la cancel/, /\bno cancel/];
const STRONG_NEGATIVE = [/\bespera\b/, /\bespere\b/, /\bmejor no\b/, /\btodavia no\b/, /\baun no\b/, /\bno la cancel/, /\bno cancel/, /\bno,? gracias\b/];

/** Condition 2: the customer's current message is a yes. «Sí, no puedo ir» is a yes (the reason); «no, la otra» is not. */
export function isYes(currentText: string): boolean {
  const t = normalizeForGuard(currentText);
  const tokens = t.split(/[^a-z0-9ñ]+/).filter(Boolean);
  const hasAffirm = tokens.some((w) => AFFIRM.has(w)) || AFFIRM_PHRASES.some((p) => p.test(currentText) || p.test(t));
  if (!hasAffirm) return false;
  if (STRONG_NEGATIVE.some((p) => p.test(t))) return false;
  const startsYes = tokens.length > 0 && AFFIRM.has(tokens[0]);
  return startsYes || !NEGATIVE.some((p) => p.test(t));
}

export function cancelGuard(input: CancelGuardInput): CancelGuardResult {
  const asked = askedToCancel(input.previousBotText, input.target, input.active, input.today);
  if (asked === false) return { ok: false, reason: 'no_previous_question' };
  if (asked === 'other') return { ok: false, reason: 'not_this_appointment' };
  if (!isYes(input.currentText)) return { ok: false, reason: 'not_a_yes' };
  return { ok: true };
}

/** What the model reads when the engine refuses: the exact question to ask, no cancellation claimed. */
export function confirmationRequiredBody(appt: { date_label?: string | null; start_label?: string | null; service_name?: string | null }): Record<string, unknown> {
  const when = [appt.date_label, appt.start_label ? `a las ${appt.start_label}` : null].filter(Boolean).join(' ');
  const pregunta = `¿Confirmas que cancelo tu cita${appt.service_name ? ` de ${appt.service_name}` : ''}${when ? ` del ${when}` : ''}?`;
  return {
    error: {
      code: 'confirmation_required',
      message: 'La cita NO se canceló. Solo se cancela cuando tu mensaje anterior pidió confirmar esa cita concreta y el cliente respondió que sí. Pregúntale ahora, con el día y la hora de la cita, y espera su respuesta. No digas que se canceló.',
      pregunta_sugerida: pregunta,
    },
  };
}
