import type { BusinessSnapshot } from '../business.js';
import type { VerticalPack } from '../packs/barberia.js';
import { ABOUT_TOPICS, ABOUT_TOPIC_LABEL, type About, type ProfilePayload } from '../schema.js';
import { sameSteps } from '../steps.js';
import { CON_PARA_TU, DATOS_RESERVA_HOY } from './v1PersonalityText.js';
import { CORE_V1_TEMPLATE } from './v1Template.js';
import { CORE_V1_TOOLS, type CoreToolDef } from './v1Tools.js';

/**
 * saas-3.3 — core@1 (design saas-1 §8.0): today's prompt of Gallery, split into the four layers phase
 * 0 classified (saas-0 §5.2), with slots for each client's data. It renders exactly what Gallery's bot
 * reads today, so it only accepts today's values: one site, «tú», the emoji only after a booking, the
 * fixed step order and the legacy texts. Anything else is refused at publish (support()) and at
 * assembly, and waits for core@2 (version 2: configurable steps, «usted», several sites, D6).
 */

export type CoreIssue = { code: string; message: string };

/** 'confirmacion', 'confirmacion_mover' and 'confirmacion_revision' (saas-3.6) only have a slot in core@2's template; core@1 renders them empty. */
export const PERSONALITY_KEYS = ['titulo', 'identidad', 'emojis', 'saludo', 'con_para', 'datos_reserva', 'confirmacion', 'confirmacion_mover', 'confirmacion_revision'] as const;
export type PersonalityKey = (typeof PERSONALITY_KEYS)[number];

export interface HandoffNoticeContext {
  /** Nobody but the customer has written in this conversation before this notice. */
  newConversation?: boolean;
  /** The escalation's reason code, as stored (closed list or a legacy code). */
  reasonCode?: string | null;
}

export interface CoreRenderContext {
  payload: ProfilePayload;
  pack: VerticalPack;
  business: BusinessSnapshot;
}

export interface CoreDefinition {
  version: string;
  template: string;
  /** What this core cannot render for this payload; empty = renderable. */
  support(payload: ProfilePayload, opts: { activeSites: number; pack: VerticalPack }): CoreIssue[];
  personality: Readonly<Record<PersonalityKey, (ctx: CoreRenderContext) => string>>;
  /** The «Sobre el negocio» section ('' when nothing is filled in). */
  about(about: About): string;
  /** The example staff names the slots ⟦ejemplo_1⟧ / ⟦ejemplo_2⟧ take. */
  examples(payload: ProfilePayload): [string, string];
  /** The address the single-site sentence states. */
  siteAddress(payload: ProfilePayload, business: BusinessSnapshot): string;
  /** saas-3.4b: the tools the model sees, with slots (assembleTools fills them). */
  tools: readonly CoreToolDef[];
  /** The example staff name the slot ⟦ejemplo_herramienta⟧ takes. */
  toolExample(payload: ProfilePayload): string;
  /**
   * saas-3.6: the text the engine sends when it hands the conversation to a person. `ctx` (core@2):
   * whether the bot had not written in this conversation yet, and the escalation's reason code.
   */
  handoffNotice(payload: ProfilePayload, ctx?: HandoffNoticeContext): string;
  /**
   * saas-3.6 (core@2): when the turn carries the `presentate` block — the bot has not written in this
   * conversation yet, or the history's last message is this many hours old. Absent (core@1) = never.
   */
  presentation?: { silenceHours: number };
}

/**
 * saas-3.6: the default handoff notice (operator 2026-12-13, same text in every core; neither «tú» nor
 * «usted»). It promises no immediacy and that nobody has written yet
 * (core: «No prometas atención inmediata ni que alguien ya lo contactó»).
 */
export const DEFAULT_HANDOFF_NOTICE = 'Listo, una persona del equipo sigue con esta conversación por aquí apenas pueda.';

function legacy(payload: ProfilePayload) {
  if (!payload.legacy_overrides) throw new Error('core@1 needs legacy_overrides');
  return payload.legacy_overrides;
}

