import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve as resolvePath } from 'node:path';
import { SERVICE_COLORS } from '../../src/scheduling/serviceColors.js';
import { performanceDayBuckets, performanceTeam, performanceTotals, performanceWeekBuckets, sumTotals } from '../../src/metrics/performance.js';
import { periodMonthOptions } from '../../src/metrics/period.js';
import { resolvePeriod } from '../../web/lib/pipelinePeriod.js';
import type { OutcomeRow } from '../../src/db/repositories/metrics.js';
import { findChrome, measureInChrome } from './support/layout.js';

/**
 * fase-4, IN A REAL LAYOUT ENGINE: the professional's dashboard at 390 px never scrolls sideways,
 * every tile keeps its value inside it, the services and team rows stay in their cards, the team
 * rows are ≥ 44 px targets; on desktop the four tiles share one row. Light and dark.
 * PERFORMANCE_SHOTS=<dir> writes screenshots.
 */
const web = fileURLToPath(new URL('../../web/', import.meta.url));
const req = createRequire(pathToFileURL(resolvePath(web, 'package.json')));
const React = req('react') as typeof import('react');
const { renderToStaticMarkup } = req('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = React;
const h = React.createElement;
const { PerformanceDashboard } = await import('../../web/components/scheduling/PerformancePanel.js');

const chrome = findChrome();
const skip = chrome ? false : process.env.CI ? false : 'no Chrome/Chromium found (set CHROME_BIN) — required in CI';
const SHOTS = process.env.PERFORMANCE_SHOTS;
const TZ = 'America/Bogota';
const NOW = new Date('2024-04-10T15:00:00Z');
const period = resolvePeriod({ period: '2024-03' }, NOW, TZ);

const out = (o: Partial<OutcomeRow>): OutcomeRow => ({
  booked: 0, attended: 0, no_show: 0, unclosed: 0, upcoming: 0, cancelled: 0, with_cancelled: 0, list_price: 0, with_price: 0,
  unclosed_list_price: 0, upcoming_list_price: 0, upcoming_with_price: 0, attended_untracked: 0, attended_untracked_list_price: 0,
  collected_total: 0, collected_services: 0, collected_products: 0, paid_visits: 0, charged_visits: 0, ...o,
});
const dayRows = Array.from({ length: 31 }, (_, i) => out({ day: `2024-03-${String(i + 1).padStart(2, '0')}`, attended: (i * 7) % 9, collected_services: ((i * 7) % 9) * 85000 }));
const days = performanceDayBuckets(dayRows, '2024-03-01', '2024-03-31');
const staff = ['Andrés Felipe Restrepo Gómez', 'Beto', 'Carolina', 'Daniela Ospina', 'Esteban', 'Fernanda Quintero'].map((name, i) => ({ id: `s${i}`, name }));
const team = performanceTeam(
  staff,
  staff.map((s, i) => out({ staff_id: s.id, attended: 90 - i * 12, collected_services: 12_450_000 - i * 1_800_000, paid_visits: 85 - i * 12, booked: 95 - i * 12 })),
  staff.map((s, i) => ({ staff_id: s.id, available_min: 12000, booked_min: 9000 - i * 1300 })),
);
const totals = performanceTotals(out({ attended: 90, collected_services: 12_450_000, paid_visits: 85, booked: 96, no_show: 4, unclosed: 2 }), { available_min: 12000, booked_min: 9000 });
const view = {
  ok: true as const,
  clientId: 'c',
  mode: 'team' as const,
  period,
  periodMonths: periodMonthOptions(new Date('2023-01-01T15:00:00Z'), NOW, TZ),
  defaultPeriodKey: 'this_month',
  timezone: TZ,
  asOf: NOW.toISOString(),
  professionals: staff,
  selected: staff[0],
  totals,
  previous: sumTotals([performanceTotals(out({ attended: 70, collected_services: 9_000_000, paid_visits: 66 }), { available_min: 12000, booked_min: 7000 })]),
  services: SERVICE_COLORS.map((c, i) => ({ serviceId: `sv${i}`, name: i % 3 ? `Servicio ${i}` : 'Corte clásico con barba y perfilado de cejas', color: c, category: null, colorKey: c, atendidas: 30 - i * 2, cobrado: 3_400_000 - i * 250_000 })),
  days,
  weeks: performanceWeekBuckets(days),
  granularities: ['day', 'week'] as Array<'day' | 'week'>,
  team,
  incomplete: false,
  state: 'normal' as const,
};
const render = (width: number) =>
  renderToStaticMarkup(
    h('div', { id: 'frame', className: 'rs-surface overflow-auto bg-background px-4 py-3', style: { width } },
      h(PerformanceDashboard, { view, onPeriod: () => {}, onPro: () => {}, onRetry: () => {} })),
  );

// The professional's own home on «Hoy»: no selector, no team, the day's split instead of a chart.
const todayPeriod = resolvePeriod({ period: 'today' }, NOW, TZ);
const ownToday = {
  ...view,
  mode: 'own' as const,
  period: todayPeriod,
  professionals: [staff[0]],
  team: null,
  granularities: [] as Array<'day' | 'week'>,
  days: performanceDayBuckets([], todayPeriod.window!.fromDay, todayPeriod.window!.toDay),
  weeks: [],
  services: view.services.slice(0, 3),
  totals: performanceTotals(out({ attended: 6, collected_services: 540_000, paid_visits: 6, booked: 10, upcoming: 3, unclosed: 1 }), { available_min: 540, booked_min: 420 }),
  previous: performanceTotals(out({ attended: 7, collected_services: 610_000, paid_visits: 7, booked: 8 }), { available_min: 540, booked_min: 380 }),
};

test('the professional’s home on «Hoy» at 390 px: four tiles, the day’s split, his services; no selector, no team', { skip }, async () => {
  const body = renderToStaticMarkup(
    h('div', { id: 'frame', className: 'rs-surface overflow-auto bg-background px-4 py-3', style: { width: 390 } },
      h(PerformanceDashboard, { view: ownToday, onPeriod: () => {}, onPro: () => {}, onRetry: () => {} })),
  );
  const r = await measureInChrome<{ scroll: number; client: number; title: string; tiles: number; today: boolean; team: boolean; select: boolean }>(chrome!, {
    body, width: 500, height: 1300, theme: 'light', screenshot: SHOTS ? join(SHOTS, 'performance-own-today.png') : undefined,
    measure: `
      const frame = document.getElementById('frame');
      return { scroll: frame.scrollWidth, client: frame.clientWidth, title: document.querySelector('h1').textContent,
               tiles: document.querySelectorAll('[data-tile]').length, today: !!document.querySelector('[data-chart="today"]'),
               team: !!document.querySelector('[data-team]'), select: !!document.querySelector('[data-filter-select]') };`,
  });
  assert.ok(r.scroll <= r.client);
  assert.deepEqual([r.title, r.tiles, r.today, r.team, r.select], ['Mi rendimiento', 4, true, false, false]);
});

for (const theme of ['light', 'dark'] as const) {
  test(`phone at 390 px (${theme}): no sideways scroll, values inside tiles, rows inside cards, ≥ 44 px team rows`, { skip }, async () => {
    const r = await measureInChrome<{ scroll: number; client: number; clipped: string[]; spill: string[]; small: string[]; tiles: number; cols: number }>(chrome!, {
      body: render(390), width: 500, height: 2200, theme, screenshot: SHOTS ? join(SHOTS, `performance-phone-${theme}.png`) : undefined,
      measure: `
        const frame = document.getElementById('frame');
        const clipped = [], spill = [], small = [];
        for (const v of document.querySelectorAll('[data-tile-value]')) if (v.scrollWidth > v.clientWidth + 1) clipped.push(v.textContent);
        const inside = (sel, box) => { for (const c of document.querySelectorAll(sel)) { const b = c.closest(box).getBoundingClientRect(), q = c.getBoundingClientRect(); if (q.left < b.left - 0.5 || q.right > b.right + 0.5) spill.push(sel); } };
        inside('[data-service]', '[data-services]');
        inside('[data-bar]', '[data-chart]');
        for (const b of document.querySelectorAll('[data-team-row] button')) if (b.getBoundingClientRect().height < 44) small.push(b.textContent);
        const tableBox = document.querySelector('[data-team] .overflow-x-auto');
        if (tableBox.scrollWidth > tableBox.clientWidth) spill.push('team table scrolls sideways');
        const tiles = [...document.querySelectorAll('[data-tile]')];
        const cols = new Set(tiles.map((t) => Math.round(t.getBoundingClientRect().left))).size;
        return { scroll: frame.scrollWidth, client: frame.clientWidth, clipped, spill: [...new Set(spill)], small, tiles: tiles.length, cols };`,
    });
    assert.ok(r.scroll <= r.client, `no horizontal scroll (${r.scroll} > ${r.client})`);
    assert.deepEqual(r.clipped, [], 'every tile value fits');
    assert.deepEqual(r.spill, [], 'services, bars and the team table stay in their cards');
    assert.deepEqual(r.small, [], 'every team row is a ≥ 44 px target');
    assert.deepEqual([r.tiles, r.cols], [4, 2], 'four tiles, two by two');
  });

  test(`desktop at 1280 px (${theme}): the four tiles share one row; chart beside the services`, { skip }, async () => {
    const r = await measureInChrome<{ tops: number; cols: number; side: boolean; scroll: number; client: number }>(chrome!, {
      body: render(1240), width: 1280, height: 1400, theme, screenshot: SHOTS ? join(SHOTS, `performance-desktop-${theme}.png`) : undefined,
      measure: `
        const tiles = [...document.querySelectorAll('[data-tile]')].map((t) => t.getBoundingClientRect());
        const chart = document.querySelector('[data-chart]').getBoundingClientRect(), svc = document.querySelector('[data-services]').getBoundingClientRect();
        const frame = document.getElementById('frame');
        return { tops: new Set(tiles.map((t) => Math.round(t.top))).size, cols: new Set(tiles.map((t) => Math.round(t.left))).size, side: Math.abs(chart.top - svc.top) < 1 && chart.right <= svc.left, scroll: frame.scrollWidth, client: frame.clientWidth };`,
    });
    assert.deepEqual([r.tops, r.cols], [1, 4]);
    assert.ok(r.side, 'the chart and the services sit side by side');
    assert.ok(r.scroll <= r.client);
  });
}
