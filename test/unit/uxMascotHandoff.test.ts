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

/**
 * ux-3 — (1) the mascot's eyes follow the pointer, capped inside the body, eased, back to centre
 * on leave / rest; touch and reduced motion keep them centred. (2) «Devolver al bot» is a status
 * bar fused to the composer while a person has the conversation, with a «Deshacer» toast.
 */

const d = await dom();
const temp = await mkdtemp(join(tmpdir(), 'inbox-ux3-'));
const output = join(temp, 'inbox.cjs');
await bundleInbox({ outfile: output });
const req = createRequire(new URL('../../web/package.json', import.meta.url));
let source = await readFile(output, 'utf8');
source = source.replace(/require\("(react(?:\/[^" ]+)?)"\)/g, (_, id) => `require(${JSON.stringify(req.resolve(id))})`);
await writeFile(output, source);
const ui = createRequire(import.meta.url)(output);
const globals = globalThis as any;

const leaveWindow = () => document.documentElement.dispatchEvent(new (window as any).PointerEvent('pointerleave', { bubbles: false }));
afterEach(async () => { leaveWindow(); await d.cleanup(); delete globals.__inboxQA; document.documentElement.classList.remove('dark'); });
after(async () => { await d.cleanup(); await rm(temp, { recursive: true, force: true }); });

let seq = 0;
const automation = { ...thread.header.channelAccount!, transport: 'automation' as const };
const initialFor = (header: Record<string, unknown>) => ({ ...thread, header: { ...thread.header, channelAccount: automation, id: `ux3-${seq++}`, ...header } });
const render = (header: Record<string, unknown>, over: Record<string, unknown> = {}) => {
  globals.fetch = () => new Promise(() => {});
  return d.render(d.h(ui.InboxThread, { clientId: 'test', initial: initialFor(header), viewerUserId: 'reception', viewerName: 'Recepción', viewerIsFullAccess: false, ...over }));
};
const BOT = { mode: 'bot', assignedAgentUserId: null, assignedAgentName: null };
const MINE = { mode: 'human', assignedAgentUserId: 'reception', assignedAgentName: 'Recepción' };
const DIEGO = { mode: 'human', assignedAgentUserId: 'diego', assignedAgentName: 'Diego Pérez' };
const band = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-ib-composer-band]')!;
const bar = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-ib-handoff-bar]');

// ── (1) gaze ──────────────────────────────────────────────────────────────────────────────

const move = (x: number, y: number, pointerType = 'mouse') => {
  const P = (window as any).PointerEvent ?? window.MouseEvent;
  const e = new P('pointermove', { clientX: x, clientY: y, bubbles: true });
  Object.defineProperty(e, 'pointerType', { value: pointerType });
  window.dispatchEvent(e);
};
const wait = (ms: number) => d.act(() => new Promise<void>((r) => setTimeout(r, ms)));
/** The eyes' current offset (0,0 when centred: no transform attribute). */
const gaze = (root: ParentNode) => {
  const t = root.querySelector('[data-mai-gaze]')!.getAttribute('transform');
  if (!t) return { x: 0, y: 0, len: 0 };
  const [, x, y] = /translate\((-?[\d.]+) (-?[\d.]+)\)/.exec(t)!.map(Number);
  return { x, y, len: Math.hypot(x, y) };
};
const headMascot = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-ib-thread-head] [data-mai-mascot]')!;

test('gaze model: toward the pointer, never past the cap, centred when on the mascot', () => {
  assert.ok(ui.GAZE_CAP >= 2 && ui.GAZE_CAP <= 3, 'about 2–3 px at 32 px');
  assert.deepEqual(ui.gazeOffset(0, 0), { x: 0, y: 0 });
  for (const [dx, dy] of [[1, 0], [30, -30], [-400, 10], [5000, 5000], [0, -1e6], [-1e9, 1e9]]) {
    const o = ui.gazeOffset(dx, dy);
    assert.ok(Math.hypot(o.x, o.y) <= ui.GAZE_CAP + 1e-9, `within the cap for ${dx},${dy}`);
    assert.equal(Math.sign(o.x), Math.sign(dx));
    assert.equal(Math.sign(o.y), Math.sign(dy));
  }
  assert.ok(Math.hypot(...Object.values(ui.gazeOffset(20, 0)) as [number, number]) < Math.hypot(...Object.values(ui.gazeOffset(400, 0)) as [number, number]), 'grows with distance');
});

