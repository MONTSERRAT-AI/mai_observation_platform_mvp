import { isBsuid } from '../scheduling/phone.js';
import { payloadTypeDef } from './registry.js';
import { anchorDef, parseSchedule } from './schedule.js';
import type { Snapshot } from './snapshot.js';

/**
 * WHATSAPP TEMPLATE MAPPING (hooks-3) — PURE.
 *
 * A trigger may carry `whatsapp_template`: the name/language of a template the business got approved
 * by Meta, the approved body text (pasted, for the preview only — never sent), and one mapping per
 * {{n}} placeholder to a field of the trigger's catalog. At send time MAI adds `data.whatsapp`:
 *
 *   { "to": "<identifier>", "recipient_field": "to" | "recipient",
 *     "message": { …a ready-to-POST WhatsApp Cloud API body… } }
 *
 * so the receiving automation does ONE HTTP POST of `data.whatsapp.message` to
 * graph.facebook.com/<version>/<phone-number-id>/messages with its own token. MAI never holds Meta
 * tokens or phone-number ids.
 *
 * WHO RECEIVES IT (the audit): a contact's phone (contacts.phone_e164, E.164) is the primary
 * identifier → `to` = its digits (the wa_id form). Without a phone, the contact's WhatsApp user id
 * (contacts.channel_user_id on a WhatsApp contact): a numeric wa_id → `to`; a business-scoped user id
 * (BSUID, "CO.123…", the "solo tiene usuario" case) → the Cloud API's `recipient` field, with `to`
 * omitted (Meta: "set recipient to the user's BSUID and omit to"). The WhatsApp USERNAME is never
 * used — it is a display attribute, not an address. Nothing of the above → not sent.
 *
 * PARAMETER HYGIENE (Meta rejects these, so MAI never produces them): no empty strings, no newlines
 * or tabs, no runs of spaces (collapsed to one), trimmed, at most 200 characters. The fallback applies
 * when the field is empty after cleaning; a param without a fallback means "if empty, do not send".
 */

export interface BodyParam {
  index: number;
  field: string;
  /** null = required: if the field is empty, the message is not sent. */
  fallback: string | null;
}

export interface WhatsappTemplate {
  name: string;
  language: string;
  body_text: string;
  header_text: string | null;
  body_params: BodyParam[];
  quick_reply_payloads: string[];
}

export const PARAM_MAX = 200;
export const QUICK_REPLY_MAX = 3;
export const QUICK_REPLY_PAYLOAD_MAX = 256;
export const BODY_TEXT_MAX = 1024;
export const HEADER_TEXT_MAX = 60;
export const QUICK_REPLY_TOKENS = ['{appointment.id}', '{contact.id}'] as const;
/** The longest value a token can expand to (a uuid). */
const TOKEN_VALUE_MAX = 36;

/** Common Meta locale codes for the UI select (validation accepts any well-formed code). */
export const WHATSAPP_LANGUAGES: readonly { code: string; label: string }[] = [
  { code: 'es_CO', label: 'Español (Colombia)' },
  { code: 'es', label: 'Español' },
  { code: 'es_MX', label: 'Español (México)' },
  { code: 'es_AR', label: 'Español (Argentina)' },
  { code: 'es_ES', label: 'Español (España)' },
  { code: 'en_US', label: 'Inglés (EE. UU.)' },
  { code: 'en', label: 'Inglés' },
  { code: 'pt_BR', label: 'Portugués (Brasil)' },
];

const NAME_RE = /^[a-z0-9_]{1,512}$/;
const LANG_RE = /^[a-z]{2,3}(_[A-Z]{2,3})?$/;
const PLACEHOLDER_RE = /\{\{\s*(\d+)\s*\}\}/g;

/** The distinct {{n}} indices in a body, ascending. */
export function placeholderIndices(body: string): number[] {
  const set = new Set<number>();
  for (const m of body.matchAll(PLACEHOLDER_RE)) set.add(Number(m[1]));
  return [...set].sort((a, b) => a - b);
}

/** Meta's parameter hygiene. Returns '' for nothing usable. */
export function cleanParam(v: unknown): string {
  if (v == null) return '';
  const s = String(v).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > PARAM_MAX ? s.slice(0, PARAM_MAX).trim() : s;
}

type Parse = { ok: true; value: WhatsappTemplate } | { ok: false; error: string };

