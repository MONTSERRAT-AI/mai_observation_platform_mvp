import { isBsuid } from '../scheduling/phone.js';
import { payloadTypeDef } from './registry.js';
import { buttonActionDef } from './buttonActions.js';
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
 * graph.facebook.com/<version>/<phone-number-id>/messages with its own token. MAI never holds a
 * token that can SEND, nor phone-number ids. (WA-1: a client may connect a READ-ONLY template
 * management token — whatsapp_business_management only — so the step can list its approved
 * templates; see src/whatsappMeta/ and docs/outbound-webhooks-v1.md. Sending is unchanged.)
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
  /** WA-1, NAMED templates only: the variable's name ({{nombre}} → "nombre"). */
  name?: string;
}

/**
 * WA-1 — one button of a LINKED template, as Meta approved it (all buttons, Meta's order). `action`
 * is set on QUICK_REPLY buttons only (src/outbound/buttonActions.ts); PHONE_NUMBER / static URL
 * buttons carry no parameter and are listed for the preview.
 */
export interface TemplateButtonConfig {
  index: number;
  type: string;
  text: string;
  action?: string;
}

/**
 * The trigger's template config (outbound_triggers.whatsapp_template).
 *
 * hooks-3 «manual» shape (no `source`, or `source: 'manual'`): name, language, the pasted body (for
 * the preview only), body_params by {{n}}, quick_reply_payloads typed by hand. Unchanged.
 *
 * WA-1 «linked» shape (`source: 'meta'`): the same core fields FILLED FROM META's snapshot, plus the
 * template id, the parameter format, the structure hash the send was configured against (a change →
 * «Necesita revisión»), an optional header variable, and one action per quick-reply button.
 * quick_reply_payloads is always [] here — payloads come from the actions.
 */
export interface WhatsappTemplate {
  name: string;
  language: string;
  body_text: string;
  header_text: string | null;
  body_params: BodyParam[];
  quick_reply_payloads: string[];
  source?: 'meta' | 'manual';
  template_id?: string;
  parameter_format?: 'POSITIONAL' | 'NAMED';
  structure_hash?: string;
  header_param?: BodyParam | null;
  buttons?: TemplateButtonConfig[];
}

export const isLinked = (t: Pick<WhatsappTemplate, 'source'> | null | undefined): boolean => t?.source === 'meta';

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
  if (r.source === 'meta') return parseLinkedTemplate(r, def.entity, new Map(def.fields.map((f) => [f.key, f.label])));
  if (r.source !== undefined && r.source !== null && r.source !== 'manual') return { ok: false, error: 'El mensaje de WhatsApp no tiene un formato válido.' };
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

  return {
    ok: true,
    value: {
      ...(r.source === 'manual' ? { source: 'manual' as const } : {}),
      name: r.name,
      language: r.language,
      body_text: r.body_text,
      header_text: header,
      body_params: params,
      quick_reply_payloads: qr,
    },
  };
}

// ── WA-1: the linked (from Meta) shape ───────────────────────────────────────

const TOKEN_RE = /\{\{\s*([a-zA-Z_][a-zA-Z_0-9]*|\d+)\s*\}\}/g;
/** The distinct {{…}} tokens of a text, in order of first appearance. */
export function templateTokens(text: string): string[] {
  return [...new Set([...text.matchAll(TOKEN_RE)].map((m) => m[1]))];
}

function parseParam(raw: unknown, i: number, named: boolean, known: Map<string, string>, label: string): { ok: true; value: BodyParam } | { ok: false; error: string } {
  const p = raw as Record<string, unknown> | null;
  if (!p || typeof p !== 'object') return { ok: false, error: 'Las variables no tienen un formato válido.' };
  if (typeof p.field !== 'string' || !known.has(p.field)) return { ok: false, error: `Elige un dato para ${label}.` };
  let fallback: string | null = null;
  if (p.fallback != null && p.fallback !== '') {
    if (typeof p.fallback !== 'string') return { ok: false, error: `El valor por defecto de ${label} no es válido.` };
    fallback = cleanParam(p.fallback);
    if (!fallback) return { ok: false, error: `El valor por defecto de ${label} está vacío.` };
  }
  const out: BodyParam = { index: i, field: p.field, fallback };
  if (named) {
    if (typeof p.name !== 'string' || !/^[a-zA-Z_][a-zA-Z_0-9]{0,100}$/.test(p.name)) return { ok: false, error: 'Las variables no tienen un formato válido.' };
    out.name = p.name;
  }
  return { ok: true, value: out };
}