test('gaze: the header mascot looks toward the pointer, eased and capped, and back to centre on pointerleave', async () => {
  const host = await render(BOT);
  const m = headMascot(host);
  assert.equal(gaze(m).len, 0, 'centred at rest');
  await d.act(async () => move(1200, 800)); // down-right of the mascot (happy-dom lays it out at 0,0)
  await wait(30);
  const early = gaze(m);
  assert.ok(early.len > 0, 'starts moving');
  await wait(600);
  const settled = gaze(m);
  assert.ok(settled.len > early.len, 'eased, not a jump');
  assert.ok(settled.x > 0 && settled.y > 0, 'toward the pointer');
  assert.ok(settled.len <= ui.GAZE_CAP + 0.01, `never past the cap (${settled.len})`);
  await d.act(async () => move(-1200, -800));
  await wait(600);
  assert.ok(gaze(m).x < 0 && gaze(m).y < 0, 'follows to the other side');
  assert.ok(gaze(m).len <= ui.GAZE_CAP + 0.01);
  await d.act(async () => leaveWindow());
  await wait(900);
  assert.equal(gaze(m).len, 0, 'back to centre when the pointer leaves the window');
});

test('gaze: drifts back to centre when the pointer rests', async () => {
  const host = await render(BOT);
  await d.act(async () => move(900, 100));
  await wait(500);
  assert.ok(gaze(headMascot(host)).len > 0);
  await wait(ui.GAZE_IDLE_MS + 700);
  assert.equal(gaze(headMascot(host)).len, 0);
});

