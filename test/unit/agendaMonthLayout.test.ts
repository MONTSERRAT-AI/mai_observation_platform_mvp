import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve as resolvePath } from 'node:path';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import { SERVICE_COLORS } from '../../src/scheduling/serviceColors.js';
import { summariseMonth } from '../../web/lib/agendaMonth.js';
import { findChrome, measureInChrome } from './support/layout.js';

/**
 * fase-2 B, IN A REAL LAYOUT ENGINE: the phone month at 390 px never scrolls sideways and every
 * day is a ≥ 44 px target with its dots inside it; the desktop month keeps each day's rows (and
 * «+N») inside its cell, in light and dark. AGENDA_MONTH_SHOTS=<dir> writes screenshots.
 */
const web = fileURLToPath(new URL('../../web/', import.meta.url));
const req = createRequire(pathToFileURL(resolvePath(web, 'package.json')));
const React = req('react') as typeof import('react');
const { renderToStaticMarkup } = req('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = React;
const h = React.createElement;
const { MonthGrid } = await import('../../web/components/scheduling/agenda/MonthGrid.js');
const { MobileMonth } = await import('../../web/components/scheduling/mobile/MobileMonth.js');

const chrome = findChrome();
const skip = chrome ? false : process.env.CI ? false : 'no Chrome/Chromium found (set CHROME_BIN) — required in CI';
const SHOTS = process.env.AGENDA_MONTH_SHOTS;
const TZ = 'America/Bogota';
const HOURS = { mon: [{ start: '09:00', end: '19:00' }], tue: [{ start: '09:00', end: '19:00' }], wed: [{ start: '09:00', end: '19:00' }], thu: [{ start: '09:00', end: '19:00' }], fri: [{ start: '09:00', end: '19:00' }], sat: [{ start: '09:00', end: '14:00' }] };

// A busy past month (no time-bomb): every open day 0–7 appointments, long names, all colours.
function rows() {
  const out = [];
  let i = 0;
  for (let day = 1; day <= 31; day++) {
    const n = (day * 5) % 8;
    for (let k = 0; k < n; k++) {
      const start = zonedPartsToUtc(2024, 3, day, 9 + k, 0, TZ).toISOString();
      out.push({
        id: `m${i}`, public_reference: 'R', staff_id: 's', staff_name: 'Ana', service_id: 'sv', start_at: start, service_end_at: start,
        service_name: 'Corte clásico con barba', service_category: null, service_color: SERVICE_COLORS[i % SERVICE_COLORS.length],
        duration_min: 60, price: null, status: 'confirmed', origin: 'internal', contact_id: 'c', contact_name: 'Mariana Restrepo Gómez',
        primary_identity: null, source_conversation_id: null, can_modify: true, payment_state: null, guest_name: null, guest_phone: null,
        guest_email: null, review: [],
      });
      i++;
    }
  }
  return out;
}
const days = summariseMonth({ day: '2024-03-01', timeZone: TZ, appointments: rows(), openingHours: HOURS });

for (const theme of ['light', 'dark'] as const) {
  test(`phone month at 390 px (${theme}): no sideways scroll, ≥ 44 px days, dots inside`, { skip }, async () => {
    // Headless Chrome opens no window under 500 px: the phone is a 390 px scroller inside it
    // (still below md, so the phone layout is what renders).
    const body = renderToStaticMarkup(
      h('div', { id: 'phone', 'data-m-agenda': '', className: 'u-sch-m overflow-auto bg-m-bg px-4 pt-3', style: { width: 390 } },
        h(MobileMonth, { days, date: '2024-03-01', todayKey: '2024-03-06', timezone: TZ, nowMs: Date.parse('2024-03-06T15:00:00Z'), onMonth: () => {}, onDay: () => {}, onOpen: () => {} })),
    );
    const r = await measureInChrome<{ scroll: number; client: number; small: string[]; outside: string[] }>(chrome!, {
      body, width: 500, height: 1100, theme, screenshot: SHOTS ? join(SHOTS, `month-phone-${theme}.png`) : undefined,
      measure: `
        const small = [], outside = [];
        for (const b of document.querySelectorAll('[data-m-month-day]')) {
          const r = b.getBoundingClientRect();
          if (r.width < 44 || r.height < 44) small.push(b.dataset.mMonthDay + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
          for (const dot of b.querySelectorAll('.u-svc-dot')) {
            const q = dot.getBoundingClientRect();
            if (q.left < r.left || q.right > r.right || q.bottom > r.bottom) outside.push(b.dataset.mMonthDay);
          }
        }
        const phone = document.getElementById('phone');
        return { scroll: phone.scrollWidth, client: phone.clientWidth, small, outside };`,
    });
    assert.ok(r.scroll <= r.client, `no horizontal scroll (${r.scroll} > ${r.client})`);
    assert.deepEqual(r.small, [], 'every day is a large tap target');
    assert.deepEqual(r.outside, [], 'the dots sit inside their day');
  });

  test(`desktop month (${theme}): each day's rows and «+N» stay inside its cell`, { skip }, async () => {
    const body = renderToStaticMarkup(
      h('div', { className: 'u-ag', style: { height: 820, display: 'flex', padding: 8, background: 'var(--surface)' } },
        h('div', { className: 'relative flex min-h-0 flex-1 rounded-[12px] border border-[var(--line)] bg-[var(--surface)]' },
          h(MonthGrid, { days, today: '2024-03-06', timezone: TZ, onDay: () => {}, onOpen: () => {} }))),
    );
    const r = await measureInChrome<{ bad: string[]; cells: number }>(chrome!, {
      body, width: 1280, height: 840, theme, screenshot: SHOTS ? join(SHOTS, `month-desktop-${theme}.png`) : undefined,
      measure: `
        const bad = [];
        const cells = document.querySelectorAll('[data-month-day]');
        for (const c of cells) {
          const b = c.getBoundingClientRect();
          for (const el of c.querySelectorAll('[data-month-appt], [data-month-more], [data-month-count]')) {
            const r = el.getBoundingClientRect();
            if (r.left < b.left - 0.5 || r.right > b.right + 0.5 || r.bottom > b.bottom + 0.5) bad.push(c.dataset.monthDay);
          }
        }
        return { bad: [...new Set(bad)], cells: cells.length };`,
    });
    assert.equal(r.cells, days.length);
    assert.deepEqual(r.bad, [], 'nothing spills out of its day');
  });
}
