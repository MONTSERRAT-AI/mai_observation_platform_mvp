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
  staff_name?: string | null;
  service_name?: string | null;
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
const CLOCK = /\b(?:\d{1,2}:\d{2}(?:\s*[ap]m)?|\d{1,2}\s*[ap]m)\b/g;
function clockText(text: string): string {
  return text.replace(/\b(\d{1,2}(?::\d{2})?) de la (manana|tarde|noche)\b/g,
    (_, hour, period) => hour + (period === 'manana' ? ' am' : ' pm'));
}

function explicitTimes(text: string): Array<string | null> {
  return (clockText(text).match(CLOCK) ?? []).map(parseClockTime);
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

// A list before the question is context. Never infer consent from a choice,
// a negative question, multiple questions, or multiple cancellation requests.
function cancellationQuestion(message: string) {
  const parts = /^([^¿?]*)¿([^¿?]+)\?[^\p{L}\d¿?]*$/u.exec(message);
  const q = (parts?.[2] ?? (/^[^¿?]+\?$/.test(message) ? message.slice(0, -1) : '')).trim();
  const action = /^(?:(?:me )?(?:confirmas?|quieres?|deseas?|te gustaria|autorizas?|procedo a|puedo|debo) (?:que )?(?:quieres )?(?:te )?(?:la )?)?(?:cancel|anul)(?:o|ar|arla|arlo|e|emos)\b/;
  const ambiguous = /\b(?:no|o|cual|cuales|ambas|ambos|todas|todos|dos citas|las dos|ninguna|si|pero|excepto|menos|sin|citas|reservas|recordatorio|aviso|costo|cuesta|precio|cobro|penalidad|cargo|posible|gratis|multa)\b|\b(?:cambi|mov|reprogram|reagend)/;
  const noun = /^(?:me )?(?:confirmas?|autorizas?) la (?:cancelacion|anulacion) de\b/;
  if ((!action.test(q) && !noun.test(q)) || ambiguous.test(q) || /\b(?:cancelar|cancelo|anular|anulo) las 2\b/.test(q)) return null;
  const [cancel, keep, ...rest] = q.split(/\s+(?:y|e)\s+(?:mantener|mantengo|mantenga|conservar|conservo|conserve|dejar|dejo|deje)\s+/);
  if (rest.length || (keep && /\b(?:cancel|anul)/.test(keep))) return null;
  const generic = /\b(?:tu cita|tu reserva|la cancelo|la anulo|cancelarla|anularla)\b/.test(cancel);
  return { cancel: cancel.replace(action, '').replace(noun, '').trim(), keep, generic, hasContext: Boolean(parts?.[1].trim()) };
}

export function isCancellationQuestion(text: string): boolean {
  return cancellationQuestion(normalizeForGuard(text)) !== null;
}

// Intersect all the references in one clause. A correct time cannot override
// a contradictory date. An unparsed number must never fall back to «tu cita».
function candidates<T extends GuardAppointment>(clause: string, active: T[], today: string): T[] | null | 'ambiguous' {
  if (/\b(?:otra|otro|primera|segunda|ultima|anterior|siguiente|ayer|y(?! media\b))\b|\d[/-]\d/.test(clause)) return 'ambiguous';
  const clocks = explicitTimes(clause);
  if (clocks.includes(null)) return 'ambiguous';
  let rest = clockText(clause).replace(CLOCK, ' ');
  const spoken = rest.match(/\b(?:las? \d{1,2}(?: y media)?|mediodia)\b/g) ?? [];
  for (const hour of spoken) rest = rest.replace(hour, ' ');

  const dates = rest.match(/\b\d{1,2} de [a-z]+\b/g) ?? [];
  for (const date of dates) rest = rest.replace(date, ' ');
  const dayWords = /\b(?:pasado manana|hoy|manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|(?:del|el) \d{1,2})\b/g;
  rest = rest.replace(/\b(?:de la|por la|en la|esta) manana\b/g, ' ');
  // A shortened «miércoles 4» still supplies BOTH weekday and calendar day.
  rest = rest.replace(/\b(lunes|martes|miercoles|jueves|viernes|sabado|domingo) (\d{1,2})\b/g, '$1 el $2');
  const days = [...dates, ...(rest.match(dayWords) ?? [])];
  if (/\d/.test(rest.replace(dayWords, ' '))) return 'ambiguous';
  if (!days.length && !clocks.length && !spoken.length) return null;

  return active.filter(a =>
    days.every(d => mentionsDay(d.replace(/^del /, 'el '), a.day, today))
    && clocks.every(t => t === a.time)
    && spoken.every(t => (!t.endsWith(' y media') || a.time.endsWith(':30')) && mentionsTime(t, a.time)));
}

// Resolve labels only against the verified booking. An unrelated object
// («cancelar el recordatorio») or an unknown professional cannot grant consent.
function describesSlot(clause: string, slot: GuardAppointment): boolean {
  if (!slot.service_name && !slot.staff_name) return true; // historical day/time only
  const words = (s: string) => normalizeForGuard(s).replace(/[^\p{L}\d]+/gu, ' ').trim();
  let rest = ' ' + words(clause) + ' ';
  if (slot.staff_name) rest = rest.replace(' con ' + words(slot.staff_name) + ' ', ' ');
  if (slot.service_name) {
    const service = words(slot.service_name);
    rest = rest.replace(' ' + service + ' ', ' ');
    if (service.startsWith('corte ')) rest = rest.replace(' corte ', ' ');
  }
  const allowed = new Set(['tu', 'cita', 'reserva', 'turno', 'de', 'del', 'el', 'la', 'las', 'a', 'al',
    'para', 'hoy', 'manana', 'pasado', 'am', 'pm', 'tarde', 'noche', 'mediodia', 'en', 'por', 'y', 'media',
    ...WEEKDAYS, ...MONTHS]);
  return rest.trim().split(/\s+/).every(w => !w || /^\d+$/.test(w) || allowed.has(w));
}

/** Resolve the question once against the whole list. A missing target never
 * becomes the remaining booking. Keep ambiguous and absent outcomes separate. */
export function cancellationTarget<T extends GuardAppointment>(previous: string, active: T[], today: string):
  T | 'ambiguous' | 'absent' | 'unspecified' | 'unrelated' {
  const message = normalizeForGuard(previous);
  if (!message.includes('?') || !/\b(cancel|anul)/.test(message)) return 'unrelated';
  const q = cancellationQuestion(message);
  if (!q) return 'ambiguous';
  let matches = candidates(q.cancel, active, today);
  if (matches === 'ambiguous') return 'ambiguous';
  if (!matches) {
    if (q.keep || q.hasContext || !q.generic)
      return 'ambiguous';
    if (active.length > 1) return 'unspecified';
    matches = active;
  }
  if (!matches.length) return 'absent';
  if (matches.length !== 1) return 'ambiguous';
  const [chosen] = matches;
  if (!describesSlot(q.cancel, chosen)) return 'ambiguous';
  if (q.keep) {
    const other = /^(?:la )?otra$/.test(q.keep);
    const kept = other ? active.filter(a => a !== chosen) : candidates(q.keep, active, today);
    if (kept === 'ambiguous' || kept?.length !== 1 || kept[0] === chosen || (!other && !describesSlot(q.keep, kept[0]))) return 'ambiguous';
  }
  return chosen;
}

/** Condition 1: the bot's previous message asked to confirm cancelling exactly this appointment. */
export function askedToCancel(previousBotText: string | null, target: GuardAppointment, active: GuardAppointment[], today: string): boolean | 'other' {
  if (!previousBotText) return false;
  const result = cancellationTarget(previousBotText, active, today);
  if (result === 'unrelated' || result === 'unspecified') return false;
  return typeof result !== 'string' && result.day === target.day && result.time === target.time ? true : 'other';
}

const AFFIRM = new Set([
  'si', 'sii', 'siii', 'sip', 'dale', 'ok', 'okay', 'okey', 'oki', 'listo', 'confirmo', 'confirmado', 'confirmada', 'correcto',
  'claro', 'exacto', 'vale', 'perfecto', 'hagale', 'hazlo', 'afirmativo', 'porfa', 'yes',
  // Only the forms that point back at the appointment asked about («cancélala»), never a fresh
  // request («cancela mi cita del…» must be asked first).
  'cancelala', 'cancelalo', 'cancelela', 'cancelarla',
]);

/** A yes must stand on its own. Do not strip a correction, condition or
 * request to move the booking just because the reply starts with «sí». */
export function isYes(currentText: string): boolean {
  const t = normalizeForGuard(currentText);
  if (/[¿?👎❌✋🚫]/u.test(t)) return false;
  const words = t.replace(/👍|✅|👌/gu, ' si ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .replace(/\b(?:de una|asi es)\b/g, 'si')
    .replace(/\bpor favor\b/g, 'porfa')
    .replace(/\bconfirmo que (?:la )?cancel(?:es|en)\b/g, 'confirmo')
    .replace(/\bno puedo (?:ir|asistir|llegar)\b$/, '').trim().split(/\s+/);
  return words.some(w => AFFIRM.has(w) && w !== 'porfa') && words.every(w => AFFIRM.has(w) || w === 'gracias');
}

export function cancelGuard(input: CancelGuardInput): CancelGuardResult {
  const asked = askedToCancel(input.previousBotText, input.target, input.active, input.today);
  if (asked === false) return { ok: false, reason: 'no_previous_question' };
  if (asked === 'other') return { ok: false, reason: 'not_this_appointment' };
  if (!isYes(input.currentText)) return { ok: false, reason: 'not_a_yes' };
  return { ok: true };
}

/** What the model reads when the engine refuses: the exact question to ask, no cancellation claimed. */
export function confirmationRequiredBody(appt: { date_label?: string | null; start_label?: string | null; service_name?: string | null; staff_name?: string | null }) {
  const when = [appt.date_label, appt.start_label ? `a las ${appt.start_label}` : null].filter(Boolean).join(' ');
  const pregunta = `¿Confirmas que cancelo tu cita${appt.service_name ? ` de ${appt.service_name}` : ''}${when ? ` del ${when}` : ''}${appt.staff_name ? ` con ${appt.staff_name}` : ''}?`;
  return {
    error: {
      code: 'confirmation_required',
      message: 'La cita NO se canceló. Solo se cancela cuando tu mensaje anterior pidió confirmar esa cita concreta y el cliente respondió que sí. Si quiere cancelar, pregunta solo por esa cita con día, hora y barbero. Espera su respuesta. No digas que se canceló.',
      pregunta_sugerida: pregunta,
    },
  };
}