test('gaze: works in the alert star too, and blinking stays on the eyes', async () => {
  const host = await render(BOT);
  const zone = host.querySelector<HTMLElement>('[data-mai-hover-zone]')!;
  const P = (window as any).PointerEvent ?? window.MouseEvent;
  const enter = new P('pointerenter', { bubbles: false });
  Object.defineProperty(enter, 'pointerType', { value: 'mouse' });
  await d.act(async () => { zone.dispatchEvent(enter); move(1000, 0); });
  await wait(500);
  assert.equal(headMascot(host).getAttribute('data-state'), 'alert');
  assert.ok(gaze(headMascot(host)).len > 0, 'the eyes still look while alert');
  // The offset group wraps the eyes; the blink animates each eye inside it.
  assert.equal(headMascot(host).querySelectorAll('[data-mai-gaze] [data-mai-eyes] [data-mai-eye]').length, 2);
  const css = readFileSync(new URL('../../web/app/globals.css', import.meta.url), 'utf8');
  assert.match(css, /\[data-mai-mascot\]\[data-animated\] \[data-mai-eye\] \{ animation: mai-blink/);
  // Scales around the drawing's own centre (the old view-box 50% origin pulled the eyes up-left).
  assert.match(css, /\[data-mai-mascot\] \[data-mai-eyes\] \{ transform-box: fill-box; transform-origin: center;/);
  assert.doesNotMatch(css.slice(css.indexOf('/* ── MAI mascot')), /transform-box: view-box/);
});

test('gaze: touch keeps the eyes centred', async () => {
  const host = await render(BOT);
  await d.act(async () => move(1200, 800, 'touch'));
  await wait(400);
  assert.equal(gaze(headMascot(host)).len, 0);
});

test('gaze: reduced motion disables it', async () => {
  const original = window.matchMedia;
  window.matchMedia = ((q: string) => ({ matches: /reduce/.test(q), media: q, addEventListener() {}, removeEventListener() {} })) as any;
  try {
    const host = await render(BOT);
    await d.act(async () => move(1200, 800));
    await wait(400);
    assert.equal(gaze(headMascot(host)).len, 0);
  } finally { window.matchMedia = original; }
});

test('gaze: a static mascot (the bar\'s icon) never moves its eyes', async () => {
  const host = await d.render(d.h(ui.MaiMascot, { size: 18 }));
  await d.act(async () => move(1200, 800));
  await wait(400);
  assert.equal(gaze(host).len, 0);
});

// ── (2) «Devolver al bot» ─────────────────────────────────────────────────────────────────

test('the bar: only while a person has the conversation', async () => {
  for (const header of [BOT, { mode: 'pending', assignedAgentUserId: null, assignedAgentName: null }]) {
    const host = await render(header);
    assert.equal(bar(host), null, `${header.mode}: no bar`);
    await d.cleanup();
  }
  const host = await render(MINE);
  const b = bar(host)!;
  assert.ok(b, 'human: the bar');
  assert.match(d.textOf(b), /^Estás atendiendo esta conversación/);
  const btn = d.getButton('Devolver al bot', b);
  assert.equal(btn.disabled, false);
  const icon = btn.querySelector('[data-mai-mascot]')!;
  assert.ok(icon, 'the mascot is the button\'s icon');
  assert.equal(icon.hasAttribute('data-animated'), false, 'static');
  assert.equal(icon.getAttribute('aria-hidden'), 'true', 'the words name the button');
  // Fused to the composer: the bar and the field are one card, the bar on top; no floating pill.
  const card = band(host).querySelector('[data-ib-composer-card]')!;
  assert.equal(card.firstElementChild, b);
  assert.ok(card.lastElementChild!.matches('[data-ib-field]'));
  assert.equal(host.querySelector('[data-ib-handoff]'), null);
  assert.match(b.className, /bg-surface-elevated/);
  assert.match(b.className, /text-foreground|border-line/);
});

test('the bar: someone else\'s conversation — «Atiende Diego», the button visible but disabled, with the reason', async () => {
  const host = await render(DIEGO);
  const b = bar(host)!;
  assert.match(d.textOf(b), /^Atiende Diego/);
  const btn = d.getButton('Devolver al bot', b);
  assert.equal(btn.disabled, true);
  assert.match(d.textOf(b), /Diego está respondiendo/);
  assert.equal(btn.getAttribute('aria-describedby'), 'thread-action-reason');
});

test('return and undo: the button returns it to the bot, «Deshacer» takes it back', async () => {
  const calls: string[] = [];
  const initial = initialFor(MINE);
  const header = initial.header as Record<string, unknown>;
  globals.__inboxQA = {
    return: async () => { calls.push('return'); Object.assign(header, BOT); return { ok: true, header: { ...header } }; },
    take: async () => { calls.push('take'); Object.assign(header, MINE); return { ok: true, header: { ...header } }; },
  };
  globals.fetch = async () => new Response(JSON.stringify(initial));
  const host = await d.render(d.h(ui.InboxThread, { clientId: 'test', initial: structuredClone(initial), viewerUserId: 'reception', viewerName: 'Recepción', viewerIsFullAccess: false }));
  await d.click(d.getButton('Devolver al bot', bar(host)!));
  await d.flush();
  assert.deepEqual(calls, ['return'], 'one call, no confirmation');
  assert.equal(document.querySelector('[role="alertdialog"]'), null);
  assert.equal(bar(host), null, 'the bot has it: no bar');
  assert.ok(d.getButton('Tomar conversación', band(host)));
  const toast = host.querySelector('[data-ib-return-toast]')!;
  assert.match(d.textOf(toast), /El bot volvió a atender/);
  assert.match(d.textOf(host.querySelector('[aria-live="polite"]')), /El bot volvió a atender/, 'announced');
  await d.click(d.getButton('Deshacer', toast as HTMLElement));
  await d.flush();
  assert.deepEqual(calls, ['return', 'take'], 'undo takes it straight back');
  assert.equal(host.querySelector('[data-ib-return-toast]'), null, 'the toast goes');
  assert.match(d.textOf(bar(host)), /Estás atendiendo esta conversación/, 'yours again');
});

test('keyboard: the bar\'s button is a real button; after returning, focus lands on «Deshacer»', async () => {
  const initial = initialFor(MINE);
  const header = initial.header as Record<string, unknown>;
  globals.__inboxQA = { return: async () => { Object.assign(header, BOT); return { ok: true, header: { ...header } }; } };
  globals.fetch = async () => new Response(JSON.stringify(initial));
  const host = await d.render(d.h(ui.InboxThread, { clientId: 'test', initial: structuredClone(initial), viewerUserId: 'reception', viewerName: 'Recepción', viewerIsFullAccess: false }));
  const btn = d.getButton('Devolver al bot', bar(host)!);
  assert.equal(btn.tagName, 'BUTTON');
  assert.notEqual(btn.tabIndex, -1);
  assert.match(btn.className, /u-focus/, 'the app\'s visible focus ring');
  btn.focus();
  await d.click(btn);
  await d.flush();
  assert.equal(document.activeElement?.textContent, 'Deshacer');
});

test('an admin returning a colleague\'s conversation: confirmed, then a toast without «Deshacer»', async () => {
  const initial = initialFor(DIEGO);
  const header = initial.header as Record<string, unknown>;
  globals.__inboxQA = { return: async () => { Object.assign(header, BOT); return { ok: true, header: { ...header } }; } };
  globals.fetch = async () => new Response(JSON.stringify(initial));
  const host = await d.render(d.h(ui.InboxThread, { clientId: 'test', initial: structuredClone(initial), viewerUserId: 'reception', viewerName: 'Recepción', viewerIsFullAccess: true }));
  await d.click(d.getButton('Devolver al bot', bar(host)!));
  const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
  assert.match(d.textOf(dialog), /Diego dejará de atenderla/);
  await d.click(d.all<HTMLButtonElement>('button', dialog).find((b) => d.textOf(b) === 'Devolver al bot')!);
  await d.flush();
  const toast = host.querySelector<HTMLElement>('[data-ib-return-toast]')!;
  assert.match(d.textOf(toast), /El bot volvió a atender/);
  assert.equal(d.findButton('Deshacer', toast), null);
});

test('the composer band renders identically in light and dark while a person has it', async () => {
  const markup = async (dark: boolean) => {
    document.documentElement.classList.toggle('dark', dark);
    const host = await render({ ...MINE, id: 'same-thread' });
    // React's useId differs per mount; everything else must match.
    const html = band(host).outerHTML.replace(/_r_[\w]+_/g, '_id_');
    await d.cleanup();
    return html;
  };
  assert.equal(await markup(false), await markup(true));
});
