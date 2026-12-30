import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve as resolvePath } from 'node:path';
import { findChrome, measureInChrome } from './support/layout.js';

/**
 * saas-ES 3c, IN A REAL LAYOUT ENGINE: the Dueño's signup card with the two ways to connect, and the
 * «qué cambia en tu celular» screen of the app path. On a 390 px phone nothing scrolls sideways and
 * every block stays inside the card (the two lists stack); on desktop the two lists sit side by side
 * and the help panel stays to the right. Also a coexistence connection with its earlier-chats line and
 * the one-line «hola desde otro celular». Light and dark. WA_COEX_SHOTS=<dir> writes screenshots.
 */
const web = fileURLToPath(new URL('../../web/', import.meta.url));
const req = createRequire(pathToFileURL(resolvePath(web, 'package.json')));
const React = req('react') as typeof import('react');
const { renderToStaticMarkup } = req('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = React;
const h = React.createElement;
const { OwnerConnectionView } = await import('../../web/components/whatsapp/OwnerConnectionView.js');

const chrome = findChrome();
const skip = chrome ? false : process.env.CI ? false : 'no Chrome/Chromium found (set CHROME_BIN) — required in CI';
const SHOTS = process.env.WA_COEX_SHOTS;
const LAUNCH = { appId: '1308753707747423', configId: '1465903522188679', graphVersion: 'v25.0', extras: { version: 'v4', setup: {}, sessionInfoVersion: '3' } } as const;
const base = { clientId: '22222222-2222-4222-8222-222222222222', support: '573001234567', inboxHref: null, timeZone: 'America/Bogota' };

const MEASURE = `
  const root = document.getElementById('frame');
  const card = document.querySelector('[data-testid="wa-owner-card"]');
  const c = card.getBoundingClientRect();
  const inside = (el) => { const a = el.getBoundingClientRect(); return a.left >= c.left - 0.5 && a.right <= c.right + 0.5; };
  const parts = [...card.querySelectorAll('li, a, button, h2, p')];
  const box = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };
  return {
    sideways: root.scrollWidth - root.clientWidth,
    outside: parts.filter((el) => !inside(el)).map((el) => el.textContent.slice(0, 40)),
    choices: [...document.querySelectorAll('[data-testid="wa-signup-choices"] button')].map((b) => b.getAttribute('data-testid')),
    stays: box('[data-testid="wa-coex-stays"]'), changes: box('[data-testid="wa-coex-changes"]'),
    help: box('[data-testid="wa-owner-help"]'), card: { right: c.right },
  };
`;
type Box = { left: number; top: number; right: number; bottom: number } | null;
type Result = { sideways: number; outside: string[]; choices: string[]; stays: Box; changes: Box; help: Box; card: { right: number } };

const frame = (width: number, child: unknown, pad = 'px-4 py-4') => renderToStaticMarkup(h('div', { id: 'frame', className: `overflow-auto ${pad}`, style: { width } }, child as never));
const shot = (name: string) => (SHOTS ? join(SHOTS, `${name}.png`) : undefined);

for (const theme of ['light', 'dark'] as const) {
  test(`the choice on a 390 px phone (${theme}): the app already in use first, nothing sideways`, { skip }, async () => {
    const r = await measureInChrome<Result>(chrome!, { body: frame(390, h(OwnerConnectionView, { ...base, signup: LAUNCH, connections: [] })), measure: MEASURE, width: 500, height: 1300, theme, screenshot: shot(`coex-opciones-celular-${theme}`) });
    assert.ok(r.sideways <= 0, `scrolls sideways by ${r.sideways}px`);
    assert.deepEqual(r.outside, []);
    assert.deepEqual(r.choices, ['wa-signup-choice-coexistence', 'wa-signup-choice-new_number']);
  });

  test(`«qué cambia en tu celular» on a 390 px phone (${theme}): the two lists stack inside the card`, { skip }, async () => {
    const r = await measureInChrome<Result>(chrome!, { body: frame(390, h(OwnerConnectionView, { ...base, signup: LAUNCH, connections: [], initialChoice: 'coexistence' })), measure: MEASURE, width: 500, height: 2400, theme, screenshot: shot(`coex-que-cambia-celular-${theme}`) });
    assert.ok(r.sideways <= 0, `scrolls sideways by ${r.sideways}px`);
    assert.deepEqual(r.outside, []);
    assert.ok(r.stays && r.changes && r.changes.top >= r.stays.bottom, '«Cambia» below «Sigue igual»');
  });

  test(`«qué cambia en tu celular» on desktop (${theme}): the two lists side by side, help to the right`, { skip }, async () => {
    const r = await measureInChrome<Result>(chrome!, { body: frame(1200, h(OwnerConnectionView, { ...base, signup: LAUNCH, connections: [], initialChoice: 'coexistence' }), 'p-8'), measure: MEASURE, width: 1280, height: 1500, theme, screenshot: shot(`coex-que-cambia-escritorio-${theme}`) });
    assert.ok(r.sideways <= 0);
    assert.deepEqual(r.outside, []);
    assert.ok(r.stays && r.changes && r.changes.left >= r.stays.right && Math.abs(r.changes.top - r.stays.top) < 1, 'side by side');
    assert.ok(r.help && r.help.left >= r.card.right, 'help panel to the right of the card');
  });

  test(`a coexistence connection on a 390 px phone (${theme}): the test line and the earlier chats fit`, { skip }, async () => {
    const connection = {
      id: '66666666-6666-4666-8666-666666666666', phase: 'setting_up' as const, displayPhone: '+57 313 240 1236', verifiedName: 'Barbería Piloto',
      quality: { level: 'unrated' as const, label: 'Sin calificar', explanation: 'Meta todavía no califica tu número.' },
      healthCheckedAt: null, attention: null, nextStep: 'test_send' as const, sendNotice: null, coexistence: { history: 'importing' as const },
    };
    const r = await measureInChrome<Result>(chrome!, { body: frame(390, h(OwnerConnectionView, { ...base, signup: null, connections: [connection] })), measure: MEASURE, width: 500, height: 1600, theme, screenshot: shot(`coex-conexion-celular-${theme}`) });
    assert.ok(r.sideways <= 0);
    assert.deepEqual(r.outside, []);
  });
}
