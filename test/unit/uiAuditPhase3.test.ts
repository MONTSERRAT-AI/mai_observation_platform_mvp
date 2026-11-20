import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve as resolvePath } from 'node:path';
import { buildDocumentTitle, pageForTitle } from '../../web/lib/documentTitle.js';
import { parseClientSurface } from '../../web/lib/clientSurface.js';

/**
 * Auditoría UI 2026-11-03, fase 3: cabeceras (F07), búsquedas (F08), lenguaje (F09/F18) y
 * controles táctiles (F05/F17). Where a component can be rendered outside Next (no server
 * actions, no router), it is RENDERED and read the way assistive tech reads it — names,
 * roles, states — instead of matching its source text.
 */
const web = fileURLToPath(new URL('../../web/', import.meta.url));
const read = (rel: string) => readFileSync(`${web}${rel}`, 'utf8');
const req = createRequire(pathToFileURL(resolvePath(web, 'package.json')));
const React = req('react') as typeof import('react');
const { renderToStaticMarkup } = req('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = React;
const h = React.createElement;

/** Visible text of rendered markup (tags dropped, entities left as they are). */
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
/** Every element's opening tag that carries `attr="value"`. */
const tagsWith = (html: string, attr: string, value: string) =>
  html.match(new RegExp(`<[a-z]+[^>]*\\b${attr}="${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>`, 'g')) ?? [];

test('one name for the workflows module: «Actividad de automatizaciones» in rail, H1, breadcrumb and tab', () => {
  // The rail's built labels are asserted in sectionNav.test (labels.tools); «Flujos» stays an alias.
  assert.equal(parseClientSurface('/clients/c1/workflows')?.label, 'Actividad de automatizaciones', 'breadcrumb');
  assert.equal(buildDocumentTitle(pageForTitle('/clients/c1/workflows').label, 'Gallery'), 'Actividad de automatizaciones · Gallery · M_AI', 'tab');
  assert.ok(read('app/clients/[clientId]/workflows/page.tsx').includes('title="Actividad de automatizaciones"'), 'H1');
  assert.ok(read('lib/sectionNav.ts').includes('{ id: "workflows", label: "Actividad de automatizaciones", href: wf.executions, aliases: ["Flujos"'), 'rail');
});

test('the workflows list: shared search with a name, Spanish status, approved empty states', async () => {
  const { ClientWorkflowsList } = await import('../../web/components/ClientWorkflowsList.js');
  const rows = [
    { n8nWorkflowId: 'wf-a', name: 'Bot de reservas', active: true },
    { n8nWorkflowId: 'wf-b', name: 'Recordatorios', active: false },
  ];
  const html = renderToStaticMarkup(h(ClientWorkflowsList, { clientId: 'c1', workflows: rows }));
  // The search is a labelled search field (the label is the accessible name, not a placeholder).
  const input = html.match(/<input[^>]*type="search"[^>]*>/)?.[0] ?? '';
  const id = input.match(/id="([^"]+)"/)?.[1];
  assert.ok(id && html.includes(`<label for="${id}" class="sr-only">Buscar flujos</label>`), 'search has an accessible name');
  assert.ok(!/Search|Active|Inactive|workflows/.test(text(html).replace(/wf-[ab]/g, '')), 'no English left on screen');
  assert.ok(text(html).includes('Activo') && text(html).includes('Inactivo'), 'status in Spanish');

  const empty = renderToStaticMarkup(h(ClientWorkflowsList, { clientId: 'c1', workflows: [] }));
  assert.ok(text(empty).includes('Todavía no hay flujos'), 'empty client state');
  assert.ok(!empty.includes('border-dashed'), 'the approved state, not a dashed box');
});

test('the header workflow switcher: a named combobox and Spanish options', async () => {
  const { WorkflowSwitcherPanel } = await import('../../web/components/WorkflowSwitcherPanel.js');
  const html = renderToStaticMarkup(
    h(WorkflowSwitcherPanel, {
      workflows: [{ id: 'wf1', name: 'Bot', active: true }, { id: 'wf2', name: 'Viejo', active: false }],
      current: 'all',
      onSelect: () => {},
      clientName: 'Gallery',
    } as never),
  );
  assert.equal(tagsWith(html, 'role', 'combobox').length, 1);
  assert.ok(tagsWith(html, 'aria-label', 'Buscar flujos').length === 1, 'the combobox is named');
  assert.ok(tagsWith(html, 'aria-label', 'Flujos').some((t) => t.includes('role="listbox"')), 'the listbox is named');
  assert.ok(text(html).includes('Todos los flujos') && text(html).includes('Activos') && text(html).includes('Inactivos'));
  assert.ok(text(html).includes('Flujos de Gallery'));
  assert.ok(!/All workflows|Search workflows|Active|Inactive/.test(text(html)), 'no English option or group');
});

