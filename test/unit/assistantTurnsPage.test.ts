import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import type { TurnDetail, TurnListRow, TurnStepView } from '../../src/agentTurns/view.js';
import { backToListHref, listQueryFrom, rowAnchor, turnHref } from '../../web/lib/assistantTurnsLinks.js';
import { findChrome, measureInChrome } from './support/layout.js';

/**
 * saas-5a follow-up — two defects of «Turnos del asistente»:
 *
 * 1. «VOLVER» KEEPS THE LIST. Opening a turn and going back reset the dates to today. Every row now
 *    carries the list's state (dates, result, real/shadow, conversation, page) and the turn's
 *    «volver» rebuilds exactly that list, back at the row (`#turno-<id>`).
 * 2. THE WHOLE PAGE SCROLLS. With six or more turns the bottom rows were unreachable: the list card
 *    was a growing PageShell (flex-1 + min-h-0 + overflow-hidden) inside a <main> pinned to the
 *    viewport, so it clipped instead of overflowing. Rendered in headless Chrome inside a copy of
 *    the app shell's scroll container, the last row (and the detail's last timeline item) must be
 *    reachable by scrolling, unclipped, at desktop and phone widths.
 */

const root = resolve(process.cwd());
const temp = await mkdtemp(join(tmpdir(), 'turns-ui-'));
after(() => rm(temp, { recursive: true, force: true }));
const output = join(temp, 'ui.cjs');
await build({
  stdin: { contents: `export {TurnsList} from './web/components/turns/TurnsList.tsx'; export {TurnDetailView} from './web/components/turns/TurnDetailView.tsx';`, resolveDir: root, loader: 'tsx' },
  outfile: output, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react/jsx-runtime', 'react-dom', 'pg'], loader: { '.css': 'empty' },
  tsconfig: resolve(root, 'web/tsconfig.json'),
  plugins: [{ name: 'turns-test-link', setup(b) {
    b.onResolve({ filter: /^next\/link$/ }, (args) => ({ path: args.path, namespace: 'turns-test' }));
    b.onLoad({ filter: /.*/, namespace: 'turns-test' }, () => ({ loader: 'tsx', contents: `import React from 'react'; export default function Link({ prefetch, scroll, ...props }){ return <a {...props}/> }` }));
  } }],
});
const web = createRequire(new URL('../../web/package.json', import.meta.url));
let source = await readFile(output, 'utf8');
source = source.replace(/require\("(react(?:-dom)?(?:\/[^" ]+)?)"\)/g, (_, id: string) => `require(${JSON.stringify(web.resolve(id))})`);
await writeFile(output, source);
const ui = createRequire(import.meta.url)(output) as { TurnsList: (p: unknown) => unknown; TurnDetailView: (p: unknown) => unknown };
const React = web('react') as typeof import('react');
const { renderToStaticMarkup } = web('react-dom/server') as typeof import('react-dom/server');
const html = (el: unknown) => renderToStaticMarkup(el as never);

const CLIENT = { id: '11111111-1111-4111-8111-111111111111', name: 'Barbería Prueba' };
const CONV = '22222222-2222-4222-8222-222222222222';
const id = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
const AT = Date.UTC(2020, 2, 5, 15, 0, 0);
const outcome = { label: 'Respondió', tone: 'ok' as const, reason: null, handedOver: false, failed: false, notAnswered: false };

function row(n: number): TurnListRow {
  return {
    id: id(n), kind: n % 4 === 0 ? 'shadow' : 'live', status: 'sent', createdAt: new Date(AT - n * 600_000).toISOString(), conversationId: CONV,
    contact: { name: null, whatsappUsername: null, ref: `5730012345${String(n).padStart(2, '0')}` },
    customerText: `Hola, ¿tienen cupo el sábado en la tarde para corte y barba? Mensaje de prueba número ${n}.`,
    replyText: 'Sí, el sábado hay cupo a las 3:00 p. m. y a las 4:30 p. m. ¿Cuál te sirve?', durationMs: 6100 + n, costUsd: 0.0009,
    model: 'gpt-5.6-luna', coreVersion: 'core@2', packVersion: 'barberia@2', configVersionNo: 3, errorCode: null, outcome, slow: n === 3,
  };
}
const ROWS = Array.from({ length: 14 }, (_, i) => row(i + 1));
const SUMMARY = { turns: 14, answered: 11, drafted: 3, handedOver: 0, failed: 0, slow: 1, notAnswered: 0, costUsd: 0.0126, p95Ms: 7000, live: 11, shadow: 3 };

