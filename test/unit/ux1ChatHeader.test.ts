import { strict as assert } from 'node:assert';
import { test, afterEach, after } from 'node:test';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { dom } from './support/dom.js';
import { bundleInbox } from '../ui/inbox/build.mjs';
import { thread } from '../ui/inbox/fixtures.js';
import { responderIndicatorState } from '../../web/components/inbox/ResponderIndicator.js';

/** ux-1 PR C — chat header: one bot indicator (the mascot), no duplicate actions, same in both themes. */

const d = await dom();
const temp = await mkdtemp(join(tmpdir(), 'inbox-header-'));
const output = join(temp, 'inbox.cjs');
await bundleInbox({ outfile: output });
const req = createRequire(new URL('../../web/package.json', import.meta.url));
let source = await readFile(output, 'utf8');
source = source.replace(/require\("(react(?:\/[^" ]+)?)"\)/g, (_, id) => `require(${JSON.stringify(req.resolve(id))})`);
await writeFile(output, source);
const ui = createRequire(import.meta.url)(output);
const globals = globalThis as any;
afterEach(async () => { await d.cleanup(); delete globals.__inboxQA; document.documentElement.classList.remove('dark'); });
after(async () => { await d.cleanup(); await rm(temp, { recursive: true, force: true }); });

let seq = 0;
const automation = { ...thread.header.channelAccount!, transport: 'automation' as const };
const render = (header: Record<string, unknown>, over: Record<string, unknown> = {}) => {
  const initial = { ...thread, header: { ...thread.header, channelAccount: automation, id: `hdr-${seq++}`, ...header }, pipeline: { contactId: 'contact-1', origin: { label: 'Anuncio', tone: 'bg-origin-ad-bg text-origin-ad-fg', detail: 'Promo' }, oppStage: 'Agendó' } };
  globals.fetch = () => new Promise(() => {});
  return d.render(d.h(ui.InboxThread, { clientId: 'test', initial, viewerUserId: 'reception', viewerName: 'Recepción', viewerIsFullAccess: false, ...over }));
};
const head = (host: HTMLElement) => host.querySelector('[data-ib-thread-head]')!;
const composer = (host: HTMLElement) => host.querySelector('[data-ib-composer-band]')!;

test('bot: the mascot indicator only, named «El bot está respondiendo»; no chip, no robot', async () => {
  const host = await render({ mode: 'bot', assignedAgentUserId: null, assignedAgentName: null });
  const ind = head(host).querySelector('[data-ib-indicator]')!;
  assert.equal(ind.getAttribute('data-kind'), 'bot');
  const mascot = ind.querySelector('[data-mai-mascot]')!;
  assert.equal(mascot.getAttribute('role'), 'img');
  assert.equal(mascot.getAttribute('aria-label'), 'El bot está respondiendo');
  assert.equal(mascot.getAttribute('title'), 'El bot está respondiendo', 'tooltip');
  assert.ok(mascot.hasAttribute('data-animated'));
  assert.equal(mascot.querySelectorAll('[data-mai-eye]').length, 2);
  assert.doesNotMatch(d.textOf(head(host)), /Bot responde/);
  assert.equal(head(host).querySelector('[data-ib-who-icon], [data-ib-who-text]'), null);
});

test('person: initials and «Atiende {nombre}»; the mascot is not shown', async () => {
  const host = await render({ mode: 'human', assignedAgentUserId: 'diego', assignedAgentName: 'Diego Pérez' });
  const ind = head(host).querySelector('[data-ib-indicator]')!;
  assert.equal(ind.getAttribute('data-kind'), 'person');
  assert.equal(ind.getAttribute('aria-label'), 'Atiende Diego');
  assert.match(d.textOf(ind), /DP/);
  assert.equal(head(host).querySelector('[data-mai-mascot]'), null);
});

test('escalated and unattended: the existing warning chip', async () => {
  const host = await render({ mode: 'pending', assignedAgentUserId: null, assignedAgentName: null });
  const ind = head(host).querySelector('[data-ib-indicator]')!;
  assert.equal(ind.getAttribute('data-kind'), 'pending');
  assert.match(d.textOf(ind), /Necesita una persona/);
  assert.equal(head(host).querySelector('[data-mai-mascot]'), null);
});

