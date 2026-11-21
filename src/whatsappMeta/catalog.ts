import { createHash } from 'node:crypto';
import { normalizeTemplate } from '../inboxTemplates/model.js';

/**
 * WA-1 — A META TEMPLATE, NORMALIZED FOR THE «MENSAJE DE WHATSAPP» STEP. PURE.
 *
 * Variable/example parsing reuses the Inbox's normalizer (src/inboxTemplates/model.ts, PR #88) so
 * both features read Meta's components the same way; the outbound rules on top are narrower:
 *
 *   header   none | text (with at most ONE variable) | media (image/video/document/location → unusable)
 *   body     its text + variables, POSITIONAL ({{1}}…) or NAMED ({{nombre}}), with Meta's examples
 *   buttons  QUICK_REPLY (mappable to an action) · PHONE_NUMBER and static URL (shown as they are,
 *            no parameters) · URL with a {{1}} suffix, COPY_CODE, FLOW, OTP… → unusable
 *   footer   static text
 *
 * USABLE = status APPROVED ∧ category UTILITY or MARKETING ∧ nothing unsupported. Unusable ones are
 * still listed (greyed out) with ONE reason in Spanish — the status first (it is what the owner can
 * act on in Meta), then the category, then the unsupported part.
 *
 * `structure_hash` fingerprints what a send DEPENDS ON — the parameter format, the header kind and
 * its variable, the body variables, and the buttons (type + label, in order). A change there makes a
 * linked trigger «Necesita revisión»; a wording change that keeps the structure does not.
 */

export type ParameterFormat = 'POSITIONAL' | 'NAMED';

export interface MetaVariable {
  /** '1', '2'… (POSITIONAL) or the name (NAMED), as written between the braces. */
  index: string;
  /** Meta's example value («Juan»), '' when Meta has none. */
  example: string;
}

export type MetaHeader =
  | { kind: 'none' }
  | { kind: 'text'; text: string; variable: MetaVariable | null }
  | { kind: 'media'; format: string };

export interface MetaButton {
  /** Position in Meta's buttons array — the `index` of a button component at send time. */
  index: number;
  type: string;
  text: string;
  url?: string;
  phone_number?: string;
}

export interface MetaTemplateView {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  parameter_format: ParameterFormat;
  header: MetaHeader;
  body: { text: string; variables: MetaVariable[] };
  footer: string;
  buttons: MetaButton[];
  usable: boolean;
  /** Why it can't be used here (Spanish), null when usable. */
  reason: string | null;
  structure_hash: string;
}

export const USABLE_CATEGORIES = ['UTILITY', 'MARKETING'] as const;

const STATUS_REASON: Record<string, string> = {
  PENDING: 'Está en revisión en Meta.',
  IN_APPEAL: 'Está en revisión en Meta.',
  REJECTED: 'Meta la rechazó.',
  PAUSED: 'Meta la pausó por su calidad.',
  DISABLED: 'Meta la deshabilitó.',
  DELETED: 'Se eliminó en Meta.',
  PENDING_DELETION: 'Se está eliminando en Meta.',
  ARCHIVED: 'Está archivada en Meta.',
  LIMIT_EXCEEDED: 'Meta la limitó.',
};

const MEDIA_REASON: Record<string, string> = {
  IMAGE: 'Tiene una imagen en el encabezado, todavía no se puede usar aquí.',
  VIDEO: 'Tiene un video en el encabezado, todavía no se puede usar aquí.',
  DOCUMENT: 'Tiene un documento en el encabezado, todavía no se puede usar aquí.',
  LOCATION: 'Tiene una ubicación en el encabezado, todavía no se puede usar aquí.',
};

export const UNUSABLE = {
  status: (s: string) => STATUS_REASON[s] ?? 'No está aprobada en Meta.',
  authentication: 'Es una plantilla de autenticación, todavía no se puede usar aquí.',
  category: 'Su categoría no se puede usar aquí (solo Utilidad o Marketing).',
  media: (format: string) => MEDIA_REASON[format] ?? 'Tiene un encabezado multimedia, todavía no se puede usar aquí.',
  headerVars: 'El encabezado tiene más de una variable, todavía no se puede usar aquí.',
  dynamicUrl: 'Tiene un botón con enlace variable, todavía no se puede usar aquí.',
  buttonType: 'Tiene un tipo de botón que todavía no se puede usar aquí.',
  component: 'Tiene un carrusel u otro formato que todavía no se puede usar aquí.',
  gaps: 'Sus variables no van de {{1}} en adelante; revísala en Meta.',
  unreadable: 'No pudimos leer el texto de esta plantilla.',
} as const;

