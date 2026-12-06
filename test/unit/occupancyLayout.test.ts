import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve as resolvePath } from 'node:path';
import { findChrome, measureInChrome } from './support/layout.js';
import { DAY_DETAIL, occupancyView } from './support/occupancyFixture.js';
import { resolvePeriod } from '../../web/lib/pipelinePeriod.js';

/**
 * fase-5 B, IN A REAL LAYOUT ENGINE (docs/ux/occupancy.md): Ocupación at 390 px never scrolls
 * sideways; the team cards sit two per row; the calendar fits the width with the % only in each
 * cell; «Avanzada» keeps its wide pieces (heatmap, detail table) scrolling inside their own cards;
 * the day detail fits a phone. On desktop the cards share one row and the calendar shows the date
 * and the %. Light and dark. OCCUPANCY_SHOTS=<dir> writes screenshots.
 */
const web = fileURLToPath(new URL('../../web/', import.meta.url));
const req = createRequire(pathToFileURL(resolvePath(web, 'package.json')));
const React = req('react') as typeof import('react');
const { renderToStaticMarkup } = req('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = React;
const h = React.createElement;
const { OccupancyScreen, OccupancyDayDetailView } = await import('../../web/components/scheduling/OccupancyScreen.js');

const chrome = findChrome();
const skip = chrome ? false : process.env.CI ? false : 'no Chrome/Chromium found (set CHROME_BIN) — required in CI';
const SHOTS = process.env.OCCUPANCY_SHOTS;
const noop = () => {};
const props = { onPeriod: noop, onPro: noop, onSite: noop, onTab: noop, onRetry: noop, loadDay: async () => null };
const render = (width: number, view = occupancyView()) =>
  renderToStaticMarkup(h('div', { id: 'frame', className: 'rs-surface overflow-auto bg-background px-4 py-3', style: { width } }, h(OccupancyScreen, { view, ...props })));
const names = new Map(occupancyView().professionals.map((p) => [p.id, p]));

for (const theme of ['light', 'dark'] as const) {
  test(`General at 390 px (${theme}): no sideways scroll, cards two per row, the calendar fits with the % only`, { skip }, async () => {
    const r = await measureInChrome<{ scroll: number; client: number; cols: number; cards: number; calRight: number; calBoxRight: number; dateShown: boolean; value: string; cellH: number; small: string[] }>(chrome!, {
      body: render(390), width: 500, height: 1600, theme, screenshot: SHOTS ? join(SHOTS, `occupancy-phone-${theme}.png`) : undefined,
      measure: `
        const frame = document.getElementById('frame');
        const cards = [...document.querySelectorAll('[data-occ-card]')];
        const cols = new Set(cards.map((c) => Math.round(c.getBoundingClientRect().left))).size;
        const cal = document.querySelector('[data-occ-calendar]').getBoundingClientRect();
        const cells = [...document.querySelectorAll('[data-occ-day][data-state="open"]')];
        const last = cells[cells.length - 1].getBoundingClientRect();
        const cell = cells[0];
        const date = cell.querySelector('span');
        const small = [...document.querySelectorAll('[data-occ-card] > button')].filter((b) => b.getBoundingClientRect().height < 44).map((b) => b.textContent);
        return { scroll: frame.scrollWidth, client: frame.clientWidth, cols, cards: cards.length, calRight: last.right, calBoxRight: cal.right,
                 dateShown: getComputedStyle(date).display !== 'none', value: cell.querySelector('[data-occ-day-value]').textContent, cellH: cell.getBoundingClientRect().height, small };`,
    });
    assert.ok(r.scroll <= r.client, `no horizontal scroll (${r.scroll} > ${r.client})`);
    assert.deepEqual([r.cards, r.cols], [7, 2], 'the site + six professionals, two per row');
    assert.ok(r.calRight <= r.calBoxRight, 'the calendar fits the card');
    assert.equal(r.dateShown, false, 'a phone cell shows the % only');
    assert.match(r.value, /^\d+%$/);
    assert.ok(r.cellH >= 44, 'a day is a ≥ 44 px target');
    assert.deepEqual(r.small, [], 'every card is a ≥ 44 px target');
  });

  test(`General at 1280 px (${theme}): cards in one row, the calendar shows date and %`, { skip }, async () => {
    const r = await measureInChrome<{ tops: number; dateShown: boolean; scroll: number; client: number; weeks: number; legend: boolean }>(chrome!, {
      body: render(1240), width: 1280, height: 1200, theme, screenshot: SHOTS ? join(SHOTS, `occupancy-desktop-${theme}.png`) : undefined,
      measure: `
        const frame = document.getElementById('frame');
        const cards = [...document.querySelectorAll('[data-occ-card]')].slice(0, 5).map((c) => Math.round(c.getBoundingClientRect().top));
        const cell = document.querySelector('[data-occ-day][data-state="open"]');
        return { tops: new Set(cards).size, dateShown: getComputedStyle(cell.querySelector('span')).display !== 'none', scroll: frame.scrollWidth, client: frame.clientWidth,
                 weeks: document.querySelectorAll('[data-occ-month] [role="row"]').length - 1, legend: !!document.querySelector('[data-occ-legend]') };`,
    });
    assert.equal(r.tops, 1, 'the first five cards share one row');
    assert.equal(r.dateShown, true);
    assert.equal(r.weeks, 5, 'March 2024: five Monday–Sunday rows');
    assert.ok(r.legend);
    assert.ok(r.scroll <= r.client);
  });

  test(`Avanzada at 390 px (${theme}): no page scroll; wide pieces scroll inside their cards`, { skip }, async () => {
    const r = await measureInChrome<{ scroll: number; client: number; sections: string[]; hours: string[] }>(chrome!, {
      body: render(390, occupancyView({ tab: 'avanzada' })), width: 500, height: 2200, theme, screenshot: SHOTS ? join(SHOTS, `occupancy-advanced-phone-${theme}.png`) : undefined,
      measure: `
        const frame = document.getElementById('frame');
        return { scroll: frame.scrollWidth, client: frame.clientWidth, sections: [...document.querySelectorAll('[data-occ-section]')].map((s) => s.dataset.occSection),
                 hours: [...document.querySelectorAll('[data-occ-heatmap] thead th')].map((t) => t.textContent).filter(Boolean) };`,
    });
    assert.ok(r.scroll <= r.client, `no horizontal scroll (${r.scroll} > ${r.client})`);
    assert.deepEqual(r.sections, ['hours', 'free', 'heatmap', 'detail']);
    assert.equal(r.hours[0], '9 a. m.');
    assert.equal(r.hours[r.hours.length - 1], '6 p. m.');
  });
}

test('Avanzada at 1280 px: hours and free hours side by side', { skip }, async () => {
  await measureInChrome<unknown>(chrome!, {
    body: render(1240, occupancyView({ tab: 'avanzada' })), width: 1280, height: 1600, theme: 'light', screenshot: SHOTS ? join(SHOTS, 'occupancy-advanced-desktop.png') : undefined,
    measure: `
      const a = document.querySelector('[data-occ-section="hours"]').getBoundingClientRect(), b = document.querySelector('[data-occ-section="free"]').getBoundingClientRect();
      if (Math.abs(a.top - b.top) > 1 || a.right > b.left) throw new Error('not side by side');
      return true;`,
  });
});

test('a week shows only its own row', { skip }, async () => {
  const week = resolvePeriod({ period: 'custom', from: '2024-03-04', to: '2024-03-10' }, new Date('2024-04-10T15:00:00Z'), 'America/Bogota');
  const r = await measureInChrome<{ rows: number; cells: number }>(chrome!, {
    body: render(1240, occupancyView({ period: week })), width: 1280, height: 900, theme: 'light',
    measure: `return { rows: document.querySelectorAll('[data-occ-month] [role="row"]').length - 1, cells: document.querySelectorAll('[data-occ-day]').length };`,
  });
  assert.deepEqual([r.rows, r.cells], [1, 7]);
});

for (const theme of ['light', 'dark'] as const) {
  test(`the day detail fits a phone (${theme})`, { skip }, async () => {
    const view = occupancyView();
    const body = renderToStaticMarkup(
      h('div', { id: 'frame', className: 'occ-scale flex h-[700px] flex-col overflow-hidden bg-surface', style: { width: 390 } },
        h(OccupancyDayDetailView, { view, names, detail: { day: DAY_DETAIL.day, data: DAY_DETAIL, state: 'ready' }, onClose: noop })),
    );
    const r = await measureInChrome<{ scroll: number; client: number; rows: number; total: string }>(chrome!, {
      body, width: 500, height: 800, theme, screenshot: SHOTS ? join(SHOTS, `occupancy-day-${theme}.png`) : undefined,
      measure: `
        const frame = document.getElementById('frame');
        return { scroll: frame.scrollWidth, client: frame.clientWidth, rows: document.querySelectorAll('[data-occ-day-staff]').length, total: document.querySelector('[data-occ-day-total]').textContent };`,
    });
    assert.ok(r.scroll <= r.client);
    assert.equal(r.rows, 4);
    assert.equal(r.total, '47 % · 17 h de 36 h');
  });
}
