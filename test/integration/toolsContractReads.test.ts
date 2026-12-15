import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { createException } from '../../src/db/repositories/scheduling/exceptions.js';
import { cleanupTenant, closeDb, seedSiteForClient } from './fixtures.js';
import { at, authCases, call, day, raw, setupTools, sortedIds, ToolSnapshots, type CallOpts, type RouteName, type ToolCtx } from './toolsContractHarness.js';

/**
 * saas-3.1 — CONTRACT tests for the READ tools: ver_servicios (GET /services), ver_barberos
 * (GET /staff), ver_estado_artista (GET /staff/status), ver_disponibilidad and
 * ver_disponibilidad_barbero (GET /availability). Committed passing on the code BEFORE the move to
 * src/tools; they must pass unchanged after it. Every call pins status + exact ordered body +
 * "no database effect" (snapshot toolsContractReads.snapshot.json). Request shapes follow what the
 * bot's n8n nodes send (docs/saas/saas-0-mapa-de-impacto.md §4).
 */

const snaps = new ToolSnapshots(new URL('./toolsContractReads.snapshot.json', import.meta.url).pathname);
after(async () => { snaps.save(); await closeDb(); });

async function withCtx(fn: (c: ToolCtx) => Promise<void>): Promise<void> {
  const c = await setupTools();
  try { await fn(c); } finally { await cleanupTenant(c.s.tenantId); }
}

/** A Gallery-like catalog on the scenario's site (synthetic names). */
async function seedCatalog(c: ToolCtx): Promise<{ angel: string; caja: string; dario: string; kids: string; corteClasico: string; corteFade: string }> {
  const t = c.s.tenantId;
  await query(`UPDATE staff SET public_title = 'Barbero senior', public_bio = 'Fades y diseño' WHERE id = $1`, [c.s.staffA]);
  await query(`UPDATE staff SET public_title = NULL, public_bio = NULL WHERE id = $1`, [c.s.staffB]);
  // ids in name order, all after the scenario's (see sortedIds)
  const ids = sortedIds(6).map((x) => `ffff${x.slice(4)}`).sort();
  const scenarioMax = [c.s.staffA, c.s.staffB, c.s.serviceHaircut, c.s.serviceBeard, c.s.serviceColor].sort().at(-1)!;
  assert.ok(ids[0] > scenarioMax, 'catalog ids must sort after the scenario ids'); // ~1 in 65 536: fail loudly, not flake
  const mkStaff = async (id: string, name: string, extra: string): Promise<string> =>
    (await query<{ id: string }>(`INSERT INTO staff (id, tenant_id, site_id, name, working_hours ${extra ? ', ' + extra.split('=')[0] : ''}) VALUES ($4, $1, $2, $3, '{}'::jsonb ${extra ? ', ' + extra.split('=')[1] : ''}) RETURNING id`, [t, c.s.siteId, name, id])).rows[0].id;
  const angel = await mkStaff(ids[0], 'Ángel', '');
  const caja = await mkStaff(ids[1], 'Caja', 'takes_bookings=false');
  const dario = await mkStaff(ids[2], 'Dario', 'active=false');
  Object.assign(c.labels, { [angel]: 'staffAngel', [caja]: 'staffCaja', [dario]: 'staffDario' });
  const mkService = async (sid: string, name: string, dur: number, price: number): Promise<string> => {
    const id = (await query<{ id: string }>(`INSERT INTO services (id, tenant_id, client_id, name, duration_min, price) VALUES ($6, $1, $2, $3, $4, $5) RETURNING id`, [t, c.s.clientId, name, dur, price, sid])).rows[0].id;
    await query(`INSERT INTO site_services (tenant_id, site_id, service_id) VALUES ($1, $2, $3)`, [t, c.s.siteId, id]);
    return id;
  };
  const kids = await mkService(ids[3], 'Kids cut', 30, 20000); // nobody bookable performs it
  const corteClasico = await mkService(ids[4], 'Corte clásico', 45, 35000);
  const corteFade = await mkService(ids[5], 'Corte fade', 45, 40000);
  Object.assign(c.labels, { [kids]: 'svcKids', [corteClasico]: 'svcCorteClasico', [corteFade]: 'svcCorteFade' });
  const perform = async (staffId: string, serviceId: string): Promise<void> => {
    await query(`INSERT INTO staff_services (tenant_id, staff_id, service_id) VALUES ($1, $2, $3)`, [t, staffId, serviceId]);
  };
  await perform(angel, c.s.serviceHaircut);
  await perform(caja, c.s.serviceHaircut); // the front desk "performs" it but takes no bookings
  await perform(caja, kids);
  await perform(dario, kids); // inactive
  await perform(c.s.staffA, corteClasico);
  await perform(c.s.staffB, corteFade);
  await query(`UPDATE services SET featured = true WHERE id = $1`, [c.s.serviceHaircut]);
  await query(`UPDATE services SET price = 35000, description = 'Corte con tijera y máquina' WHERE id = $1`, [c.s.serviceHaircut]);
  // a site override with cents → price_label with a comma decimal
  await query(`UPDATE site_services SET price_override = 17500.50, duration_override_min = 40 WHERE site_id = $1 AND service_id = $2`, [c.s.siteId, c.s.serviceBeard]);
  return { angel, caja, dario, kids, corteClasico, corteFade };
}

