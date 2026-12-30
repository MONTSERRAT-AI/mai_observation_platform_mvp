import { ESCALATION_REASON_INFO, LEGACY_REASON_CODES } from '../agentProfile/escalation.js';

/**
 * saas-5a — THE TURN LOG IN PLAIN WORDS, for the «Turnos del asistente» page (MAI staff only).
 *
 * Pure functions, no database: the outcome of a turn (status + kind + steps → a label, a tone and a
 * reason), the error codes the engine writes (src/engine/*), the 13 tools, and short summaries of
 * what a tool was asked and what it answered. The page shows these; the code and the raw payloads
 * stay inside «Detalle técnico».
 *
 * Words follow the screen rule of the app: Spanish, sentence case, no jargon in labels.
 */

/** A turn is «lento» past this, from the customer's last message (the same number as the slow alert, operator 2026-12-16). */
export const SLOW_TURN_MS = 40_000;

export type Tone = 'ok' | 'warn' | 'fail' | 'muted';

export interface StepLite {
  kind: string;
  name: string;
  ok: boolean;
  error_code: string | null;
  simulated?: boolean | null;
  /** escalar_a_humano's arguments (JSON text), would_escalate's reason_code — only for escalation steps. */
  arguments?: string | null;
  reason_code?: string | null;
  handoff_notice?: boolean | null;
}

export interface OutcomeInput {
  kind: string;
  status: string;
  errorCode: string | null;
  steps: StepLite[];
}

export interface Outcome {
  /** One short label: «Respondió», «Pasó a una persona», «Falló»… */
  label: string;
  tone: Tone;
  /** Why, in a sentence, or null. */
  reason: string | null;
  /** The turn handed the conversation to a person (live), or would have (shadow). */
  handedOver: boolean;
  failed: boolean;
  notAnswered: boolean;
}

const SKIP_REASON: Record<string, string> = {
  not_bot: 'Una persona ya atendía la conversación.',
  switch_off: 'El asistente ya no atendía a este cliente (volvió a n8n).',
  no_reply: 'El asistente decidió no escribir nada.',
  no_customer_text: 'No había texto del cliente para responder.',
  conversation_hourly_cap: 'La conversación pasó el tope de turnos por hora.',
  not_owner: 'La conversación ya no es de este cliente.',
  conversation_not_found: 'La conversación ya no existe.',
  unreadable: 'No se pudo leer quién atiende; respondió n8n.',
  channel_unavailable: 'El cliente no tiene una conexión de WhatsApp lista.',
  engine_unavailable: 'El asistente no estaba disponible para este cliente.',
};

/** Error codes the engine writes, in plain words (what happened, never a provider's raw text). */
const ERROR_WORDS: Record<string, string> = {
  turn_timeout: 'El asistente tardó más de 120 s y no respondió.',
  max_rounds: 'El asistente siguió consultando herramientas sin llegar a una respuesta.',
  model_rate_limited: 'OpenAI estaba saturado y no atendió a tiempo.',
  model_timeout: 'OpenAI no respondió a tiempo.',
  model_network: 'No hubo conexión con OpenAI.',
  model_quota: 'La cuenta de OpenAI se quedó sin saldo o llegó a su límite.',
  model_server: 'OpenAI tuvo un error de su lado.',
  model_bad_response: 'OpenAI devolvió una respuesta que no se pudo leer.',
  model_blocked: 'Staging no deja salir hacia OpenAI para este cliente.',
  model_aborted: 'El turno se detuvo a mitad de la llamada a OpenAI.',
  model_bad_request: 'OpenAI rechazó la consulta del asistente.',
  model_auth: 'La clave de OpenAI del asistente no es válida.',
  model_not_configured: 'El asistente no tiene clave de OpenAI configurada.',
  profile_missing: 'El cliente no tiene una configuración del asistente publicada.',
  business_missing: 'Faltan los datos del negocio (servicios, horarios o sede).',
  context_unavailable: 'No se pudo cargar el historial de la conversación.',
  engine_error: 'Error interno del asistente.',
  lease_expired: 'El asistente se detuvo a mitad del turno (reinicio o caída).',
  stuck: 'El turno quedó atascado más de 3 minutos.',
  stale: 'El mensaje llegó hace más de 60 minutos: no se responde tan tarde.',
  client_daily_budget: 'El cliente llegó a su presupuesto diario de IA.',
  conversation_hourly_cap: 'La conversación pasó el tope de turnos por hora.',
  send_unconfirmed: 'No sabemos si el mensaje llegó: Meta no lo confirmó. No se reenvía.',
  send_outcome_unknown: 'No sabemos si el mensaje llegó: Meta no lo confirmó. No se reenvía.',
  no_wamid: 'Meta aceptó el envío pero no devolvió el id del mensaje.',
  recipient_unsupported: 'WhatsApp no permite escribirle a este cliente desde aquí.',
  recipient_not_allowed: 'En staging solo se escribe a los teléfonos de prueba.',
  meta_not_configured: 'Meta no está configurado en este entorno: no se envió.',
  channel_unavailable: 'El cliente no tiene una conexión de WhatsApp lista para enviar.',
  authorization_revoked: 'Meta revocó o venció la autorización de la conexión.',
  outside_window: 'Pasaron más de 24 horas desde el último mensaje del cliente: WhatsApp no deja enviar texto libre.',
  invalid_text: 'La respuesta no era un texto válido para WhatsApp.',
  handoff_notice_failed: 'El aviso de que sigue una persona no se pudo enviar.',
  invalid_arguments: 'El asistente llamó una herramienta con datos mal formados.',
  unknown_tool: 'El asistente pidió una herramienta que no existe.',
  module_disabled: 'El módulo que necesita esa herramienta está apagado para el cliente.',
  confirmation_required: 'Faltaba que el cliente confirmara antes de hacerlo.',
  appointment_not_found: 'No se encontró la cita.',
  not_found: 'No se encontró lo que pidió.',
  presence_error: 'No se pudo mostrar «escribiendo…» (no afecta la respuesta).',
};