const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export function structureHash(t: Pick<MetaTemplateView, 'parameter_format' | 'header' | 'body' | 'buttons'>): string {
  const shape = {
    f: t.parameter_format,
    h: t.header.kind === 'text' ? ['text', t.header.variable?.index ?? null] : t.header.kind === 'media' ? ['media', t.header.format] : ['none'],
    b: t.body.variables.map((v) => v.index),
    k: t.buttons.map((b) => [b.type, b.text, b.type === 'URL' ? /\{\{/.test(b.url ?? '') : null]),
  };
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}

/** One raw Meta template → the view, or null when it isn't even a readable template object. */
export function normalizeMetaTemplate(raw: unknown): MetaTemplateView | null {
  if (!obj(raw) || !Array.isArray(raw.components) || !/^\d{1,30}$/.test(str(raw.id))) return null;
  const base = normalizeTemplate(raw, new Date(0).toISOString());
  if (!base) return null;
  const parameter_format: ParameterFormat = raw.parameter_format === 'NAMED' ? 'NAMED' : 'POSITIONAL';
  const comps = (raw.components as unknown[]).filter(obj);

  let header: MetaHeader = { kind: 'none' };
  let headerVarCount = 0;
  let structural: string | null = null;
  const note = (r: string) => {
    structural ??= r;
  };
  const buttons: MetaButton[] = [];

  for (const c of comps) {
    const type = str(c.type).toUpperCase();
    if (type === 'HEADER') {
      const format = str(c.format).toUpperCase() || 'TEXT';
      if (format !== 'TEXT') {
        header = { kind: 'media', format };
        note(UNUSABLE.media(format));
        continue;
      }
      const vars = base.variables.filter((v) => v.component === 'header');
      headerVarCount = vars.length;
      header = { kind: 'text', text: str(c.text), variable: vars[0] ? { index: vars[0].index, example: vars[0].example } : null };
    } else if (type === 'BUTTONS' && Array.isArray(c.buttons)) {
      c.buttons.forEach((b, index) => {
        if (!obj(b)) return note(UNUSABLE.buttonType);
        const t = str(b.type).toUpperCase();
        const btn: MetaButton = { index, type: t, text: str(b.text) };
        if (str(b.url)) btn.url = str(b.url);
        if (str(b.phone_number)) btn.phone_number = str(b.phone_number);
        buttons.push(btn);
        if (t === 'URL') {
          if (/\{\{/.test(str(b.url))) note(UNUSABLE.dynamicUrl);
        } else if (t !== 'QUICK_REPLY' && t !== 'PHONE_NUMBER') note(UNUSABLE.buttonType);
      });
    } else if (type !== 'BODY' && type !== 'FOOTER') note(UNUSABLE.component);
  }
  if (headerVarCount > 1) note(UNUSABLE.headerVars);

  const bodyVars = base.variables.filter((v) => v.component === 'body').map((v) => ({ index: v.index, example: v.example }));
  if (!base.body.trim()) note(UNUSABLE.unreadable);
  if (parameter_format === 'POSITIONAL') {
    const idx = bodyVars.map((v) => Number(v.index));
    const sorted = [...idx].sort((a, b) => a - b);
    if (idx.some((n) => !Number.isInteger(n)) || sorted.some((n, i) => n !== i + 1)) note(UNUSABLE.gaps);
    if (header.kind === 'text' && header.variable && header.variable.index !== '1') note(UNUSABLE.gaps);
    bodyVars.sort((a, b) => Number(a.index) - Number(b.index));
  }

  const status = str(raw.status).toUpperCase();
  const category = str(raw.category).toUpperCase();
  let reason: string | null = null;
  if (status !== 'APPROVED') reason = UNUSABLE.status(status);
  else if (category === 'AUTHENTICATION') reason = UNUSABLE.authentication;
  else if (!(USABLE_CATEGORIES as readonly string[]).includes(category)) reason = UNUSABLE.category;
  else reason = structural;

  const view: MetaTemplateView = {
    id: base.id,
    name: base.name,
    language: base.language,
    status,
    category,
    parameter_format,
    header,
    body: { text: base.body, variables: bodyVars },
    footer: base.footer,
    buttons,
    usable: reason === null,
    reason,
    structure_hash: '',
  };
  view.structure_hash = structureHash(view);
  return view;
}

/** The quick-reply buttons (the ones an action can be chosen for), in Meta's order. */
export const quickReplies = (t: Pick<MetaTemplateView, 'buttons'>): MetaButton[] => t.buttons.filter((b) => b.type === 'QUICK_REPLY');
