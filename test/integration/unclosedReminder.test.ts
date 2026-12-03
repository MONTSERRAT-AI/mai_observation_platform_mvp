import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedContact, seedMember, seedScenario } from './fixtures.js';
import { listUnclosedAppointments, appointmentTotals } from '../../src/db/repositories/metrics.js';
import { readPipelinePage } from '../../src/db/repositories/pipeline.js';

/**
 * data-2 PR C — D3 «Sin cerrar» end to end on a real DB:
 *  · the Agenda reminder's list is exactly the appointments every «Sin cerrar» count uses;
 *  · only logins that can close an appointment (agenda.book) get it, inside their reach;
 *  · reading it never closes anything;
 *  · the Pipeline keeps those sales in Reservó and takes their price OUT of «valor reservado».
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
const asUser = (id: string) => { CURRENT = { id, email: `${id.slice(0, 8)}@test.local` }; };

const { listUnclosedAppointmentsAction } = await import('../../web/lib/unclosedActions.js');
after(closeDb);

type S = Awaited<ReturnType<typeof seedScenario>>;

/** One appointment `startH` hours from now (negative = past), lasting `durMin`. */
async function appt(s: S, o: { status: string; startH: number; durMin?: number; staffId?: string; price?: string; opportunityId?: string; contactId?: string }): Promise<string> {
  const dur = o.durMin ?? 60;
  const r = await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, opportunity_id,
        start_at, service_end_at, blocked_from, blocked_until,
        service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot,
        status, origin, created_by_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,
        now() + make_interval(mins => $8::int), now() + make_interval(mins => $8::int + $9::int),
        now() + make_interval(mins => $8::int), now() + make_interval(mins => $8::int + $9::int),
        'Haircut', $9, $10, 0, 0, $11, 'n8n', 'n8n')
     RETURNING id`,
    [s.tenantId, s.clientId, s.siteId, o.staffId ?? s.staffA, s.serviceHaircut, o.contactId ?? null, o.opportunityId ?? null, Math.round(o.startH * 60), dur, o.price ?? '50000', o.status],
  );
  return r.rows[0].id;
}

async function staffLogin(s: S, staffId: string): Promise<string> {
  const userId = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)`, [userId, `S ${userId.slice(0, 6)}`, `${userId.slice(0, 8)}@test.local`]);
  await query(
    `INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id)
       VALUES ($1, $2, 'member', $3, 'staff', $4, $5)`,
    [s.tenantId, userId, s.clientId, s.siteId, staffId],
  );
  return userId;
}

test('the reminder list = the «Sin cerrar» rule; reach + agenda.book gate; nothing is closed', async () => {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  try {
    const pastScheduled = await appt(s, { status: 'scheduled', startH: -26 });
    const pastConfirmed = await appt(s, { status: 'confirmed', startH: -3, staffId: s.staffB });
    await appt(s, { status: 'completed', startH: -5 });
    await appt(s, { status: 'no_show', startH: -7 });
    await appt(s, { status: 'cancelled', startH: -9 });
    await appt(s, { status: 'confirmed', startH: -0.5 }); // in progress: not ended yet → not «sin cerrar»
    await appt(s, { status: 'scheduled', startH: 20 }); // upcoming

    const now = new Date();
    const rows = await listUnclosedAppointments(s.tenantId, s.clientId, now);
    assert.deepEqual(rows.map((r) => r.appointment_id), [pastConfirmed, pastScheduled], 'exactly the past live ones, newest first');

    // The same rule as every count (appointmentStateSql 'unclosed').
    const totals = await appointmentTotals(s.tenantId, s.clientId, { fromIso: new Date(Date.now() - 7 * 86_400_000).toISOString(), toIso: new Date(Date.now() + 7 * 86_400_000).toISOString() }, now, { basis: 'start' });
    assert.equal(totals.unclosed, rows.length, 'the reminder and the «Sin cerrar» metric count the same appointments');

    const agency = await seedMember(s.tenantId, { role: 'owner' });
    const owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
    const staffA = await staffLogin(s, s.staffA);
    for (const [who, uid] of [['agency', agency], ['owner', owner]] as const) {
      asUser(uid);
      const r = await listUnclosedAppointmentsAction(s.clientId);
      assert.ok(r.ok, who);
      assert.equal(r.ok && r.items.length, 2, `${who} sees both`);
    }
    asUser(staffA);
    const own = await listUnclosedAppointmentsAction(s.clientId);
    assert.ok(own.ok, 'a professional can close its own appointments');
    assert.deepEqual(own.ok && own.items.map((i) => i.appointmentId), [pastScheduled], 'only its own column');

    asUser(owner);
    assert.equal((await listUnclosedAppointmentsAction(s.otherClientId)).ok, false, 'another client: refused');
    CURRENT = null;
    await assert.rejects(() => listUnclosedAppointmentsAction(s.clientId), /redirect/, 'no session: sent to sign in');

    const still = await query<{ n: number }>(`SELECT count(*)::int AS n FROM appointments WHERE id = ANY($1) AND status IN ('scheduled','confirmed')`, [[pastScheduled, pastConfirmed]]);
    assert.equal(still.rows[0].n, 2, 'reading the reminder never closes an appointment');
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

test('Pipeline: a Reservó sale with a «sin cerrar» appointment stays in Reservó, its price counted apart', async () => {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  try {
    const sale = async (name: string) => {
      const contact = await seedContact(s.tenantId, s.clientId, { name });
      const id = (await query<{ id: string }>(
        `INSERT INTO opportunities (tenant_id, client_id, contact_id, stage, status, lead_at, created_at, booked_at)
         VALUES ($1,$2,$3,'booked','open', now() - interval '3 days', now() - interval '3 days', now() - interval '2 days') RETURNING id`,
        [s.tenantId, s.clientId, contact],
      )).rows[0].id;
      return { id, contact };
    };
    const upcoming = await sale('Próxima Persona');
    const unclosed = await sale('Sin Cerrar Persona');
    await appt(s, { status: 'confirmed', startH: 30, price: '80000', opportunityId: upcoming.id, contactId: upcoming.contact });
    await appt(s, { status: 'scheduled', startH: -30, price: '45000', opportunityId: unclosed.id, contactId: unclosed.contact });

    const page = await readPipelinePage(s.tenantId, s.clientId, {}, true);
    assert.equal(page.summary.current.booked, 2, 'both stay in Reservó');
    assert.equal(page.summary.unclosedBooked, 1);
    assert.equal(Number(page.summary.money!.booked), 80000, '«valor reservado» = the upcoming appointment only');
    assert.equal(Number(page.summary.money!.unclosed), 45000, 'the «sin cerrar» price, apart');
    const row = page.rows.find((r) => r.id === unclosed.id)!;
    assert.equal(row.appt_unclosed, true);
    assert.equal(page.rows.find((r) => r.id === upcoming.id)!.appt_unclosed, false);

    const noMoney = await readPipelinePage(s.tenantId, s.clientId, {}, false);
    assert.equal(noMoney.summary.money, null, 'no money without the revenue gate');
    assert.equal(noMoney.summary.unclosedBooked, 1, 'the count is not money: always there');
  } finally {
    await cleanupTenant(s.tenantId);
  }
});
