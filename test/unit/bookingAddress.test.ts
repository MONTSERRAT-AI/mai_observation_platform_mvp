import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ADDRESS_MAX, ADDRESS_MIN, checkBookingAddress, normalizeAddress, RESERVED_ADDRESSES } from '../../src/scheduling/bookingAddress.js';
import { movedBookingHref } from '../../web/lib/bookingLink.js';
import { BUSINESS_GRANTABLE_KEYS, OWNER_ONLY_KEYS, permissionDef } from '../../web/lib/permissions/catalog.js';

/** «Dirección de tu página» — the pure rules, the redirect target, and the owner-only key. */

const err = (v: unknown) => {
  const r = checkBookingAddress(v);
  assert.equal(r.ok, false, JSON.stringify(v));
  return r.ok ? '' : r.error;
};

test('valid addresses: lowercase letters, digits and hyphens, 3–40, normalized', () => {
  for (const v of ['gal', 'gallery', 'gallery-77', 'barberia-la-77', '123', 'a'.repeat(ADDRESS_MAX), 'a-b']) {
    assert.deepEqual(checkBookingAddress(v), { ok: true, value: v }, v);
  }
  assert.deepEqual(checkBookingAddress('  Gallery-Chapinero '), { ok: true, value: 'gallery-chapinero' });
  assert.equal(normalizeAddress(42), '');
  assert.equal(ADDRESS_MIN, 3);
});

test('invalid addresses, each with its Spanish reason', () => {
  assert.match(err(''), /Escribe la dirección/);
  assert.match(err(null), /Escribe la dirección/);
  assert.match(err('ab'), /entre 3 y 40/);
  assert.match(err('a'.repeat(41)), /entre 3 y 40/);
  for (const v of ['mi pagina', 'mi_pagina', 'peluquería', 'año', 'a.b', 'a/b', 'ñandú']) assert.match(err(v), /solo letras minúsculas/, v);
  for (const v of ['-gallery', 'gallery-', '---']) assert.match(err(v), /No empieces ni termines/, v);
});

test('reserved words are refused (the ones asked for, and similar)', () => {
  for (const v of ['test', 'admin', 'api', 'book', 'login', 'app', 'signup', 'mai', 'www', 'reservas', 'staging', 'demo', 'TEST', ' Admin ']) {
    assert.match(err(v), /está reservada/, v);
  }
  assert.ok(RESERVED_ADDRESSES.size >= 30);
  for (const w of RESERVED_ADDRESSES) assert.match(w, /^[a-z0-9-]+$/, 'every reserved word is itself address-shaped');
  assert.deepEqual(checkBookingAddress('testing-studio'), { ok: true, value: 'testing-studio' }, 'only the exact word is reserved');
});

test('the redirect target keeps the query (campaign tags, repeated keys)', () => {
  assert.equal(movedBookingHref('gallery'), '/book/gallery');
  assert.equal(movedBookingHref('gallery', { utm_source: 'ig', x: ['1', '2'], skip: undefined }), '/book/gallery?utm_source=ig&x=1&x=2');
});

test('booking_page.address is owner-tier: Dueño + agency, never a business-grantable key', () => {
  assert.ok(OWNER_ONLY_KEYS.includes('booking_page.address'));
  assert.ok(!BUSINESS_GRANTABLE_KEYS.includes('booking_page.address'));
  assert.equal(permissionDef('booking_page.address').module, 'scheduling');
});

test('wiring: one place changes the address; the page redirects permanently', () => {
  const actions = readFileSync(new URL('../../web/lib/schedulingAdminActions.ts', import.meta.url), 'utf8');
  assert.match(actions, /requireSchedulingAdmin\(clientId, "booking_page\.address"\)/);
  assert.match(actions, /La dirección se cambia en Página de reservas → Dirección de tu página\./, 'Sedes cannot change it');
  const page = readFileSync(new URL('../../web/app/book/[siteSlug]/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /if \(site\.slug !== siteSlug\) permanentRedirect\(movedBookingHref\(site\.slug, await searchParams\)\)/);
  const card = readFileSync(new URL('../../web/components/scheduling/BookingLinkCard.tsx', import.meta.url), 'utf8');
  assert.ok(!/deja de funcionar/.test(card), 'no screen says an old link stops working any more');
});
