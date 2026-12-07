import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { pool, query } from '../../src/db/client.js';
import { registerInboundMessage } from '../../src/messaging/register.js';
import { runTestMessageCleanup, CleanupRefused, type CleanupTarget } from '../../src/saas/testMessageCleanup.js';
import { cleanupTenant, closeDb, seedScenario, seedWorkflow } from './fixtures.js';

/**
 * saas-2.5 — the one-off cleanup of the 2026-12-07 test message, against a reproduction of what
 * happened: a Gallery conversation with history, then a message that came in on another business
 * number (so it carried a second BSUID) plus the bot's reply, both registered through n8n's path.
 */
const tenants: string[] = [];
after(async () => { for (const t of tenants) await cleanupTenant(t); await closeDb(); });

const PHONE = '573001112244';
async function reproduce() {
  const s = await seedScenario({ enableCrm: true });
  tenants.push(s.tenantId);
  await seedWorkflow(s.tenantId, s.clientId, 'wf-gallery');
  const base = { tenantId: s.tenantId, clientId: s.clientId, threadNamespace: 'wf-gallery', conversationRef: PHONE, contentType: 'text', contentDetail: null, metadata: null, identityLabel: 'whatsapp' };
  const day = 86_400_000;
  const old = new Date(Date.now() - day), oldBot = new Date(Date.now() - day + 30_000);
  const first = await registerInboundMessage({ ...base, sender: 'user', text: 'Historia', externalMessageId: 'wamid.old-' + randomUUID(), occurredAt: old,
    identities: [{ kind: 'phone', value: PHONE }, { kind: 'external', value: 'CO.GALLERYPORTFOLIO1', label: 'whatsapp_bsuid' }] });
  assert.ok(first.ok);
  await registerInboundMessage({ ...base, sender: 'bot', text: 'Respuesta vieja', externalMessageId: 'wamid.oldbot-' + randomUUID(), occurredAt: oldBot });
  const at = new Date(Date.now() - 60_000);
  const user = await registerInboundMessage({ ...base, sender: 'user', text: 'Prueba de texto 2.4', externalMessageId: 'wamid.test-' + randomUUID(), occurredAt: at,
    identities: [{ kind: 'phone', value: PHONE }, { kind: 'external', value: 'CO.MAIPORTFOLIO1', label: 'whatsapp_bsuid' }] });
  const bot = await registerInboundMessage({ ...base, sender: 'bot', text: '¡Hola! ¿En qué te puedo ayudar?', externalMessageId: 'wamid.testbot-' + randomUUID(), occurredAt: new Date(at.getTime() + 15_000) });
  assert.ok(user.ok && bot.ok);
  const conversationId = user.conversation.id;
  const identity = (await query<{ id: string }>(`SELECT ci.id FROM contact_identities ci JOIN conversations c ON c.contact_id = ci.contact_id WHERE c.id = $1 AND ci.value = 'CO.MAIPORTFOLIO1'`, [conversationId])).rows[0];
  const target: CleanupTarget = {
    tenantId: s.tenantId, conversationId, messageIds: [user.message.id, bot.message.id], identityId: identity.id,
    windowFrom: new Date(Date.now() - 10 * 60_000).toISOString(), windowTo: new Date(Date.now() + 10 * 60_000).toISOString(),
  };
  return { s, target, old, oldBot, conversationId };
}

const snapshot = async (tenantId: string) => ({
  messages: (await query(`SELECT id, text, occurred_at FROM handoff_messages WHERE tenant_id = $1 ORDER BY occurred_at`, [tenantId])).rows,
  identities: (await query(`SELECT id, kind, value FROM contact_identities WHERE tenant_id = $1 ORDER BY value`, [tenantId])).rows,
  conversations: (await query(`SELECT id, last_message_at, last_user_message_at, mode, contact_id FROM conversations WHERE tenant_id = $1`, [tenantId])).rows,
  contacts: (await query(`SELECT id, name, whatsapp_username, origin_kind FROM contacts WHERE tenant_id = $1`, [tenantId])).rows,
  opportunities: Number((await query(`SELECT count(*) n FROM opportunities WHERE tenant_id = $1`, [tenantId])).rows[0].n),
});

