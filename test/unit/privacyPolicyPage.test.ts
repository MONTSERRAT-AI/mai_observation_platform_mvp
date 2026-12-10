import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { NextRequest } from '../../web/node_modules/next/server.js';
import { middleware } from '../../web/middleware.js';
import { isChromelessPath } from '../../web/lib/shellChrome.js';

/**
 * /privacidad is the privacy policy URL Meta checks before (and while) the «MontserratAI Demos»
 * app is Live. Meta's crawler has no session: a bounce to /login makes the URL «invalid».
 */
const run = (path: string) => middleware(new NextRequest(`http://mai.test${path}`));

test('the privacy policy opens without a session cookie and without the app chrome', () => {
  const res = run('/privacidad');
  assert.notEqual(res.status, 307, 'no bounce to /login');
  assert.equal(res.headers.get('location'), null);
  assert.ok(isChromelessPath('/privacidad'));
  // A neighbour that only starts the same way stays private.
  assert.equal(run('/privacidad-interna').status, 307);
});

test('the policy names the data-deletion path and the Colombian law, and has a real contact', () => {
  const src = readFileSync(new URL('../../web/app/privacidad/page.tsx', import.meta.url), 'utf8');
  for (const s of ['Eliminación de datos', 'Ley 1581 de 2012', 'WhatsApp Business', 'Meta Platforms']) assert.ok(src.includes(s), s);
  assert.ok(!src.includes('PENDIENTE@'), 'the contact e-mail must be filled in before shipping');
});