async function inactiveSite(c: ToolCtx): Promise<void> {
  await query(`UPDATE sites SET active = false WHERE id = $1`, [c.s.siteId]);
}
async function foreignSite(c: ToolCtx): Promise<string> {
  const o = await seedSiteForClient(c.s.tenantId, c.s.otherClientId);
  Object.assign(c.labels, { [o.siteId]: 'otherSite', [o.staffId]: 'otherStaff', [o.serviceId]: 'otherService' });
  return o.siteId;
}

/** Book through the real create route (setup only — its effects are not asserted here). */
async function book(c: ToolCtx, key: string, body: Record<string, unknown>): Promise<string> {
  const r = await raw(c, 'appointments', { body: { site_id: c.s.siteId, ...body }, headers: { 'idempotency-key': key } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  c.labels[r.json.appointment.id] = `appt:${key}`;
  return r.json.appointment.id;
}

async function expectRead(c: ToolCtx, name: string, route: RouteName, o: CallOpts, status: number): Promise<any> {
  const r = await call(c, route, o);
  snaps.record(c, name, r);
  assert.equal(r.status, status, `${name}: ${r.text}`);
  assert.deepStrictEqual(r.effects, {}, `${name}: a read writes nothing`);
  return r.json;
}

const err = (json: any): string => json?.error?.code;

// ── the auth/scope matrix (identical chokepoint, declared per route) ──────────────────────────

const MATRIX: Array<{ route: RouteName; base: (c: ToolCtx) => CallOpts }> = [
  { route: 'services', base: (c) => ({ query: { site_id: c.s.siteId } }) },
  { route: 'staff', base: (c) => ({ query: { site_id: c.s.siteId, bookable: 'true' } }) },
  { route: 'staffStatus', base: (c) => ({ query: { site_id: c.s.siteId, staff: 'Ana', date: day(c, 0), days: '1' } }) },
  { route: 'availability', base: (c) => ({ query: { site_id: c.s.siteId, service: 'Haircut', from: `${day(c, 0)}T00:00:00-05:00`, to: `${day(c, 0)}T23:59:59-05:00`, compact: 'true', explain: 'true' } }) },
];
for (const { route, base } of MATRIX) {
  for (const ac of authCases('scheduling.read', 'scheduling')) {
    test(`${route} · auth · ${ac.name}`, () => withCtx(async (c) => {
      const extra = await ac.prepare(c);
      const r = await call(c, route, { ...base(c), ...extra });
      snaps.record(c, `${route} · auth · ${ac.name}`, r);
      assert.ok(r.status >= 400);
      assert.deepStrictEqual(r.effects, {});
    }));
  }
}

// ── ver_servicios: GET /services ───────────────────────────────────────────────────────────────

test('services · site_id missing / malformed → 400; foreign → 404; inactive → 409', () => withCtx(async (c) => {
  assert.equal(err(await expectRead(c, 'services · no site_id', 'services', { query: {} }, 400)), 'invalid_request');
  assert.equal(err(await expectRead(c, 'services · malformed site_id', 'services', { query: { site_id: 'not-a-uuid' } }, 400)), 'invalid_request');
  const other = await foreignSite(c);
  assert.equal(err(await expectRead(c, 'services · another client site', 'services', { query: { site_id: other } }, 404)), 'site_not_found');
  await inactiveSite(c);
  assert.equal(err(await expectRead(c, 'services · inactive site', 'services', { query: { site_id: c.s.siteId } }, 409)), 'site_inactive');
}));

test('services · the n8n call: featured first, price_label, overrides, only what a bookable professional performs', () => withCtx(async (c) => {
  await seedCatalog(c);
  const j = await expectRead(c, 'services · n8n call', 'services', { query: { site_id: c.s.siteId } }, 200);
  assert.equal(j.services[0].name, 'Haircut');
  assert.equal(j.services[0].price_label, '$35.000');
  assert.ok(!j.services.some((s: any) => s.name === 'Kids cut'));
  assert.equal(j.services.find((s: any) => s.name === 'Beard trim').price_label, '$17.500,50');
}));

test('services · featured=true: only featured; with none featured → the full list', () => withCtx(async (c) => {
  await seedCatalog(c);
  const j = await expectRead(c, 'services · featured=true', 'services', { query: { site_id: c.s.siteId, featured: 'true' } }, 200);
  assert.deepStrictEqual(j.services.map((s: any) => s.name), ['Haircut']);
  await query(`UPDATE services SET featured = false WHERE tenant_id = $1`, [c.s.tenantId]);
  const all = await expectRead(c, 'services · featured=true with none featured', 'services', { query: { site_id: c.s.siteId, featured: 'true' } }, 200);
  assert.ok(all.services.length > 1);
  await expectRead(c, 'services · featured=false', 'services', { query: { site_id: c.s.siteId, featured: 'false' } }, 200);
}));

// ── ver_barberos: GET /staff ───────────────────────────────────────────────────────────────────

test('staff · validation: site_id missing, bookable not "true", foreign, inactive', () => withCtx(async (c) => {
  assert.equal(err(await expectRead(c, 'staff · no site_id', 'staff', { query: { bookable: 'true' } }, 400)), 'invalid_request');
  assert.equal(err(await expectRead(c, 'staff · bookable=yes', 'staff', { query: { site_id: c.s.siteId, bookable: 'yes' } }, 400)), 'invalid_request');
  assert.equal(err(await expectRead(c, 'staff · bookable=false', 'staff', { query: { site_id: c.s.siteId, bookable: 'false' } }, 400)), 'invalid_request');
  const other = await foreignSite(c);
  assert.equal(err(await expectRead(c, 'staff · another client site', 'staff', { query: { site_id: other, bookable: 'true' } }, 404)), 'site_not_found');
  await inactiveSite(c);
  assert.equal(err(await expectRead(c, 'staff · inactive site', 'staff', { query: { site_id: c.s.siteId, bookable: 'true' } }, 409)), 'site_inactive');
}));

test('staff · the n8n call (bookable=true): public fields only, accent-insensitive order, no front desk, no inactive', () => withCtx(async (c) => {
  await seedCatalog(c);
  const j = await expectRead(c, 'staff · n8n call bookable=true', 'staff', { query: { site_id: c.s.siteId, bookable: 'true' } }, 200);
  assert.deepStrictEqual(j.staff.map((s: any) => s.name), ['Ana', 'Ángel', 'Beto']);
  assert.deepStrictEqual(Object.keys(j.staff[0]), ['id', 'name', 'site_id', 'public_title', 'public_bio']);
  await expectRead(c, 'staff · without bookable (front desk included)', 'staff', { query: { site_id: c.s.siteId } }, 200);
}));

test('staff · by service: name, id, unknown name, ambiguous name, malformed id, id not at the site', () => withCtx(async (c) => {
  await seedCatalog(c);
  const color = await expectRead(c, 'staff · service=Color', 'staff', { query: { site_id: c.s.siteId, bookable: 'true', service: 'Color' } }, 200);
  assert.deepStrictEqual(color.staff.map((s: any) => s.name), ['Ana']);
  await expectRead(c, 'staff · service_id=Haircut', 'staff', { query: { site_id: c.s.siteId, service_id: c.s.serviceHaircut } }, 200);
  await expectRead(c, 'staff · service=haircut (case)', 'staff', { query: { site_id: c.s.siteId, bookable: 'true', service: 'haircut' } }, 200);
  assert.equal(err(await expectRead(c, 'staff · unknown service name', 'staff', { query: { site_id: c.s.siteId, bookable: 'true', service: 'Masaje' } }, 400)), 'service_not_found');
  await expectRead(c, 'staff · service=Corte (two match)', 'staff', { query: { site_id: c.s.siteId, bookable: 'true', service: 'Corte' } }, 400);
  assert.equal(err(await expectRead(c, 'staff · malformed service_id', 'staff', { query: { site_id: c.s.siteId, service_id: 'nope' } }, 400)), 'invalid_request');
  const other = await foreignSite(c);
  void other;
  const otherSvc = Object.entries(c.labels).find(([, v]) => v === 'otherService')![0];
  assert.equal(err(await expectRead(c, 'staff · service_id of another client', 'staff', { query: { site_id: c.s.siteId, service_id: otherSvc } }, 404)), 'service_not_found');
  assert.equal(err(await expectRead(c, 'staff · service_id and service disagree', 'staff', { query: { site_id: c.s.siteId, service_id: c.s.serviceHaircut, service: 'Color' } }, 400)), 'param_conflict');
}));

// ── ver_estado_artista: GET /staff/status ──────────────────────────────────────────────────────

test('staffStatus · validation: staff missing/unknown/malformed, inactive, date format, unreal date, days range', () => withCtx(async (c) => {
  const { dario } = await seedCatalog(c);
  void dario;
  const q = (over: Record<string, string>) => ({ query: { site_id: c.s.siteId, staff: 'Ana', date: day(c, 0), days: '1', ...over } });
  assert.equal(err(await expectRead(c, 'staffStatus · no staff', 'staffStatus', { query: { site_id: c.s.siteId, date: day(c, 0) } }, 400)), 'invalid_request');
  assert.equal(err(await expectRead(c, 'staffStatus · unknown staff name', 'staffStatus', q({ staff: 'Falla' }), 400)), 'staff_not_found');
  await expectRead(c, 'staffStatus · inactive staff name', 'staffStatus', q({ staff: 'Dario' }), 400);
  assert.equal(err(await expectRead(c, 'staffStatus · malformed staff_id', 'staffStatus', { query: { site_id: c.s.siteId, staff_id: 'x', date: day(c, 0) } }, 400)), 'invalid_request');
  assert.equal(err(await expectRead(c, 'staffStatus · date not YYYY-MM-DD', 'staffStatus', q({ date: '16/12' }), 400)), 'invalid_request');
  assert.equal(err(await expectRead(c, 'staffStatus · date not a real day', 'staffStatus', q({ date: '1999-02-30' }), 400)), 'invalid_request');
  for (const d of ['0', '15', 'abc', '1.5']) {
    assert.equal(err(await expectRead(c, `staffStatus · days=${d}`, 'staffStatus', q({ days: d }), 400)), 'invalid_request');
  }
  const other = await foreignSite(c);
  assert.equal(err(await expectRead(c, 'staffStatus · another client site', 'staffStatus', q({ site_id: other }), 404)), 'site_not_found');
  assert.equal(err(await expectRead(c, 'staffStatus · malformed site_id', 'staffStatus', q({ site_id: 'x' }), 400)), 'invalid_request');
}));

test('staffStatus · the n8n call (days=1) and a week: working, vacation, partial block, site closure, Sunday, off shift', () => withCtx(async (c) => {
  await seedCatalog(c);
  const t = c.s.tenantId;
  // Beto does not work Fridays (D0+2): working_hours without "fri"
  const site = (await query<{ opening_hours: Record<string, unknown> }>(`SELECT opening_hours FROM sites WHERE id = $1`, [c.s.siteId])).rows[0];
  const noFri = { ...site.opening_hours }; delete (noFri as Record<string, unknown>).fri;
  await query(`UPDATE staff SET working_hours = $2 WHERE id = $1`, [c.s.staffB, JSON.stringify(noFri)]);
  await createException({ tenantId: t, siteId: c.s.siteId, staffId: c.s.staffA, startsAt: at(c, 1, '00:00'), endsAt: at(c, 2, '00:00'), reason: 'Cita médica (privado)', publicReason: 'vacation' });
  await createException({ tenantId: t, siteId: c.s.siteId, staffId: c.s.staffA, startsAt: at(c, 2, '10:00'), endsAt: at(c, 2, '12:00'), reason: 'trámite' });
  await createException({ tenantId: t, siteId: c.s.siteId, staffId: null, startsAt: at(c, 3, '00:00'), endsAt: at(c, 4, '00:00'), reason: 'inventario', publicReason: 'site_closed' });
  const j = await expectRead(c, 'staffStatus · n8n call Ana D0', 'staffStatus', { query: { site_id: c.s.siteId, staff: 'Ana', date: day(c, 0), days: '1' } }, 200);
  assert.equal(j.days[0].status, 'working');
  const wk = await expectRead(c, 'staffStatus · Ana days=7', 'staffStatus', { query: { site_id: c.s.siteId, staff: 'Ana', date: day(c, 0), days: '7' } }, 200);
  assert.ok(!JSON.stringify(wk).includes('médica'), 'the internal block text never leaves');
  await expectRead(c, 'staffStatus · Beto days=7 (off Fridays)', 'staffStatus', { query: { site_id: c.s.siteId, staff: 'beto', date: day(c, 0), days: '7' } }, 200);
  await expectRead(c, 'staffStatus · by staff_id', 'staffStatus', { query: { site_id: c.s.siteId, staff_id: c.s.staffB, date: day(c, 1) } }, 200);
}));

test('staffStatus · no date → today (same body as date=today)', () => withCtx(async (c) => {
  const a = await call(c, 'staffStatus', { query: { site_id: c.s.siteId, staff: 'Ana', days: '1' } });
  const b = await call(c, 'staffStatus', { query: { site_id: c.s.siteId, staff: 'Ana', date: c.today, days: '1' } });
  assert.equal(a.status, 200);
  assert.equal(a.text, b.text);
  assert.deepStrictEqual(a.effects, {});
  assert.equal(a.json.days[0].date, c.today);
}));

// ── ver_disponibilidad / ver_disponibilidad_barbero: GET /availability ─────────────────────────

const n8nAvail = (c: ToolCtx, over: Record<string, string> = {}, from = 0, to = from): CallOpts => ({
  query: { site_id: c.s.siteId, service: 'Haircut', from: `${day(c, from)}T00:00:00-05:00`, to: `${day(c, to)}T23:59:59-05:00`, compact: 'true', explain: 'true', ...over },
});

test('availability · validation of the window and the presentation params', () => withCtx(async (c) => {
  const cases: Array<[string, CallOpts, number]> = [
    ['invalid tz', n8nAvail(c, { tz: 'Mars/Base' }), 400],
    ['invalid locale', n8nAvail(c, { locale: 'xx-INVALID-zz' }), 400],
    ['explain=yes', n8nAvail(c, { explain: 'yes' }), 400],
    ['at=25:00', n8nAvail(c, { at: '25:00' }), 400],
    ['at=9:5', n8nAvail(c, { at: '9:5' }), 400],
    ['from not ISO', n8nAvail(c, { from: day(c, 0) + 'X' }), 400],
    ['to before from', n8nAvail(c, { from: `${day(c, 1)}T00:00:00-05:00`, to: `${day(c, 0)}T00:00:00-05:00` }), 400],
    ['window over 45 days', n8nAvail(c, {}, 0, 46), 400],
    ['malformed site_id', n8nAvail(c, { site_id: 'x' }), 400],
    ['no service', { query: { site_id: c.s.siteId, from: `${day(c, 0)}T00:00:00-05:00`, to: `${day(c, 0)}T23:59:59-05:00` } }, 400],
    ['unknown service name', n8nAvail(c, { service: 'Masaje' }), 400],
    ['malformed service_id', { query: { site_id: c.s.siteId, service_id: 'x', from: `${day(c, 0)}T00:00:00-05:00`, to: `${day(c, 0)}T23:59:59-05:00` } }, 400],
    ['service_id and service disagree', n8nAvail(c, { service_id: c.s.serviceBeard }), 400],
    ['unknown staff name', n8nAvail(c, { staff: 'Falla' }), 400],
    ['malformed staff_id', n8nAvail(c, { staff_id: 'x' }), 400],
  ];
  for (const [name, o, st] of cases) await expectRead(c, `availability · ${name}`, 'availability', o, st);
  const noSite = n8nAvail(c); delete (noSite.query as Record<string, string>).site_id;
  await expectRead(c, 'availability · no site_id', 'availability', noSite, 400);
  const noFrom = n8nAvail(c); delete (noFrom.query as Record<string, string>).from;
  await expectRead(c, 'availability · no from', 'availability', noFrom, 400);
  const other = await foreignSite(c);
  await expectRead(c, 'availability · another client site', 'availability', n8nAvail(c, { site_id: other }), 404);
  const otherSvc = Object.entries(c.labels).find(([, v]) => v === 'otherService')![0];
  await expectRead(c, 'availability · service_id of another client', 'availability', { query: { site_id: c.s.siteId, service_id: otherSvc, from: `${day(c, 0)}T00:00:00-05:00`, to: `${day(c, 0)}T23:59:59-05:00` } }, 404);
  await inactiveSite(c);
  await expectRead(c, 'availability · inactive site', 'availability', n8nAvail(c), 409);
}));

test('availability · staff who does not perform the service → 409 (plain, with explain, not bookable)', () => withCtx(async (c) => {
  await seedCatalog(c);
  await expectRead(c, 'availability · mismatch without explain', 'availability', n8nAvail(c, { service: 'Color', staff: 'Beto', explain: 'false' }), 409);
  const j = await expectRead(c, 'availability · mismatch with explain', 'availability', n8nAvail(c, { service: 'Color', staff: 'Beto' }), 409);
  assert.equal(j.explanation.staff[0].summary, 'staff_does_not_perform_service');
  const nb = await expectRead(c, 'availability · front desk (not bookable) with explain', 'availability', n8nAvail(c, { staff: 'Caja' }), 409);
  assert.equal(nb.explanation.staff[0].summary, 'not_bookable');
}));

test('availability · the n8n calls (any staff / one staff), with a booking breaking the windows', () => withCtx(async (c) => {
  await seedCatalog(c);
  await book(c, 'seed-ana-10', { service: 'Haircut', staff: 'Ana', day: day(c, 0), time: '10:00', customer_name: 'Cliente Uno', channel: 'whatsapp', channel_user_id: '573009990001', conversation_ref: '573009990001' });
  await book(c, 'seed-beto-15', { service: 'Beard trim', staff: 'Beto', day: day(c, 0), time: '15:00', customer_name: 'Cliente Dos', channel: 'whatsapp', channel_user_id: '573009990002', conversation_ref: '573009990002' });
  const any = await expectRead(c, 'availability · n8n ver_disponibilidad D0', 'availability', n8nAvail(c), 200);
  assert.ok(any.start_windows.length > 0 && any.explanation);
  await expectRead(c, 'availability · n8n ver_disponibilidad_barbero Ana D0', 'availability', n8nAvail(c, { staff: 'Ana' }), 200);
  await expectRead(c, 'availability · n8n barbero by lower-case name', 'availability', n8nAvail(c, { staff: 'beto', service: 'beard trim' }), 200);
  await expectRead(c, 'availability · n8n ver_disponibilidad D0..D0+4 (to Sunday)', 'availability', n8nAvail(c, {}, 0, 4), 200);
}));

test('availability · explain when the professional is away: next_available + alternatives; Sunday', () => withCtx(async (c) => {
  await seedCatalog(c);
  await createException({ tenantId: c.s.tenantId, siteId: c.s.siteId, staffId: c.s.staffA, startsAt: at(c, 1, '00:00'), endsAt: at(c, 2, '00:00'), reason: 'privado', publicReason: 'vacation' });
  const j = await expectRead(c, 'availability · Ana on vacation D0+1', 'availability', n8nAvail(c, { staff: 'Ana' }, 1), 200);
  assert.equal(j.explanation.staff[0].status, 'unavailable');
  assert.ok(j.explanation.staff[0].next_available);
  await expectRead(c, 'availability · Sunday D0+4 any staff', 'availability', n8nAvail(c, {}, 4), 200);
  await expectRead(c, 'availability · Sunday D0+4 Ana', 'availability', n8nAvail(c, { staff: 'Ana' }, 4), 200);
}));

test('availability · full shape, exact time on/off grid, tz + locale, explain=false', () => withCtx(async (c) => {
  await seedCatalog(c);
  await book(c, 'seed-ana-10', { service: 'Haircut', staff: 'Ana', day: day(c, 0), time: '10:00', customer_name: 'Cliente Uno', channel: 'whatsapp', channel_user_id: '573009990001', conversation_ref: '573009990001' });
  const base = { site_id: c.s.siteId, service: 'Beard trim', from: `${day(c, 0)}T13:00:00-05:00`, to: `${day(c, 0)}T16:00:00-05:00` };
  await expectRead(c, 'availability · full shape (no compact)', 'availability', { query: base }, 200);
  const taken = await expectRead(c, 'availability · at=10:00 (Ana taken, Beto free)', 'availability', n8nAvail(c, { at: '10:00' }), 200);
  assert.equal(taken.exact_time.can_start, true);
  const ana = await expectRead(c, 'availability · at=10:00 Ana', 'availability', n8nAvail(c, { at: '10:00', staff: 'Ana' }), 200);
  assert.equal(ana.exact_time.can_start, false);
  const off = await expectRead(c, 'availability · at=10:15 off grid', 'availability', n8nAvail(c, { at: '10:15' }), 200);
  assert.equal(off.exact_time.on_grid, false);
  await expectRead(c, 'availability · tz New York + en-US', 'availability', { query: { ...base, tz: 'America/New_York', locale: 'en-US', compact: 'true' } }, 200);
  await expectRead(c, 'availability · explain=false', 'availability', n8nAvail(c, { explain: 'false' }), 200);
  await expectRead(c, 'availability · by service_id + staff_id', 'availability', { query: { ...base, service_id: c.s.serviceBeard, service: '', staff_id: c.s.staffB, compact: 'true' } }, 200);
}));
