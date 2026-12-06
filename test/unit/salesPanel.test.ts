import { strict as assert } from 'node:assert';
import { after, afterEach, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { dom } from './support/dom.js';
import { makeSalesReferenceFixture } from '../../web/lib/salesReferenceFixture.js';

const d = await dom();
const temp = await mkdtemp(join(tmpdir(), 'sales-panel-'));
const outfile = join(temp, 'panel.cjs');
const globals = globalThis as typeof globalThis & { __salesSearch: string; __salesPushes: string[]; __salesRefreshes: number };
globals.__salesSearch = 'qaData=fixture&scope=active'; globals.__salesPushes = []; globals.__salesRefreshes = 0;
await build({ entryPoints: [resolve('web/components/scheduling/SalesPanel.tsx')], outfile, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react/*'], loader: { '.css': 'empty' }, plugins: [{ name: 'sales-router-boundary', setup(b) {
  b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'routing', namespace: 'sales-test' }));
  b.onLoad({ filter: /.*/, namespace: 'sales-test' }, () => ({ contents: `export function usePathname(){return '/clients/test/scheduling/ventas'} export function useSearchParams(){return new URLSearchParams(globalThis.__salesSearch)} export function useRouter(){return {push(value){globalThis.__salesPushes.push(value)},refresh(){globalThis.__salesRefreshes++}}}` }));
} }] });
const req = createRequire(new URL('../../web/package.json', import.meta.url));
let source = await readFile(outfile, 'utf8');
source = source.replace(/require\("(react(?:\/[^" ]+)?)"\)/g, (_, id) => `require(${JSON.stringify(req.resolve(id))})`);
await writeFile(outfile, source);
const { SalesPanel } = createRequire(import.meta.url)(outfile);
afterEach(async () => { await d.cleanup(); globals.__salesPushes = []; globals.__salesSearch = 'qaData=fixture&scope=active'; globals.__salesRefreshes = 0; });
after(async () => { await d.cleanup(); await rm(temp, { recursive: true, force: true }); });
const render = (state: 'normal' | 'empty' | 'partial' | 'error' | 'loading' = 'normal', money = true) => d.render(d.h(SalesPanel, { view: makeSalesReferenceFixture(state, money) }));

test('the service blocks and table select the same detail, with zero recorded money explained distinctly', async () => {
  const host = await render();
  assert.equal(host.querySelectorAll('.sales-block').length, 8);
  assert.match(d.textOf(host.querySelector('.sales-kpis')), /4\.260\.000.*133.*105.*69\.836/);
  assert.match(d.textOf(host.querySelector('.sales-detail')), /Corte.*112 citas.*87.*15.*10/);
  await d.click(d.getButton('Rayitos / Iluminaciones', host.querySelector('.sales-blocks')!));
  assert.match(d.textOf(host.querySelector('.sales-detail')), /Rayitos.*\$0 registrado.*no significa que fuera gratis.*Sin cobros/);
  assert.equal(host.querySelector('tbody tr[data-selected="true"] th')?.textContent, 'Rayitos / Iluminaciones');
  await d.click(d.getButton('Barba Ritual Signature', host.querySelector('tbody')!));
  assert.match(d.textOf(host.querySelector('.sales-detail')), /Barba Ritual Signature.*5 citas.*300\.000/);
  assert.equal(d.textOf(host.querySelector('tfoot')).endsWith('—'), true, 'ticket is not summed or averaged in the totals row');
  assert.ok(d.getButton('Descargar CSV', host));
});

test('all service ranks use a paired theme foreground instead of hard-coded black on dark fills', async () => {
  const host = await render();
  const blocks = [...host.querySelectorAll<HTMLElement>('.sales-block')];
  assert.equal(blocks.length, 8);
  for (const [i, button] of blocks.entries()) {
    assert.equal(button.style.background, `var(--sales-series-${Math.min(i, 3)}-bg)`);
    assert.equal(button.style.color, `var(--sales-series-${Math.min(i, 3)}-ink)`);
  }
  await d.click(d.getButton('Corte y barba Ritual de Toallas', host.querySelector('.sales-blocks')!));
  assert.equal(blocks.at(-1)?.getAttribute('aria-pressed'), 'true');
  assert.match(d.textOf(host.querySelector('.sales-detail')), /Corte y barba Ritual de Toallas.*\$0 registrado/);
});

