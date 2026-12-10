import { strict as assert } from 'node:assert';
import { test, afterEach, after } from 'node:test';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { dom } from './support/dom.js';
import { bundleInbox } from '../ui/inbox/build.mjs';
import { grid, conversations } from '../ui/inbox/fixtures.js';
import { activeInboxFilters, activeFiltersLabel, flowFilterAvailable } from '../../web/lib/inboxFilters.js';
import { tabBadgeCounts, inTab, INBOX_TABS } from '../../web/lib/inboxPresent.js';

/** ux-1 PR B — Inbox filters: one segmented control with words, chips only for non-default filters. */

const d = await dom();
const temp = await mkdtemp(join(tmpdir(), 'inbox-filters-'));
const output = join(temp, 'inbox.cjs');
await bundleInbox({ outfile: output });
const req = createRequire(new URL('../../web/package.json', import.meta.url));
let source = await readFile(output, 'utf8');
source = source.replace(/require\("(react(?:\/[^" ]+)?)"\)/g, (_, id) => `require(${JSON.stringify(req.resolve(id))})`);
await writeFile(output, source);
const ui = createRequire(import.meta.url)(output);
const globals = globalThis as any;
afterEach(async () => { await d.cleanup(); delete globals.__inboxQA; });
after(async () => { await d.cleanup(); await rm(temp, { recursive: true, force: true }); });

const TWO = [{ id: 'test-flow', name: 'Gallery - Visto y escribiendo', active: true }, { id: 'other-flow', name: 'Recordatorios', active: true }];
const ONE = [TWO[0]];
const workspace = (over: Record<string, unknown> = {}, initial = grid) => {
  globals.fetch = async () => new Response(JSON.stringify(initial));
  return d.render(d.h(ui.ClientInboxWorkspace, {
    clientId: 'test', initial, scope: 'all', workflowHandoffActive: true,
    viewerUserId: 'reception', viewerName: 'Recepción', viewerIsFullAccess: false, workflows: TWO, ...over,
  }));
};
const head = (host: HTMLElement) => host.querySelector('[data-ib-list-head]')!;
const segments = (host: HTMLElement) => host.querySelector('[role="group"][aria-label="Filtrar conversaciones"]')!;

test('filter model: only non-default filters are active; one flow is never a filter', () => {
  assert.deepEqual(activeInboxFilters({ scope: 'all', workflows: TWO }), []);
  assert.deepEqual(activeInboxFilters({ scope: 'test-flow', workflows: TWO }), [{ key: 'flow', label: 'Flujo', value: 'Gallery - Visto y escribiendo' }]);
  assert.deepEqual(activeInboxFilters({ scope: 'test-flow', workflows: ONE }), [], 'a single flow is not presented as a filter');
  assert.deepEqual(activeInboxFilters({ scope: 'x', workflows: null, fallbackName: 'Desde la fila' }), [{ key: 'flow', label: 'Flujo', value: 'Desde la fila' }]);
  assert.equal(flowFilterAvailable(TWO), true);
  assert.equal(flowFilterAvailable(ONE), false);
  assert.equal(flowFilterAvailable([]), false);
  assert.equal(flowFilterAvailable(null), false);
  assert.equal(activeFiltersLabel(0), 'Filtros');
  assert.equal(activeFiltersLabel(1), 'Filtros, 1 activo');
  assert.equal(activeFiltersLabel(2), 'Filtros, 2 activos');
});

test('segmented control: words, one active segment; Escaladas/Persona count their list, Bot its open 24 h windows, Todas nothing', async () => {
  const host = await workspace();
  const expected = tabBadgeCounts(conversations, new Date(grid.asOf));
  for (const t of INBOX_TABS) {
    const b = t.key === 'all' ? d.getButton('Todas', segments(host)) : d.getButton(`${t.name}, `, segments(host));
    if (t.key === 'all') assert.equal(d.textOf(b).trim(), 'Todas', 'Todas carries no number');
    else assert.match(d.textOf(b), new RegExp(`${t.label}\\s*${expected[t.key]}`), `${t.label} shows its word and count`);
    if (t.key === 'bot') assert.match(b.getAttribute('aria-label')!, /en las últimas 24 h$/, 'the Bot number says what it counts');
    await d.click(b);
    assert.equal(segments(host).querySelectorAll('[aria-pressed="true"]').length, 1, 'exactly one active segment');
    assert.equal(b.getAttribute('aria-pressed'), 'true');
    const rows = host.querySelectorAll('[data-ib-row]').length;
    assert.equal(rows, conversations.filter((v) => inTab(v.mode, t.key)).length, `${t.label}: the list is the whole tab`);
    if (t.key === 'pending' || t.key === 'human') assert.equal(rows, expected[t.key], `${t.label}: the count matches the list`);
  }
});

