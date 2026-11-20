import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildSections, locate, type NavContext } from '../../web/lib/sectionNav.js';
import { parseClientSurface } from '../../web/lib/clientSurface.js';
import { PAGE_LABEL } from '../../web/lib/outbound/labels.js';
import { filtersKey, parseScreenParams, screenHref, tabAttention, toFiltersParam } from '../../web/lib/outbound/screenNav.js';
import { AGENCY_PERMISSIONS, SYSTEM_ROLE_PERMISSIONS, systemRoleEffectivePermissions, type SystemRoleKey } from '../../web/lib/permissions/catalog.js';
import type { DestinationView, Summary, TriggerView } from '../../web/lib/outbound/types.js';

/**
 * hooks-2 nav: «Envíos a otras apps» is offered EXACTLY to who its gate (resolveOutboundAccess)
 * admits — the agency and the client's Dueño, never Recepción / Profesional / a custom role, never
 * on the default client, with no module required. Plus the screen's URL contract.
 */

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const DEF = 'dddddddd-0000-4000-8000-000000000003';
const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';

const role = (r: SystemRoleKey, modules: string[] = []): NavContext => ({
  clientId: A, modules, isAgency: false, staffBound: r === 'staff', memberClientId: A, defaultClientId: null,
  permissions: [...systemRoleEffectivePermissions(r, SYSTEM_ROLE_PERMISSIONS[r])],
});
const agency = (over: Partial<NavContext> = {}): NavContext => ({
  clientId: A, modules: [], isAgency: true, permissions: [...AGENCY_PERMISSIONS], staffBound: false, memberClientId: null, defaultClientId: DEF, ...over,
});
const page = (ctx: NavContext) => buildSections(ctx).flatMap((s) => s.pages).find((p) => p.id === 'webhooks');
const ALL = ['inbox', 'crm', 'scheduling', 'catalog', 'campaigns', 'meetings'];

test('nav item absent for Setter and Staff (and present for Dueño and agency)', () => {
  for (const mods of [[], ALL]) {
    assert.equal(page(role('setter', mods)), undefined, `setter (${mods.length} modules)`);
    assert.equal(page(role('staff', mods)), undefined, `staff (${mods.length} modules)`);
    const owner = page(role('owner', mods));
    assert.ok(owner, `owner (${mods.length} modules) — no module is required`);
    assert.equal(owner.href, `/clients/${A}/webhooks`);
    assert.equal(owner.label, PAGE_LABEL);
    assert.ok(page(agency({ modules: mods })), `agency (${mods.length} modules)`);
  }
  // In Herramientas, after Reuniones and Actividad de automatizaciones.
  const sec = buildSections(role('owner', ALL)).find((s) => s.id === 'tools')!;
  assert.equal(sec.pages.at(-1)!.id, 'webhooks');
});

test('the raw system set of the owner lacks the owner-only key — the rail reads the EFFECTIVE set', () => {
  assert.ok(!SYSTEM_ROLE_PERMISSIONS.owner.has('automations.outbound.manage' as never));
  assert.equal(page({ ...role('owner'), permissions: [...SYSTEM_ROLE_PERMISSIONS.owner] }), undefined);
});

test('never on the default client, never on another client, never for a custom role', () => {
  assert.equal(page(agency({ clientId: DEF })), undefined, 'default client');
  assert.equal(page({ ...role('owner'), clientId: 'bbbbbbbb-0000-4000-8000-000000000002' }), undefined, 'another client');
  // A custom role can hold every business-grantable key — never the owner-only one.
  assert.equal(page({ ...role('owner'), permissions: [...SYSTEM_ROLE_PERMISSIONS.owner] }), undefined, 'custom role with the owner tier');
});

test('the inlined label equals PAGE_LABEL; breadcrumb + locate cover every sub-route', () => {
  const src = readFileSync(fileURLToPath(new URL('../../web/lib/sectionNav.ts', import.meta.url)), 'utf8');
  assert.ok(src.includes(`p("automations.outbound.manage") && !isDefault && { id: "webhooks", label: "${PAGE_LABEL}", href: c("/webhooks"), aliases: ["Webhooks"] }`));
  for (const sub of ['', '/nueva', `/editar/${U1}`]) {
    assert.deepEqual(locate(A, `/clients/${A}/webhooks${sub}`), { section: 'tools', page: 'webhooks' });
    assert.deepEqual(parseClientSurface(`/clients/${A}/webhooks${sub}`), { clientId: A, label: PAGE_LABEL });
  }
});