test('dry-run (the default) finds exactly 2 / 1 / 1 and changes nothing', async () => {
  const { s, target, old } = await reproduce();
  const before = await snapshot(s.tenantId);
  const r = await runTestMessageCleanup(pool, target, { apply: false });
  assert.equal(r.mode, 'dry-run');
  assert.equal(r.refusal, null);
  assert.deepEqual([r.before.messages, r.before.identities, r.before.conversations, r.before.strayInWindow, r.before.references], [2, 1, 1, 0, 0]);
  assert.equal(r.before.otherMessages, 2);
  assert.equal(r.before.restoreTo.lastUserMessageAt, old.toISOString());
  assert.deepEqual(await snapshot(s.tenantId), before);
});

test('apply deletes the 2 messages and the 1 identity, restores the last activity, and leaves everything else as it was', async () => {
  const { s, target, old, oldBot, conversationId } = await reproduce();
  const before = await snapshot(s.tenantId);
  const r = await runTestMessageCleanup(pool, target, { apply: true });
  assert.deepEqual(r.deleted, { messages: 2, identities: 1, conversationsRestored: 1 });
  assert.deepEqual([r.after!.messages, r.after!.identities, r.after!.conversations], [0, 0, 1]);
  const now = await snapshot(s.tenantId);
  assert.deepEqual(now.messages.map((m) => m.text), ['Historia', 'Respuesta vieja']);
  assert.deepEqual(now.identities.map((i) => i.value).sort(), before.identities.map((i) => i.value).filter((v) => v !== 'CO.MAIPORTFOLIO1').sort());
  const conv = now.conversations.find((c) => c.id === conversationId)!;
  assert.equal(conv.last_message_at.toISOString(), oldBot.toISOString());
  assert.equal(conv.last_user_message_at.toISOString(), old.toISOString());
  assert.equal(conv.mode, before.conversations[0].mode);
  assert.deepEqual(now.contacts, before.contacts, 'the contact itself is untouched');
  assert.equal(now.opportunities, before.opportunities, 'the sale is untouched');
});

test('a second run refuses and changes nothing (already clean)', async () => {
  const { s, target } = await reproduce();
  await runTestMessageCleanup(pool, target, { apply: true });
  const clean = await snapshot(s.tenantId);
  await assert.rejects(runTestMessageCleanup(pool, target, { apply: true }), (e) => e instanceof CleanupRefused && /expected 2 messages, found 0/.test(e.message));
  assert.match((await runTestMessageCleanup(pool, target, { apply: false })).refusal ?? '', /found 0/);
  assert.deepEqual(await snapshot(s.tenantId), clean);
});

test('anything unexpected — another message in the window, a missing identity, a row pointing at a message — refuses with nothing changed', async () => {
  const stray = await reproduce();
  await registerInboundMessage({ tenantId: stray.s.tenantId, clientId: stray.s.clientId, threadNamespace: 'wf-gallery', conversationRef: PHONE, sender: 'user', text: 'otro',
    contentType: 'text', contentDetail: null, externalMessageId: 'wamid.stray-' + randomUUID(), occurredAt: new Date(Date.now() - 30_000), metadata: null });
  let before = await snapshot(stray.s.tenantId);
  await assert.rejects(runTestMessageCleanup(pool, stray.target, { apply: true }), /other message\(s\) arrived during the test window/);
  assert.deepEqual(await snapshot(stray.s.tenantId), before);

  const noIdentity = await reproduce();
  before = await snapshot(noIdentity.s.tenantId);
  await assert.rejects(runTestMessageCleanup(pool, { ...noIdentity.target, identityId: randomUUID() }, { apply: true }), /expected 1 identity, found 0/);
  assert.deepEqual(await snapshot(noIdentity.s.tenantId), before);

  const referenced = await reproduce();
  await query(`UPDATE opportunities SET qualification_message_id = $1 WHERE tenant_id = $2`, [referenced.target.messageIds[0], referenced.s.tenantId]);
  before = await snapshot(referenced.s.tenantId);
  await assert.rejects(runTestMessageCleanup(pool, referenced.target, { apply: true }), /row\(s\) point at the test messages/);
  assert.deepEqual(await snapshot(referenced.s.tenantId), before);

  const otherTenant = await reproduce();
  await assert.rejects(runTestMessageCleanup(pool, { ...otherTenant.target, tenantId: randomUUID() }, { apply: true }), /expected 2 messages, found 0/);
});
