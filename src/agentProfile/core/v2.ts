import type { ProfilePayload } from '../schema.js';
import { sameSteps } from '../steps.js';
import { CORE_V1, DEFAULT_HANDOFF_NOTICE, type CoreDefinition, type CoreIssue, type CoreRenderContext, type HandoffNoticeContext } from './v1.js';
import { reasonForLegacyCode } from '../escalation.js';
import { CORE_V2_TEMPLATE, STEP_3_V1 } from './v2Template.js';

/**
 * saas-3.6 — core@2: core@1 plus what the scenario evaluation (3.5) asked for. Changes, in plain words:
 *  - Greeting: in its first reply of a new conversation the bot greets and introduces itself in one
 *    short line and answers the request in the same message (the `presentate` block). After a silence
 *    of 12 hours or more in the same conversation it greets briefly, by name if known («¡Hola de
 *    nuevo, Kevin!»), WITHOUT introducing itself again (the `saluda_de_nuevo` block; operator
 *    2026-12-14). The engine decides both (src/agentProfile/userMessage.ts).
 *  - Address form: «espejo» (mirror) answers «usted» to a customer who writes «usted», «tú» otherwise;
 *    the configuration can still force «tu» or «usted».
 *  - The template edits in core/v2Template.ts: answer every question of the turn, hold the price when
 *    the customer haggles, say an impossible day/hour first, the handoff notice is the system's.
 *  - The handoff notice default needs no «tú» or «usted».
 *  - Last round (operator, 2026-12-14): data that is not in the tools, the business data or «Sobre el
 *    negocio» is never stated (the team confirms it); with the confirmation off, no «¿la reservo?»
 *    once everything is there; «me da igual» the barber = the available one, with concrete hours;
 *    «pasado mañana» is computed and said, asked only with real doubt; an answered question is not
 *    asked back.
 * Same as core@1: one site, the emoji only after a booking, today's step order, the legacy texts and
 * the tools.
 */

/** saas-3.6: a silence this long (since the last message of the history) counts as a new start. */
export const PRESENTATION_SILENCE_HOURS = 12;

/** Both modes of «pedir confirmación antes de agendar o reprogramar»: a different proposal always waits. */
const PROPUESTA_DISTINTA = 'En cualquier caso, si lo que vas a reservar es distinto a lo que pidió el cliente (otra hora, otro barbero o un día que tuviste que interpretar, como «el finde» o «pasado mañana» cuando hay duda), propónlo y espera a que lo acepte antes de escribir.';
/** saas-3.6 (operator, after the run following #209): with the option off, no «¿la reservo?» once everything is there (E01, E14, E23). */
export const SIN_CONFIRMACION_FINAL = 'Este negocio NO pide una confirmación final: en cuanto tengas servicio, día, hora libre, barbero (o que aceptó el que esté disponible) y nombre, agenda en ese mismo turno y cuéntale que quedó. No preguntes «¿te la reservo?», «¿te la agendo?», «¿la confirmo?» ni «¿quieres que la agende?», tampoco cuando pregunta «¿sí hay disponibilidad?» por la hora que ya pidió y no falta nada. Si aceptó el que esté disponible, el barbero que asigna la herramienta no cuenta como una propuesta distinta.';
export const CONFIRMACION_APAGADA = `${STEP_3_V1.replace(/^3\. /, '')} ${SIN_CONFIRMACION_FINAL} ${PROPUESTA_DISTINTA}`;
export const CONFIRMACION_ENCENDIDA = `Antes de escribir, debe existir consentimiento inequívoco para CREAR esa reserva con esos datos. Este negocio pide una confirmación final: con todo completo y la hora validada (servicio, día, hora, barbero y nombre), escribe un resumen en una sola frase y pregunta si la agendas; agenda solo después de un sí en el mensaje actual. Elegir una hora de las que ofreciste no reemplaza este resumen. Si falta el nombre, pídelo antes del resumen. Un sí anterior sigue vigente solo para la misma propuesta; cambiar fecha, hora, servicio, artista solicitado o beneficiario requiere un resumen nuevo. ${PROPUESTA_DISTINTA}`;
export const MOVER_APAGADA = 'Si el cliente ya dijo qué cita mover y a qué día y hora, y ese horario está libre, muévela sin pedir otra confirmación. Si el horario libre que encontraste es distinto al que pidió (otra hora, otro barbero u otro día), propónlo y espera a que lo acepte.';
export const MOVER_ENCENDIDA = 'Antes de mover, resume en una frase qué cita se mueve y a qué nuevo horario, y espera un sí en el mensaje actual. Si el horario libre que encontraste es distinto al que pidió, propónlo y espera a que lo acepte.';

/** The final check before each reply (the template's checklist), per mode. */
export const REVISION_APAGADA = 'Si ya tenía todos los datos para agendar y la hora pedida estaba libre, ¿agendé sin preguntar «¿te la reservo?»?';
export const REVISION_ENCENDIDA = 'Antes de agendar o mover, ¿escribí el resumen y recibí un sí en el mensaje actual?';