function list(over: Record<string, unknown> = {}) {
  return React.createElement(ui.TurnsList as never, {
    client: CLIENT, mode: 'mai', timeZone: 'America/Bogota', range: { desde: '2020-03-01', hasta: '2020-03-05', today: '2020-03-05' },
    outcome: 'fallidos', kind: 'sombra', conversation: { id: CONV, contact: { name: null, whatsappUsername: null, ref: '573001234501' } },
    summary: SUMMARY, rows: ROWS, nextCursor: 'MjAyMC0wMy0wNXx4', cursor: 'MjAyMC0wMy0wNnx5', hasWorkflows: true, ...over,
  } as never);
}

function step(seq: number, kind: string, name: string, payload: Record<string, unknown>): TurnStepView {
  return { seq, kind, name, startedAt: new Date(AT + seq * 1000).toISOString(), durationMs: 300, ok: true, errorCode: null, payload, purged: false,
    model: kind === 'model_call' ? 'gpt-5.6-luna' : null, tokensIn: kind === 'model_call' ? 2000 : null, tokensCached: 0, tokensOut: 50, tokensReasoning: 0,
    costUsd: kind === 'model_call' ? 0.0003 : null, requestId: kind === 'model_call' ? `req_${seq}` : null };
}

function detail(): TurnDetail {
  const steps: TurnStepView[] = [];
  let seq = 0;
  for (let round = 0; round < 8; round++) {
    steps.push(step(seq++, 'model_call', 'model.gpt-5.6-luna', { round: round + 1 }));
    steps.push(step(seq++, 'tool_call', 'ver_disponibilidad', { arguments: '{"servicio":"Corte","fecha_desde":"2020-03-07","fecha_hasta":"2020-03-07"}', output: '{"slots":[1,2,3]}' }));
  }
  steps.push(step(seq++, 'send', 'whatsapp.send', { text: 'Sí, el sábado hay cupo a las 3:00 p. m.' }));
  const base = row(1);
  return {
    ...base, kind: 'live', channelAccountId: null, outputMode: 'send', dueAt: base.createdAt, firstInboundAt: base.createdAt, lastInboundAt: base.createdAt,
    startedAt: base.createdAt, finishedAt: new Date(AT + seq * 1000).toISOString(), attemptNo: 1, promptHash: 'abc', errorDetail: null,
    timings: { from_last_inbound_ms: 6100, wait_ms: 8000, model_ms: 2400 }, tokens: { in: 16000, cached: 0, out: 400, reasoning: 0 },
    inbound: [{ id: 'm1', sender: 'user', text: base.customerText, contentType: 'text', at: base.createdAt }], context: [],
    reply: { id: 'r1', text: 'Sí, el sábado hay cupo a las 3:00 p. m.', status: 'sent', delivery: 'read', failureCode: null }, steps, noticeText: null,
  };
}

const hrefs = (markup: string) => [...markup.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));

// ── 1. «volver» keeps the list ──────────────────────────────────────────────────────────────

