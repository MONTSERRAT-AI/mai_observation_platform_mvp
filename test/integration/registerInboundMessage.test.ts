import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { registerInboundMessage, type RegisterInboundMessageInput } from '../../src/messaging/register.js';
import { cleanupTenant, closeDb, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';

/**
 * saas-2.3 — registerInboundMessage against the real database: the typed result for the main
 * cases, and an effect failing for real (a trigger scoped to the test tenant). The HTTP contract of
 * the n8n route is pinned separately in handoffMessagesContract.test.ts; the per-effect isolation in
 * registerInboundMessage.unit.test.ts.
 */
after(closeDb);

async function setup(crm = true): Promise<{ s: Scenario; input: (over?: Partial<RegisterInboundMessageInput>) => RegisterInboundMessageInput }> {
  const s = await seedScenario({ enableCrm: crm });
  await seedWorkflow(s.tenantId, s.clientId, 'wf-main');
  return {
    s,
    input: (over = {}) => ({
      tenantId: s.tenantId, clientId: s.clientId, threadNamespace: 'wf-main', conversationRef: '573001234567', sender: 'user',
      text: 'hola', contentType: 'text', contentDetail: null, externalMessageId: 'wamid.1',
      occurredAt: new Date(Date.UTC(2025, 2, 10, 15)), metadata: null, ...over,
    }),
  };
}

test('first customer message: registered, contact created, origin + sale evaluated; the conversation is the pre-insert read', async () => {
  const { s, input } = await setup();
  try {
    const r = await registerInboundMessage(input({ whatsappUsername: 'ana' }));
    assert.ok(r.ok);
    assert.equal(r.deduped, false);
    assert.equal(r.conversation.contact_id, null, 'read before the contact was linked');
    assert.equal(r.conversation.client_id, s.clientId);
    assert.equal(r.message.sender, 'user'); assert.equal(r.message.status, 'received');
    const linked = (await query<{ contact_id: string }>(`SELECT contact_id FROM conversations WHERE id=$1`, [r.conversation.id])).rows[0].contact_id;
    assert.deepStrictEqual(r.effects, {
      crmSkipped: null, contact: 'done', contactId: linked, attribution: 'none', username: 'done', origin: 'done', pipeline: 'done', failures: [],
    });
  } finally { await cleanupTenant(s.tenantId); }
});

test('duplicate message id: same message, deduped, no effect runs again (saas-2.5)', async () => {
  const { s, input } = await setup();
  try {
    const a = await registerInboundMessage(input({ whatsappUsername: 'ana' }));
    const b = await registerInboundMessage(input({ text: 'otro', whatsappUsername: 'ana_renamed' }));
    assert.ok(a.ok && b.ok);
    assert.equal(b.deduped, true);
    assert.equal(b.message.id, a.message.id);
    assert.equal(b.message.text, 'hola');
    assert.equal(b.effects.crmSkipped, 'duplicate');
    assert.equal((await query<{ u: string }>(`SELECT whatsapp_username u FROM contacts WHERE tenant_id=$1`, [s.tenantId])).rows[0].u, 'ana');
  } finally { await cleanupTenant(s.tenantId); }
});

test('concurrent duplicates: exactly one registration runs the effects, every caller gets the same message', async () => {
  const { s, input } = await setup();
  try {
    const rs = await Promise.all(Array.from({ length: 10 }, () => registerInboundMessage(input({ whatsappUsername: 'ana' }))));
    assert.ok(rs.every((r) => r.ok));
    const ok = rs.filter((r): r is Extract<typeof r, { ok: true }> => r.ok);
    assert.equal(ok.filter((r) => !r.deduped).length, 1, 'one winner');
    assert.equal(new Set(ok.map((r) => r.message.id)).size, 1);
    assert.equal(ok.filter((r) => r.effects.pipeline === 'done').length, 1, 'the CRM block ran once');
    const n = async (sql: string) => (await query<{ n: number }>(sql, [s.tenantId])).rows[0].n;
    assert.equal(await n(`SELECT count(*)::int n FROM handoff_messages WHERE tenant_id=$1`), 1);
    assert.equal(await n(`SELECT count(*)::int n FROM contacts WHERE tenant_id=$1`), 1);
    assert.equal(await n(`SELECT count(*)::int n FROM opportunity_stage_events WHERE tenant_id=$1`), 1);
  } finally { await cleanupTenant(s.tenantId); }
});

test('ad message: attribution done', async () => {
  const { s, input } = await setup();
  try {
    const r = await registerInboundMessage(input({ metadata: { referral_source_type: 'ad', referral_source_id: '120211234567890' } }));
    assert.ok(r.ok); assert.equal(r.effects.attribution, 'done');
    const n = (await query<{ n: number }>(`SELECT count(*)::int n FROM attribution_touches WHERE message_id=$1`, [r.message.id])).rows[0].n;
    assert.equal(n, 1);
  } finally { await cleanupTenant(s.tenantId); }
});

test('bot message and CRM-off client: the CRM block is skipped with its reason', async () => {
  const on = await setup();
  const off = await setup(false);
  try {
    const bot = await registerInboundMessage(on.input({ sender: 'bot' }));
    assert.ok(bot.ok); assert.equal(bot.effects.crmSkipped, 'not_customer_message');
    const crmOff = await registerInboundMessage(off.input());
    assert.ok(crmOff.ok); assert.equal(crmOff.effects.crmSkipped, 'crm_disabled');
    const n = (await query<{ n: number }>(`SELECT count(*)::int n FROM contacts WHERE tenant_id = ANY($1::uuid[])`, [[on.s.tenantId, off.s.tenantId]])).rows[0].n;
    assert.equal(n, 0);
  } finally { await cleanupTenant(on.s.tenantId); await cleanupTenant(off.s.tenantId); }
});

test('a real failure (username write) is reported as failed; origin and sale STILL run (saas-2.5); the message stays', async () => {
  const { s, input } = await setup();
  const name = `saas23_fail_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await query(`CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.tenant_id = '${s.tenantId}' THEN RAISE EXCEPTION 'forced failure (saas-2.3)'; END IF; RETURN NEW; END $$`);
  await query(`CREATE TRIGGER ${name} BEFORE UPDATE OF whatsapp_username ON contacts FOR EACH ROW EXECUTE FUNCTION public.${name}()`);
  try {
    const r = await registerInboundMessage(input({ whatsappUsername: 'ana' }));
    assert.ok(r.ok);
    assert.equal(r.effects.contact, 'done');
    assert.equal(r.effects.username, 'failed');
    assert.equal(r.effects.origin, 'done');
    assert.equal(r.effects.pipeline, 'done');
    assert.equal(r.effects.failures.length, 1);
    assert.equal(r.effects.failures[0].effect, 'username');
    assert.match(r.effects.failures[0].error, /forced failure/);
    const n = (await query<{ n: number }>(`SELECT count(*)::int n FROM handoff_messages WHERE id=$1`, [r.message.id])).rows[0].n;
    assert.equal(n, 1);
  } finally {
    await query(`DROP TRIGGER IF EXISTS ${name} ON contacts`);
    await query(`DROP FUNCTION IF EXISTS public.${name}()`);
    await cleanupTenant(s.tenantId);
  }
});

test('a placeholder ref is refused and writes nothing', async () => {
  const { s, input } = await setup();
  try {
    assert.deepStrictEqual(await registerInboundMessage(input({ conversationRef: 'undefined' })), { ok: false, refusal: 'invalid_conversation_ref' });
    const n = (await query<{ n: number }>(`SELECT count(*)::int n FROM conversations WHERE tenant_id=$1`, [s.tenantId])).rows[0].n;
    assert.equal(n, 0);
  } finally { await cleanupTenant(s.tenantId); }
});