/** The handoff notice (saas-3.6): the first reply of a conversation greets; a complaint gets an apology. */
export const DISCULPA_QUEJA = 'Lamento mucho lo que pasó.';
/** The default handoff text after a greeting or an apology (without «Listo,»). */
export const DEFAULT_HANDOFF_NOTICE_AFTER_PREFIX = 'Una persona del equipo sigue con esta conversación por aquí apenas pueda.';
/** The configured greeting without its closing question («¿En qué te puedo ayudar?»). */
export function presentationLine(greeting: string): string {
  let t = greeting.trim();
  while (t.endsWith('?')) {
    const open = t.lastIndexOf('¿');
    if (open >= 0) { t = t.slice(0, open).trim(); continue; }
    const end = Math.max(t.lastIndexOf('.', t.length - 2), t.lastIndexOf('!', t.length - 2));
    t = end < 0 ? '' : t.slice(0, end + 1).trim();
  }
  return t;
}

const TRATO: Record<ProfilePayload['address_form'], string> = {
  tu: 'Trata siempre al cliente de tú.',
  usted: 'Trata siempre al cliente de usted, también en la despedida.',
  espejo: 'Trato: por defecto, de tú. Si el cliente te trata de usted (por ejemplo «¿usted me puede…?», «¿tiene…?», «le agradezco»), respóndele de usted en todo el mensaje y en el resto de la conversación, incluida la despedida («Que tenga un buen día»); no mezcles tú y usted.',
};

function legacy(payload: ProfilePayload) {
  if (!payload.legacy_overrides) throw new Error('core@2 needs legacy_overrides');
  return payload.legacy_overrides;
}

export const CORE_V2: CoreDefinition = Object.freeze({
  ...CORE_V1,
  version: 'core@2',
  template: CORE_V2_TEMPLATE,
  presentation: Object.freeze({ silenceHours: PRESENTATION_SILENCE_HOURS }),

  support(payload: ProfilePayload, opts: Parameters<CoreDefinition['support']>[1]): CoreIssue[] {
    const issues: CoreIssue[] = [];
    if (opts.activeSites !== 1) {
      issues.push({ code: 'core2_single_site', message: 'core@2 solo atiende negocios con una sede activa.' });
    }
    if (payload.emoji_policy !== 'despedida_tras_reserva') {
      issues.push({ code: 'core2_emoji_policy', message: 'core@2 solo permite el 😊 al despedirse tras reservar.' });
    }
    if (!sameSteps(payload.steps, opts.pack.defaultSteps)) {
      issues.push({ code: 'core2_fixed_steps', message: 'core@2 usa el orden de pasos de hoy; los pasos configurables llegan después.' });
    }
    if (!payload.legacy_overrides) {
      issues.push({ code: 'core2_legacy_texts', message: 'core@2 necesita los textos fijos (eslogan, ciudad, ejemplos de nombres).' });
    }
    return issues;
  },

  personality: Object.freeze({
    ...CORE_V1.personality,
    identidad: ({ payload, pack, business }: CoreRenderContext) => {
      const l = legacy(payload);
      return `Eres ${payload.assistant_name}, el recepcionista virtual de ${business.clientName}, ${pack.businessNoun} en ${l.ciudad}: ${l.slogan}. Atiendes por WhatsApp, en español, con calidez y profesionalismo. ${TRATO[payload.address_form]}`;
    },
    saludo: ({ payload }: CoreRenderContext) =>
      `Si la entrada trae presentate, es tu primer mensaje de esta conversación nueva: empieza con un saludo breve y preséntate en una sola línea corta, con tu nombre y el negocio, tomando la presentación de este saludo sin su pregunta final: "${payload.greeting}" En ese mismo mensaje, después de presentarte, responde lo que el cliente pidió. Si el mensaje SOLO saluda, responde: "${payload.greeting}" Si la entrada trae saluda_de_nuevo, el cliente vuelve a esta misma conversación después de un silencio largo: empieza con un saludo breve, con su nombre si lo conoces (por ejemplo "¡Hola de nuevo, Kevin!"), sin volver a presentarte, y en ese mismo mensaje responde lo que pidió. Si la entrada no trae presentate, no te vuelvas a presentar.`,
    confirmacion: ({ payload }: CoreRenderContext) => (payload.confirm_before_booking ? CONFIRMACION_ENCENDIDA : CONFIRMACION_APAGADA),
    confirmacion_mover: ({ payload }: CoreRenderContext) => (payload.confirm_before_booking ? MOVER_ENCENDIDA : MOVER_APAGADA),
    confirmacion_revision: ({ payload }: CoreRenderContext) => (payload.confirm_before_booking ? REVISION_ENCENDIDA : REVISION_APAGADA),
  }),

  /**
   * saas-3.6 (operator 2026-12-14): the escalation that happens in the bot's FIRST reply greets with
   * the configured presentation, and a complaint gets an apology, before the handoff text. With a
   * prefix, the default text drops its «Listo,» (it would follow an apology); a configured
   * handoff_message is kept as written.
   */
  handoffNotice(payload: ProfilePayload, ctx?: HandoffNoticeContext): string {
    const base = payload.handoff_message ?? DEFAULT_HANDOFF_NOTICE;
    const reason = ctx?.reasonCode ?? null;
    const complaint = reason !== null && (reason === 'queja' || reasonForLegacyCode(reason) === 'queja');
    const hello = ctx?.newConversation ? (presentationLine(payload.greeting) || `¡Hola! Soy ${payload.assistant_name}.`) : '';
    const prefix = [hello, complaint ? DISCULPA_QUEJA : ''].filter(Boolean);
    if (!prefix.length) return base;
    const tail = payload.handoff_message ? base : DEFAULT_HANDOFF_NOTICE_AFTER_PREFIX;
    return `${prefix.join(' ')} ${tail}`;
  },
});
