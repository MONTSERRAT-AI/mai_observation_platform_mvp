import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Inbox · Grafito (palette 3a, «Inbox oscuro aprobado»): a visual update only — dark-only,
// scoped to the Inbox, with every current function kept.
const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

test('the palette is dark-only and scoped to the Inbox root', () => {
  const css = r('web/app/inbox-grafito.css');
  assert.ok(r('web/app/globals.css').startsWith('@import "tailwindcss";\n/* Inbox · Grafito (palette 3a): dark-only tokens scoped to `.u-ib`. */\n@import "./inbox-grafito.css";'));
  assert.ok(r('web/components/ClientInboxWorkspace.tsx').includes('<PageShell as="main" row ariaLabel="Inbox" className="u-ib '));
  // Every rule is under `.dark .u-ib` — Claro is untouched (and test/unit/themeParity keeps it paint-only).
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}@]+\{/g) ?? [];
  for (const sel of rules.map((s) => s.replace('{', '').trim()).filter((s) => s && !s.startsWith('media'))) {
    for (const part of sel.split(',')) assert.ok(part.trim().startsWith('.dark .u-ib'), `dark-only: ${part.trim()}`);
  }
  for (const v of ['--surface: #16171a', '--thread-bg: #0e0f11', '--chip: #1f2125', '--line: #2a2c31', '--foreground: #ececee', '--muted: #a6a6ae', '--faint: #80808a', '--queue-row-active: #24262b', '--bubble-in: #24262b', '--bubble-in-border: #2f3136', '--bubble-bot: #e9e9ec', '--bubble-bot-fg: #16171a', '--bubble-agent: #e9e9ec']) {
    assert.ok(css.includes(v), v);
  }
  assert.ok(css.includes('[data-ib-row][aria-current="page"] { border-color: #34363c; background: #24262b; }'), 'selected row');
});

test('who wrote stays in words when bot and team share the light bubble', () => {
  const t = r('web/components/MessageTranscript.tsx');
  assert.ok(t.includes(': isAgent ? (mine ? `Tú${agentFirst ? ` (${agentFirst})` : ""}` : agentFirst ?? "Equipo") : first.authorLabel ?? "Bot";'), 'author label above the business side (rem-2: an automated message names itself, e.g. «Recordatorio automático»)');
  assert.ok(t.includes('data-sender={msg.sender}') && t.includes('data-ib-time=""'), 'the light bubbles get a readable time');
});

test('every Inbox function is kept (history shown in full, search, filters, ficha, take/return, WhatsApp window)', () => {
  const thread = r('web/components/InboxThread.tsx');
  // History (on request, 2026-10-23): the whole conversation is shown, the reconstructed
  // pre-handoff history inline at the top — nothing folded behind a button.
  assert.ok(thread.includes('<HistoryInline turns={history} />') && !thread.includes('Historial antes del escalado ·'), 'history: shown in full, reconstructed history inline');
  assert.ok(thread.includes('<ThreadActions plan={plan} busy={busy} onRequest={setConfirm} />') && thread.includes('<InboxConfirm'), 'take / return with confirmation');
  assert.ok(thread.includes('const routedChannel = header.channelAccount?.replyRoute === "workflow" ? null : header.channelAccount ?? null;') && thread.includes('channelSendPolicy({channel:routedChannel,lastCustomerMessageAt:header.lastUserMessageAt,now})') && thread.includes('blockedReason={blockLine}'), 'send limitation comes from the channel and last inbound customer message');
  assert.ok(thread.includes('const whatsapp = header.channelAccount?.kind === "whatsapp";') && thread.includes('const chip = whatsapp ? windowChip(win) : null;'), 'the WhatsApp window is shown only for WhatsApp');
  assert.ok(thread.includes('{chip ? <StateChip kind={chip.open ? "open" : "closed"}>{chip.label}</StateChip> : null}'), 'the window has a visible textual chip');
  assert.ok(thread.includes('aria-label="Ficha del cliente"'), 'the ficha');
  // ux-1 C: who answers is ONE indicator, the same in both themes (no dark-only icon chip).
  assert.ok(thread.includes('<ResponderIndicator state={indicator} />'));
  assert.ok(!thread.includes('data-ib-who-icon') && !thread.includes('data-ib-who-text'));
  const list = r('web/components/ClientInboxWorkspace.tsx');
  assert.ok(list.includes('aria-label="Buscar conversaciones"') && list.includes('<InboxTabs tab={tab} counts={counts} onChange={setTab} />') && list.includes('<WorkflowSelector'), 'search, tabs, workflow filter');
  assert.ok(thread.includes('onOpenTemplate={whatsapp ? ()=>setTemplateOpen(true):undefined}') && thread.includes('<TemplateSelector'), 'the real selector is wired only on WhatsApp conversations');
});
