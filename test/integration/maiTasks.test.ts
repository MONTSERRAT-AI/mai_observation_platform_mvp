import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { query } from '../../src/db/client.js';
import { loadMaiTasks, snoozeMaiTask, type MaiTaskScope } from '../../src/db/repositories/maiTasks.js';
import { cleanupTenant, closeDb, seedContact, seedMember, seedScenario, seedSiteForClient, seedWorkflow } from './fixtures.js';

after(closeDb);

// Injected clock: Bogotá is still on the previous day; Tokyo is already on this day.
const NOW = new Date('2020-01-15T04:30:00Z');

async function conversation(tenantId: string, clientId: string, name: string) {
  const workflow = `mai-${randomUUID()}`;
  await seedWorkflow(tenantId, clientId, workflow);
  const contactId = await seedContact(tenantId, clientId, { name });
  const r = await query<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref, contact_id, mode)
    VALUES ($1,$2,$3,$4,'pending') RETURNING id`, [tenantId, workflow, `wa:${randomUUID()}`, contactId]);
  return r.rows[0].id;
}

async function message(tenantId: string, conversationId: string, status: string, ageSeconds = 0, sender = 'human_agent') {
  const r = await query<{ id: string }>(`INSERT INTO handoff_messages
    (tenant_id, conversation_id, sender, text, status, occurred_at, created_at)
    VALUES ($1,$2,$3,'Test only',$4,$5,$5) RETURNING id`,
  [tenantId, conversationId, sender, status, new Date(NOW.getTime() - ageSeconds * 1_000)]);
  return r.rows[0].id;
}

async function appointment(input: { tenantId: string; clientId: string; siteId: string; staffId: string; serviceId: string; at: string; status?: string }) {
  const r = await query<{ id: string }>(`INSERT INTO appointments
    (tenant_id, client_id, site_id, staff_id, service_id, start_at, service_end_at,
     blocked_from, blocked_until, service_name_snapshot, duration_min_snapshot, status, origin, created_by_type, guest_name)
    VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$6::timestamptz + interval '1 minute',
      $6::timestamptz,$6::timestamptz + interval '1 minute','Test service',1,$7,'internal','system','Test guest') RETURNING id`,
  [input.tenantId, input.clientId, input.siteId, input.staffId, input.serviceId, input.at, input.status ?? 'scheduled']);
  return r.rows[0].id;
}

test('MAI sums actual tasks, uses each site day, and snoozes never resolve or reduce the counter', async () => {
  const s = await seedScenario({ enableScheduling: true });
  const userId = await seedMember(s.tenantId);
  const secondUser = await seedMember(s.tenantId);
  try {
    const pending = await conversation(s.tenantId, s.clientId, 'Needs a person');
    const foreign = await conversation(s.tenantId, s.otherClientId, 'Other business');
    const failed = await message(s.tenantId, pending, 'failed');
    const uncertain = await message(s.tenantId, pending, 'sending', 21);
    await message(s.tenantId, pending, 'sending', 10);
    await message(s.tenantId, pending, 'sent', 30);
    await message(s.tenantId, pending, 'failed', 0, 'bot');
    await message(s.tenantId, foreign, 'failed');
    const base = { tenantId: s.tenantId, clientId: s.clientId, siteId: s.siteId, staffId: s.staffA, serviceId: s.serviceHaircut };
    const today = await appointment({ ...base, at: '2020-01-15T04:40:00Z' });
    await appointment({ ...base, at: '2020-01-15T05:10:00Z' }); // Tomorrow in Bogotá.
    await appointment({ ...base, at: '2020-01-15T04:10:00Z' }); // Already started.
    await appointment({ ...base, at: '2020-01-15T04:44:00Z', status: 'confirmed' });
    const tokyo = await seedSiteForClient(s.tenantId, s.clientId);
    await query(`UPDATE sites SET timezone='Asia/Tokyo' WHERE id=$1`, [tokyo.siteId]);
    const tokyoToday = await appointment({ ...base, ...tokyo, at: '2020-01-15T05:10:00Z' });
    const scope: MaiTaskScope = { tenantId: s.tenantId, clientId: s.clientId, userId, agenda: { siteId: null, staffId: null } };

    const first = await loadMaiTasks(scope, NOW);
    assert.equal(first.pendingConversations, 1);
    assert.equal(first.total, 5);
    assert.deepEqual(new Set(first.sendProblems.map((t) => t.id)), new Set([failed, uncertain]));
    assert.equal(first.sendProblems.find((t) => t.id === uncertain)?.sendState, 'unknown');
    assert.match(first.sendProblems.find((t) => t.id === uncertain)!.detail, /Puede haber llegado/);
    assert.deepEqual(new Set(first.appointments.map((t) => t.id)), new Set([today, tokyoToday]));
    assert.match(first.appointments.find((t) => t.id === today)!.href, /date=2020-01-14/);
    assert.match(first.appointments.find((t) => t.id === tokyoToday)!.href, /date=2020-01-15/);

    assert.equal(await snoozeMaiTask(scope, 'conversation', pending, NOW), true);
    assert.equal(await snoozeMaiTask(scope, 'appointment', today, NOW), true);
    const snoozed = await loadMaiTasks(scope, NOW);
    assert.equal(snoozed.total, first.total);
    assert.equal(snoozed.pendingConversations, first.pendingConversations);
    assert.equal(snoozed.conversations[0].snoozedUntil, new Date(NOW.getTime() + 3_600_000).toISOString());
    assert.ok(snoozed.appointments.find((t) => t.id === today)?.snoozedUntil);
    assert.equal((await loadMaiTasks({ ...scope, userId: secondUser }, NOW)).conversations[0].snoozedUntil, null);
    assert.equal(await snoozeMaiTask(scope, 'conversation', foreign, NOW), false);
    assert.equal(await snoozeMaiTask(scope, 'send_problem' as 'conversation', failed, NOW), false);
    const states = await query<{ status: string }>('SELECT status FROM handoff_messages WHERE id = ANY($1::uuid[]) ORDER BY status', [[failed, uncertain]]);
    assert.deepEqual(states.rows.map((r) => r.status), ['failed', 'sending']);
    assert.equal((await loadMaiTasks({ ...scope, agenda: false }, NOW)).total, 3);
    assert.equal((await loadMaiTasks({ ...scope, agenda: { siteId: s.siteId, staffId: s.staffA } }, NOW)).appointments.length, 1);
    assert.equal((await loadMaiTasks({ ...scope, agenda: { siteId: s.siteId, staffId: s.staffB } }, NOW)).appointments.length, 0);
    assert.equal(await snoozeMaiTask({ ...scope, agenda: false }, 'appointment', today, NOW), false);
    assert.equal(await snoozeMaiTask({ ...scope, agenda: { siteId: s.siteId, staffId: s.staffB } }, 'appointment', today, NOW), false);

    // Only actual domain changes remove a task, including a snoozed task.
    await query(`UPDATE conversations SET mode='human' WHERE id=$1`, [pending]);
    await query(`UPDATE appointments SET status='confirmed' WHERE id=$1`, [today]);
    await query(`UPDATE handoff_messages SET status='sent' WHERE id=$1`, [uncertain]);
    const resolved = await loadMaiTasks(scope, NOW);
    assert.equal(resolved.total, 2);
    assert.equal(resolved.pendingConversations, 0);
    assert.deepEqual(resolved.sendProblems.map((t) => t.id), [failed]);
    assert.equal(await snoozeMaiTask(scope, 'conversation', pending, NOW), false);
  } finally {
    await cleanupTenant(s.tenantId);
    await query('DELETE FROM "user" WHERE id = ANY($1::text[])', [[userId, secondUser]]);
  }
});

test('MAI never crosses tenant or reassigned canonical workflow boundaries; snoozes expire', async () => {
  const a = await seedScenario();
  const b = await seedScenario();
  const userId = await seedMember(a.tenantId);
  try {
    const own = await conversation(a.tenantId, a.clientId, 'Own');
    await conversation(b.tenantId, b.clientId, 'Other tenant');
    const scope: MaiTaskScope = { tenantId: a.tenantId, clientId: a.clientId, userId, agenda: false };
    assert.equal(await snoozeMaiTask(scope, 'conversation', own, NOW), true);
    assert.equal((await loadMaiTasks(scope, new Date(NOW.getTime() + 3_600_001))).conversations[0].snoozedUntil, null);
    const foreign = await loadMaiTasks({ ...scope, clientId: b.clientId }, NOW);
    assert.equal(foreign.total, 0);
    await query(`UPDATE workflows SET client_id=$1 WHERE tenant_id=$2 AND n8n_workflow_id=(SELECT n8n_workflow_id FROM conversations WHERE id=$3)`, [a.otherClientId, a.tenantId, own]);
    assert.equal((await loadMaiTasks(scope, NOW)).total, 0);
    assert.equal(await snoozeMaiTask(scope, 'conversation', own, NOW), false);
  } finally {
    await cleanupTenant(a.tenantId); await cleanupTenant(b.tenantId);
    await query('DELETE FROM "user" WHERE id=$1', [userId]);
  }
});

test('MAI includes disconnected native channel history through explicit ownership, never through a forged contact', async () => {
  const s = await seedScenario();
  const userId = await seedMember(s.tenantId);
  try {
    const accountId = (await query<{ id: string }>(`INSERT INTO inbox_channel_accounts
      (tenant_id, client_id, kind, label, state) VALUES ($1,$2,'whatsapp','Test native','disconnected') RETURNING id`, [s.tenantId, s.clientId])).rows[0].id;
    const native = (await query<{ id: string }>(`INSERT INTO conversations
      (tenant_id,n8n_workflow_id,conversation_ref,mode) VALUES ($1,$2,$3,'pending') RETURNING id`,
    [s.tenantId, `inbox-channel:${accountId}`, randomUUID()])).rows[0].id;
    await query(`INSERT INTO inbox_channel_conversations (tenant_id,client_id,account_id,conversation_id,recipient_address)
      VALUES ($1,$2,$3,$4,'test-only-recipient')`, [s.tenantId, s.clientId, accountId, native]);
    const failed = await message(s.tenantId, native, 'failed');
    const foreign = await conversation(s.tenantId, s.otherClientId, 'Other business');
    const ownContact = await seedContact(s.tenantId, s.clientId, { name: 'Mislinked contact' });
    await query('UPDATE conversations SET contact_id=$1 WHERE id=$2', [ownContact, foreign]);
    await message(s.tenantId, foreign, 'failed');
    const scope: MaiTaskScope = { tenantId: s.tenantId, clientId: s.clientId, userId, agenda: false };
    const first = await loadMaiTasks(scope, NOW);
    assert.equal(first.pendingConversations, 1);
    assert.equal(first.total, 2);
    assert.deepEqual(first.sendProblems.map((t) => t.id), [failed]);
    assert.equal(await snoozeMaiTask(scope, 'conversation', native, NOW), true);
    assert.equal((await loadMaiTasks(scope, NOW)).total, 2);
    const other = await loadMaiTasks({ ...scope, clientId: s.otherClientId }, NOW);
    assert.equal(other.total, 2, 'the other business keeps its own pending conversation and failed send');
    assert.deepEqual(other.conversations.map((t) => t.id), [foreign]);
    assert.ok(!other.sendProblems.some((t) => t.id === failed));
    assert.equal(await snoozeMaiTask({ ...scope, clientId: s.otherClientId }, 'conversation', native, NOW), false);
    await query(`UPDATE handoff_messages SET failure_code='META_DELIVERY_UNKNOWN' WHERE id=$1`, [failed]);
    const unknown = (await loadMaiTasks(scope, NOW)).sendProblems[0];
    assert.equal(unknown.sendState, 'unknown', 'a settled transport timeout is still uncertain');
    assert.match(unknown.detail, /Puede haber llegado/);
  } finally {
    await cleanupTenant(s.tenantId);
    await query('DELETE FROM "user" WHERE id=$1', [userId]);
  }
});