test('every row carries the list (dates, result, real/shadow, conversation, page) and has its anchor', () => {
  const markup = html(list());
  for (const r of ROWS) {
    const h = hrefs(markup).find((x) => x.startsWith(`/clients/${CLIENT.id}/asistente/turnos/${r.id}`));
    assert.ok(h, `row ${r.id} links to its turn`);
    const q = new URL(h!, 'http://x').searchParams;
    assert.deepEqual(Object.fromEntries(q), { desde: '2020-03-01', hasta: '2020-03-05', resultado: 'fallidos', tipo: 'sombra', conversacion: CONV, despues: 'MjAyMC0wMy0wNnx5' });
    assert.ok(markup.includes(`id="${rowAnchor(r.id)}"`), 'the row is an anchor «volver» can land on');
  }
  // The default view (today, no filter, newest page) adds nothing to the link.
  const plain = html(list({ range: { desde: '2020-03-05', hasta: '2020-03-05', today: '2020-03-05' }, outcome: null, kind: null, conversation: null, cursor: null }));
  assert.ok(hrefs(plain).includes(`/clients/${CLIENT.id}/asistente/turnos/${ROWS[0].id}`));
});

test('the turn\'s «volver» rebuilds the list it came from, at its row; from an email it shows the turn\'s day', () => {
  const t = detail();
  const fromList = { desde: '2020-03-01', hasta: '2020-03-05', resultado: 'fallidos', tipo: 'sombra', conversacion: CONV, despues: 'MjAyMC0wMy0wNnx5' };
  const back = (markup: string) => /data-testid="turn-back"[^>]*href="([^"]+)"|href="([^"]+)"[^>]*data-testid="turn-back"/.exec(markup);
  const m = back(html(React.createElement(ui.TurnDetailView as never, { clientId: CLIENT.id, clientName: CLIENT.name, turn: t, timeZone: 'America/Bogota', list: fromList } as never)));
  assert.ok(m);
  const h = (m![1] ?? m![2]).replace(/&amp;/g, '&');
  const u = new URL(h, 'http://x');
  assert.equal(u.pathname, `/clients/${CLIENT.id}/asistente/turnos`);
  assert.deepEqual(Object.fromEntries(u.searchParams), fromList, 'every filter and the page come back');
  assert.equal(u.hash, `#${rowAnchor(t.id)}`, 'and the list scrolls back to the row');

  const m2 = back(html(React.createElement(ui.TurnDetailView as never, { clientId: CLIENT.id, clientName: CLIENT.name, turn: t, timeZone: 'America/Bogota' } as never)));
  const u2 = new URL((m2![1] ?? m2![2]).replace(/&amp;/g, '&'), 'http://x');
  assert.deepEqual(Object.fromEntries(u2.searchParams), { desde: '2020-03-05', hasta: '2020-03-05' }, 'opened from an alert: the turn\'s own day');

  // The round trip through the URL: the detail page reads exactly the list's keys and nothing else.
  const opened = new URL(turnHref(CLIENT.id, t.id, fromList), 'http://x');
  const sp: Record<string, string> = { ...Object.fromEntries(opened.searchParams), otra: 'cosa' };
  assert.deepEqual(listQueryFrom(sp), fromList);
  assert.equal(backToListHref(CLIENT.id, t.id, listQueryFrom(sp), '2020-03-05'), `/clients/${CLIENT.id}/asistente/turnos?${new URLSearchParams(fromList)}#${rowAnchor(t.id)}`);
  assert.deepEqual(listQueryFrom({ desde: ['2020-03-01', '2020-03-09'], resultado: '   ' }), { desde: '2020-03-01' }, 'first value, blanks dropped');
});

// ── 2. the whole page scrolls ───────────────────────────────────────────────────────────────

const chrome = findChrome();
const skip = chrome ? false : process.env.CI ? false : 'no Chrome/Chromium found (set CHROME_BIN) — required in CI';
const SHOTS = process.env.TURNS_PAGE_SHOTS;

// A copy of app/layout.tsx's frame: the shell's ONE scroll container (asserted against the source below).
const SCROLLER = 'flex min-w-0 min-h-0 flex-1 flex-col overflow-y-auto p-[var(--content-pad)]';
const FRAME = 'u-shell-frame flex min-w-0 min-h-0 flex-1 flex-col';
const shell = (page: string, w: number, h: number) =>
  `<div class="flex flex-col overflow-hidden" style="width:${w}px;height:${h}px"><div class="flex min-h-0 flex-1"><div class="${FRAME}"><div id="scroller" class="${SCROLLER}">${page}</div></div></div></div>`;

