import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve as resolvePath } from 'node:path';
import type { Appt } from '../../web/components/scheduling/AgendaView.js';
import { SERVICE_COLORS } from '../../src/scheduling/serviceColors.js';
import { findChrome, measureInChrome } from './support/layout.js';

/**
 * fase-2 A, IN A REAL LAYOUT ENGINE: the Day block (agenda/ApptCard — exactly what the Agenda
 * draws) in every palette colour, every status, three heights (one line / two / three) and two
 * lane widths, in light and dark. For each block, everything painted — the client's name, the
 * status tag and the mascot — stays inside the block; the tag and the mascot never sit on the
 * name; the mascot only appears on automation origins and sits in the top-right corner; the
 * block's background really is the service colour (not the status colour), and a cancelled block
 * is the faded one. Run with AGENDA_BLOCK_SHOTS=<dir> to also write light/dark screenshots.
 */
const web = fileURLToPath(new URL('../../web/', import.meta.url));
const req = createRequire(pathToFileURL(resolvePath(web, 'package.json')));
const React = req('react') as typeof import('react');
const { renderToStaticMarkup } = req('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = React;
const h = React.createElement;
const { ApptCard } = await import('../../web/components/scheduling/agenda/ApptCard.js');

const chrome = findChrome();
const skip = chrome ? false : process.env.CI ? false : 'no Chrome/Chromium found (set CHROME_BIN) — required in CI';
const SHOTS = process.env.AGENDA_BLOCK_SHOTS;

// A fixed past day (the time-bomb guard forbids current/future-year literals); the blocks are
// placed relative to it, so «Sin cerrar» is the only one whose time already ended.
const NOW = Date.parse('2024-03-05T20:00:00Z');
const STATUSES = ['scheduled', 'confirmed', 'completed', 'cancelled', 'no_show', 'unclosed'] as const;
const HEIGHTS = [32, 60, 92];
const WIDTHS = [230, 120];

function appt(i: number, color: string, status: (typeof STATUSES)[number], origin: string): Appt {
  // «Sin cerrar» = a live appointment whose time already ended; the others start after NOW.
  const start = status === 'unclosed' ? '2024-03-05T15:00:00Z' : '2024-03-05T22:00:00Z';
  const end = status === 'unclosed' ? '2024-03-05T16:00:00Z' : '2024-03-05T23:00:00Z';
  return {
    id: `a${i}`, public_reference: `R${i}`, staff_id: 's', staff_name: 'Juan', service_id: 'sv',
    start_at: start, service_end_at: end, service_name: 'Corte clásico con barba', service_category: null,
    service_color: color, duration_min: 60, price: null, status: status === 'unclosed' ? 'confirmed' : status,
    origin, contact_id: 'c', contact_name: 'Mariana Restrepo Gómez', primary_identity: null,
    source_conversation_id: null, can_modify: true, payment_state: null, guest_name: null, guest_phone: null,
    guest_email: null, review: [],
  };
}

function page(): { body: string; count: number } {
  const cells: unknown[] = [];
  let i = 0;
  for (const color of SERVICE_COLORS) {
    for (const status of STATUSES) {
      for (const height of HEIGHTS) {
        for (const width of WIDTHS) {
          const origin = i % 2 === 0 ? 'n8n' : 'internal';
          const a = appt(i, color, status, origin);
          cells.push(
            h(
              'div',
              { key: i, 'data-cell': '', 'data-color': color, 'data-status': status, 'data-origin': origin, style: { position: 'relative', width, height: height + 4 } },
              h(ApptCard, {
                appt: a, toneClass: `u-svc-${color}`, tz: 'America/Bogota', top: 0, height, overlapping: false,
                selected: false, flash: false, previewProps: {}, onOpen: () => {}, nowMs: NOW,
              }),
            ),
          );
          i++;
        }
      }
    }
  }
  const body = renderToStaticMarkup(
    h('div', { className: 'u-ag', style: { display: 'flex', flexWrap: 'wrap', gap: 6, padding: 8, alignItems: 'flex-start', background: 'var(--background)' } }, cells as never),
  );
  return { body, count: i };
}

const MEASURE = `
  const inside = (r, b) => r.left >= b.left - 0.5 && r.right <= b.right + 0.5 && r.top >= b.top - 0.5 && r.bottom <= b.bottom + 0.5;
  const overlaps = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
  const visible = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
  const bad = [];
  const bgs = {};
  for (const cell of document.querySelectorAll('[data-cell]')) {
    const id = cell.dataset.color + '/' + cell.dataset.status + '/' + cell.dataset.origin + '/' + cell.style.width + 'x' + cell.style.height;
    const card = cell.querySelector('[data-appt-card]');
    const b = card.getBoundingClientRect();
    const name = card.querySelector('.u-ag-c-name');
    const range = document.createRange(); range.selectNodeContents(name);
    const n = name.getBoundingClientRect();
    if (!inside(n, b)) bad.push(id + ': name outside');
    if (n.width < 24) bad.push(id + ': name squeezed to ' + Math.round(n.width) + 'px');
    const tag = card.querySelector('[data-state-tag]');
    if (tag && visible(tag)) {
      const t = tag.getBoundingClientRect();
      if (!inside(t, b)) bad.push(id + ': tag outside');
      if (overlaps(t, n)) bad.push(id + ': tag on the name');
    }
    const mark = card.querySelector('[data-automation-mark]');
    if ((cell.dataset.origin === 'n8n') !== Boolean(mark)) bad.push(id + ': mascot presence');
    if (mark) {
      const m = mark.getBoundingClientRect();
      if (!visible(mark)) bad.push(id + ': mascot hidden');
      if (!inside(m, b)) bad.push(id + ': mascot outside');
      if (overlaps(m, n)) bad.push(id + ': mascot on the name');
      if (b.right - m.right > 14 || m.top - b.top > 14) bad.push(id + ': mascot not in the top-right corner');
    }
    const key = cell.dataset.color + '/' + cell.dataset.status;
    bgs[key] = getComputedStyle(card).backgroundColor;
  }
  return { bad, bgs, cells: document.querySelectorAll('[data-cell]').length };
`;

for (const theme of ['light', 'dark'] as const) {
  test(`agenda blocks (${theme}): name, tag and mascot stay inside every block; the fill is the service colour`, { skip }, async () => {
    const { body, count } = page();
    const r = await measureInChrome<{ bad: string[]; bgs: Record<string, string>; cells: number }>(chrome!, {
      body, measure: MEASURE, width: 1280, height: 4200, theme,
      screenshot: SHOTS ? join(SHOTS, `agenda-blocks-${theme}.png`) : undefined,
    });
    assert.equal(r.cells, count);
    assert.deepEqual(r.bad, [], r.bad.slice(0, 20).join('\n'));
    // The colour belongs to the SERVICE: every live status of one colour wears the same fill…
    for (const color of SERVICE_COLORS) {
      const live = STATUSES.filter((s) => s !== 'cancelled').map((s) => r.bgs[`${color}/${s}`]);
      assert.equal(new Set(live).size, 1, `${color}: one fill whatever the status (${live.join(' | ')})`);
      assert.notEqual(r.bgs[`${color}/cancelled`], live[0], `${color}: the cancelled block is faded`);
    }
    // …and two services never share one.
    const fills = SERVICE_COLORS.map((c) => r.bgs[`${c}/confirmed`]);
    assert.equal(new Set(fills).size, SERVICE_COLORS.length, 'twelve distinct fills');
  });
}