export function errorWords(code: string | null | undefined): string | null {
  if (!code) return null;
  if (ERROR_WORDS[code]) return ERROR_WORDS[code];
  if (code.startsWith('model_')) return 'La llamada a OpenAI falló.';
  if (code.startsWith('enqueue_')) return 'El turno no se pudo poner en cola.';
  return 'Algo falló. El detalle técnico está abajo.';
}

/** An escalation reason code (the bot's free code, a legacy code or a system one) in words. */
export function reasonWords(code: string | null | undefined): string | null {
  if (!code) return null;
  const known = (ESCALATION_REASON_INFO as Record<string, { label: string }>)[code];
  if (known) return known.label;
  const legacy = LEGACY_REASON_CODES[code];
  if (legacy) return ESCALATION_REASON_INFO[legacy].label;
  const common: Record<string, string> = { complaint: 'Queja', price_negotiation: 'Precio especial', user_requested: 'Pidió una persona' };
  return common[code] ?? code.replace(/_/g, ' ');
}

function parseJson(text: string | null | undefined): unknown {
  if (typeof text !== 'string' || !text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** The escalation reason the steps of a turn carry (the bot's tool, the shadow rule, the promise). */
export function escalationReasonOf(steps: StepLite[]): string | null {
  for (const s of steps) {
    if (s.kind !== 'tool_call' || !s.ok) continue;
    if (s.name === 'escalar_a_humano') {
      const a = parseJson(s.arguments) as Record<string, unknown> | null;
      if (a && typeof a.reason_code === 'string') return a.reason_code;
      return 'persona_solicitada';
    }
    if (s.name === 'handoff_promise') return 'promesa_de_paso';
    if (s.name === 'would_escalate' && s.reason_code) return s.reason_code;
  }
  return null;
}

const HANDED_OVER_LIVE = new Set(['escalated', 'stale', 'capped', 'failed', 'unknown']);
const FAILED_STATUSES = new Set(['failed', 'unknown', 'capped']);
const NOT_ANSWERED = new Set(['superseded', 'skipped_mode']);
const STATUS_REASON: Record<string, string> = { stale: 'respuesta_tardia', capped: 'tope_de_uso', failed: 'error_tecnico', unknown: 'error_tecnico' };

/** Did a shadow turn's steps record that it WOULD have handed over (simulated escalation, or a rule)? */
function wouldEscalate(steps: StepLite[]): boolean {
  return steps.some((s) => s.kind === 'tool_call' && s.ok
    && (s.name === 'would_escalate' || ((s.name === 'escalar_a_humano' || s.name === 'handoff_promise') && s.simulated === true)));
}

/** The outcome of one turn, in words. */
export function outcomeOf(t: OutcomeInput): Outcome {
  const shadow = t.kind === 'shadow';
  const sendFailed = t.steps.some((s) => s.kind === 'send' && s.name === 'whatsapp.send' && !s.ok);
  const failed = FAILED_STATUSES.has(t.status) || sendFailed || t.errorCode === 'handoff_notice_failed';
  const handedOver = shadow ? wouldEscalate(t.steps) : HANDED_OVER_LIVE.has(t.status);
  const notAnswered = NOT_ANSWERED.has(t.status);
  const reasonCode = escalationReasonOf(t.steps) ?? STATUS_REASON[t.status] ?? null;
  const base = { failed, handedOver, notAnswered };
  switch (t.status) {
    case 'sent':
      return { ...base, label: 'Respondió', tone: 'ok', reason: null };
    case 'drafted':
      if (shadow && handedOver) return { ...base, label: 'Borrador: habría pasado a una persona', tone: 'warn', reason: reasonWords(reasonCode) };
      return { ...base, label: shadow ? 'Borrador (sombra)' : 'Borrador (no se envió)', tone: 'muted', reason: shadow ? null : 'Este cliente todavía no tiene permiso para enviar.' };
    case 'escalated':
      return { ...base, label: 'Pasó a una persona', tone: 'warn', reason: reasonWords(reasonCode) };
    case 'superseded':
      return { ...base, label: 'No respondió', tone: 'muted', reason: 'Llegó otro mensaje y se unió al turno siguiente.' };
    case 'skipped_mode':
      return { ...base, label: 'No respondió', tone: 'muted', reason: SKIP_REASON[t.errorCode ?? ''] ?? errorWords(t.errorCode) };
    case 'failed':
      return { ...base, label: shadow ? 'Falló (sombra)' : 'Falló · pasó a una persona', tone: 'fail', reason: errorWords(t.errorCode) };
    case 'unknown':
      return { ...base, label: 'Envío sin confirmar · pasó a una persona', tone: 'fail', reason: errorWords(t.errorCode ?? 'send_unconfirmed') };
    case 'stale':
      return { ...base, label: shadow ? 'Mensaje atrasado (sombra)' : 'Mensaje atrasado · pasó a una persona', tone: 'warn', reason: errorWords('stale') };
    case 'capped':
      return { ...base, label: shadow ? 'Tope de uso (sombra)' : 'Tope de uso · pasó a una persona', tone: 'fail', reason: errorWords(t.errorCode ?? 'client_daily_budget') };
    case 'waiting':
    case 'running':
    case 'sending':
      return { ...base, label: 'En curso', tone: 'muted', reason: null };
    default:
      return { ...base, label: t.status, tone: 'muted', reason: null };
  }
}

/** The 13 tools (and the engine's own steps), as what the assistant DID. */
const TOOL_LABEL: Record<string, string> = {
  buscar_cliente: 'Buscó al cliente',
  ver_servicios: 'Consultó los servicios',
  ver_disponibilidad: 'Consultó la disponibilidad',
  ver_disponibilidad_barbero: 'Consultó la disponibilidad de un profesional',
  agendar_cita: 'Agendó una cita',
  ver_mis_citas: 'Consultó las citas del cliente',
  cancelar_cita: 'Canceló una cita',
  reprogramar_cita: 'Movió una cita',
  guardar_datos_cliente: 'Guardó los datos del cliente',
  ver_estado_artista: 'Consultó si un profesional está disponible',
  ver_barberos: 'Consultó los profesionales',
  marcar_calificado: 'Marcó al cliente como interesado',
  escalar_a_humano: 'Pasó la conversación a una persona',
  handoff_promise: 'Prometió que sigue una persona',
  would_escalate: 'Habría pasado la conversación a una persona',
  reminder_tap: 'Atendió un toque del recordatorio',
  reminder_change: 'El cliente pidió cambiar su cita desde el recordatorio',
};

export function toolLabel(name: string): string {
  return TOOL_LABEL[name] ?? name.replace(/_/g, ' ');
}

const ARG_LABEL: Record<string, string> = {
  servicio: 'servicio', fecha_desde: 'desde', fecha_hasta: 'hasta', barbero: 'profesional', dia: 'día', hora: 'hora',
  nombre_cliente: 'nombre', telefono_de_la_persona: 'teléfono', motivo: 'motivo', dia_actual: 'día actual', hora_actual: 'hora actual',
  nuevo_dia: 'día nuevo', nueva_hora: 'hora nueva', nuevo_barbero: 'profesional nuevo', nombre: 'nombre', email: 'correo',
  barbero_estado: 'profesional', fecha_estado: 'fecha', servicio_equipo: 'servicio', servicio_calificado: 'servicio',
  plazo_calificado: 'cuándo', reason_code: 'motivo', detail: 'detalle',
};

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** «servicio: Corte clásico · desde: 2026-12-15» from a tool's JSON arguments. */
export function summarizeArguments(args: unknown, max = 220): string | null {
  const obj = typeof args === 'string' ? parseJson(args) : args;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return typeof args === 'string' && args.trim() ? clip(args.trim(), max) : null;
  const parts = Object.entries(obj as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => {
      const label = ARG_LABEL[k] ?? k.replace(/_/g, ' ');
      const value = k === 'reason_code' && typeof v === 'string' ? (reasonWords(v) ?? v) : typeof v === 'object' ? JSON.stringify(v) : String(v);
      return `${label}: ${value}`;
    });
  return parts.length ? clip(parts.join(' · '), max) : null;
}

const NOUN: Record<string, [string, string]> = {
  slots: ['horario', 'horarios'], available_slots: ['horario', 'horarios'], days: ['día', 'días'], services: ['servicio', 'servicios'],
  staff: ['profesional', 'profesionales'], appointments: ['cita', 'citas'], alternatives: ['alternativa', 'alternativas'],
  contacts: ['contacto', 'contactos'], sites: ['sede', 'sedes'], results: ['resultado', 'resultados'],
};
const SINGLE: Record<string, string> = { appointment: 'la cita', contact: 'el contacto', conversation: 'la conversación', opportunity: 'la oportunidad' };

/** What a tool answered, in one line: «3 horarios», «Error: …», «Simulado…». */
export function summarizeOutput(output: unknown, simulated = false, max = 220): string | null {
  if (simulated) return 'Simulado: en borrador no se escribe nada.';
  const obj = typeof output === 'string' ? parseJson(output) : output;
  if (obj === null || obj === undefined) return typeof output === 'string' && output.trim() ? clip(output.trim(), max) : null;
  if (Array.isArray(obj)) return obj.length === 1 ? '1 resultado' : `${obj.length} resultados`;
  if (typeof obj !== 'object') return clip(String(obj), max);
  const o = obj as Record<string, unknown>;
  const err = o.error as Record<string, unknown> | undefined;
  if (err && typeof err === 'object') return clip(`Error: ${typeof err.message === 'string' ? err.message : String(err.code ?? '')}`, max);
  const parts: string[] = [];
  const windows = availabilityWords(o);
  if (windows) parts.push(windows);
  // Only keys with words of their own: a raw key («start_windows_truncated: false») never reaches the page.
  for (const [k, v] of Object.entries(o)) {
    if (Array.isArray(v) && NOUN[k]) parts.push(`${v.length} ${v.length === 1 ? NOUN[k][0] : NOUN[k][1]}`);
    else if (SINGLE[k] && v && typeof v === 'object') parts.push(`devolvió ${SINGLE[k]}`);
    else if (k === 'nota' && typeof v === 'string' && v.trim()) parts.push(`nota: ${v.trim()}`);
  }
  return parts.length ? clip(parts.join(' · '), max) : 'Devolvió datos (el detalle está abajo).';
}

/** ver_disponibilidad / ver_disponibilidad_barbero: «Hay cupo el jueves, 24 de diciembre, de 9:00 a. m. a 5:00 p. m.». */
function availabilityWords(o: Record<string, unknown>): string | null {
  if (!o.has_availability || typeof o.has_availability !== 'object') return null;
  const windows = (Array.isArray(o.start_windows) ? o.start_windows : []) as Array<Record<string, unknown>>;
  const said = windows.filter((w) => typeof w.date_label === 'string' && typeof w.from_label === 'string' && typeof w.until_label === 'string')
    .slice(0, 2).map((w) => `${w.date_label}${typeof w.staff_name === 'string' && w.staff_name ? ` con ${w.staff_name}` : ''}, de ${w.from_label} a ${w.until_label}`);
  if (said.length) return `Hay cupo el ${said.join('; el ')}${windows.length > 2 ? ` (y ${windows.length - 2} más)` : ''}`;
  return Object.values(o.has_availability as Record<string, unknown>).some(Boolean) ? 'Hay cupo' : 'Sin cupo en esas fechas';
}

/** «6,1 s», «850 ms», «2 min 05 s». */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m} min ${String(s).padStart(2, '0')} s`;
}

/** «0,0031 USD» (4 decimals under a dollar, 2 above). */
export function formatUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return '—';
  const v = usd >= 1 ? usd.toFixed(2) : usd.toFixed(4);
  return `${v.replace('.', ',')} USD`;
}

/** The customer's number with its middle hidden («+57 300 *** 4411»); a BSUID or other ref is cut. */
export function maskRef(ref: string | null | undefined): string {
  const r = (ref ?? '').trim();
  const digits = r.replace(/\D/g, '');
  if (/^\+?\d{8,15}$/.test(r.replace(/\s/g, ''))) {
    const cc = digits.length > 10 ? digits.slice(0, digits.length - 10) : '';
    const rest = digits.slice(cc.length);
    return `${cc ? `+${cc} ` : ''}${rest.slice(0, 3)} *** ${rest.slice(-4)}`;
  }
  if (!r) return 'Sin identificar';
  return 'Cliente sin número (usuario de WhatsApp)';
}
