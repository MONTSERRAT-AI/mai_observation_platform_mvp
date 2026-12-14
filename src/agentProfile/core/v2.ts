import type { ProfilePayload } from '../schema.js';
import { sameSteps } from '../steps.js';
import { CORE_V1, type CoreDefinition, type CoreIssue, type CoreRenderContext } from './v1.js';
import { CORE_V2_TEMPLATE } from './v2Template.js';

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
 * Same as core@1: one site, the emoji only after a booking, today's step order, the legacy texts and
 * the tools.
 */

/** saas-3.6: a silence this long (since the last message of the history) counts as a new start. */
export const PRESENTATION_SILENCE_HOURS = 12;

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
  }),
  // handoffNotice: core@1's (one default text for every core, operator 2026-12-13).
});