test('indicator states, as a model', () => {
  const base = { assignedName: null, assignedIsViewer: false, viewerName: 'Laura', nativeAssistant: null } as const;
  assert.deepEqual(responderIndicatorState({ ...base, mode: 'bot' }), { kind: 'bot', label: 'El bot está respondiendo' });
  assert.deepEqual(responderIndicatorState({ ...base, mode: 'pending' }), { kind: 'pending', label: 'Necesita una persona' });
  assert.deepEqual(responderIndicatorState({ ...base, mode: 'human', assignedIsViewer: true }), { kind: 'person', name: 'Laura', label: 'Atiende Laura' });
  assert.deepEqual(responderIndicatorState({ ...base, mode: 'human', assignedName: 'Diego Pérez' }), { kind: 'person', name: 'Diego Pérez', label: 'Atiende Diego' });
  assert.equal(responderIndicatorState({ ...base, mode: 'bot', nativeAssistant: 'unavailable' }).kind, 'unavailable');
});

test('header: no «Ver ficha ↗», no «Tomar conversación»; origin (OriginChip) and stage stay', async () => {
  const host = await render({ mode: 'bot', assignedAgentUserId: null, assignedAgentName: null }, { onOpenDetails: () => {} });
  assert.doesNotMatch(d.textOf(head(host)), /Ver ficha/);
  assert.equal(d.findButton('Tomar conversación', head(host)), null);
  assert.equal(d.findButton('Devolver al bot', head(host)), null);
  assert.ok(d.getButton('Ficha del cliente', head(host)), '«Ficha» opens the record');
  const origin = head(host).querySelector('[data-origin-chip]')!;
  assert.match(d.textOf(origin), /Anuncio\s*· Promo/);
  assert.match(d.textOf(head(host)), /Agendó/);
});

test('every handoff action is reachable from the composer area', async () => {
  // bot → take
  let host = await render({ mode: 'bot', assignedAgentUserId: null, assignedAgentName: null });
  assert.ok(d.getButton('Tomar conversación', composer(host)));
  await d.cleanup();
  // escalated → take, or return to the bot without taking
  host = await render({ mode: 'pending', assignedAgentUserId: null, assignedAgentName: null });
  assert.ok(d.getButton('Tomar conversación', composer(host)));
  assert.ok(d.getButton('Devolver al bot', composer(host)));
  await d.cleanup();
  // mine → return to the bot, straight away (ux-3: «Deshacer» replaces the confirmation)
  host = await render({ mode: 'human', assignedAgentUserId: 'reception', assignedAgentName: 'Recepción' });
  const back = d.getButton('Devolver al bot', composer(host));
  assert.equal(back.disabled, false);
  await d.click(back);
  assert.equal(document.querySelector('[role="alertdialog"]'), null, 'your own return does not ask');
  await d.cleanup();
  // an admin returning a colleague's → it still asks (there is nothing to undo to)
  host = await render({ mode: 'human', assignedAgentUserId: 'diego', assignedAgentName: 'Diego Pérez' }, { viewerIsFullAccess: true });
  await d.click(d.getButton('Devolver al bot', composer(host)));
  assert.ok(document.querySelector('[role="alertdialog"]'), 'a colleague\'s return asks to confirm');
  await d.cleanup();
  // someone else's → visible but disabled, with the reason in words
  host = await render({ mode: 'human', assignedAgentUserId: 'diego', assignedAgentName: 'Diego Pérez' });
  assert.equal(d.getButton('Devolver al bot', composer(host)).disabled, true);
  assert.match(d.textOf(composer(host)), /Diego está respondiendo/);
});

test('the header renders identically in light and dark', async () => {
  const markup = async (dark: boolean) => {
    document.documentElement.classList.toggle('dark', dark);
    const host = await render({ id: 'same-thread', mode: 'bot', assignedAgentUserId: null, assignedAgentName: null });
    const html = head(host).outerHTML;
    await d.cleanup();
    return html;
  };
  assert.equal(await markup(false), await markup(true));
});

