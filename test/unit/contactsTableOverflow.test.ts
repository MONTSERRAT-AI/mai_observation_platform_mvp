import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve as resolvePath } from 'node:path';
import type { ContactListItem } from '../../src/db/repositories/contacts.js';
import { OPTIONAL_COLUMNS, type ContactColumnKey } from '../../web/lib/contactColumns.js';
import { contactsTableMinWidth } from '../../web/lib/contactListLayout.js';
import { findChrome, measureInChrome } from './support/layout.js';

/**
 * THE CONTACTS TABLE NEVER PAINTS ONE CELL INTO ANOTHER (fix: «Página de reservas» ran into
 * «Visitas», «Última visita 30 de …» sat under the chip).
 *
 * The table is rendered with its real CSS in headless Chrome, squeezed into a container narrower
 * than the table so it sits at its MINIMUM width, with every optional column on and worst-case
 * content (the longest origin chip, a long ad detail, an opted-out name, two-line cells). Then, for
 * every header and body cell, every element and text run — clipped by any overflow-hidden ancestor,
 * i.e. what is actually painted — must stay inside its own cell horizontally and inside its row
 * vertically; anything cut with an ellipsis must carry its full text on hover (a `title`); and the
 * container, not the page, scrolls sideways.
 *
 * Checked at desktop (lg) and tablet (md) widths, and the phone list at 390 px. Run with
 * CONTACTS_TABLE_SHOTS=<dir> to also write light/dark screenshots for a manual look.
 */

const web = fileURLToPath(new URL('../../web/', import.meta.url));
const req = createRequire(pathToFileURL(resolvePath(web, 'package.json')));
const React = req('react') as typeof import('react');
const { renderToStaticMarkup } = req('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = React;
const h = React.createElement;

const chrome = findChrome();
const skip = chrome ? false : process.env.CI ? false : 'no Chrome/Chromium found (set CHROME_BIN) — required in CI';
const SHOTS = process.env.CONTACTS_TABLE_SHOTS;

const DAY = 86_400_000;
const now = new Date();
const ago = (d: number) => new Date(now.getTime() - d * DAY);
// The longest short month es-CO prints («sept»), on the 30th, last year: the widest «Última visita».
const longestVisit = new Date(now.getFullYear() - 1, 8, 30, 12);

function contact(over: Partial<ContactListItem>): ContactListItem {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    tenant_id: 't', client_id: 'c', channel: 'whatsapp', channel_user_id: '573001234567',
    phone_e164: '+573001234567', name: 'Ana', email: null, bot_human_mode: 'bot',
    stage: 'active', customer_type: 'cliente', messaging_consent: 'unknown', consent_updated_at: null,
    consent_source: null, preferred_booking_channel: 'whatsapp', preferred_booking_channel_is_first_contact: false,
    whatsapp_username: null, whatsapp_username_seen_at: null, custom_fields: {}, first_contact_at: ago(90),
    last_contact_at: ago(2), message_count: 3, origin_kind: 'booking_page', first_touch_id: null,
    latest_touch_id: null, origin_set_at: null, origin_set_by: null,
    data_authorization_at: null, data_authorization_source: null, data_authorization_reconstructed: false,
    created_at: ago(90), updated_at: ago(1),
    is_customer: true, completed_count: 2, next_appointment_at: null, last_conversation_at: ago(2),
    visit_count: 2, appointment_count: 3, last_visit_at: longestVisit, usual_staff_name: null,
    usual_staff_id: null, usual_staff_photo_url: null, no_show_count: 0, last_channel: 'whatsapp',
    origin_ad_name: null, origin_ad_headline: null, origin_ad_is_test: null, origin_campaign_name: null,
    pipeline_opportunity_id: null, pipeline_stage: null, pipeline_status: null,
    ...over,
  } as ContactListItem;
}

const CONTACTS: ContactListItem[] = [
  // The reported row: «Página de reservas» over a detail line, «2 veces» over «Última visita 30 de sept».
  contact({ id: '00000000-0000-4000-8000-000000000001', name: 'María Fernanda Rodríguez Castañeda', email: 'maria.fernanda.rodriguez.castaneda@example.com', origin_kind: 'booking_page' }),
  contact({ id: '00000000-0000-4000-8000-000000000002', name: 'Juan', visit_count: 0, last_visit_at: null, origin_kind: 'manual', customer_type: 'sin_visitas', preferred_booking_channel: 'pagina_reservas', preferred_booking_channel_is_first_contact: true, messaging_consent: 'opted_out', whatsapp_username: 'juan.el.de.la.barberia.del.centro' }),
  contact({ id: '00000000-0000-4000-8000-000000000003', name: null, phone_e164: null, whatsapp_username: 'un_usuario_con_un_nombre_larguisimo', origin_kind: 'meta_ad', origin_ad_name: 'Promo corte + barba diciembre — video vertical 30 s', origin_campaign_name: 'Campaña de fin de año para nuevos clientes', visit_count: 14, no_show_count: 3, customer_type: 'recurrente', usual_staff_name: 'Alejandro Montenegro Villalobos', usual_staff_id: 's1', pipeline_status: 'open', pipeline_stage: 'qualified', pipeline_opportunity_id: 'o1', next_appointment_at: ago(-3), data_authorization_at: ago(40), data_authorization_source: 'booking_page', data_authorization_reconstructed: true, last_channel: 'instagram', messaging_consent: 'opted_in' }),
  contact({ id: '00000000-0000-4000-8000-000000000004', name: 'Pedro', origin_kind: 'unknown', stage: 'archived', customer_type: 'inactivo', visit_count: 1, no_show_count: 1, preferred_booking_channel: null }),
  contact({ id: '00000000-0000-4000-8000-000000000005', name: 'Lucía', origin_kind: 'organic_whatsapp', email: null, phone_e164: null, whatsapp_username: null }),
];