test('screen URL: parse validates, href round-trips, default tab stays clean', () => {
  assert.deepEqual(parseScreenParams({}), { tab: 'triggers', deliveryId: null, deliveryFilters: {} });
  assert.deepEqual(parseScreenParams({ tab: 'destinos' }), { tab: 'destinations', deliveryId: null, deliveryFilters: {} });
  assert.deepEqual(parseScreenParams({ tab: 'nope' }).tab, 'triggers');
  // A delivery link without ?tab= still opens Entregas.
  assert.deepEqual(parseScreenParams({ entrega: U1 }), { tab: 'deliveries', deliveryId: U1, deliveryFilters: {} });
  const s = parseScreenParams({ tab: 'entregas', disparador: U1, destino: U2, estado: 'failed', dia: '2026-11-16', entrega: U2 });
  assert.deepEqual(s.deliveryFilters, { trigger_id: U1, destination_id: U2, status: 'failed', day: '2026-11-16' });
  assert.deepEqual(parseScreenParams(Object.fromEntries(new URL(`http://x${screenHref(A, s)}`).searchParams)), s);
  // The real delivery id shape (`dlv_<32 hex>`, what the API returns) is accepted and round-trips.
  const DLV = 'dlv_ee59e31367534e60a40de00d0df5d7ed';
  assert.equal(parseScreenParams({ tab: 'entregas', entrega: DLV }).deliveryId, DLV);
  assert.equal(parseScreenParams({ entrega: DLV.toUpperCase().replace('DLV_', 'dlv_') }).deliveryId, DLV);
  const sd = parseScreenParams({ tab: 'entregas', entrega: DLV });
  assert.deepEqual(parseScreenParams(Object.fromEntries(new URL(`http://x${screenHref(A, sd)}`).searchParams)), sd);
  assert.equal(parseScreenParams({ entrega: 'dlv_123' }).deliveryId, null);
  // Malformed values are dropped, never errors.
  assert.deepEqual(parseScreenParams({ tab: 'entregas', disparador: 'x', estado: 'bogus', dia: '16/11', entrega: "'; drop" }), { tab: 'deliveries', deliveryId: null, deliveryFilters: {} });
  // Delivery params mean nothing on another tab.
  assert.deepEqual(parseScreenParams({ tab: 'destinos', entrega: U1, disparador: U1 }), { tab: 'destinations', deliveryId: null, deliveryFilters: {} });
  assert.equal(screenHref(A, { tab: 'triggers', deliveryId: U1, deliveryFilters: { trigger_id: U1 } }), `/clients/${A}/webhooks`);
  assert.equal(screenHref(A, { tab: 'destinations', deliveryId: null, deliveryFilters: {} }), `/clients/${A}/webhooks?tab=destinos`);
  assert.equal(filtersKey({ trigger_id: U1 }), filtersKey({ trigger_id: U1 }));
  assert.notEqual(filtersKey({ trigger_id: U1 }), filtersKey({ destination_id: U1 }));
});

test('filters set INSIDE Entregas reach the URL: empties dropped, round-trip, same key as the parsed URL', () => {
  // The tab's shape ("" = any) → the URL param shape.
  const tab = { status: 'failed', trigger_id: '', destination_id: U2, day: '' };
  const param = toFiltersParam(tab);
  assert.deepEqual(param, { status: 'failed', destination_id: U2 });
  const href = screenHref(A, { tab: 'deliveries', deliveryId: null, deliveryFilters: param });
  assert.equal(href, `/clients/${A}/webhooks?tab=entregas&destino=${U2}&estado=failed`);
  // What the server page parses back has the SAME key → OutboundScreen does not remount the tab.
  const back = parseScreenParams(Object.fromEntries(new URL(`http://x${href}`).searchParams));
  assert.equal(filtersKey(back.deliveryFilters), filtersKey(param));
  // Removing a jump's «Disparador» chip clears it from the URL (the stale-filter bug).
  const cleared = toFiltersParam({ status: '', trigger_id: '', destination_id: '', day: '' });
  assert.deepEqual(cleared, {});
  assert.equal(screenHref(A, { tab: 'deliveries', deliveryId: 'dlv_ee59e31367534e60a40de00d0df5d7ed', deliveryFilters: cleared }), `/clients/${A}/webhooks?tab=entregas&entrega=dlv_ee59e31367534e60a40de00d0df5d7ed`);
});

test('tab attention: auto-paused destination → danger on both; recent failures → warn on Disparadores', () => {
  const dest = (id: string, status: DestinationView['status']) => ({ id, status }) as DestinationView;
  const trig = (id: string, destination_id: string, enabled = true) => ({ id, destination_id, enabled }) as TriggerView;
  const row = (id: string, failed_24h: number) => ({ id, failed_24h }) as Summary['triggers'][number];
  assert.deepEqual(tabAttention(null, null, null), { triggers: null, destinations: null });
  assert.deepEqual(tabAttention([trig('t1', 'd1')], [dest('d1', 'active')], { triggers: [row('t1', 0)], destinations: [] }), { triggers: null, destinations: null });
  assert.deepEqual(tabAttention([trig('t1', 'd1')], [dest('d1', 'auto_paused')], null), { triggers: 'danger', destinations: 'danger' });
  assert.deepEqual(tabAttention([trig('t1', 'd1', false)], [dest('d1', 'auto_paused')], null), { triggers: null, destinations: 'danger' }, 'an inactive automation needs nothing');
  assert.deepEqual(tabAttention([trig('t1', 'd1')], [dest('d1', 'paused')], { triggers: [row('t1', 2)], destinations: [] }), { triggers: 'warn', destinations: null });
});
