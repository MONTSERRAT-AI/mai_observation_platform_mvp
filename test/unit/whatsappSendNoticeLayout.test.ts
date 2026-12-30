import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve as resolvePath } from 'node:path';
import { ownerSendNotice } from '../../src/connections/types.js';
import { findChrome, measureInChrome } from './support/layout.js';

/**
 * saas-ES follow-up, IN A REAL LAYOUT ENGINE: the Dueño's card with the «falta un método de pago»
 * notice (the real words from ownerSendNotice) above the test send. On a 390 px phone nothing scrolls
 * sideways, every step and both buttons stay inside the card; on desktop the card and the help panel
 * sit side by side. Light and dark. WA_NOTICE_SHOTS=<dir> writes screenshots for review.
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
const SHOTS = process.env.WA_NOTICE_SHOTS;

const connection = {
  id: '66666666-6666-4666-8666-666666666666', phase: 'setting_up' as const, displayPhone: '+1 555-640-1727', verifiedName: 'Sandbox ES',
  quality: { level: 'good' as const, label: 'Buena', explanation: 'Tus clientes reciben bien los mensajes: casi nadie los bloquea ni los reporta.' },
  healthCheckedAt: null, attention: null, nextStep: 'test_send' as const, sendNotice: ownerSendNotice('payment_method'),
};
const view = () => h(OwnerConnectionView, {
  clientId: '22222222-2222-4222-8222-222222222222', signup: null, connections: [connection], support: '573001234567', inboxHref: null, timeZone: 'America/Bogota',
});

const MEASURE = `
  const root = document.getElementById('frame');
  const notice = document.querySelector('[data-testid="wa-owner-send-notice"]');
  const card = document.querySelector('[data-testid="wa-owner-card"]');
  const inside = (el, box) => { const a = el.getBoundingClientRect(), b = box.getBoundingClientRect(); return a.left >= b.left - 0.5 && a.right <= b.right + 0.5; };
  const parts = [...notice.querySelectorAll('li, a, button, h2, p')];
  return {
    sideways: root.scrollWidth - root.clientWidth,
    outside: parts.filter((el) => !inside(el, card)).map((el) => el.textContent.slice(0, 40)),
    steps: notice.querySelectorAll('li').length,
    noticeTop: notice.getBoundingClientRect().top,
    testTop: document.querySelector('[data-testid="wa-owner-test"]').getBoundingClientRect().top,
    help: (() => { const p = document.querySelector('[data-testid="wa-owner-help"]').getBoundingClientRect(); return { left: p.left, top: p.top }; })(),
    cardRight: card.getBoundingClientRect().right,
  };
`;

type Result = { sideways: number; outside: string[]; steps: number; noticeTop: number; testTop: number; help: { left: number; top: number }; cardRight: number };

for (const theme of ['light', 'dark'] as const) {
  test(`phone at 390 px (${theme}): the notice leads, three steps, nothing sideways or outside the card`, { skip }, async () => {
    const body = renderToStaticMarkup(h('div', { id: 'frame', className: 'overflow-auto px-4 py-4', style: { width: 390 } }, view()));
    const r = await measureInChrome<Result>(chrome!, { body, measure: MEASURE, width: 500, height: 1900, theme, screenshot: SHOTS ? join(SHOTS, `aviso-pago-celular-${theme}.png`) : undefined });
    assert.ok(r.sideways <= 0, `scrolls sideways by ${r.sideways}px`);
    assert.deepEqual(r.outside, []);
    assert.equal(r.steps, 3);
    assert.ok(r.noticeTop < r.testTop, 'the notice comes before the test send');
  });

  test(`desktop at 1280 px (${theme}): the card and the help panel side by side`, { skip }, async () => {
    const body = renderToStaticMarkup(h('div', { id: 'frame', className: 'overflow-auto p-8', style: { width: 1200 } }, view()));
    const r = await measureInChrome<Result>(chrome!, { body, measure: MEASURE, width: 1280, height: 1300, theme, screenshot: SHOTS ? join(SHOTS, `aviso-pago-escritorio-${theme}.png`) : undefined });
    assert.ok(r.sideways <= 0);
    assert.deepEqual(r.outside, []);
    assert.ok(r.help.left >= r.cardRight, 'help panel to the right of the card');
  });
}

// The signup card: the payment note sits right above «Conectar WhatsApp», inside the card, on a phone.
const LAUNCH = { appId: '1308753707747423', configId: '1465903522188679', graphVersion: 'v25.0', extras: { version: 'v4', setup: {}, sessionInfoVersion: '3' } } as const;
const SIGNUP_MEASURE = `
  const root = document.getElementById('frame');
  const card = document.querySelector('[data-testid="wa-owner-card"]');
  const note = document.querySelector('[data-testid="wa-signup-payment-note"]');
  const button = document.querySelector('[data-testid="wa-signup-button"]');
  const c = card.getBoundingClientRect(), n = note.getBoundingClientRect(), b = button.getBoundingClientRect();
  return { sideways: root.scrollWidth - root.clientWidth, inside: n.left >= c.left && n.right <= c.right, above: n.bottom <= b.top, gap: b.top - n.bottom };
`;
for (const theme of ['light', 'dark'] as const) for (const choice of ['new_number', 'coexistence'] as const) {
  test(`signup card (${choice}) on a 390 px phone (${theme}): the payment note right above the button`, { skip }, async () => {
    const body = renderToStaticMarkup(h('div', { id: 'frame', className: 'overflow-auto px-4 py-4', style: { width: 390 } },
      h(OwnerConnectionView, { clientId: '22222222-2222-4222-8222-222222222222', signup: LAUNCH, connections: [], support: '573001234567', inboxHref: null, timeZone: 'America/Bogota', initialChoice: choice })));
    const r = await measureInChrome<{ sideways: number; inside: boolean; above: boolean; gap: number }>(chrome!, { body, measure: SIGNUP_MEASURE, width: 500, height: 2200, theme, screenshot: SHOTS ? join(SHOTS, `alta-aviso-pago-${choice}-celular-${theme}.png`) : undefined });
    assert.ok(r.sideways <= 0);
    assert.ok(r.inside);
    assert.ok(r.above && r.gap < 60, `note ${r.gap}px above the button`);
  });
}