const ALL_COLUMNS: ContactColumnKey[] = OPTIONAL_COLUMNS.map((c) => c.key);

async function renderTable(optionalColumns: ContactColumnKey[]): Promise<string> {
  const { ContactsTable } = await import('../../web/components/contacts/ContactsTable.js');
  return renderToStaticMarkup(
    h(ContactsTable, {
      clientId: 'c',
      contacts: CONTACTS,
      selectedId: CONTACTS[0]!.id,
      optionalColumns,
      hrefWith: (p: Record<string, string | undefined>) => `?${new URLSearchParams(p as Record<string, string>).toString()}`,
      now,
      canSeeOrigin: true,
      canEdit: true,
      sort: 'visits',
    }),
  );
}

/** In-page: every painted box inside a cell stays in its cell (x) and row (y); ellipses have a title. */
const MEASURE = `
const out = { violations: [], untitled: [], cellsOutsideRow: [], scroller: null, table: null, rows: 0 };
const sc = document.getElementById('scroller');
const visible = (el) => el && el.getBoundingClientRect().width > 0;
const table = [sc.querySelector('[role=table]'), sc.querySelector('ul')].find(visible);
out.scroller = { scrollWidth: sc.scrollWidth, clientWidth: sc.clientWidth };
out.table = { width: table.getBoundingClientRect().width, docScroll: document.documentElement.scrollWidth, viewport: window.innerWidth };
const label = (n) => (n.nodeType === 3 ? JSON.stringify(n.textContent.trim().slice(0, 40)) : '<' + n.tagName.toLowerCase() + ' class="' + String(n.className).slice(0, 60) + '">');
const isHidden = (el) => { for (let a = el; a; a = a.parentElement) { if (a.classList && a.classList.contains('sr-only')) return true; } return false; };
const rows = table.matches('ul') ? [...table.querySelectorAll(':scope > li')] : [...table.querySelectorAll('[role=row]')];
for (const row of rows) {
  const rr = row.getBoundingClientRect();
  if (rr.width === 0) continue;
  out.rows++;
  const cells = table.matches('ul') ? [row] : [...row.querySelectorAll(':scope > [role=cell], :scope > [role=columnheader]')];
  cells.forEach((cell, ci) => {
    const cr = cell.getBoundingClientRect();
    if (cr.width === 0 && cr.height === 0) return; // a column hidden at this breakpoint
    if (cr.left < rr.left - 0.5 || cr.right > rr.right + 0.5) out.cellsOutsideRow.push({ row: out.rows, col: ci, cell: [cr.left, cr.right], row: [rr.left, rr.right] });
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const el = n.nodeType === 3 ? n.parentElement : n;
      if (isHidden(el)) continue;
      let r;
      if (n.nodeType === 3) {
        if (!n.textContent.trim()) continue;
        const range = document.createRange(); range.selectNodeContents(n); r = range.getBoundingClientRect();
      } else {
        r = n.getBoundingClientRect();
        const cs = getComputedStyle(n);
        if (cs.textOverflow === 'ellipsis' && n.scrollWidth > n.clientWidth + 0.5) {
          let t = null; for (let a = n; a && a !== row.parentElement; a = a.parentElement) { if (a.getAttribute && a.getAttribute('title')) { t = a.getAttribute('title'); break; } }
          const full = n.textContent.trim();
          if (!t || !t.includes(full.replace(/^·\\s*/, ''))) out.untitled.push({ row: out.rows, col: ci, text: full, title: t });
        }
      }
      if (r.width === 0 && r.height === 0) continue;
      let L = r.left, R = r.right, T = r.top, B = r.bottom;
      for (let a = el === n ? n.parentElement : el; a && a !== row; a = a.parentElement) {
        const s = getComputedStyle(a); const ar = a.getBoundingClientRect();
        if (s.overflowX !== 'visible') { L = Math.max(L, ar.left); R = Math.min(R, ar.right); }
        if (s.overflowY !== 'visible') { T = Math.max(T, ar.top); B = Math.min(B, ar.bottom); }
      }
      if (R <= L || B <= T) continue; // fully clipped away
      // Text cut short must END IN AN ELLIPSIS: the box that holds its line (the nearest
      // non-inline ancestor) has to be the one doing the cutting, with text-overflow: ellipsis.
      // Text clipped by some outer box just stops mid-letter («Alejandro Montene»).
      if (n.nodeType === 3 && R < r.right - 1) {
        let blk = n.parentElement;
        while (blk && ['inline', 'contents'].includes(getComputedStyle(blk).display)) blk = blk.parentElement;
        const bs = getComputedStyle(blk);
        const clipsItself = bs.textOverflow === 'ellipsis' && bs.overflowX !== 'visible' && blk.getBoundingClientRect().right <= R + 1;
        if (!clipsItself) out.violations.push({ row: out.rows, col: ci, node: label(n), cut: 'clipped without an ellipsis' });
      }
      if (L < cr.left - 0.5 || R > cr.right + 0.5 || T < rr.top - 0.5 || B > rr.bottom + 0.5) {
        out.violations.push({ row: out.rows, col: ci, node: label(n), x: [Math.round(L), Math.round(R)], cell: [Math.round(cr.left), Math.round(cr.right)], y: [Math.round(T), Math.round(B)], rowY: [Math.round(rr.top), Math.round(rr.bottom)] });
      }
    }
  });
}
return out;
`;

