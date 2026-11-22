import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { legacyOrigins, legacyRedirectTarget, toOrigin, trustedAuthOrigins } from '../../web/lib/publicOrigins.js';

/**
 * Custom domain (app.montserratai.com.co): the canonical origin is BETTER_AUTH_URL; the old
 * *.up.railway.app keeps answering for the n8n bots (machine APIs), the shared booking links and
 * the review links, while browser pages move to the new domain with a 308.
 */

const ENV = {
  BETTER_AUTH_URL: 'https://app.montserratai.com.co',
  PUBLIC_LEGACY_ORIGINS: 'https://web-service-production-6e19.up.railway.app, https://app.montserratai.com.co/, not a url,,https://web-service-production-6e19.up.railway.app/',
};
const OLD = 'web-service-production-6e19.up.railway.app';
const go = (pathname: string, method = 'GET', host: string | null = OLD, search = '') => legacyRedirectTarget({ host, pathname, search, method }, ENV);

test('legacy origins: parsed, deduplicated, never the canonical one, junk ignored', () => {
  assert.deepEqual(legacyOrigins(ENV), ['https://web-service-production-6e19.up.railway.app']);
  assert.deepEqual(trustedAuthOrigins(ENV), ['https://web-service-production-6e19.up.railway.app']);
  assert.deepEqual(legacyOrigins({ BETTER_AUTH_URL: ENV.BETTER_AUTH_URL }), [], 'unset = none (behaviour unchanged)');
  assert.equal(toOrigin(' https://x.example/path?q=1 '), 'https://x.example');
  assert.equal(toOrigin('ftp://x.example'), null);
});

test('old host: browser pages → 308 to the same path + query on the new domain', () => {
  assert.equal(go('/login', 'GET', OLD, '?redirect=%2Fclients'), 'https://app.montserratai.com.co/login?redirect=%2Fclients');
  assert.equal(go('/'), 'https://app.montserratai.com.co/');
  assert.equal(go('/clients/c1/inbox', 'HEAD'), 'https://app.montserratai.com.co/clients/c1/inbox');
  assert.equal(go('/invite/tok123'), 'https://app.montserratai.com.co/invite/tok123', 'old invitation emails still land');
  assert.equal(go('/login', 'GET', `${OLD.toUpperCase()}, proxy.internal`), 'https://app.montserratai.com.co/login', 'X-Forwarded-Host list, any case');
});

test('old host: the bots, the booking links, review links and any POST are served there, untouched', () => {
  for (const p of [
    '/api/handoff/v1/context',
    '/api/scheduling/v1/appointments',
    '/api/scheduling/v1/appointments/abc/confirm',
    '/api/crm/v1/contacts/upsert',
    '/api/auth/sign-in/email',
    '/api/booking/gallery/slots',
    '/api/health',
    '/book/gallery',
    '/book',
    '/resena/tok',
  ]) {
    assert.equal(go(p), null, p);
  }
  assert.equal(go('/clients/c1/inbox', 'POST'), null, 'a server action from an old tab is not redirected');
  assert.equal(go('/bookings'), 'https://app.montserratai.com.co/bookings', 'prefix match is per segment');
});

test('the new host and unconfigured environments are never redirected', () => {
  assert.equal(go('/login', 'GET', 'app.montserratai.com.co'), null);
  assert.equal(go('/login', 'GET', null), null);
  assert.equal(legacyRedirectTarget({ host: OLD, pathname: '/login', search: '', method: 'GET' }, { BETTER_AUTH_URL: ENV.BETTER_AUTH_URL }), null);
  assert.equal(legacyRedirectTarget({ host: OLD, pathname: '/login', search: '', method: 'GET' }, { PUBLIC_LEGACY_ORIGINS: ENV.PUBLIC_LEGACY_ORIGINS }), null);
});

test('wiring: the middleware redirects FIRST; Better Auth trusts the legacy origins', () => {
  const mw = readFileSync(new URL('../../web/middleware.ts', import.meta.url), 'utf8');
  const body = mw.slice(mw.indexOf('export function middleware'));
  assert.ok(body.indexOf('legacyRedirectTarget(') < body.indexOf('getSessionCookie('), 'before the /login bounce');
  assert.match(body, /NextResponse\.redirect\(moved, 308\)/);
  const auth = readFileSync(new URL('../../web/lib/auth.ts', import.meta.url), 'utf8');
  assert.match(auth, /trustedOrigins: trustedAuthOrigins\(\)/);
});
