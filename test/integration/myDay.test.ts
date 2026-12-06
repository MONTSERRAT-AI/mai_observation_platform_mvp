import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';

/**
 * fase-4b — «Mi día» (docs/ux/my-day.md, docs/data/metrics.md §2.6), through the REAL server loader
 * (web/lib/myDayData.ts) as each login, on a hand-built Friday with a fixed clock:
 *   - today's tiles = an independent SQL count (cobrado en servicios without products, voided or test
 *     data; atendidas; próximas; citas = the four states), and the reference = the same weekday last
 *     week;
 *   - the next appointment (the one in progress), «Sin cerrar» first, the rest in time order;
 *   - only his own data: another professional's appointments and money never reach the payload; the
 *     owner and Recepción get no «Mi día» at all; a professional's payload has no phone or email.
 */
let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', {
  namedExports: { getServerSession: async () => (CURRENT ? { user: { id: CURRENT.id, email: CURRENT.email }, session: {} } : null) },
});
const reqFromWeb = createRequire(pathToFileURL(resolvePath(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(reqFromWeb.resolve(spec)).href;
mock.module(urlOf('next/navigation'), { namedExports: { redirect: () => { throw new Error('redirect'); }, notFound: () => { throw new Error('notFound'); } } });
mock.module(urlOf('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });

const { loadMyDayView } = await import('../../web/lib/myDayData.js');
const { planMyDay } = await import('../../web/lib/myDay.js');

const TZ = 'America/Bogota';
const bog = (d: number, h: number, m = 0) => zonedPartsToUtc(2024, 11, d, h, m, TZ);
/** Friday 22 Nov 2024, 15:00 in Bogotá. The reference day is Friday 15 Nov. */
const NOW = bog(22, 15);
const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await query<T>(sql, params)).rows[0];

let s: Scenario;
const who: Record<string, string> = {};
const id: Record<string, string> = {};

after(async () => {
  if (s) await cleanupTenant(s.tenantId);
  await closeDb();
});

async function staffLogin(staffId: string): Promise<string> {
  const u = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,$2,$3,true)`, [u, `U ${u.slice(0, 6)}`, `${u.slice(0, 8)}@test.local`]);
  await query(
    `INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id) VALUES ($1,$2,'member',$3,'staff',$4,$5)`,
    [s.tenantId, u, s.clientId, s.siteId, staffId],
  );
  return u;
}

before(async () => {
  s = await seedScenario({ enableScheduling: true });
  who.owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  who.ana = await staffLogin(s.staffA);
  who.beto = await staffLogin(s.staffB);

  const contact = async (name: string, phone?: string) =>
    (await one<{ id: string }>(`INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name, phone_e164) VALUES ($1,$2,'test',$3,$4,$5) RETURNING id`, [s.tenantId, s.clientId, `wa:${randomUUID().slice(0, 10)}`, name, phone ?? null])).id;
  const laura = await contact('Laura Gómez', '+573001234567');
  const test = await contact('TEST');
  const appt = async (key: string, o: { start: Date; staff: string; status: string; contact?: string | null; min?: number }) => {
    id[key] = (await one<{ id: string }>(
      `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, start_at, service_end_at, blocked_from, blocked_until,
                                 service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type, guest_phone)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7::timestamptz + make_interval(mins => $9::int),$7,$7::timestamptz + make_interval(mins => $9::int),'Haircut',$9,50000,0,0,$8,'internal','agent','+573009999999')
       RETURNING id`,
      [s.tenantId, s.clientId, s.siteId, o.staff, s.serviceHaircut, o.contact === undefined ? laura : o.contact, o.start, o.status, o.min ?? 30],
    )).id;
    return id[key];
  };
  const pay = async (apptId: string, lines: Array<{ kind: 'service' | 'product'; total: number }>, voided = false) => {
    const total = lines.reduce((n, l) => n + l.total, 0);
    const p = (await one<{ id: string }>(
      `INSERT INTO payments (tenant_id, client_id, appointment_id, method_key, total, recorded_by, status, voided_at, voided_by, void_reason)
       VALUES ($1,$2,$3,'efectivo',$4,'seed',$5,$6,$7,$8) RETURNING id`,
      [s.tenantId, s.clientId, apptId, total, voided ? 'voided' : 'recorded', voided ? new Date() : null, voided ? 'seed' : null, voided ? 'error' : null],
    )).id;
    for (const l of lines)
      await query(
        `INSERT INTO payment_lines (tenant_id, client_id, payment_id, kind, service_id, description, quantity, unit_list_price, unit_charged, line_total) VALUES ($1,$2,$3,$4,$5,'x',1,$6,$6,$6)`,
        [s.tenantId, s.clientId, p, l.kind, l.kind === 'service' ? s.serviceHaircut : null, l.total],
      );
  };
  const A = s.staffA;
  const B = s.staffB;
  // Ana, today (Friday 22). NOW = 15:00.
  await pay(await appt('a0900', { start: bog(22, 9), staff: A, status: 'completed' }), [{ kind: 'service', total: 50000 }, { kind: 'product', total: 10000 }]);
  await pay(await appt('a1000', { start: bog(22, 10), staff: A, status: 'completed' }), [{ kind: 'service', total: 40000 }], true); // voided
  await appt('a1100', { start: bog(22, 11), staff: A, status: 'scheduled' }); // ended, nobody closed → sin cerrar
  await appt('a1200', { start: bog(22, 12), staff: A, status: 'confirmed' }); // sin cerrar
  await appt('a1300', { start: bog(22, 13), staff: A, status: 'no_show' });
  await appt('a1400', { start: bog(22, 14), staff: A, status: 'cancelled' });
  await appt('a1450', { start: bog(22, 14, 50), staff: A, status: 'confirmed' }); // in progress → the next one
  await appt('a1600', { start: bog(22, 16), staff: A, status: 'scheduled', contact: null }); // a walk-in guest: name only
  await appt('a1700', { start: bog(22, 17), staff: A, status: 'confirmed', contact: test }); // test: in the list, not in the tiles
  // Ana, yesterday and tomorrow: never «today».
  await pay(await appt('aYesterday', { start: bog(21, 10), staff: A, status: 'completed' }), [{ kind: 'service', total: 77000 }]);
  await appt('aTomorrow', { start: bog(23, 10), staff: A, status: 'confirmed' });
  // Ana, last Friday (the reference).
  await pay(await appt('aLastWeek', { start: bog(15, 10), staff: A, status: 'completed' }), [{ kind: 'service', total: 30000 }]);
  await appt('aLastWeekNo', { start: bog(15, 11), staff: A, status: 'no_show' });
  // Beto, today: never in Ana's day.
  await pay(await appt('b0900', { start: bog(22, 9), staff: B, status: 'completed' }), [{ kind: 'service', total: 70000 }]);
  await appt('b1530', { start: bog(22, 15, 30), staff: B, status: 'confirmed' });
});

async function as(user: string) {
  CURRENT = { id: user, email: `${user.slice(0, 8)}@test.local` };
  return loadMyDayView(s.clientId, NOW);
}

/** Independent count: raw SQL from the dictionary's prose, no metrics module. */
async function independent(staffId: string, day: number) {
  return one<{ cobrado: string; atendidas: number; proximas: number; citas: number }>(
    `WITH a AS (
       SELECT a.* FROM appointments a LEFT JOIN contacts c ON c.id = a.contact_id
        WHERE a.client_id = $1 AND a.staff_id = $2 AND a.start_at >= $3 AND a.start_at < $4
          AND (c.name IS NULL OR upper(btrim(c.name)) <> 'TEST'))
     SELECT (SELECT COALESCE(SUM(l.line_total),0) FROM a JOIN payments p ON p.appointment_id = a.id AND p.status = 'recorded' AND p.voided_at IS NULL
               JOIN payment_lines l ON l.payment_id = p.id AND l.kind = 'service')::text AS cobrado,
            (SELECT count(*)::int FROM a WHERE status = 'completed') AS atendidas,
            (SELECT count(*)::int FROM a WHERE status IN ('scheduled','confirmed') AND service_end_at > $5) AS proximas,
            (SELECT count(*)::int FROM a WHERE status <> 'cancelled') AS citas`,
    [s.clientId, staffId, zonedPartsToUtc(2024, 11, day, 0, 0, TZ), zonedPartsToUtc(2024, 11, day + 1, 0, 0, TZ), NOW],
  );
}

test('today’s tiles = an independent count; the reference is the same weekday last week', async () => {
  const v = await as(who.ana);
  assert.ok(v.ok);
  assert.equal(v.state, 'normal');
  assert.equal(v.todayKey, '2024-11-22');
  assert.equal(v.period.compare?.fromDay, '2024-11-15', 'Friday vs the previous Friday, not yesterday');
  const t = v.totals!;
  assert.deepEqual(
    { cobrado: t.cobrado, atendidas: t.atendidas, proximas: t.proximas, citas: t.citas, sinCerrar: t.sinCerrar, noLlegaron: t.noLlegaron },
    { cobrado: 50000, atendidas: 2, proximas: 2, citas: 7, sinCerrar: 2, noLlegaron: 1 },
    'the 10k product, the voided 40k, the cancelled one, the TEST client and yesterday’s 77k never count',
  );
  assert.equal(t.atendidas + t.noLlegaron + t.sinCerrar + t.proximas, t.citas, 'citas = the four states');
  const ind = await independent(s.staffA, 22);
  assert.deepEqual({ cobrado: t.cobrado, atendidas: t.atendidas, proximas: t.proximas, citas: t.citas }, { cobrado: Number(ind.cobrado), atendidas: ind.atendidas, proximas: ind.proximas, citas: ind.citas });
  const lw = v.lastWeek!;
  const indLw = await independent(s.staffA, 15);
  assert.deepEqual({ cobrado: lw.cobrado, atendidas: lw.atendidas, citas: lw.citas }, { cobrado: 30000, atendidas: 1, citas: 2 });
  assert.deepEqual({ cobrado: lw.cobrado, atendidas: lw.atendidas, citas: lw.citas }, { cobrado: Number(indLw.cobrado), atendidas: indLw.atendidas, citas: indLw.citas });
});

test('the next appointment is the one in progress; «Sin cerrar» first; the rest in time order', async () => {
  const v = await as(who.ana);
  assert.ok(v.ok);
  const plan = planMyDay(v.appointments.map((x) => x.appt), NOW.getTime());
  assert.equal(plan.next?.id, id.a1450, 'started at 14:50, ends 15:20: he is with that client now');
  assert.deepEqual(plan.unclosed.map((a) => a.id), [id.a1100, id.a1200]);
  assert.deepEqual(plan.rest.map((a) => a.id), [id.a0900, id.a1000, id.a1300, id.a1400, id.a1600, id.a1700], 'every other appointment of today, the next one excluded');
  // Twenty minutes later the 14:50 one has ended unclosed: it joins «Sin cerrar» and 16:00 is next.
  const later = planMyDay(v.appointments.map((x) => x.appt), bog(22, 15, 25).getTime());
  assert.equal(later.next?.id, id.a1600);
  assert.deepEqual(later.unclosed.map((a) => a.id), [id.a1100, id.a1200, id.a1450]);
  // Every appointment of his opens its ficha in the Agenda, on its day.
  assert.ok(v.appointments.every((x) => x.href === `/clients/${s.clientId}/scheduling/agenda?date=2024-11-22&appt=${x.appt.id}`));
  assert.ok(v.appointments.every((x) => x.appt.can_modify), 'his own appointments: he may close them');
});

test('only his own data: no other professional, no phone or email, no «Mi día» for anyone else', async () => {
  const ana = await as(who.ana);
  assert.ok(ana.ok);
  const ids = new Set(ana.appointments.map((x) => x.appt.id));
  assert.equal(ana.appointments.length, 9, 'his nine appointments of today, nothing from yesterday or tomorrow');
  assert.ok(!ids.has(id.b0900) && !ids.has(id.b1530), 'Beto’s appointments never reach Ana');
  assert.ok(ana.appointments.every((x) => x.appt.staff_id === s.staffA));
  const json = JSON.stringify(ana);
  assert.ok(!json.includes('Beto'), 'no other professional is named');
  assert.ok(!json.includes('+57300'), 'no phone of a contact or a walk-in reaches a professional');
  assert.ok(ana.appointments.every((x) => x.appt.primary_identity === null && x.appt.guest_phone === null && x.appt.guest_email === null));
  assert.equal(ana.appointments.find((x) => x.appt.id === id.a1600)?.person, 'Sin contacto');

  const beto = await as(who.beto);
  assert.ok(beto.ok);
  assert.deepEqual(beto.appointments.map((x) => x.appt.id).sort(), [id.b0900, id.b1530].sort(), 'Beto sees only his own');
  assert.equal(beto.totals?.cobrado, 70000);

  for (const k of ['owner', 'setter'] as const) {
    const r = await as(who[k]);
    assert.equal(r.ok, false, `${k}: «Mi día» is a professional’s screen (404)`);
  }
  CURRENT = null;
  await assert.rejects(loadMyDayView(s.clientId, NOW), /redirect/, 'signed out: to the login, nothing read');
});