function aboutSection(about: About): string {
  const lines: string[] = [];
  for (const t of ABOUT_TOPICS) {
    const v = about[t];
    if (v) lines.push(`- ${ABOUT_TOPIC_LABEL[t]}: ${v}`);
  }
  for (const l of about.enlaces) lines.push(`- ${l.etiqueta}: ${l.url}`);
  for (const o of about.otros) lines.push(`- ${o.tema}: ${o.respuesta}`);
  return lines.length ? `## Sobre el negocio\n${lines.join('\n')}\n\n` : '';
}

export const CORE_V1: CoreDefinition = Object.freeze({
  version: 'core@1',
  template: CORE_V1_TEMPLATE,

  support(payload: ProfilePayload, opts: { activeSites: number; pack: VerticalPack }): CoreIssue[] {
    const issues: CoreIssue[] = [];
    if (opts.activeSites !== 1) {
      issues.push({ code: 'core1_single_site', message: 'core@1 solo atiende negocios con una sede activa; varias sedes llegan con core@2.' });
    }
    if (payload.address_form !== 'tu') {
      issues.push({ code: 'core1_address_form', message: 'core@1 solo trata de «tú»; «usted» llega con core@2.' });
    }
    if (payload.emoji_policy !== 'despedida_tras_reserva') {
      issues.push({ code: 'core1_emoji_policy', message: 'core@1 solo permite el 😊 al despedirse tras reservar.' });
    }
    if (!sameSteps(payload.steps, opts.pack.defaultSteps)) {
      issues.push({ code: 'core1_fixed_steps', message: 'core@1 usa el orden de pasos de hoy; los pasos configurables llegan con core@2.' });
    }
    if (!payload.legacy_overrides) {
      issues.push({ code: 'core1_legacy_texts', message: 'core@1 necesita los textos fijos de hoy (eslogan, ciudad, ejemplos de nombres).' });
    }
    if (payload.confirm_before_booking) {
      issues.push({ code: 'core1_confirm_option', message: 'core@1 no tiene la opción de pedir confirmación antes de agendar; llega con core@2.' });
    }
    return issues;
  },

  personality: Object.freeze({
    titulo: ({ payload, business }: CoreRenderContext) =>
      `# System Prompt — ${payload.assistant_name}, recepcionista virtual de ${business.clientName} — QA v1`,
    identidad: ({ payload, pack, business }: CoreRenderContext) => {
      const l = legacy(payload);
      return `Eres ${payload.assistant_name}, el recepcionista virtual de ${business.clientName}, ${pack.businessNoun} en ${l.ciudad}: ${l.slogan}. Atiendes por WhatsApp, en español, con tuteo natural, calidez y profesionalismo.`;
    },
    emojis: () => ' No uses emojis salvo un 😊 opcional al despedirte después de una reserva exitosa.',
    saludo: ({ payload }: CoreRenderContext) =>
      `Si el mensaje SOLO saluda, responde: "${payload.greeting}" Si ya te presentaste en esta conversación, omite la presentación.`,
    con_para: () => CON_PARA_TU,
    datos_reserva: () => DATOS_RESERVA_HOY,
    confirmacion: () => '',
    confirmacion_mover: () => '',
    confirmacion_revision: () => '',
  }),

  about: aboutSection,

  examples(payload: ProfilePayload): [string, string] {
    const [a, b] = legacy(payload).ejemplos_profesionales;
    return [a, b];
  },

  siteAddress(payload: ProfilePayload, business: BusinessSnapshot): string {
    return legacy(payload).direccion_sede ?? business.siteAddress ?? '';
  },

  tools: CORE_V1_TOOLS,

  toolExample(payload: ProfilePayload): string {
    const l = legacy(payload);
    return l.ejemplo_profesional_herramienta ?? l.ejemplos_profesionales[0];
  },

  handoffNotice(payload: ProfilePayload): string {
    return payload.handoff_message ?? DEFAULT_HANDOFF_NOTICE;
  },
});
