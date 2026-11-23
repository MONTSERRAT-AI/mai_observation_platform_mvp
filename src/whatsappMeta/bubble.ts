import type { MetaTemplateView } from './catalog.js';
import type { OfficialTemplate } from '../inboxTemplates/model.js';

/**
 * wa-2 — WHAT A WHATSAPP TEMPLATE LOOKS LIKE, AS DATA. PURE.
 *
 * One shape for the phone-style bubble MAI draws everywhere a template appears (the automation
 * stepper's preview, the template picker grid, the Inbox): a bold header, the body, an optional
 * footer and the buttons under the bubble in Meta's order. The React component is
 * web/components/whatsapp/WhatsAppTemplateBubble.tsx; this file only prepares its props.
 *
 * READ-ONLY by design: nothing here is sent anywhere. In the Inbox, `bubbleFromStoredText` only
 * splits the text MAI already recorded for a sent template into header / body / footer using the
 * template's SHAPE (from the cached catalog or the trigger's config). When the shape is unknown, or
 * the recorded text does not start with the header, the whole text stays the body — the message is
 * never hidden or cut.
 */

export interface TemplateBubble {
  header: string | null;
  /** A media header (IMAGE / VIDEO / DOCUMENT / LOCATION), drawn as a placeholder; null = none. */
  media: string | null;
  body: string;
  footer: string | null;
  /** Button labels, in Meta's order. Visual only. */
  buttons: string[];
}

/** A template's structure without values: the header may still hold its {{n}}. */
export interface TemplateShape {
  header: string | null;
  media: string | null;
  footer: string | null;
  buttons: string[];
}

const VAR_RE = /\{\{\s*([a-zA-Z_][a-zA-Z_0-9]*|\d+)\s*\}\}/g;

/** Replace each {{key}} that has a non-empty value; unknown ones stay as written. */
export function fillVariables(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(VAR_RE, (whole: string, key: string) => {
    const v = values[key];
    return typeof v === 'string' && v.trim() !== '' ? v : whole;
  });
}

const clean = (s: string | null | undefined): string | null => {
  const t = (s ?? '').trim();
  return t === '' ? null : t;
};

/** A catalog template filled with Meta's EXAMPLE values (the picker grid). */
export function bubbleFromMetaView(v: MetaTemplateView): TemplateBubble {
  const bodyValues: Record<string, string> = {};
  for (const x of v.body.variables) if (x.example) bodyValues[x.index] = x.example;
  const header =
    v.header.kind === 'text'
      ? fillVariables(v.header.text, v.header.variable?.example ? { [v.header.variable.index]: v.header.variable.example } : {})
      : null;
  return {
    header: clean(header),
    media: v.header.kind === 'media' ? v.header.format : null,
    body: fillVariables(v.body.text, bodyValues),
    footer: clean(v.footer),
    buttons: v.buttons.map((b) => b.text).filter((t) => t.trim() !== ''),
  };
}

export function shapeFromMetaView(v: MetaTemplateView): TemplateShape {
  return {
    header: v.header.kind === 'text' ? clean(v.header.text) : null,
    media: v.header.kind === 'media' ? v.header.format : null,
    footer: clean(v.footer),
    buttons: v.buttons.map((b) => b.text).filter((t) => t.trim() !== ''),
  };
}

/** #88 Inbox catalog snapshot (inbox_official_templates.snapshot). Total: junk → null. */
export function shapeFromOfficial(t: unknown): TemplateShape | null {
  if (!t || typeof t !== 'object') return null;
  const o = t as Partial<OfficialTemplate>;
  if (typeof o.body !== 'string') return null;
  const media = Array.isArray(o.components)
    ? (o.components as Record<string, unknown>[]).find((c) => c && String(c.type ?? '').toUpperCase() === 'HEADER' && typeof c.format === 'string' && c.format.toUpperCase() !== 'TEXT')
    : undefined;
  return {
    header: media ? null : clean(typeof o.header === 'string' ? o.header : null),
    media: media ? String(media.format).toUpperCase() : null,
    footer: clean(typeof o.footer === 'string' ? o.footer : null),
    buttons: Array.isArray(o.buttons) ? o.buttons.map((b) => (b && typeof b.text === 'string' ? b.text : '')).filter((x) => x.trim() !== '') : [],
  };
}

/**
 * A trigger's saved `whatsapp_template` (outbound_triggers): header text always; button labels only
 * for a WA-1 linked config (a hooks-3 manual one stores payloads, never the labels). Total.
 */
export function shapeFromTriggerTemplate(t: unknown): TemplateShape | null {
  if (!t || typeof t !== 'object') return null;
  const o = t as Record<string, unknown>;
  if (typeof o.body_text !== 'string') return null;
  const buttons = Array.isArray(o.buttons)
    ? (o.buttons as unknown[]).map((b) => (b && typeof b === 'object' && typeof (b as Record<string, unknown>).text === 'string' ? ((b as Record<string, unknown>).text as string) : '')).filter((x) => x.trim() !== '')
    : [];
  return { header: clean(typeof o.header_text === 'string' ? o.header_text : null), media: null, footer: null, buttons };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The header template as an anchored pattern: literal text, each {{n}} = one line's worth. */
function headerPattern(header: string, separator: string): RegExp {
  let src = '';
  let last = 0;
  for (const m of header.matchAll(VAR_RE)) {
    src += escapeRe(header.slice(last, m.index)) + '[^\\n]*?';
    last = (m.index ?? 0) + m[0].length;
  }
  src += escapeRe(header.slice(last));
  return new RegExp(`^(${src})${escapeRe(separator)}`);
}

/**
 * Split the text MAI recorded for a sent template into the bubble's parts.
 *
 *   rem-2 reminder   `${header}\n${body}`                (separator '\n'; the footer is not recorded)
 *   #88 Inbox send   [header, body, footer].join('\n\n') (separator '\n\n')
 *
 * The header is taken only when the recorded text STARTS with it (its {{n}} match anything on that
 * line); the footer is stripped from the end when present and shown either way (the customer saw
 * it). No shape, or nothing left for the body → the whole text is the body, no header/buttons.
 */
export function bubbleFromStoredText(text: string | null, shape: TemplateShape | null, separator: '\n' | '\n\n'): TemplateBubble {
  const full = text ?? '';
  const plain: TemplateBubble = { header: null, media: null, body: full, footer: null, buttons: [] };
  if (!shape) return plain;
  let rest = full;
  let header: string | null = null;
  if (shape.header) {
    const m = headerPattern(shape.header, separator).exec(rest);
    if (m) {
      header = clean(m[1]);
      rest = rest.slice(m[0].length);
    }
  }
  if (shape.footer && rest.endsWith(`${separator}${shape.footer}`)) rest = rest.slice(0, rest.length - separator.length - shape.footer.length);
  if (rest.trim() === '') return { ...plain, media: shape.media, footer: shape.footer, buttons: shape.buttons };
  return { header, media: shape.media, body: rest, footer: shape.footer, buttons: shape.buttons };
}