test('compact icon controls answer to 44×44 on touch, coarse pointers included (F05)', () => {
  const css = read('app/globals.css');
  const block = css.slice(css.indexOf('@media (max-width: 1023.98px), (any-pointer: coarse) {\n  .u-tap::after'));
  assert.ok(block.startsWith('@media (max-width: 1023.98px), (any-pointer: coarse)'), 'width OR a coarse pointer — not width alone');
  assert.match(block.slice(0, 200), /width: max\(100%, 44px\);\s*height: max\(100%, 44px\);/);
  // The controls the audit measured carry it: the bar's menu button, the phone menu button,
  // the shared IconButton (36px from lg), the dashboard help and the payment arrows.
  assert.ok(read('components/HeaderBar.tsx').includes('className="u-tap inline-flex rounded-lg p-1.5 text-muted'));
  assert.ok(read('components/MobileMenuButton.tsx').includes('u-tap flex size-9'));
  assert.ok(read('components/ui/controls.tsx').includes('u-focus u-tap inline-flex size-[44px]'));
  assert.ok(read('components/value/ValueDashboard.tsx').includes('"u-focus u-tap"'));
  assert.ok(read('components/scheduling/PaymentMethodsPanel.tsx').includes('const MOVE = "u-focus u-tap inline-flex size-[44px]'));
});

test('a shared segmented control: each option keeps its name and pressed state, and the touch area', async () => {
  const { Segmented } = await import('../../web/components/ui/controls.js');
  const html = renderToStaticMarkup(
    h(Segmented, { label: 'Periodo', size: 'sm', value: 'week', options: [{ value: 'day', label: 'Día' }, { value: 'week', label: 'Semana' }], onChange: () => {} } as never),
  );
  assert.ok(tagsWith(html, 'role', 'group').some((t) => t.includes('aria-label="Periodo"')), 'a named group');
  assert.equal(tagsWith(html, 'aria-pressed', 'true').length, 1, 'one pressed option');
  assert.ok(tagsWith(html, 'aria-pressed', 'true')[0].includes('u-tap'), 'drawn inside the 4px shell padding, but answers to 44px');
});

test('the shared IconButton keeps its name and gains the touch area', async () => {
  const { IconButton } = await import('../../web/components/ui/controls.js');
  const html = renderToStaticMarkup(h(IconButton, { label: 'Cerrar', onClick: () => {} }, h('path', { d: 'M4 4l8 8' })));
  assert.ok(tagsWith(html, 'aria-label', 'Cerrar').length === 1);
  assert.ok(/class="[^"]*\bu-tap\b/.test(html));
  assert.ok(/class="[^"]*\bsize-\[44px\][^"]*\blg:size-\[36px\]/.test(html), 'desktop density unchanged');
});

