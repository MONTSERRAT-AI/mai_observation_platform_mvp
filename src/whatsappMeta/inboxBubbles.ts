import { parsePublicId } from '../outbound/constants.js';
import { normalizeMetaTemplate } from './catalog.js';
import { bubbleFromStoredText, shapeFromMetaView, shapeFromOfficial, shapeFromTriggerTemplate, type TemplateBubble, type TemplateShape } from './bubble.js';
import type { SentTemplateRef } from '../db/repositories/templateBubbles.js';
import type { TemplateRow } from '../db/repositories/whatsappMeta.js';

/**
 * wa-2 — WHICH INBOX MESSAGES ARE WHATSAPP TEMPLATES, AND WHAT THEY LOOKED LIKE. Read path only.
 *
 * Two sources write template messages into a thread; neither stores the template's layout, so it is
 * recovered READ-ONLY at render time and the stored row is never touched:
 *
 *   reminder   rem-2 (src/outbound/conversationRecord.ts): sender 'bot', metadata
 *              { kind:'automated_message', delivery_id:'dlv_…', trigger_id:'trg_…' }, text =
 *              `${header}\n${body}` as sent. No template name in the row → the delivery's sent
 *              payload gives name + language (purged after 30 days → the trigger's saved config).
 *   official   #88 Inbox send (src/db/repositories/inboxTemplates.ts): metadata.official_template
 *              { id, name, language, accountId }, text = [header, body, footer].join('\n\n').
 *
 * The shape comes from, in order: the #88 Inbox catalog snapshot (official only, by Meta id) → the
 * WA-1 cached catalog by name + language → the trigger's saved whatsapp_template (header, and button
 * labels when linked; only when its name + language are the ones sent). Nothing matched → the whole
 * text as the bubble's body, no header / buttons. Never hides the message.
 */

export type TemplateKind =
  | { kind: 'reminder'; deliveryId: string | null; triggerId: string | null }
  | { kind: 'official'; id: string; name: string; language: string; accountId: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Total: anything that is not one of the two template sources → null (a normal message). */
export function templateKind(sender: string, metadata: unknown): TemplateKind | null {
  if (!isObj(metadata)) return null;
  const ot = metadata.official_template;
  if (isObj(ot) && [ot.id, ot.name, ot.language, ot.accountId].every((v) => typeof v === 'string')) {
    return { kind: 'official', id: ot.id as string, name: ot.name as string, language: ot.language as string, accountId: ot.accountId as string };
  }
  if (sender === 'bot' && metadata.kind === 'automated_message') {
    const dlv = typeof metadata.delivery_id === 'string' ? parsePublicId('dlv', metadata.delivery_id) : null;
    const trg = typeof metadata.trigger_id === 'string' ? parsePublicId('trg', metadata.trigger_id) : null;
    return { kind: 'reminder', deliveryId: dlv, triggerId: trg };
  }
  return null;
}

const SEPARATOR = { reminder: '\n', official: '\n\n' } as const;

/** The no-lookup bubble (whole text as the body) — what an unmatched template shows. */
export function plainTemplateBubble(text: string | null, k: TemplateKind): TemplateBubble {
  return bubbleFromStoredText(text, null, SEPARATOR[k.kind]);
}

export interface BubbleSources {
  sentTemplateRefs(deliveryIds: string[]): Promise<SentTemplateRef[]>;
  triggerTemplates(triggerIds: string[]): Promise<{ id: string; whatsapp_template: unknown }[]>;
  metaTemplatesByName(names: string[]): Promise<TemplateRow[]>;
  officialSnapshots(metaIds: string[]): Promise<{ account_id: string; meta_id: string; snapshot: unknown }[]>;
}

export interface BubbleMessage {
  id: string;
  sender: string;
  text: string | null;
  metadata: unknown;
}

const uniq = (xs: (string | null | undefined)[]): string[] => [...new Set(xs.filter((x): x is string => typeof x === 'string' && x !== ''))];
const key = (name: string, language: string) => `${name}\u0000${language}`;

/** messageId → its bubble, for every template message in `messages` (others are absent). */
export async function resolveTemplateBubbles(messages: readonly BubbleMessage[], src: BubbleSources): Promise<Map<string, TemplateBubble>> {
  const tagged = messages.map((m) => ({ m, k: templateKind(m.sender, m.metadata) })).filter((x): x is { m: BubbleMessage; k: TemplateKind } => x.k !== null);
  const out = new Map<string, TemplateBubble>();
  if (tagged.length === 0) return out;

  const reminders = tagged.filter((x) => x.k.kind === 'reminder') as { m: BubbleMessage; k: Extract<TemplateKind, { kind: 'reminder' }> }[];
  const officials = tagged.filter((x) => x.k.kind === 'official') as { m: BubbleMessage; k: Extract<TemplateKind, { kind: 'official' }> }[];

  const [refs, snaps] = await Promise.all([
    src.sentTemplateRefs(uniq(reminders.map((r) => r.k.deliveryId))),
    src.officialSnapshots(uniq(officials.map((o) => o.k.id))),
  ]);
  const refById = new Map(refs.map((r) => [r.id, r]));
  const triggerIds = uniq([...reminders.map((r) => r.k.triggerId), ...reminders.map((r) => (r.k.deliveryId ? refById.get(r.k.deliveryId)?.trigger_id : null))]);
  const triggers = new Map((await src.triggerTemplates(triggerIds)).map((t) => [t.id, t.whatsapp_template]));

  // name + language as sent, per reminder.
  const sentOf = (r: (typeof reminders)[number]) => {
    const ref = r.k.deliveryId ? refById.get(r.k.deliveryId) : undefined;
    const trigId = r.k.triggerId ?? ref?.trigger_id ?? null;
    const trig = trigId ? triggers.get(trigId) : undefined;
    const t = isObj(trig) ? trig : null;
    const name = ref?.name ?? (typeof t?.name === 'string' ? t.name : null);
    const language = ref?.language ?? (typeof t?.language === 'string' ? t.language : null);
    return { name, language, trig: t };
  };

  const names = uniq([...reminders.map((r) => sentOf(r).name), ...officials.map((o) => o.k.name)]);
  const catalog = new Map<string, TemplateShape>();
  for (const row of await src.metaTemplatesByName(names)) {
    const v = normalizeMetaTemplate({ id: row.meta_id, name: row.name, language: row.language, status: row.status, category: row.category, parameter_format: row.parameter_format, components: row.components });
    if (v) catalog.set(key(v.name, v.language), shapeFromMetaView(v));
  }

  for (const r of reminders) {
    const { name, language, trig } = sentOf(r);
    let shape: TemplateShape | null = name && language ? (catalog.get(key(name, language)) ?? null) : null;
    if (!shape && trig && (!name || trig.name === name) && (!language || trig.language === language)) shape = shapeFromTriggerTemplate(trig);
    out.set(r.m.id, bubbleFromStoredText(r.m.text, shape, SEPARATOR.reminder));
  }
  const snapByKey = new Map(snaps.map((s) => [`${s.account_id}\u0000${s.meta_id}`, s.snapshot]));
  for (const o of officials) {
    const snap = snapByKey.get(`${o.k.accountId}\u0000${o.k.id}`);
    const shape = (snap !== undefined ? shapeFromOfficial(snap) : null) ?? catalog.get(key(o.k.name, o.k.language)) ?? null;
    out.set(o.m.id, bubbleFromStoredText(o.m.text, shape, SEPARATOR.official));
  }
  return out;
}
