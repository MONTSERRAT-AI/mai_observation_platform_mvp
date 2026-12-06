import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve as resolvePath } from 'node:path';
import { SERVICE_COLORS } from '../../src/scheduling/serviceColors.js';
import { performanceTotals } from '../../src/metrics/performance.js';
import { myDayPeriod } from '../../src/metrics/period.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import type { OutcomeRow } from '../../src/db/repositories/metrics.js';
import type { MyDayAppt, MyDayView } from '../../web/lib/myDayData.js';
import { findChrome, measureInChrome } from './support/layout.js';

/**
 * fase-4b, IN A REAL LAYOUT ENGINE: «Mi día» at 390 px never scrolls sideways; the three tiles keep
 * their values inside them (Cobrado spans the row on a phone); the next appointment is one card with
 * its time, client and actions inside; «Sin cerrar» comes first with its two closing actions; every
 * action is a ≥ 44 px target and every row ≥ 56 px. On desktop: one row of tiles, the next card beside
 * the list. Light and dark. MY_DAY_SHOTS=<dir> writes screenshots.
 */
const web = fileURLToPath(new URL('../../web/', import.meta.url));
const req = createRequire(pathToFileURL(resolvePath(web, 'package.json')));
const React = req('react') as typeof import('react');
const { renderToStaticMarkup } = req('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = React;
const h = React.createElement;
const { MyDayScreen } = await import('../../web/components/scheduling/MyDayScreen.js');

const chrome = findChrome();
const skip = chrome ? false : process.env.CI ? false : 'no Chrome/Chromium found (set CHROME_BIN) — required in CI';
const SHOTS = process.env.MY_DAY_SHOTS;
const TZ = 'America/Bogota';
const bog = (h: number, m = 0) => zonedPartsToUtc(2024, 11, 22, h, m, TZ);
const NOW = bog(15);

const out = (o: Partial<OutcomeRow>): OutcomeRow => ({
  booked: 0, attended: 0, no_show: 0, unclosed: 0, upcoming: 0, cancelled: 0, with_cancelled: 0, list_price: 0, with_price: 0,
  unclosed_list_price: 0, upcoming_list_price: 0, upcoming_with_price: 0, attended_untracked: 0, attended_untracked_list_price: 0,
  collected_total: 0, collected_services: 0, collected_products: 0, paid_visits: 0, charged_visits: 0, ...o,
});

const item = (i: number, start: Date, status: string, person: string, service: string, min = 45): MyDayAppt => {
  const color = SERVICE_COLORS[i % SERVICE_COLORS.length];
  return {
    person,
    colorKey: color,
    href: `/clients/c/scheduling/agenda?date=2024-11-22&appt=a${i}`,
    appt: {
      id: `a${i}`, public_reference: `R${i}`, staff_id: 's', staff_name: 'Ana', service_id: `sv${i}`,
      start_at: start.toISOString(), service_end_at: new Date(start.getTime() + min * 60_000).toISOString(),
      service_name: service, service_category: null, service_color: color, duration_min: min, price: '45000', status,
      origin: 'internal', contact_id: `c${i}`, contact_name: person, primary_identity: null, source_conversation_id: null,
      can_modify: true, payment_state: null, guest_name: null, guest_phone: null, guest_email: null, review: [],
    },
  };
};
const appointments = [
  item(1, bog(8, 30), 'completed', 'Carlos Andrés Restrepo Gómez', 'Corte clásico con barba y perfilado de cejas'),
  item(2, bog(10), 'scheduled', 'Juan Esteban Ospina', 'Barba'), // sin cerrar
  item(3, bog(11), 'confirmed', 'Laura', 'Corte'), // sin cerrar
  item(4, bog(12), 'no_show', 'Mateo', 'Corte'),
  item(5, bog(13), 'cancelled', 'Sofía Quintero', 'Tinte'),
  item(6, bog(14, 40), 'confirmed', 'Daniela Fernanda Quintero Ospina', 'Corte clásico con barba y perfilado de cejas'), // in progress → next
  item(7, bog(16), 'scheduled', 'Esteban', 'Corte'),
  item(8, bog(17), 'confirmed', 'Atención sin cita', 'Barba'),
];
const period = myDayPeriod(NOW, TZ);
const view: MyDayView = {
  clientId: 'c', timezone: TZ, todayKey: '2024-11-22', asOf: NOW.toISOString(), period, staffName: 'Ana',
  totals: performanceTotals(out({ attended: 1, collected_services: 1_250_000, paid_visits: 1, booked: 7, no_show: 1, unclosed: 2, upcoming: 3 }), undefined),
  lastWeek: performanceTotals(out({ attended: 6, collected_services: 980_000, paid_visits: 6, booked: 8 }), undefined),
  appointments, canClose: true, canCharge: true, monthHref: '/clients/c/scheduling/rendimiento', agendaHref: '/clients/c/scheduling/agenda', state: 'normal',
};
const render = (v: MyDayView, width: number) =>
  renderToStaticMarkup(h('div', { id: 'frame', className: 'rs-surface overflow-auto bg-background px-4 py-3', style: { width } }, h(MyDayScreen, { view: v, nowMs: NOW.getTime(), onComplete: () => {}, onNoShow: () => {}, onRetry: () => {} })));

for (const theme of ['light', 'dark'] as const) {
  test(`phone at 390 px (${theme}): no sideways scroll; tiles, the next card and the list keep everything inside; ≥ 44 px actions`, { skip }, async () => {
    const r = await measureInChrome<{ scroll: number; client: number; clipped: string[]; spill: string[]; small: string[]; shortRows: number; tiles: number; rows: number; cobradoWide: boolean; next: string; first: string[]; closeActions: number; month: number }>(chrome!, {
      body: render(view, 390), width: 500, height: 1900, theme, screenshot: SHOTS ? join(SHOTS, `my-day-phone-${theme}.png`) : undefined,
      measure: `
        const frame = document.getElementById('frame');
        const clipped = [], spill = [], small = [];
        for (const v of document.querySelectorAll('[data-tile-value]')) if (v.scrollWidth > v.clientWidth + 1) clipped.push(v.textContent);
        const inside = (el, box) => { const b = box.getBoundingClientRect(), q = el.getBoundingClientRect(); if (q.left < b.left - 0.5 || q.right > b.right + 0.5) spill.push(el.textContent.slice(0, 30)); };
        const next = document.querySelector('[data-next]');
        for (const el of next.querySelectorAll('[data-next-time], [data-next-person], button, a')) inside(el, next);
        const list = document.querySelector('[data-day-list]');
        for (const el of list.querySelectorAll('[data-state-tag], button, a')) inside(el, list);
        for (const b of document.querySelectorAll('main button:not([data-metric-info] *), main a[href]')) {
          if (b.closest('[data-metric-info]') || b.hasAttribute('data-metric-info')) continue;
          if (b.getBoundingClientRect().height < 44) small.push(b.textContent.slice(0, 30));
        }
        const shortRows = [...document.querySelectorAll('[data-row]')].filter((r) => r.getBoundingClientRect().height < 56).length;
        const tiles = [...document.querySelectorAll('[data-tile]')];
        const rows = new Set(tiles.map((t) => Math.round(t.getBoundingClientRect().top))).size;
        const cob = document.querySelector('[data-tile="cobrado_servicios"]').getBoundingClientRect();
        return { scroll: frame.scrollWidth, client: frame.clientWidth, clipped, spill, small, shortRows, tiles: tiles.length, rows,
                 cobradoWide: cob.width > document.querySelector('[data-tile="atendidas"]').getBoundingClientRect().width * 1.8,
                 next: next.getAttribute('data-next'),
                 first: [...list.querySelectorAll('[data-row]')].slice(0, 2).map((r) => r.getAttribute('data-row-state')),
                 closeActions: document.querySelectorAll('[data-close-actions]').length,
                 month: document.querySelectorAll('[data-my-month]').length };`,
    });
    assert.ok(r.scroll <= r.client, `no horizontal scroll (${r.scroll} > ${r.client})`);
    assert.deepEqual(r.clipped, [], 'every tile value fits');
    assert.deepEqual(r.spill, [], 'the next card and the list keep their content inside');
    assert.deepEqual(r.small, [], 'every action and link is a ≥ 44 px target');
    assert.equal(r.shortRows, 0, 'every row is ≥ 56 px');
    assert.deepEqual([r.tiles, r.rows, r.cobradoWide], [3, 2, true], 'Cobrado spans the row, the other two below');
    assert.equal(r.next, 'now', 'the one in progress is the next card');
    assert.deepEqual(r.first, ['unclosed', 'unclosed'], '«Sin cerrar» first');
    assert.equal(r.closeActions, 2, 'each with its two closing actions');
    assert.equal(r.month, 1, '«Ver mi mes» one tap away');
  });

  test(`desktop at 1280 px (${theme}): one row of tiles; the next card beside the day's list`, { skip }, async () => {
    const r = await measureInChrome<{ rows: number; side: boolean; scroll: number; client: number }>(chrome!, {
      body: render(view, 1240), width: 1280, height: 1100, theme, screenshot: SHOTS ? join(SHOTS, `my-day-desktop-${theme}.png`) : undefined,
      measure: `
        const tiles = [...document.querySelectorAll('[data-tile]')].map((t) => t.getBoundingClientRect());
        const next = document.querySelector('[data-next]').getBoundingClientRect(), list = document.querySelector('[data-day-list]').getBoundingClientRect();
        const frame = document.getElementById('frame');
        return { rows: new Set(tiles.map((t) => Math.round(t.top))).size, side: Math.abs(next.top - list.top) < 1 && next.right <= list.left, scroll: frame.scrollWidth, client: frame.clientWidth };`,
    });
    assert.ok(r.scroll <= r.client);
    assert.equal(r.rows, 1, 'three tiles in one row');
    assert.ok(r.side, 'the next appointment beside the list');
  });
}

test('the end of the day at 390 px: «No te quedan citas hoy», the list still there; no sideways scroll', { skip }, async () => {
  const late = { ...view, appointments: appointments.map((x) => (['scheduled', 'confirmed'].includes(x.appt.status) ? { ...x, appt: { ...x.appt, status: 'completed' } } : x)) };
  const r = await measureInChrome<{ scroll: number; client: number; none: boolean; rows: number; actions: number }>(chrome!, {
    body: render(late, 390), width: 500, height: 1300, theme: 'light', screenshot: SHOTS ? join(SHOTS, 'my-day-phone-done.png') : undefined,
    measure: `
      const frame = document.getElementById('frame');
      return { scroll: frame.scrollWidth, client: frame.clientWidth, none: document.querySelector('[data-next]').getAttribute('data-next') === 'none',
               rows: document.querySelectorAll('[data-row]').length, actions: document.querySelectorAll('[data-close-actions]').length };`,
  });
  assert.ok(r.scroll <= r.client);
  assert.deepEqual([r.none, r.rows, r.actions], [true, 8, 0]);
});
