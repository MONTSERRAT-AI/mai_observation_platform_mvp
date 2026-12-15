/**
 * saas-3.4-0 — the reminder's buttons, as Gallery's n8n bot answers them today (workflow version of
 * 2026-12-07, nodes «Texto de confirmación» and «Contexto del botón»). PORTED VERBATIM: the same
 * texts, the same fallbacks, the same quirks. The golden test (src/scripts/agentProfileGolden.ts)
 * recomputes both from the data MAI's routes returned in each real run and compares them with what
 * n8n produced. Any change of wording is a new core version, never an edit here.
 *
 *   «Confirmo» (payload `confirm:<id>`) and /confirm answered 200 → confirmationReply(): a fixed text,
 *      no model.
 *   «Confirmo» and /confirm refused, or «Necesito cambiarla» (`change:<id>`) → buttonAgentTurn(): the
 *      text the Inbox shows and the agent's current message, with the appointment's context.
 */

export type ReminderButtonAction = 'confirm' | 'change';

/** What WhatsApp delivers for a template button tap: `messages[0].button`. */
export interface ReminderTap {
  payload?: string | null;
  /** The button's label as the client saw it («Confirmo», «Necesito cambiarla»). */
  text?: string | null;
}

/** The workflow's entry switch: a reminder button is a `button` message whose payload starts with
 *  `confirm:` or `change:`. Anything else is not a reminder tap. */
export function reminderTapAction(tap: ReminderTap | null | undefined): ReminderButtonAction | null {
  const payload = String(tap?.payload ?? '');
  if (payload.startsWith('confirm:')) return 'confirm';
  if (payload.startsWith('change:')) return 'change';
  return null;
}

/** The appointment id inside the payload, exactly as n8n cuts it (after the first «:», trimmed). */
export function reminderTapAppointmentId(tap: ReminderTap | null | undefined): string {
  const payload = String(tap?.payload ?? '');
  return payload.slice(payload.indexOf(':') + 1).trim();
}

/** The appointment as /confirm returns it (`body.appointment`): only what the reply reads. */
export interface ConfirmedAppointment {
  contact?: { name?: string | null } | null;
  start_label?: string | null;
}

/** «¡Gracias, Ana! Te esperamos a las 3:00 p. m.» — n8n's «Texto de confirmación». */
export function confirmationReply(appt: ConfirmedAppointment | null | undefined): string {
  const a = appt ?? {};
  const name = String((a.contact && a.contact.name) || '').trim().split(/\s+/)[0];
  const time = String(a.start_label || '').trim();
  // «3:00 p. m.» already ends in a period: none is added.
  return `${name ? `¡Gracias, ${name}!` : '¡Gracias!'} ${time ? `Te esperamos a las ${time}${time.endsWith('.') ? '' : '.'}` : 'Te esperamos.'}`;
}

/** One row of GET /appointments?active=true&compact=true (what «Cita del recordatorio» reads). */
export interface CompactAppointment {
  id?: string;
  service_name?: string | null;
  staff_name?: string | null;
  date_label?: string;
  start_label?: string;
  day?: string;
  time?: string;
}

/** Why /confirm refused, in the words the agent repeats to the client. */
export const CONFIRM_REFUSAL_REASON: Readonly<Record<string, string>> = {
  appointment_cancelled: 'la cita ya estaba cancelada',
  appointment_completed: 'la cita ya figura como realizada',
  appointment_no_show: 'la cita ya no está activa',
  appointment_in_past: 'la hora de la cita ya pasó',
  appointment_not_found: 'no encontramos esa cita en la agenda',
};
const TECHNICAL_REASON = 'hubo un problema técnico al confirmarla';

/** The reason for a refusal code; an unknown or absent code is a technical failure. */
export function confirmRefusalReason(code: string | null | undefined): string {
  return (code != null && Object.prototype.hasOwnProperty.call(CONFIRM_REFUSAL_REASON, code) ? CONFIRM_REFUSAL_REASON[code] : undefined) || TECHNICAL_REASON;
}

export interface ButtonAgentTurnInput {
  tap: ReminderTap;
  /** `change:` — the client's active appointments (compact). */
  appointments?: unknown;
  /** `confirm:` refused — /confirm's `error.code` (absent = a technical failure). */
  confirmErrorCode?: string | null;
}

/** n8n's «Contexto del botón»: what the Inbox shows, and the agent's current message. */
export function buttonAgentTurn(input: ButtonAgentTurnInput): { textoInbox: string; textoAgente: string } {
  const payload = String(input.tap.payload ?? '');
  const tapped = String(input.tap.text ?? '').trim();
  const appointmentId = reminderTapAppointmentId(input.tap);
  if (payload.startsWith('change:')) {
    const textoInbox = tapped || 'Necesito cambiarla';
    const list = input.appointments;
    const appt = Array.isArray(list) ? (list as CompactAppointment[]).find((a) => a && a.id === appointmentId) : null;
    if (appt) {
      const servicio = appt.service_name ? ` de ${appt.service_name}` : '';
      const artista = appt.staff_name ? ` con ${appt.staff_name}` : '';
      return {
        textoInbox,
        textoAgente: `El cliente tocó "${textoInbox}" en el recordatorio de su cita${servicio}${artista} del ${appt.date_label} a las ${appt.start_label} (dia_actual ${appt.day}, hora_actual ${appt.time}). Quiere cambiarla: consulta la disponibilidad para el mismo servicio${appt.staff_name ? ' y artista' : ''} y ofrécele horarios nuevos; muévela con reprogramar_cita solo cuando elija uno. Si lo que quiere es cancelarla, ayúdalo con eso.`,
      };
    }
    return {
      textoInbox,
      textoAgente: `El cliente tocó "${textoInbox}" en el recordatorio de una cita, pero esa cita ya no aparece entre sus citas activas. Revisa ver_mis_citas antes de responder y ayúdalo.`,
    };
  }
  const textoInbox = tapped || 'Confirmo';
  const reason = confirmRefusalReason(input.confirmErrorCode);
  return {
    textoInbox,
    textoAgente: `El cliente tocó "${textoInbox}" en el recordatorio de su cita, pero no se pudo confirmar: ${reason}. Díselo en una frase, con honestidad, y ofrécele ayuda (por ejemplo, agendar otra cita).`,
  };
}
