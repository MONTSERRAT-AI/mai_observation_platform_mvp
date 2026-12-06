import { strict as assert } from 'node:assert';
import { afterEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { dom } from './support/dom.js';
import { DAY_DETAIL, STAFF, occupancyView } from './support/occupancyFixture.js';
import { calendarMonths, heatmapHours, hourLabel, occupancyPercent, occupancyStep, teamCards, SITE_ID } from '../../web/lib/occupancyModel.js';

/**
 * fase-5 B — Ocupación draws exactly what the loader computed (docs/ux/occupancy.md): the cards,
 * the calendar and every «Avanzada» figure are sums of the same day rows (PR A's `occupancyDays`);
 * the professional filter applies to the whole screen; a day click asks for THAT day and opens its
 * detail in the dock; a professional login has no site card and no filter.
 */
const d = await dom();
const { OccupancyScreen } = await import('../../web/components/scheduling/OccupancyScreen.js');
afterEach(() => d.cleanup());

const noop = () => {};
const mount = (view = occupancyView(), extra: Record<string, unknown> = {}) =>
  d.render(d.h(OccupancyScreen, { view, onPeriod: noop, onPro: noop, onSite: noop, onTab: noop, onRetry: noop, loadDay: async () => DAY_DETAIL, ...extra }));
const sum = (rows: Array<{ availableMin: number; bookedMin: number }>) => rows.reduce((n, r) => ({ availableMin: n.availableMin + r.availableMin, bookedMin: n.bookedMin + r.bookedMin }), { availableMin: 0, bookedMin: 0 });

test('model: Σ booked ÷ Σ schedule (never an average of %), the 5 steps, the hour labels', () => {
  assert.equal(occupancyPercent({ availableMin: 0, bookedMin: 30 }), null, 'no schedule = no %, never 0 %');
  assert.deepEqual([0, 19, 20, 39, 40, 59, 60, 79, 80, 120].map(occupancyStep), [1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
  assert.deepEqual([0, 9, 12, 13, 19].map(hourLabel), ['12 a. m.', '9 a. m.', '12 p. m.', '1 p. m.', '7 p. m.']);
  const cards = teamCards([{ id: 'a' }, { id: 'b' }], [{ staffId: 'a', availableMin: 100, bookedMin: 90 }, { staffId: 'b', availableMin: 900, bookedMin: 90 }], null, true);
  assert.equal(cards[0].id, SITE_ID);
  assert.equal(cards[0].pct, 18, '180 ÷ 1000, not the mean of 90 % and 10 %');
  assert.deepEqual(cards.slice(1).map((c) => c.id), ['a', 'b'], 'fullest first');
  const grid = Array.from({ length: 7 }, () => Array.from({ length: 24 }, (_, h) => ({ availableMin: h >= 10 && h <= 19 ? 60 : 0, bookedMin: 0 })));
  assert.deepEqual([heatmapHours(grid)[0], heatmapHours(grid).at(-1)], [10, 19]);
});

test('model: the calendar days add up to the period; a month calendar has every date; a week only its row', () => {
  const v = occupancyView();
  const ids = new Set(STAFF.map((s) => s.id));
  const months = calendarMonths('2024-03-01', '2024-03-31', v.days, v.unavailable, ids, v.today);
  const cells = months[0].weeks.flat().filter((c) => c !== null);
  assert.equal(cells.length, 31);
  assert.equal(months[0].weeks[0].findIndex((c) => c !== null), 4, '1 March 2024 is a Friday');
  const open = cells.filter((c) => c!.state !== 'unavailable');
  const fromCells = sum(open.map((c) => c!));
  const fromRows = sum(v.days.filter((r) => r.day !== '2024-03-12'));
  assert.deepEqual(fromCells, fromRows, 'Σ calendar days = the period (the unavailable day apart)');
  assert.equal(cells.find((c) => c!.day === '2024-03-03')!.state, 'closed');
  assert.equal(cells.find((c) => c!.day === '2024-03-12')!.state, 'unavailable');
  const week = calendarMonths('2024-03-04', '2024-03-10', v.days, [], ids, v.today);
  assert.deepEqual([week[0].weeks.length, week[0].weeks[0].length], [1, 7]);
  assert.equal(calendarMonths('2024-02-15', '2024-04-14', v.days, [], ids, v.today).length, 3, 'one calendar per month');
});

test('the cards: the site first, then everyone fullest first, each = Σ of its day rows', async () => {
  const v = occupancyView();
  const host = await mount(v);
  const cards = d.all('[data-occ-card]', host);
  assert.equal(cards[0].dataset.occCard, SITE_ID);
  const site = sum(v.days);
  assert.equal(d.textOf(cards[0].querySelector('[data-occ-card-value]')!), `${occupancyPercent(site)} %`);
  for (const c of cards.slice(1)) {
    const mine = sum(v.days.filter((r) => r.staffId === c.dataset.occCard));
    assert.equal(d.textOf(c.querySelector('[data-occ-card-value]')!), `${occupancyPercent(mine)} %`, c.dataset.occCard);
  }
  const pcts = cards.slice(1).map((c) => parseInt(d.textOf(c.querySelector('[data-occ-card-value]')!), 10));
  assert.deepEqual(pcts, [...pcts].sort((a, b) => b - a), 'sorted by occupancy');
  assert.match(d.textOf(cards[0]), /pts vs feb/, 'the comparison in points');
  assert.equal(host.querySelector('[data-occ-section]'), null, 'nothing of «Avanzada» on «General»');
  assert.doesNotMatch(d.textOf(host), /Horas libres|Horas con citas|Datos incompletos|Sin dato|ya atendido/i);
});

test('the calendar: each day = Σ of that day’s rows; tapping a card filters, the filter narrows the calendar', async () => {
  const v = occupancyView();
  const picked: Array<string | null> = [];
  let host = await mount(v, { onPro: (id: string | null) => picked.push(id) });
  const day = (h: HTMLElement, dd: string) => h.querySelector<HTMLElement>(`[data-occ-day="${dd}"]`)!;
  assert.equal(d.textOf(day(host, '2024-03-05').querySelector('[data-occ-day-value]')!), `${occupancyPercent(sum(v.days.filter((r) => r.day === '2024-03-05')))}%`);
  assert.equal(day(host, '2024-03-03').dataset.state, 'closed');
  await d.click(host.querySelector('[data-occ-card="s3"] > button'));
  await d.click(host.querySelector(`[data-occ-card="${SITE_ID}"] > button`));
  assert.deepEqual(picked, ['s3', null], 'a card applies its professional; the site card clears it');

  await d.cleanup();
  host = await mount(occupancyView({ pro: 's3' }));
  const mine = sum(v.days.filter((r) => r.day === '2024-03-05' && r.staffId === 's3'));
  assert.equal(d.textOf(day(host, '2024-03-05').querySelector('[data-occ-day-value]')!), `${occupancyPercent(mine)}%`, 'only that professional');
  assert.equal(host.querySelector('[data-occ-card="s3"] > button')!.getAttribute('aria-pressed'), 'true');
});

test('a day click asks for that day and opens its detail beside the calendar', async () => {
  const asked: string[] = [];
  const host = await mount(occupancyView(), { loadDay: async (dd: string) => (asked.push(dd), { ...DAY_DETAIL, day: dd }) });
  await d.click(host.querySelector('[data-occ-day="2024-03-05"]'));
  await d.flush();
  assert.deepEqual(asked, ['2024-03-05']);
  const panel = document.querySelector('[data-occ-day-detail="2024-03-05"]')!;
  assert.ok(panel, 'the detail is open');
  assert.equal(panel.closest('[data-ficha-dock]')!.getAttribute('data-ficha-dock'), 'docked', 'in the shared dock, never an overlay');
  assert.match(d.textOf(panel), /Martes 5 de marzo/);
  assert.equal(panel.querySelectorAll('[data-occ-day-staff]').length, DAY_DETAIL.staff.length);
  assert.ok(panel.querySelector('a[href*="date=2024-03-05"]'), '«Abrir en la agenda» on that day');
  await d.click(d.getButton('Cerrar', panel as HTMLElement));
  assert.equal(document.querySelector('[data-occ-day-detail]'), null);
});

test('«Avanzada»: hours, free hours, heatmap and the detail all come from the payload; the filter applies', async () => {
  const v = occupancyView({ tab: 'avanzada' });
  let host = await mount(v);
  const site = sum(v.totals);
  const hours = d.all('[data-occ-hours-value]', host).map((e) => d.textOf(e));
  const h = (m: number) => `${Math.round(m / 60).toLocaleString('es-CO')} h`;
  assert.equal(hours[0], `${h(site.bookedMin)} de ${h(site.availableMin)}`, 'the site row');
  assert.equal(hours.length, STAFF.length + 1);
  const free = v.advanced!.free.reduce((n, f) => n + f.freeMin, 0);
  assert.equal(d.textOf(host.querySelector('[data-occ-free-total]')!), h(free));
  const cell = v.advanced!.heatmap!.grid[0][10];
  assert.equal(d.textOf(host.querySelector('[data-occ-cell="0-10"]')!), String(occupancyPercent(cell)));
  assert.equal(d.all('[data-occ-detail-row]', host).length, STAFF.length + 1);
  assert.match(d.textOf(host.querySelector('[data-occ-detail]')!), /Cobrado por quien cobró/, 'money with analytics.view');

  await d.cleanup();
  host = await mount(occupancyView({ tab: 'avanzada', pro: 's2', canMoney: false, totals: v.totals.map(({ collected: _c, ...t }) => t) }));
  const only = d.all('[data-occ-hours-value]', host);
  assert.equal(only.length, 1, 'only the filtered professional');
  assert.equal(host.querySelector('[data-occ-detail-row="site"]'), null);
  assert.doesNotMatch(d.textOf(host.querySelector('[data-occ-detail]')!), /Cobrado/, 'no money without analytics.view');
});

test('a professional login: no site card, no professional filter, its own card only', async () => {
  const me = STAFF[2];
  const v = occupancyView();
  const host = await mount(
    occupancyView({ isStaff: true, professionals: [me], pro: me.id, cards: teamCards([me], v.totals.filter((t) => t.staffId === me.id), null, false), days: v.days.filter((r) => r.staffId === me.id), totals: v.totals.filter((t) => t.staffId === me.id) }),
  );
  assert.deepEqual(d.all('[data-occ-card]', host).map((c) => c.dataset.occCard), [me.id]);
  assert.equal(host.querySelector('[data-occ-card] > button'), null, 'nothing to filter');
  assert.doesNotMatch(d.textOf(host.querySelector('[data-filter-bar]')!), /Profesional/);
});

test('no explanatory paragraphs, no removed pieces (docs/ux/occupancy.md)', () => {
  const src = readFileSync('web/components/scheduling/OccupancyScreen.tsx', 'utf8');
  assert.doesNotMatch(src, /<p className="[^"]*">[^<{]{60,}/, 'no sentence-long paragraph');
  assert.doesNotMatch(src, /Días con más citas|ya atendido|Horario sin citas|Próximos 7 días<|Datos incompletos|conic-gradient/);
});