test('count-only users have complete labelled tabs and count-based blocks without monetary scales, tooltips or columns', async () => {
  const host = await render('normal', false);
  assert.equal(host.querySelectorAll('[role="tab"]').length, 3);
  assert.equal(d.textOf(host).includes('$'), false);
  assert.equal(d.textOf(host.querySelector('.sales-metrics')), 'AtendidasCitas');
  assert.ok(d.textOf(host).includes('Sin permiso de importes'));
  for (const node of host.querySelectorAll('[aria-label],[title]')) assert.equal(`${node.getAttribute('aria-label')}${node.getAttribute('title')}`.includes('$'), false);
  assert.equal(d.textOf(host.querySelector('thead')).includes('Ticket'), false);
  await d.click(d.getButton('Citas', host.querySelector('.sales-metrics')!));
  assert.match(d.textOf(host.querySelector('.sales-block')), /112/);
});

test('tabs preserve period and scope, have keyboard navigation, and product/professional views keep bars and detail', async () => {
  let host = await render();
  await d.act(() => host.querySelector('[role="tab"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  const u = new URL(globals.__salesPushes[0], 'http://localhost');
  assert.equal(u.searchParams.get('vista'), 'productos'); assert.equal(u.searchParams.get('scope'), 'active'); assert.equal(u.searchParams.get('qaData'), 'fixture');
  assert.equal(document.activeElement?.textContent, 'Productos2');
  await d.cleanup(); globals.__salesSearch += '&vista=productos'; host = await render();
  assert.equal(host.querySelectorAll('.sales-rank-row').length, 2);
  assert.match(d.textOf(host.querySelector('.sales-kpis')), /220\.000.*Unidades3.*Sin dato/);
  assert.match(d.textOf(host.querySelector('.sales-filter')), /Vendedor/);
  await d.click(d.getButton('Muss', host.querySelector('.sales-rank')!));
  assert.match(d.textOf(host.querySelector('.sales-detail')), /Muss.*80\.000.*No se suman/);
  await d.cleanup(); globals.__salesSearch = 'vista=profesionales'; host = await render();
  assert.equal(host.querySelectorAll('.sales-rank-row').length, 2);
  assert.match(d.textOf(host.querySelector('.sales-detail')), /Martín.*80 citas.*Sus servicios/);
  assert.equal(host.querySelectorAll('tbody tr').length, 2);
});

test('error retains available blocks and retries the real route; empty, loading and incomplete have separate states', async () => {
  let host = await render('error');
  assert.equal(host.querySelectorAll('.sales-block').length, 8);
  assert.match(d.textOf(host.querySelector('[role="status"]')), /No pudimos actualizar.*último cálculo guardado/);
  await d.click(d.getButton('Reintentar', host)); assert.match(globals.__salesPushes[0], /scope=active/);
  await d.cleanup(); host = await render('empty'); assert.ok(host.querySelector('.sales-empty')); assert.equal(host.querySelector('.sales-grid'), null);
  await d.cleanup(); host = await render('loading'); assert.ok(host.querySelector('[aria-label="Cargando"]')); assert.equal(host.querySelector('.sales-tabs'), null);
  await d.cleanup(); host = await render('partial'); assert.match(d.textOf(host.querySelector('[role="status"]')), /Datos incompletos.*cobrado por servicio es parcial/);
});

test('a real read error keeps every block but displays unknowns and a truthful retry, with no zero or stale-cache claims', async () => {
  const fixture = makeSalesReferenceFixture('empty', false);
  const host = await d.render(d.h(SalesPanel, { view: { ...fixture, state: 'error', dataUnavailable: true, referenceExample: false } }));
  assert.ok(host.querySelector('.sales-kpis')); assert.ok(host.querySelector('.sales-chart')); assert.ok(host.querySelector('.sales-detail')); assert.ok(host.querySelector('.sales-table-card'));
  assert.match(d.textOf(host.querySelector('[role="status"]')), /No pudimos cargar.*No hay un cálculo guardado/);
  assert.equal(d.textOf(host).includes('último cálculo guardado'), false);
  assert.equal(d.textOf(host).includes('Actualizado'), false);
  assert.equal(host.querySelector('.sales-empty'), null);
  assert.ok([...host.querySelectorAll('.sales-tabs button > span')].every((n) => n.textContent === '—'));
  assert.equal(host.querySelector('.sales-download'), null);
  await d.click(d.getButton('Reintentar', host)); assert.equal(globals.__salesRefreshes, 1);
});

test('a real partial payment breakdown uses the concrete quality explanation and keeps the existing chart and permission-safe data', async () => {
  const fixture = makeSalesReferenceFixture('normal', false);
  const host = await d.render(d.h(SalesPanel, { view: { ...fixture, state: 'partial', referenceExample: false, partialReason: 'Hay cobros registrados con importes sin desglosar en líneas. El cobrado por servicio es parcial; no se atribuyó el total del cobro a un servicio.' } }));
  assert.match(d.textOf(host.querySelector('[role="status"]')), /Datos incompletos.*sin desglosar en líneas.*no se atribuyó el total/);
  assert.equal(host.querySelectorAll('.sales-block').length, 8);
  assert.equal(d.textOf(host).includes('$'), false);
});

// fase-1 B — a card is its label, its value and ONLY the comparison; every sentence is in its ⓘ.
test('cards show label, value and only «▲ n % vs oct»; the line and the breakdown live in the ⓘ', async () => {
  const view = makeSalesReferenceFixture('normal', true);
  const prev = { ...view.servicesTotal, bookings: 70, attended: 105, money: { cobrado: 2_000_000, ticket: 80_000 } };
  view.compare = { label: view.period.compare!.label, total: prev };
  const host = await d.render(d.h(SalesPanel, { view }));
  const cards = [...host.querySelectorAll('.sales-kpi')];
  assert.equal(cards.length, 4);
  for (const card of cards) {
    assert.equal(card.querySelector('[data-metric-line], .sales-kpi-detail, .sales-kpi-sub'), null, `${d.textOf(card)}: nothing but the comparison under the value`);
    assert.equal(card.querySelectorAll('[data-compare]').length, 1);
  }
  const text = (kpi: string) => d.textOf(host.querySelector(`[data-kpi="${kpi}"] [data-compare]`)).replace(/\u00a0/g, ' ');
  assert.match(text('cobrado_servicios'), /^▲ 113 % vs sep \(Sep 2026: \$2\.000\.000\)$/);
  assert.match(text('citas'), /^▲ 90 % vs sep/);
  assert.match(text('atendidas'), /^= 0 % vs sep/);
  assert.match(text('ticket_promedio'), /^▼ 13 % vs sep/);
  assert.equal(host.querySelector('[data-kpi="citas"] [data-compare]')!.getAttribute('title'), 'Sep 2026: 70');
  // The ⓘ carries the line for the period and the card's own figures.
  await d.click(host.querySelector('[data-kpi="atendidas"] [data-metric-info]'));
  const info = document.body.querySelector('[data-metric-definition="atendidas"]')!;
  assert.match(d.textOf(info), /Citas de octubre marcadas como atendidas.*En este periodo.*de las citas · \d+ no llegaron · \d+ sin cerrar/);
  // No helper sentences around the table either; rows stay clickable.
  const table = host.querySelector('.sales-table-card')!;
  assert.equal(d.textOf(table.querySelector('.sales-card-heading')).includes('filas'), false);
  assert.equal(table.querySelector('.sales-table-foot'), null);
});