test('reduced motion: the mascot is static (CSS)', () => {
  const css = readFileSync(new URL('../../web/app/globals.css', import.meta.url), 'utf8');
  const block = css.slice(css.indexOf('/* ── MAI mascot'));
  assert.match(block, /\[data-mai-mascot\]\[data-animated\] \[data-mai-body\] \{ animation: mai-breathe/);
  assert.match(block, /@media \(prefers-reduced-motion: reduce\) \{\s*\[data-mai-mascot\] \[data-mai-body\], \[data-mai-mascot\] \[data-mai-eye\], \[data-mai-mascot\] \[data-mai-eyes\] \{ animation: none !important; transition: none; transform: none !important; \}/);
  // Slow and gentle: no bounce keyframes, a breath under 5 % and a multi-second cycle.
  assert.match(block, /@keyframes mai-breathe \{ 0%, 100% \{ transform: scale\(1\); \} 50% \{ transform: scale\(1\.0[0-4]\d*\); \} \}/);
  assert.match(block, /mai-breathe [4-9](\.\d+)?s/);
  assert.match(block, /mai-blink [4-9](\.\d+)?s/);
  // The launcher's exact red in both themes, never the theme's (lighter, in dark) --brand.
  assert.doesNotMatch(block, /var\(--brand\)/);
});

// ── ux-1b: the mascot is the launcher's character, alive in the header ───────────────────────
const zone = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-mai-hover-zone]')!;
const mascot = (host: HTMLElement) => head(host).querySelector<HTMLElement>('[data-mai-mascot]')!;
const shape = (host: HTMLElement) => mascot(host).querySelector('[data-mai-shape]')!.getAttribute('d');
const pointer = (type: string, pointerType = 'mouse') => {
  const P = (window as any).PointerEvent ?? window.MouseEvent;
  const e = new P(type, { bubbles: false });
  Object.defineProperty(e, 'pointerType', { value: pointerType });
  return e;
};
const frames = (ms = 120) => d.act(() => new Promise<void>((r) => setTimeout(r, ms)));

test('mascot artwork: an SVG blob in the launcher red, two glowing oval eyes, 32 px, no badge', async () => {
  const host = await render({ mode: 'bot', assignedAgentUserId: null, assignedAgentName: null });
  const m = mascot(host);
  assert.equal(m.style.getPropertyValue('--mai-size'), '32px');
  const svg = m.querySelector('svg')!;
  assert.equal(svg.getAttribute('width'), '32');
  assert.equal(svg.getAttribute('aria-hidden'), 'true', 'the span carries the name, the drawing is decorative');
  assert.equal(m.querySelector('[data-mai-shape]')!.getAttribute('fill'), '#e60a2f');
  assert.equal(m.querySelectorAll('[data-mai-eye] ellipse').length, 4, 'each eye: a glow + the crisp oval');
  assert.ok(m.querySelector('filter feGaussianBlur'), 'the eyes glow');
  assert.doesNotMatch(d.textOf(m), /\d/, 'no number badge');
  assert.equal(m.getAttribute('data-state'), 'idle');
});

test('mascot: idle until the pointer enters the conversation panel, alert (morphing) while inside, idle again on leave', async () => {
  const host = await render({ mode: 'bot', assignedAgentUserId: null, assignedAgentName: null });
  const round = shape(host);
  assert.ok(zone(host).contains(head(host)) && zone(host).contains(composer(host)), 'the zone is the whole middle panel');
  await frames();
  assert.equal(mascot(host).getAttribute('data-state'), 'idle');
  assert.equal(shape(host), round, 'idle stays round');
  await d.act(async () => { zone(host).dispatchEvent(pointer('pointerenter')); });
  assert.equal(mascot(host).getAttribute('data-state'), 'alert');
  await frames(200);
  const morphed = shape(host);
  assert.notEqual(morphed, round, 'the body morphs away from round');
  await frames(200);
  assert.notEqual(shape(host), morphed, 'and keeps moving while the pointer stays inside');
  await d.act(async () => { zone(host).dispatchEvent(pointer('pointerleave')); });
  assert.equal(mascot(host).getAttribute('data-state'), 'idle');
  await frames(2500);
  assert.equal(shape(host), round, 'eases back to round');
});

test('mascot: a touch does not trigger the alert', async () => {
  const host = await render({ mode: 'bot', assignedAgentUserId: null, assignedAgentName: null });
  await d.act(async () => { zone(host).dispatchEvent(pointer('pointerenter', 'touch')); });
  assert.equal(mascot(host).getAttribute('data-state'), 'idle');
});

test('mascot: reduced motion keeps it static and round on hover', async () => {
  const original = window.matchMedia;
  window.matchMedia = ((q: string) => ({ matches: /reduce/.test(q), media: q, addEventListener() {}, removeEventListener() {} })) as any;
  try {
    const host = await render({ mode: 'bot', assignedAgentUserId: null, assignedAgentName: null });
    const round = shape(host);
    await d.act(async () => { zone(host).dispatchEvent(pointer('pointerenter')); });
    await frames(200);
    assert.equal(mascot(host).getAttribute('data-state'), 'idle');
    assert.equal(shape(host), round);
  } finally { window.matchMedia = original; }
});

test('mascot: only while the bot handles the conversation', async () => {
  for (const mode of ['human', 'pending'] as const) {
    const host = await render({ mode, assignedAgentUserId: mode === 'human' ? 'diego' : null, assignedAgentName: mode === 'human' ? 'Diego Pérez' : null });
    await d.act(async () => { zone(host).dispatchEvent(pointer('pointerenter')); });
    // The header indicator; (ux-3) the composer's «Devolver al bot» carries a static one.
    assert.equal(head(host).querySelector('[data-mai-mascot]'), null, `${mode}: no mascot in the header`);
    await d.cleanup();
  }
});
