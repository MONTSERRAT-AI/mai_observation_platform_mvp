import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test, after, afterEach } from 'node:test';
import { dom } from './support/dom.js';
import { buildPersonFicha } from '../../web/lib/ficha/build.js';
import { SETTER_VIEWER } from '../../web/lib/ficha/reviewVariants.js';
import { NOW, personRaw } from './support/fichaFixtures.js';

/**
 * ux-4 A — every ficha opens DOCKED beside its content, never as an overlay (docs/ux/ficha-system.md
 * §How a ficha opens). In happy-dom, per window width:
 *   - desktop (1440) and tablet (900, 1024): an in-flow region — no scrim, no aria-modal, no trap;
 *   - phone (390): a full-screen dialog sheet;
 *   - closing removes the dock, so the content gets its full width back;
 *   - a ficha inside a host's dock fills it (one landmark), and swapping the content keeps the dock.
 * The geometry itself (same x / width / top as Contactos, the board scrolling inside) was measured in
 * a real browser for the PR; the class contract that produces it is pinned below.
 */
const d = await dom();
const React = (globalThis as { React: typeof import('react') }).React;
const { FichaDock } = await import('../../web/components/ficha/FichaDock.js');
const { PersonFicha, PersonFichaLoading } = await import('../../web/components/ficha/PersonFicha.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const happy = () => (window as unknown as { happyDOM: { setViewport: (v: { width: number; height: number }) => void } }).happyDOM;
const at = (width: number) => happy().setViewport({ width, height: width > 600 ? 900 : 844 });
const view = () => buildPersonFicha(personRaw(), SETTER_VIEWER, 'pipeline', NOW);

/** Anything that would darken or cover the screen: the shared scrim or any fixed full-window layer
 *  that is not the phone sheet itself. */
function overlays(): Element[] {
  return Array.from(document.querySelectorAll('*')).filter((el) => {
    const cls = el.getAttribute('class') ?? '';
    return /bg-black\/\d+/.test(cls) && !el.closest('[data-ficha-confirm]');
  });
}

function Host({ open: initial = true }: { open?: boolean }) {
  const [open, setOpen] = React.useState(initial);
  return React.createElement(
    'div',
    { 'data-row': '', className: 'flex min-h-0 min-w-0 flex-1' },
    React.createElement('div', { 'data-content': '', className: 'min-w-0 flex-1' }, React.createElement('button', { type: 'button', onClick: () => setOpen(true) }, 'Abrir')),
    open ? React.createElement(FichaDock, { label: 'Ficha de Laura', onClose: () => setOpen(false), inset: 'surface' }, React.createElement(PersonFicha, { view: view(), onClose: () => setOpen(false) })) : null,
  );
}

for (const width of [1440, 1024, 900, 768]) {
  test(`${width}px: the ficha is docked beside the content — a region, no overlay, no scrim`, async () => {
    at(width);
    await d.render(React.createElement(Host));
    await d.flush();
    const dock = d.all('[data-ficha-dock]');
    assert.equal(dock.length, 1, 'one dock');
    assert.equal(dock[0].getAttribute('data-ficha-dock'), 'docked');
    assert.equal(dock[0].getAttribute('role'), 'region');
    assert.equal(dock[0].getAttribute('aria-modal'), null, 'not modal: the content beside it stays usable');
    assert.equal(dock[0].getAttribute('aria-label'), 'Ficha de Laura');
    assert.deepEqual(overlays(), [], 'no scrim, no darkened background');
    // In the content's row, after it: the content shrinks instead of being covered.
    const row = document.querySelector('[data-row]')!;
    assert.equal(dock[0].closest('[data-row]'), row);
    assert.equal(row.lastElementChild?.getAttribute('data-ficha-dock-slot'), 'surface');
    // The shell inside does not add a second landmark.
    assert.equal(d.all('[role="region"], [role="dialog"]').length, 1, 'one landmark: the dock');
  });
}

test('390px (phone): the ficha is a full-screen sheet — a dialog', async () => {
  at(390);
  await d.render(React.createElement(Host));
  await d.flush();
  const dock = d.all('[data-ficha-dock]')[0];
  assert.equal(dock.getAttribute('data-ficha-dock'), 'sheet');
  assert.equal(dock.getAttribute('role'), 'dialog');
  assert.equal(dock.getAttribute('aria-modal'), 'true');
  assert.deepEqual(overlays(), [], 'a full-screen sheet needs no scrim either');
  at(1440);
});

test('closing gives the content its full width back: the dock leaves the row', async () => {
  at(1440);
  await d.render(React.createElement(Host));
  await d.flush();
  assert.equal(d.all('[data-ficha-dock-slot]').length, 1);
  await d.click(d.findButton('Cerrar')!);
  await d.flush();
  assert.equal(d.all('[data-ficha-dock-slot]').length, 0, 'nothing is left beside the content');
  const row = document.querySelector('[data-row]')!;
  assert.equal(row.children.length, 1, 'the content is alone in its row (flex-1 → full width)');
});

test('Escape closes the docked ficha only from inside it, never from the content beside it', async () => {
  at(1440);
  await d.render(React.createElement(Host));
  await d.flush();
  const esc = (el: Element) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  esc(document.querySelector('[data-content] button')!);
  await d.flush();
  assert.equal(d.all('[data-ficha-dock]').length, 1, 'Escape on the board leaves the ficha open');
  esc(document.querySelector('[data-ficha-dock] button')!);
  await d.flush();
  assert.equal(d.all('[data-ficha-dock]').length, 0, 'Escape inside closes it');
});

test('swapping the ficha inside a dock keeps the same dock element (the panel does not jump)', async () => {
  at(1440);
  function Swap() {
    const [ready, setReady] = React.useState(false);
    return React.createElement(
      'div',
      null,
      React.createElement('button', { type: 'button', onClick: () => setReady(true) }, 'Cargar'),
      React.createElement(FichaDock, { label: 'Ficha', onClose: () => {} }, ready ? React.createElement(PersonFicha, { key: 'b', view: view(), onClose: () => {} }) : React.createElement(PersonFichaLoading, { onClose: () => {} })),
    );
  }
  await d.render(React.createElement(Swap));
  const before = document.querySelector('[data-ficha-dock]');
  await d.click(d.findButton('Cargar')!);
  await d.flush();
  assert.equal(document.querySelector('[data-ficha-dock]'), before, 'same element');
  assert.ok(document.querySelector('[data-quick-action]'), 'and the loaded ficha is inside it');
});

test('a docked ficha with no host dock brings its own (Contactos)', async () => {
  at(1440);
  await d.render(React.createElement(PersonFicha, { view: view(), onClose: () => {} }));
  await d.flush();
  assert.equal(d.all('[data-ficha-dock]').length, 1);
  assert.equal(d.all('[data-ficha-dock-slot="page"]').length, 1, 'inset in a padded page');
});

test('class contract: in flow at the panel width from md, full screen below; no overlay presentation left', () => {
  const read = (rel: string) => readFileSync(new URL(`../../web/${rel}`, import.meta.url), 'utf8');
  const dock = read('components/ficha/FichaDock.tsx');
  assert.ok(dock.includes('fixed inset-0 z-50 w-full text-foreground md:static md:z-auto md:h-full md:w-[var(--contact-panel-w)] md:rounded-xl md:border md:border-line md:shadow-[var(--shadow-card)]'), 'docked card from md; full screen below');
  assert.ok(dock.includes('md:bg-background md:py-[var(--content-pad)] md:pl-3 md:pr-[var(--content-pad)]'), 'the surface inset: page gutter, 12px to the content');
  assert.equal(/OVERLAY_SCRIM|bg-black\//.test(dock), false, 'the dock never darkens anything');
  const shell = read('components/ficha/FichaShell.tsx');
  assert.equal(/"drawer"|"lane"|OVERLAY_SCRIM/.test(shell), false, 'the shell has no drawer / lane / scrim presentation');
  // Hosts: every product ficha opens docked.
  assert.ok(read('components/pipeline/PipelineFicha.tsx').includes('<FichaDock'), 'Pipeline');
  assert.ok(read('components/ClientInboxWorkspace.tsx').includes('<FichaDock label="Ficha del cliente"'), 'Inbox');
  assert.ok(read('components/contacts/ContactFicha.tsx').includes('presentation="docked"'), 'Contactos');
  for (const f of ['components/pipeline/PipelineFicha.tsx', 'components/ClientInboxWorkspace.tsx', 'components/inbox/InboxFicha.tsx', 'components/contacts/ContactFicha.tsx']) {
    assert.equal(/presentation="(drawer|lane)"/.test(read(f)), false, `${f}: no overlay presentation`);
  }
  // The Pipeline: board + dock in one row; the dock only while a sale is selected.
  const panel = read('components/pipeline/PipelinePanel.tsx');
  assert.ok(/data-pipeline-row>\s*<div className="pipeline-compact min-h-0 min-w-0 flex flex-1 flex-col/.test(panel), 'the board takes the rest of the row');
  assert.ok(/\{selected \? <PipelineFicha /.test(panel), 'the dock exists only while a sale is open');
  const css = read('components/pipeline/pipeline.css');
  assert.ok(/\.pc-board \{[^}]*minmax\(184px,1fr\)[^}]*overflow-x:auto/.test(css), 'the board scrolls horizontally inside its own area');
  assert.ok(/\.pc-card\.pc-selected/.test(css) && panel.includes("selected?.id === card.id ? 'pc-selected' : ''"), 'the open sale stays marked');
});