/**
 * STRUCTURE of a linked config (what can be checked without the catalog). The service additionally
 * checks it against the CURRENT cached Meta template on save (src/whatsappMeta/link.ts).
 */
function parseLinkedTemplate(r: Record<string, unknown>, entity: string, known: Map<string, string>): Parse {
  const bad = { ok: false as const, error: 'El mensaje de WhatsApp no tiene un formato válido.' };
  if (typeof r.template_id !== 'string' || !/^\d{1,30}$/.test(r.template_id)) return { ok: false, error: 'Elige una plantilla de la lista.' };
  if (typeof r.name !== 'string' || !r.name || r.name.length > 512) return bad;
  if (typeof r.language !== 'string' || !LANG_RE.test(r.language)) return bad;
  const named = r.parameter_format === 'NAMED';
  if (!named && r.parameter_format !== 'POSITIONAL') return bad;
  if (typeof r.structure_hash !== 'string' || !/^[0-9a-f]{64}$/.test(r.structure_hash)) return bad;
  if (typeof r.body_text !== 'string' || !r.body_text.trim() || r.body_text.length > BODY_TEXT_MAX) return bad;
  const header = r.header_text == null || r.header_text === '' ? null : r.header_text;
  if (header !== null && (typeof header !== 'string' || header.length > HEADER_TEXT_MAX + 40)) return bad;

  const headerTokens = header ? templateTokens(header) : [];
  if (headerTokens.length > 1) return bad;
  let headerParam: BodyParam | null = null;
  if (headerTokens.length === 1) {
    const p = parseParam(r.header_param, 1, named, known, 'la variable del encabezado');
    if (!p.ok) return p;
    if (named ? p.value.name !== headerTokens[0] : headerTokens[0] !== '1') return bad;
    headerParam = p.value;
  } else if (r.header_param != null) return bad;

  const tokens = templateTokens(r.body_text);
  const rawParams = Array.isArray(r.body_params) ? r.body_params : null;
  if (!rawParams) return bad;
  if (rawParams.length !== tokens.length) {
    return { ok: false, error: `La plantilla tiene ${tokens.length} variable(s) y hay ${rawParams.length} configurada(s). Elige un dato para cada una.` };
  }
  const ordered = named ? tokens : [...tokens].map(Number).sort((a, b) => a - b).map(String);
  const params: BodyParam[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const label = named ? `{{${ordered[i]}}}` : `{{${i + 1}}}`;
    if (!named && ordered[i] !== String(i + 1)) return { ok: false, error: `Las variables deben ir de {{1}} en adelante, sin saltos (falta {{${i + 1}}}).` };
    const p = parseParam(rawParams[i], i + 1, named, known, label);
    if (!p.ok) return p;
    if (named && p.value.name !== ordered[i]) return { ok: false, error: `Configura las variables en el orden de la plantilla (${label}).` };
    if (!named && (rawParams[i] as Record<string, unknown>).index !== i + 1) return { ok: false, error: `Configura las variables en orden: falta {{${i + 1}}}.` };
    params.push(p.value);
  }

  const rawButtons = r.buttons ?? [];
  if (!Array.isArray(rawButtons) || rawButtons.length > 10) return bad;
  const buttons: TemplateButtonConfig[] = [];
  for (let i = 0; i < rawButtons.length; i += 1) {
    const b = rawButtons[i] as Record<string, unknown> | null;
    if (!b || typeof b !== 'object' || b.index !== i || typeof b.type !== 'string' || typeof b.text !== 'string' || b.text.length > 25 * 4) return bad;
    if (b.type === 'QUICK_REPLY') {
      const action = buttonActionDef(b.action);
      if (!action) return { ok: false, error: `Elige qué hace el botón «${b.text}».` };
      if (!action.entities.includes(entity as never)) return { ok: false, error: `«${action.label}» no está disponible para este aviso.` };
      buttons.push({ index: i, type: 'QUICK_REPLY', text: b.text, action: action.key });
    } else if (b.type === 'PHONE_NUMBER' || b.type === 'URL') {
      if (b.action != null) return bad;
      buttons.push({ index: i, type: b.type, text: b.text });
    } else return { ok: false, error: 'La plantilla tiene un botón que todavía no se puede usar aquí.' };
  }

  return {
    ok: true,
    value: {
      source: 'meta',
      template_id: r.template_id,
      name: r.name,
      language: r.language,
      parameter_format: named ? 'NAMED' : 'POSITIONAL',
      structure_hash: r.structure_hash,
      header_text: header as string | null,
      header_param: headerParam,
      body_text: r.body_text,
      body_params: params,
      buttons,
      quick_reply_payloads: [],
    },
  };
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
export function resolveParams(t: WhatsappTemplate, snapshot: Snapshot, payloadType: string): { ok: true; texts: string[]; header: string | null } | { ok: false; reason: string } {
  const labels = new Map((payloadTypeDef(payloadType)?.fields ?? []).map((f) => [f.key, f.label]));
  const value = (p: BodyParam) => cleanParam(snapshot[p.field]) || (p.fallback ? cleanParam(p.fallback) : '');
  let header: string | null = null;
  if (t.header_param) {
    header = value(t.header_param);
    if (!header) return { ok: false, reason: missingReason(t.header_param.field, labels.get(t.header_param.field) ?? t.header_param.field) };
  }
  const texts: string[] = [];
  for (const p of t.body_params) {
    const v = value(p);
    if (!v) return { ok: false, reason: missingReason(p.field, labels.get(p.field) ?? p.field) };
    texts.push(v);
  }
  return { ok: true, texts, header };
}

/** A hooks-3 payload pattern ({appointment.id} / {contact.id}) for this record, or null if a value is missing. */
function expandPayload(pattern: string, snapshot: Snapshot): string | null {
  let missing = false;
  const out = pattern.replace(/\{(appointment|contact)\.id\}/g, (_, g: string) => {
    const v = snapshot[`${g}.id`];
    if (v == null || v === '') missing = true;
    return v == null ? '' : String(v);
  });
  return missing ? null : out;
}

const textParam = (text: string, p: BodyParam | undefined) => ({ type: 'text', text, ...(p?.name ? { parameter_name: p.name } : {}) });

/**
 * The Cloud API message for this contact. `recipientOverride` = a test send to the phone the user
 * typed (never a customer's). Never half-built: any missing piece → { ok: false, reason }.
 *
 * Linked (WA-1) templates add: the header parameter (a text header with one variable), the
 * `parameter_name` of each NAMED parameter, and one quick_reply button component per button whose
 * action has a payload — at that button's index in Meta's buttons array. «Sin acción» buttons get NO
 * component (Meta then reports the tap with the label as payload); the other indexes don't move.
 */
export function buildWhatsappMessage(t: WhatsappTemplate, snapshot: Snapshot, payloadType: string, recipientOverride?: string): BuildResult {
  const recipient: Recipient | null = recipientOverride ? { field: 'to', value: recipientOverride.replace(/\D/g, '') } : whatsappRecipient(snapshot);
  if (!recipient || !recipient.value) return { ok: false, reason: NO_WHATSAPP };
  const params = resolveParams(t, snapshot, payloadType);
  if (!params.ok) return params;

  const components: Record<string, unknown>[] = [];
  if (t.header_param && params.header !== null) components.push({ type: 'header', parameters: [textParam(params.header, t.header_param)] });
  if (params.texts.length) components.push({ type: 'body', parameters: params.texts.map((text, i) => textParam(text, t.body_params[i])) });
  if (isLinked(t)) {
    for (const b of t.buttons ?? []) {
      if (b.type !== 'QUICK_REPLY') continue;
      const pattern = buttonActionDef(b.action)?.payload ?? null;
      if (pattern === null) continue;
      const payload = expandPayload(pattern, snapshot);
      if (payload === null) return { ok: false, reason: NO_WHATSAPP };
      components.push({ type: 'button', sub_type: 'quick_reply', index: String(b.index), parameters: [{ type: 'payload', payload }] });
    }
  } else {
    for (let i = 0; i < t.quick_reply_payloads.length; i += 1) {
      const payload = expandPayload(t.quick_reply_payloads[i], snapshot);
      if (payload === null) return { ok: false, reason: NO_WHATSAPP };
      components.push({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload }] });
    }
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

/** WA-1: a text with POSITIONAL or NAMED tokens filled from the params (in `params` order). */
export function renderTemplateText(text: string, params: readonly Pick<BodyParam, 'name'>[], texts: readonly string[]): string {
  return text.replace(TOKEN_RE, (m, token: string) => {
    const i = /^\d+$/.test(token) ? Number(token) - 1 : params.findIndex((p) => p.name === token);
    return i >= 0 && texts[i] !== undefined ? texts[i] : m;
  });
}

/** The button labels the customer sees (linked: Meta's labels; manual: «Botón n»), for previews. */
export function buttonLabels(t: WhatsappTemplate): string[] {
  return isLinked(t) ? (t.buttons ?? []).map((b) => b.text) : t.quick_reply_payloads.map((_, i) => `Botón ${i + 1}`);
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