interface Result {
  violations: unknown[];
  untitled: unknown[];
  cellsOutsideRow: unknown[];
  scroller: { scrollWidth: number; clientWidth: number };
  table: { width: number; docScroll: number; viewport: number };
  rows: number;
}

async function measure(name: string, body: string, width: number, height = 900): Promise<Result> {
  if (SHOTS) {
    for (const theme of ['light', 'dark'] as const) {
      await measureInChrome(chrome!, { body, width, height, theme, measure: 'return 0;', screenshot: `${SHOTS}/${name}-${theme}.png` });
    }
  }
  return measureInChrome<Result>(chrome!, { body, width, height, measure: MEASURE });
}

const squeezed = (html: string, px: number) =>
  `<div class="p-4"><div id="scroller" class="overflow-auto rounded-lg border border-line bg-surface" style="width:${px}px">${html}</div></div>`;

function assertClean(r: Result, where: string) {
  assert.ok(r.rows > 1, `${where}: rendered rows`);
  assert.deepEqual(r.cellsOutsideRow, [], `${where}: a column track spills past its row (the table is narrower than its tracks)`);
  assert.deepEqual(r.violations, [], `${where}: content painted outside its own cell`);
  assert.deepEqual(r.untitled, [], `${where}: text cut with an ellipsis but no full text on hover`);
}

test('desktop (lg) at its minimum width, every optional column on: no cell paints into another', { skip }, async () => {
  const html = await renderTable(ALL_COLUMNS);
  const r = await measure('desktop-all-min', squeezed(html, 360), 1280);
  assertClean(r, 'desktop');
  assert.equal(Math.round(r.table.width), contactsTableMinWidth(ALL_COLUMNS, 'desktop'), 'the table sits at exactly its minimum width');
  assert.ok(r.scroller.scrollWidth > r.scroller.clientWidth, 'the container scrolls sideways');
  assert.ok(r.table.docScroll <= r.table.viewport, 'the PAGE does not scroll sideways');
});

test('desktop (lg) with only the core columns, at its minimum width', { skip }, async () => {
  const r = await measure('desktop-core-min', squeezed(await renderTable([]), 360), 1280);
  assertClean(r, 'desktop core');
  assert.equal(Math.round(r.table.width), contactsTableMinWidth([], 'desktop'));
});

test('tablet (md) at its minimum width, every optional column on', { skip }, async () => {
  const r = await measure('tablet-all-min', squeezed(await renderTable(ALL_COLUMNS), 360), 900);
  assertClean(r, 'tablet');
  assert.equal(Math.round(r.table.width), contactsTableMinWidth(ALL_COLUMNS, 'tablet'));
});

test('laptop width with room to spare: still clean', { skip }, async () => {
  const r = await measure('laptop-all', squeezed(await renderTable(ALL_COLUMNS), 1400), 1440);
  assertClean(r, 'laptop');
});

test('phone (390 px): the compact list rows stay inside their row', { skip }, async () => {
  // Headless Chrome will not open a window narrower than 500 px, which is still below `md` (the
  // phone list is what renders); the list is then given exactly 390 px, a phone's width.
  const r = await measure('phone-390', `<div id="scroller" class="overflow-auto bg-surface" style="width:390px">${await renderTable(ALL_COLUMNS)}</div>`, 500, 844);
  assertClean(r, 'phone');
  assert.ok(r.scroller.scrollWidth <= r.scroller.clientWidth, `nothing wider than 390 px: ${JSON.stringify(r.scroller)}`);
});