test('ux-1b segments: one line each (word + count side by side), short words, no coloured selection or click outline', async () => {
  const host = await workspace();
  assert.deepEqual(INBOX_TABS.map((t) => t.label), ['Escaladas', 'Persona', 'Bot', 'Todas'], 'the short words, so four fit on one line');
  assert.deepEqual(INBOX_TABS.map((t) => t.name), ['Escaladas', 'Con persona', 'Con bot', 'Todas'], 'the full names stay the accessible names');
  for (const b of segments(host).querySelectorAll<HTMLButtonElement>('[data-ib-segment]')) {
    const cls = b.className;
    assert.doesNotMatch(cls, /flex-col/, 'never stacked');
    assert.match(cls, /whitespace-nowrap/);
    // The word and its count share one inline row on the same baseline.
    const row = b.firstElementChild!;
    assert.match(row.className, /items-baseline/);
    if (b.getAttribute('aria-label') === 'Todas') {
      assert.equal(row.children.length, 1, 'Todas: the word alone');
    } else {
      assert.equal(row.children.length, 2);
      assert.ok(row.children[1].hasAttribute('data-ib-count'));
      assert.match(row.children[1].className, /text-\[0\.6875rem\]/, 'the count is smaller');
    }
    // Focus only for the keyboard, neutral; no brand ring, no coloured border, no u-focus.
    assert.match(cls, /focus-visible:outline-focus-neutral/);
    assert.doesNotMatch(cls, /\bu-focus\b|brand|border-(?!line)|ring-/);
    if (b.getAttribute('aria-pressed') === 'true') {
      assert.match(cls, /bg-surface-elevated/, 'the selected segment is the raised neutral surface');
      assert.match(cls, /text-foreground/);
      assert.doesNotMatch(cls, /bg-ink/);
    }
  }
  const css = readFileSync(new URL('../../web/app/globals.css', import.meta.url), 'utf8');
  assert.match(css, /--color-surface-elevated: var\(--surface-elevated\)/);
  assert.match(css, /--color-focus-neutral: var\(--focus-neutral\)/);
});

test('urgent colour only on «Escaladas», and only while it has any', async () => {
  let host = await workspace();
  const urgent = [...segments(host).querySelectorAll('[data-urgent]')].map((b) => b.getAttribute('aria-label'));
  assert.deepEqual(urgent, ['Escaladas, 1']);
  await d.cleanup();
  host = await workspace({}, { ...grid, conversations: conversations.filter((v) => v.mode !== 'pending') });
  assert.equal(segments(host).querySelectorAll('[data-urgent]').length, 0, 'no urgent colour at 0');
});

test('default view: no chip line and the filter button shows no count', async () => {
  const host = await workspace();
  assert.equal(head(host).querySelector('[data-ib-active-filters]'), null, 'the chip line does not exist');
  const button = d.getButton('Filtros', head(host));
  assert.equal(button.getAttribute('aria-label'), 'Filtros');
  assert.equal(button.querySelector('[data-ib-filter-count]'), null);
  assert.doesNotMatch(d.textOf(head(host)), /Mostrando solo|Quitar filtro|Limpiar/);
});

test('a flow filter: the button counts it, a removable chip names it, «Limpiar» restores the default', async () => {
  const pushed: string[] = [];
  globals.__inboxQA = { query: 'workflow=test-flow', navigate: (href: string) => pushed.push(href) };
  const host = await workspace({ scope: 'test-flow' });
  const button = d.getButton('Filtros, 1 activo', head(host));
  assert.equal(d.textOf(button.querySelector('[data-ib-filter-count]')), '1');
  const line = head(host).querySelector('[data-ib-active-filters]')!;
  assert.ok(line, 'the chip line exists');
  const chips = line.querySelectorAll('[data-ib-filter-chip]');
  assert.equal(chips.length, 1);
  assert.match(d.textOf(chips[0]), /Flujo:\s*Gallery - Visto y escribiendo/);
  assert.equal(line.querySelectorAll('button').length, 2, 'the chip’s × and a single «Limpiar»');
  assert.ok(d.getButton('Quitar filtro Flujo: Gallery - Visto y escribiendo', line));
  await d.click(d.getButton('Limpiar', line));
  assert.deepEqual(pushed, ['/clients/test/inbox'], 'clearing drops the workflow scope: back to the default');
  await d.click(d.getButton('Quitar filtro Flujo', line));
  assert.deepEqual(pushed, ['/clients/test/inbox', '/clients/test/inbox']);
});

test('a business with one flow: no flow filter button and no chip', async () => {
  const host = await workspace({ scope: 'test-flow', workflows: ONE });
  assert.equal(d.findButton('Filtros', head(host)), null);
  assert.equal(head(host).querySelector('[data-ib-active-filters]'), null);
});

test('Historial and search are kept as they are', async () => {
  const host = await workspace();
  assert.ok(head(host).querySelector('a[href="/clients/test/inbox/escalations"][aria-label="Historial de escalados"]'));
  assert.equal(head(host).querySelector('input[type="search"]')?.getAttribute('placeholder'), 'Buscar contacto o último mensaje');
});

test('channel filter: an n8n conversation (no channel account) counts under its contact\'s channel', async () => {
  const { conversationChannelKind } = await import('../../web/lib/inboxFilters.js');
  assert.equal(conversationChannelKind({ channelAccount: null, channel: 'whatsapp' }), 'whatsapp', 'Gallery via n8n');
  assert.equal(conversationChannelKind({ channelAccount: { kind: 'instagram' }, channel: 'whatsapp' }), 'instagram', 'the connected account wins');
  assert.equal(conversationChannelKind({ channelAccount: null, channel: 'email' }), null);
  assert.equal(conversationChannelKind({ channelAccount: null, channel: null }), null);
});