/** Validate a template mapping for a payload type (an appointment event or scheduled type). */
export function parseWhatsappTemplate(raw: unknown, payloadType: string): Parse {
  const def = payloadTypeDef(payloadType);
  if (!def || def.entity !== 'appointment') return { ok: false, error: 'El mensaje de WhatsApp solo está disponible para avisos de citas.' };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'El mensaje de WhatsApp no tiene un formato válido.' };
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== 'string' || !NAME_RE.test(r.name)) {
    return { ok: false, error: 'El nombre de la plantilla solo admite minúsculas, números y guiones bajos (como la aprobó Meta).' };
  }
  if (typeof r.language !== 'string' || !LANG_RE.test(r.language)) return { ok: false, error: 'Elige el idioma de la plantilla (por ejemplo es_CO).' };
  if (typeof r.body_text !== 'string' || r.body_text.trim() === '') return { ok: false, error: 'Pega el texto de la plantilla tal como lo aprobó Meta.' };
  if (r.body_text.length > BODY_TEXT_MAX) return { ok: false, error: `El texto de la plantilla admite hasta ${BODY_TEXT_MAX} caracteres.` };
  let header: string | null = null;
  if (r.header_text != null && r.header_text !== '') {
    if (typeof r.header_text !== 'string' || r.header_text.length > HEADER_TEXT_MAX) return { ok: false, error: `El encabezado admite hasta ${HEADER_TEXT_MAX} caracteres.` };
    if (placeholderIndices(r.header_text).length) return { ok: false, error: 'El encabezado no puede tener variables en esta versión.' };
    header = r.header_text;
  }

  const indices = placeholderIndices(r.body_text);
  for (let i = 0; i < indices.length; i += 1) {
    if (indices[i] !== i + 1) return { ok: false, error: `Las variables deben ir de {{1}} en adelante, sin saltos (falta {{${i + 1}}}).` };
  }
  const rawParams = r.body_params ?? [];
  if (!Array.isArray(rawParams)) return { ok: false, error: 'Las variables no tienen un formato válido.' };
  if (rawParams.length !== indices.length) {
    return { ok: false, error: `El texto tiene ${indices.length} variable(s) y hay ${rawParams.length} configurada(s). Elige un dato para cada una.` };
  }
  const known = new Map(def.fields.map((f) => [f.key, f.label]));
  const params: BodyParam[] = [];
  for (let i = 0; i < rawParams.length; i += 1) {
    const p = rawParams[i] as Record<string, unknown> | null;
    if (!p || typeof p !== 'object') return { ok: false, error: 'Las variables no tienen un formato válido.' };
    if (p.index !== i + 1) return { ok: false, error: `Configura las variables en orden: falta {{${i + 1}}}.` };
    if (typeof p.field !== 'string' || !known.has(p.field)) return { ok: false, error: `Elige un dato para {{${i + 1}}}.` };
    let fallback: string | null = null;
    if (p.fallback != null && p.fallback !== '') {
      if (typeof p.fallback !== 'string') return { ok: false, error: `El valor por defecto de {{${i + 1}}} no es válido.` };
      fallback = cleanParam(p.fallback);
      if (!fallback) return { ok: false, error: `El valor por defecto de {{${i + 1}}} está vacío.` };
    }
    params.push({ index: i + 1, field: p.field, fallback });
  }

  const rawQr = r.quick_reply_payloads ?? [];
  if (!Array.isArray(rawQr)) return { ok: false, error: 'Las respuestas rápidas no tienen un formato válido.' };
  if (rawQr.length > QUICK_REPLY_MAX) return { ok: false, error: `Hasta ${QUICK_REPLY_MAX} respuestas rápidas en esta versión.` };
  const qr: string[] = [];
  for (let i = 0; i < rawQr.length; i += 1) {
    const q = rawQr[i];
    if (typeof q !== 'string' || q.trim() === '') return { ok: false, error: `Escribe el contenido del botón ${i + 1}.` };
    const tokens = q.match(/\{[^{}]*\}/g) ?? [];
    if (tokens.some((t) => !(QUICK_REPLY_TOKENS as readonly string[]).includes(t)) || /[{}]/.test(q.replace(/\{(appointment|contact)\.id\}/g, ''))) {
      return { ok: false, error: `El botón ${i + 1} solo admite {appointment.id} y {contact.id}.` };
    }
    const longest = q.replace(/\{(appointment|contact)\.id\}/g, 'x'.repeat(TOKEN_VALUE_MAX));
    if (longest.length > QUICK_REPLY_PAYLOAD_MAX) return { ok: false, error: `El botón ${i + 1} es demasiado largo (máximo ${QUICK_REPLY_PAYLOAD_MAX} caracteres).` };
    qr.push(q.trim());
  }

  return { ok: true, value: { name: r.name, language: r.language, body_text: r.body_text, header_text: header, body_params: params, quick_reply_payloads: qr } };
}

// ── build ────────────────────────────────────────────────────────────────────

export type Recipient = { field: 'to' | 'recipient'; value: string };

/** Who the Cloud API must address for this contact (see the header), or null. */
export function whatsappRecipient(snapshot: Snapshot): Recipient | null {
  const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
  const phone = snapshot['contact.phone'];
  if (typeof phone === 'string' && /^\+?[1-9]\d{6,14}$/.test(phone.trim())) return { field: 'to', value: digits(phone) };
  const wa = snapshot['contact.whatsapp_id'];
  if (typeof wa === 'string' && wa.trim()) {
    const v = wa.trim();
    if (isBsuid(v)) return { field: 'recipient', value: v };
    if (/^\+?[1-9]\d{6,14}$/.test(v)) return { field: 'to', value: digits(v) };
  }
  return null;
}

