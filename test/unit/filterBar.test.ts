import { strict as assert } from 'node:assert';
import { after, afterEach, test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { dom } from './support/dom.js';
import { anchorMonth, monthKey, stepPeriodKey } from '../../web/lib/filterBar.js';
import { resolvePeriod } from '../../web/lib/pipelinePeriod.js';
import { periodMenuOptions, periodMonthOptions } from '../../src/metrics/period.js';

/**
 * fase-1 A — THE filter bar (web/components/ui/FilterBar.tsx, docs/ux/filters.md): the month steps,
 * the menu, the select's «name at default, choice when active», and the contract that every results
 * screen uses it with no helper text around it.
 */

const TZ = 'America/Bogota';
const NOW = new Date('2024-12-04T17:00:00Z'); // Wed 4 dic 2024, 12:00 Bogotá
const TODAY = '2024-12-04';
const months = periodMonthOptions(new Date('2024-06-10T15:00:00Z'), NOW, TZ); // dic … jun 2024

test('‹ › step one calendar month, canonical keys for this and last month, bounded by today and the first month with data', () => {
  const dec = resolvePeriod({}, NOW, TZ);
  assert.equal(stepPeriodKey(dec, months, -1, TODAY), 'last_month');
  assert.equal(stepPeriodKey(dec, months, 1, TODAY), null, 'never past the current month');
  const nov = resolvePeriod({ period: 'last_month' }, NOW, TZ);
  assert.equal(stepPeriodKey(nov, months, -1, TODAY), '2024-10');
  assert.equal(stepPeriodKey(nov, months, 1, TODAY), 'this_month');
  const jun = resolvePeriod({ period: '2024-06' }, NOW, TZ);
  assert.equal(stepPeriodKey(jun, months, -1, TODAY), null, 'never before the first month with data');
  assert.equal(stepPeriodKey(jun, months, 1, TODAY), '2024-07');
  // A rolling window steps from the month it ends in.
  const l30 = resolvePeriod({ period: 'last_30' }, NOW, TZ);
  assert.equal(anchorMonth(l30, TODAY), '2024-12');
  assert.equal(stepPeriodKey(l30, months, -1, TODAY), 'last_month');
  // «Todo» steps from today's month.
  const all = resolvePeriod({ period: 'all' }, NOW, TZ, { allowAll: true });
  assert.equal(stepPeriodKey(all, months, -1, TODAY), 'last_month');
  assert.equal(monthKey('2024-12', TODAY), 'this_month');
  assert.equal(monthKey('2024-11', TODAY), 'last_month');
  assert.equal(monthKey('2023-12', TODAY), '2023-12');
  // January wraps to December of the year before.
  const jan = resolvePeriod({ period: '2024-01' }, NOW, TZ);
  assert.equal(stepPeriodKey(jan, periodMonthOptions(new Date('2023-01-10T15:00:00Z'), NOW, TZ), -1, TODAY), '2023-12');
});

test('the menu is the five presets (and «Todo» only where allowed); the resolver still accepts the rest', () => {
  assert.deepEqual(periodMenuOptions().map((o) => o.label), ['Este mes', 'Mes pasado', 'Últimos 7 días', 'Últimos 30 días']);
  assert.deepEqual(periodMenuOptions({ allowAll: true }).map((o) => o.key), ['this_month', 'last_month', 'last_7', 'last_30', 'all']);
  assert.equal(resolvePeriod({ period: 'last_90' }, NOW, TZ).key, 'last_90', 'an old link still resolves');
  assert.equal(resolvePeriod({ period: 'this_week' }, NOW, TZ).fellBack, false);
});

// ── the component ───────────────────────────────────────────────────────────────────────────────
const d = await dom();
const temp = await mkdtemp(join(tmpdir(), 'filter-bar-'));
const outfile = join(temp, 'bar.cjs');
await build({ entryPoints: [resolve('web/components/ui/FilterBar.tsx')], outfile, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react/*', 'react-dom', 'react-dom/*'], loader: { '.css': 'empty' } });
const req = createRequire(new URL('../../web/package.json', import.meta.url));
let source = await readFile(outfile, 'utf8');
source = source.replace(/require\("(react(?:-dom)?(?:\/[^" ]+)?)"\)/g, (_, id) => `require(${JSON.stringify(req.resolve(id))})`);
await writeFile(outfile, source);
const Bar = createRequire(import.meta.url)(outfile);
afterEach(async () => { await d.cleanup(); });
after(async () => { await d.cleanup(); await rm(temp, { recursive: true, force: true }); });

test('FilterSelect shows its name at the default and the choice (ink border) when active; nothing else is written', async () => {
  const picked: string[] = [];
  const options = [{ value: '', label: 'Todos' }, { value: 'a', label: 'Andrés' }];
  let host = await d.render(d.h(Bar.FilterSelect, { label: 'Profesional', value: '', options, onChange: (v: string) => picked.push(v) }));
  let trigger = host.querySelector('button')!;
  assert.equal(d.textOf(trigger), 'Profesional');
  assert.equal(trigger.getAttribute('aria-label'), 'Profesional: Todos');
  assert.equal(trigger.hasAttribute('data-active'), false);
  await d.click(trigger);
  await d.click(d.getButton('Andrés', document.body.querySelector('[role="dialog"]')!));
  assert.deepEqual(picked, ['a']);
  await d.cleanup();
  host = await d.render(d.h(Bar.FilterSelect, { label: 'Profesional', value: 'a', options, onChange: () => {} }));
  trigger = host.querySelector('button')!;
  assert.equal(d.textOf(trigger), 'Andrés');
  assert.equal(trigger.getAttribute('data-active'), 'true');
  assert.match(trigger.className, /border-foreground/);
});

test('PeriodFilter: ‹ label ›, the arrows pick the neighbour month and the menu the presets; no text around it', async () => {
  const picks: string[] = [];
  const period = resolvePeriod({ period: 'last_month' }, new Date(), TZ);
  const host = await d.render(d.h(Bar.FilterBar, null, d.h(Bar.PeriodFilter, { period, months: periodMonthOptions(new Date('2024-01-10T15:00:00Z'), new Date(), TZ), onPeriod: (k: string) => picks.push(k), label: 'Periodo de las citas' })));
  const bar = host.querySelector('[data-filter-bar]')!;
  assert.equal(d.textOf(bar), period.label, 'the bar writes only the period');
  await d.click(d.getButton('Mes siguiente', host));
  await d.click(d.getButton('Mes anterior', host));
  assert.equal(picks[0], 'this_month');
  assert.match(picks[1], /^\d{4}-\d{2}$/);
  await d.click(host.querySelector('[data-period-trigger]'));
  const menu = document.body.querySelector('[role="dialog"]')!;
  assert.deepEqual([...menu.querySelectorAll('button')].map((b) => d.textOf(b)), ['Este mes', 'Mes pasado', 'Últimos 7 días', 'Últimos 30 días', 'Personalizado']);
  assert.equal(menu.querySelector('[aria-current="true"]')?.textContent, 'Mes pasado');
});

test('ResultsHeader: title, the muted updated line under it, the bar in the same header', async () => {
  const host = await d.render(d.h(Bar.ResultsHeader, { title: 'Ventas', updated: 'Actualizado 4 dic, 12:00', filters: d.h(Bar.FilterBar, null, 'x') }));
  const header = host.querySelector('[data-results-header]')!;
  assert.equal(d.textOf(header.querySelector('h1')), 'Ventas');
  assert.equal(d.textOf(header.querySelector('[data-updated]')), 'Actualizado 4 dic, 12:00');
  assert.equal(header.querySelector('[data-updated] [data-filter-bar]'), null, 'the updated line is never inside the filter row');
  assert.equal(header.querySelector('[data-filter-bar] [data-updated]'), null);
});

// ── the contract: every results screen, one bar, no helper text ─────────────────────────────────
const SCREENS = [
  'web/components/scheduling/SalesPanel.tsx',
  'web/components/value/ValueDashboard.tsx',
  'web/components/pipeline/PipelinePanel.tsx',
  'web/components/scheduling/OccupancyScreen.tsx',
  'web/components/campaigns/CampaignResults.tsx',
];

test('every results screen draws its period through the shared bar; the old control and its helper lines are gone', () => {
  assert.equal(existsSync(resolve('web/components/ui/PeriodControl.tsx')), false, 'one period control: FilterBar');
  for (const file of SCREENS) {
    const src = readFileSync(resolve(file), 'utf8');
    assert.match(src, /from ["']@\/components\/ui\/FilterBar["']/, `${file} uses the shared bar`);
    assert.doesNotMatch(src, /PeriodControl|showCompare|Periodo y filtro|compareLine|comparisonLine|por fecha de la cita, no del pago/, `${file} carries no helper text around the bar`);
  }
});