test('the phone menu has a visible, named close and the scrim is not a second one (F17)', () => {
  const rail = read('components/AppSidebar.tsx');
  const drawer = rail.slice(rail.indexOf('MOBILE drawer'));
  assert.equal((drawer.match(/aria-label="Cerrar menú"/g) ?? []).length, 1, 'exactly one named close');
  assert.match(drawer, /<button\s+type="button"\s+onClick=\{\(\) => setMobileOpen\(false\)\}\s+aria-label="Cerrar menú"[\s\S]*?size-11/, 'inside the drawer, 44×44');
  assert.match(drawer, /aria-hidden\s+tabIndex=\{-1\}\s+onClick=\{\(\) => setMobileOpen\(false\)\}\s+className="fixed inset-0/, 'the scrim still closes on tap, hidden from AT');
  assert.ok(rail.includes('useTrappedPanel({ active: mobileOpen, onClose: () => setMobileOpen(false) })'), 'Escape + focus return stay');
  assert.ok(!rail.includes('Toggle sidebar') && !read('components/HeaderBar.tsx').includes('Open menu'), 'Spanish names');
});

test('Métodos de pago keeps the shared surface and Ocupación uses the scoped reference title and one page scroll (F07)', () => {
  const pm = read('components/scheduling/PaymentMethodsPanel.tsx');
  assert.ok(pm.includes('<ModuleSurface label="Métodos de pago">'), 'Métodos de pago: one shared surface');
  assert.ok(pm.includes('title="Métodos de pago"') && pm.includes('<SurfaceHeader'), 'Métodos de pago keeps its shared title');
  assert.ok(!pm.includes('<PageShell') && !pm.includes('<h1'), 'Métodos de pago has no nested/private surface');
  assert.ok(pm.includes('aria-label={`Subir ${m.label}`}') && pm.includes('aria-label={`Renombrar ${m.label}`}'), 'row actions name their method');
  assert.ok(!pm.includes('truncate text-sm text-foreground'), 'method names wrap instead of «Davipl…»');

  const occ = read('components/scheduling/OccupancyPanel.tsx');
  const css = read('components/scheduling/occupancy.css');
  assert.equal((occ.match(/<main\b/g) ?? []).length, 1, 'Ocupación has one content surface');
  assert.equal((occ.match(/<h1>Ocupación<\/h1>/g) ?? []).length, 1, 'one named page title');
  assert.ok(!/<ModuleSurface|<PageShell|<SurfaceHeader/.test(occ), 'no extra surface or title band around the reference');
  assert.match(css, /\.occ-title h1\{[^}]*font-size:30px/, 'scoped desktop reference title');
  assert.match(css, /@media\(max-width:767\.98px\)\{[\s\S]*?\.occ-title h1\{font-size:24px;/, 'scoped mobile reference title');
  assert.match(css, /\.occ-results\{[^}]*min-height:0;[^}]*overflow:auto;/, 'the page owns one constrained vertical scroll');
  assert.ok(!/\.occ-content\{[^}]*(?:overflow|height):/.test(css), 'content does not create a second vertical scroll');
  assert.ok(!/occ-breadcrumb|occ-navigation|data-occ-level/.test(occ) && !/\.occ-breadcrumb|\.occ-navigation/.test(css), 'the row of level cards and its obsolete styles are removed');
  assert.ok(occ.includes('<h2 id="occ-chart-title"') && occ.includes('{title}</h2><p>{rangeLabel} · {who}</p>'), 'the chart keeps the current level title, date range and professional scope');
  assert.ok(occ.includes('<span aria-live="polite">{rangeLabel}</span>'), 'the current period remains visible and announced');
  assert.ok(!/occ-back|Volver a /.test(occ) && !/\.occ-back/.test(css), 'the back link and its obsolete styles are removed');
  assert.match(occ, /className="occ-period-row"[\s\S]*?<label[^>]*><span>Vista<\/span><select[^>]*aria-label="Vista de ocupación"/, 'the native view selector has a visible and accessible name beside the date');
  assert.match(occ, /<select[^>]*value=\{level\}[^>]*onChange=/, 'the selector exposes its current level and changes it');
  for(const [value,label] of [['months','Meses'],['weeks','Semanas'],['week','Semana'],['day','Día']])assert.ok(occ.includes(`<option value="${value}">${label}</option>`), `the ${value} option keeps its complete Spanish name`);
  assert.match(css, /\.occ-results :is\(button,a,select\):focus-visible\{outline:2px/, 'the keyboard focus remains visible on navigation controls');
  assert.ok(occ.includes("label:'Inasistencias'") && !occ.includes('No-shows'), 'the new detail uses Spanish terminology');
});

test('searches: contacts never overflows its slot; campaigns gets a full row on a phone (F08)', () => {
  const toolbar = read('components/contacts/ContactsToolbar.tsx');
  assert.ok(toolbar.includes('md:min-w-[min(15rem,100%)]') && !toolbar.includes('md:min-w-[15rem]'), 'the 15rem floor is capped by the slot');
  assert.ok(toolbar.includes('aria-label="Borrar búsqueda"'), 'same clear name as the shared SearchField');
  assert.ok(toolbar.includes('apply({ q: draft.trim() })'), 'contacts still searches on submit (server query)');
  const ads = read('components/campaigns/CampaignsPanel.tsx');
  assert.match(ads, /<SearchField\s+value=\{search\}[\s\S]*?label="Buscar anuncio"[\s\S]*?max-sm:basis-full/);
});