/** Spanish reason when a required (no-fallback) param is empty. */
function missingReason(field: string, label: string): string {
  if (/starts_at.*time|starts_at$|starts_at_local_text/.test(field)) return 'Sin hora de cita.';
  if (field.endsWith('starts_at_local_date')) return 'Sin fecha de cita.';
  return `Sin «${label}» para el mensaje de WhatsApp.`;
}

export const NO_WHATSAPP = 'El contacto no tiene WhatsApp.';

export interface WhatsappBlock {
  to: string;
  recipient_field: 'to' | 'recipient';
  message: Record<string, unknown>;
}

export type BuildResult = { ok: true; value: WhatsappBlock; texts: string[] } | { ok: false; reason: string };

/** The param values (after hygiene + fallback), or the reason it can't be sent. */
export function resolveParams(t: WhatsappTemplate, snapshot: Snapshot, payloadType: string): { ok: true; texts: string[] } | { ok: false; reason: string } {
  const labels = new Map((payloadTypeDef(payloadType)?.fields ?? []).map((f) => [f.key, f.label]));
  const texts: string[] = [];
  for (const p of t.body_params) {
    const v = cleanParam(snapshot[p.field]) || (p.fallback ? cleanParam(p.fallback) : '');
    if (!v) return { ok: false, reason: missingReason(p.field, labels.get(p.field) ?? p.field) };
    texts.push(v);
  }
  return { ok: true, texts };
}

/**
 * The Cloud API message for this contact. `recipientOverride` = a test send to the phone the user
 * typed (never a customer's). Never half-built: any missing piece → { ok: false, reason }.
 */
export function buildWhatsappMessage(t: WhatsappTemplate, snapshot: Snapshot, payloadType: string, recipientOverride?: string): BuildResult {
  const recipient: Recipient | null = recipientOverride ? { field: 'to', value: recipientOverride.replace(/\D/g, '') } : whatsappRecipient(snapshot);
  if (!recipient || !recipient.value) return { ok: false, reason: NO_WHATSAPP };
  const params = resolveParams(t, snapshot, payloadType);
  if (!params.ok) return params;

  const components: Record<string, unknown>[] = [];
  if (params.texts.length) components.push({ type: 'body', parameters: params.texts.map((text) => ({ type: 'text', text })) });
  for (let i = 0; i < t.quick_reply_payloads.length; i += 1) {
    let missing = false;
    const payload = t.quick_reply_payloads[i].replace(/\{(appointment|contact)\.id\}/g, (_, g: string) => {
      const v = snapshot[`${g}.id`];
      if (v == null || v === '') missing = true;
      return v == null ? '' : String(v);
    });
    if (missing) return { ok: false, reason: NO_WHATSAPP };
    components.push({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload }] });
  }

  const template: Record<string, unknown> = { name: t.name, language: { code: t.language } };
  if (components.length) template.components = components;
  const message: Record<string, unknown> = { messaging_product: 'whatsapp', recipient_type: 'individual' };
  message[recipient.field] = recipient.value;
  message.type = 'template';
  message.template = template;
  return { ok: true, value: { to: recipient.value, recipient_field: recipient.field, message }, texts: params.texts };
}

/** The approved body with its placeholders replaced (the preview, never sent). */
export function renderBody(body: string, texts: readonly string[]): string {
  return body.replace(PLACEHOLDER_RE, (m, n: string) => texts[Number(n) - 1] ?? m);
}

/** The payload type a trigger's template is validated/built against: its event, or its anchor's type. */
export function triggerPayloadType(t: { kind: string; event_type: string | null; schedule: unknown }): string | null {
  if (t.kind !== 'scheduled') return t.event_type;
  const p = parseSchedule(t.schedule);
  return p.ok ? anchorDef(p.value.anchor)!.payloadType : null;
}

/**
 * Adds `data.whatsapp` when the trigger carries a template; refuses (with the reason) when the
 * message can't be built for this contact. A trigger without a template passes `data` through.
 */
export function decorateWithWhatsapp(
  trigger: { kind: string; event_type: string | null; schedule: unknown; whatsapp_template: unknown },
  snapshot: Snapshot,
  data: Record<string, Record<string, unknown>>,
  recipientOverride?: string,
): { ok: true; data: Record<string, Record<string, unknown>> } | { ok: false; reason: string } {
  if (!trigger.whatsapp_template) return { ok: true, data };
  const type = triggerPayloadType(trigger);
  const parsed = type ? parseWhatsappTemplate(trigger.whatsapp_template, type) : null;
  if (!type || !parsed || !parsed.ok) return { ok: false, reason: 'La plantilla de WhatsApp de este disparador ya no es válida.' };
  const built = buildWhatsappMessage(parsed.value, snapshot, type, recipientOverride);
  if (!built.ok) return built;
  return { ok: true, data: { ...data, whatsapp: built.value as unknown as Record<string, unknown> } };
}