test('the test\'s shell is the app\'s shell (same scroll container classes as app/layout.tsx)', () => {
  const layout = readFileSync(resolve(root, 'web/app/layout.tsx'), 'utf8');
  assert.ok(layout.includes(`className="${SCROLLER}"`), 'app/layout.tsx scroll container changed: update this test\'s copy');
  assert.ok(layout.includes(`className="${FRAME}"`), 'app/layout.tsx frame changed: update this test\'s copy');
});

const MEASURE = (target: string) => `
const sc = document.getElementById('scroller');
const items = [...document.querySelectorAll(${JSON.stringify(target)})];
const last = items[items.length - 1];
const out = { items: items.length, scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight };
sc.scrollTop = sc.scrollHeight;
const clippedBy = (el) => {
  if (!el) return 'missing';
  const r = el.getBoundingClientRect();
  for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
    const cs = getComputedStyle(a);
    if (/hidden|auto|scroll|clip/.test(cs.overflowY + ' ' + cs.overflowX)) {
      const ar = a.getBoundingClientRect();
      if (r.top < ar.top - 1 || r.bottom > ar.bottom + 1) return (a.id || a.tagName.toLowerCase()) + ' [' + String(a.className).slice(0, 80) + ']';
    }
  }
  return null;
};
out.lastClippedBy = clippedBy(last);
out.moreClippedBy = clippedBy(document.querySelector('[data-testid="turns-more"]'));
out.docScrollX = document.documentElement.scrollWidth > window.innerWidth;
return out;`;

interface Measured { items: number; scrollHeight: number; clientHeight: number; lastClippedBy: string | null; moreClippedBy: string | null; docScrollX: boolean }

for (const [label, width, window, height] of [['desktop', 1280, 1280, 800], ['phone (390 px)', 390, 500, 800]] as const) {
  test(`the list with 14 turns scrolls to its last row — ${label}`, { skip }, async () => {
    const body = shell(html(list()), width, height);
    if (SHOTS) await measureInChrome(chrome!, { body, width: window, height, measure: 'return 0;', screenshot: `${SHOTS}/list-${width}.png` });
    const r = await measureInChrome<Measured>(chrome!, { body, width: window, height, measure: MEASURE('[data-turn]') });
    assert.equal(r.items, 14);
    assert.ok(r.scrollHeight > r.clientHeight, `the page overflows its frame and scrolls (${r.scrollHeight} > ${r.clientHeight})`);
    assert.equal(r.lastClippedBy, null, 'scrolled to the bottom, the last row is fully visible — nothing clips it');
    assert.equal(r.moreClippedBy, null, '«Ver turnos más antiguos» is reachable too');
    assert.equal(r.docScrollX, false, 'no sideways page scroll');
  });

  test(`a long turn detail scrolls to its last timeline item — ${label}`, { skip }, async () => {
    const page = html(React.createElement(ui.TurnDetailView as never, { clientId: CLIENT.id, clientName: CLIENT.name, turn: detail(), timeZone: 'America/Bogota' } as never));
    const body = shell(page, width, height);
    if (SHOTS) await measureInChrome(chrome!, { body, width: window, height, measure: 'return 0;', screenshot: `${SHOTS}/detail-${width}.png` });
    const r = await measureInChrome<Measured>(chrome!, { body, width: window, height, measure: MEASURE('[data-testid="turn-timeline"] > li') });
    assert.ok(r.items >= 17, `the timeline has every step (${r.items})`);
    assert.ok(r.scrollHeight > r.clientHeight);
    assert.equal(r.lastClippedBy, null, 'the last timeline item is reachable');
    assert.equal(r.docScrollX, false);
  });
}
