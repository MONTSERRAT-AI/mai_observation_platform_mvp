import { z } from 'zod';
import { ESCALATION_REASONS } from './escalation.js';
import { STEP_KEYS } from './steps.js';

/**
 * saas-3.3 — the «personalidad y conversación» layer: what each client configures (design saas-1
 * §8.0, §8.3, appendix A-5). Stored in agent_profile_versions.payload and validated by this schema,
 * versioned by `schema_version`. The client never edits the prompt; it edits these values and the
 * core renders them.
 *
 * The schema already holds what version 2 needs (sites, steps with their order, «Sobre el negocio»,
 * the closed escalation list). Which values a core can render is decided by that core
 * (core@1 accepts only today's values: see core/v1.ts `coreV1Support`).
 */

export const PROFILE_SCHEMA_VERSION = 1;

/** The answer to one «Sobre el negocio» topic. */
const ABOUT_TEXT_MAX = 300;
const aboutText = z.string().trim().min(1).max(ABOUT_TEXT_MAX).nullable();

const httpUrl = z
  .string()
  .trim()
  .max(300)
  .refine((v) => {
    try {
      const u = new URL(v);
      return (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname && !u.username && !u.password;
    } catch {
      return false;
    }
  }, 'Debe ser una dirección web completa (https://…).');

export const ABOUT_TOPICS = ['cancelacion', 'abono', 'parqueadero', 'llegadas_tarde', 'sin_cita', 'ninos', 'concepto'] as const;
export type AboutTopic = (typeof ABOUT_TOPICS)[number];

/** The label each topic gets in the prompt and on the (future) settings screen. */
export const ABOUT_TOPIC_LABEL: Record<AboutTopic, string> = {
  cancelacion: 'Cancelaciones y cambios',
  abono: 'Abono o pago anticipado',
  parqueadero: 'Parqueadero',
  llegadas_tarde: 'Llegadas tarde',
  sin_cita: 'Atención sin cita',
  ninos: 'Niños',
  concepto: 'Concepto',
};

export const aboutSchema = z
  .object({
    cancelacion: aboutText,
    abono: aboutText,
    parqueadero: aboutText,
    llegadas_tarde: aboutText,
    sin_cita: aboutText,
    ninos: aboutText,
    concepto: aboutText,
    enlaces: z.array(z.object({ etiqueta: z.string().trim().min(1).max(40), url: httpUrl }).strict()).max(5),
    otros: z.array(z.object({ tema: z.string().trim().min(1).max(60), respuesta: z.string().trim().min(1).max(ABOUT_TEXT_MAX) }).strict()).max(5),
  })
  .strict();
export type About = z.infer<typeof aboutSchema>;

/** saas-3.6: 'espejo' (core@2) answers «usted» to a customer who writes «usted», «tú» otherwise. */
export const ADDRESS_FORMS = ['tu', 'usted', 'espejo'] as const;
/** saas-3.6: the three choices as the assistant's configuration screen will name them (phase 5). */
export const ADDRESS_FORM_LABELS: Record<(typeof ADDRESS_FORMS)[number], string> = {
  tu: 'Siempre tú',
  usted: 'Siempre usted',
  espejo: 'Adaptarse al cliente',
};
export const EMOJI_POLICIES = ['ninguno', 'despedida_tras_reserva', 'moderado'] as const;
export const VERTICALS = ['barberia'] as const;
export type Vertical = (typeof VERTICALS)[number];

/**
 * Fixed texts of today that have no data behind them yet. Used only by Gallery v1 (core@1).
 *  - slogan, example staff names: appendix A-5;
 *  - ciudad: the city in the identity line («barbería en Bogotá»); MAI stores no city;
 *  - direccion_sede: the address exactly as the prompt says it today. The site's address in MAI
 *    differs from the prompt's text, so reading it from the data would change what the bot says.
 */
export const legacyOverridesSchema = z
  .object({
    slogan: z.string().trim().min(1).max(120),
    ciudad: z.string().trim().min(1).max(60),
    direccion_sede: z.string().trim().min(1).max(200).nullable(),
    ejemplos_profesionales: z.array(z.string().trim().min(1).max(40)).length(2),
    /** saas-3.4b: the example name in the staff parameter of ver_disponibilidad_barbero («Padre G»
     *  today). Absent = the first of ejemplos_profesionales. */
    ejemplo_profesional_herramienta: z.string().trim().min(1).max(40).optional(),
  })
  .strict();
export type LegacyOverrides = z.infer<typeof legacyOverridesSchema>;

export const profilePayloadSchema = z
  .object({
    schema_version: z.literal(PROFILE_SCHEMA_VERSION),
    vertical: z.enum(VERTICALS),
    assistant_name: z.string().trim().min(1).max(40),
    greeting: z.string().trim().min(1).max(300),
    /**
     * saas-3.6: what the bot tells the customer when it hands the conversation to a person (the
     * engine sends it right after the escalation). Absent = the core's default text.
     */
    handoff_message: z.string().trim().min(1).max(300).optional(),
    address_form: z.enum(ADDRESS_FORMS),
    /**
     * saas-3.6 (core@2): «pedir confirmación antes de agendar o reprogramar». Absent/false (default):
     * with every datum given, the bot books or reschedules without asking again. true: a short
     * summary and a current «sí» before writing. Either way a proposal different from what the
     * customer asked waits for their acceptance, and cancelling always asks.
     */
    confirm_before_booking: z.boolean().optional(),
    /** Minutes from the original start. Omitted means the team decides. */
    late_grace_minutes: z.number().int().nonnegative().optional(),
    emoji_policy: z.enum(EMOJI_POLICIES),
    steps: z.array(z.object({ key: z.enum(STEP_KEYS), enabled: z.boolean() }).strict()).max(STEP_KEYS.length),
    escalation_reasons_enabled: z
      .array(z.enum(ESCALATION_REASONS))
      .max(ESCALATION_REASONS.length)
      .refine((a) => new Set(a).size === a.length, 'Un motivo aparece dos veces.'),
    about: aboutSchema,
    legacy_overrides: legacyOverridesSchema.nullable(),
  })
  .strict();
export type ProfilePayload = z.infer<typeof profilePayloadSchema>;

export type PayloadParse = { ok: true; payload: ProfilePayload } | { ok: false; issues: Array<{ path: string; message: string }> };

export function parseProfilePayload(input: unknown): PayloadParse {
  const r = profilePayloadSchema.safeParse(input);
  if (r.success) return { ok: true, payload: r.data };
  return { ok: false, issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) };
}
