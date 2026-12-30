import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { insertConnectionLog } from '../../src/db/repositories/whatsappConnections.js';
import { ingestMetaEvent } from '../../src/inboxChannels/ingress.js';
import { getNativeEntryCounters } from '../../src/inboxChannels/entryLog.js';
import { confirmConnectionTest } from '../../src/connections/whatsapp.js';
import { whoAnswers } from '../../src/assistant/switch.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';

/**
 * saas-ES — found with «MAI Piloto» in staging (2026-12-16): Meta's own official account
 * («WhatsApp Business», +1 646 589 4168) wrote «Continue setting up your account» right after the
 * signup; MAI registered it as a customer (contact, conversation, «Lead») and, as the first live
 * message, it moved the connection to «Conectada» with the test send still pending.
 *
 * Proven here: a message from Meta's official account registers nothing and never proves the entry
 * (it is kept once as a «meta_notice» in the history); «Conectada» needs BOTH a confirmed test send
 * and a real person's message after the last check, in either order; an older message never counts.
 */
const tenants: string[] = [];
after(async () => {
  for (const t of tenants) { await query(`DELETE FROM client_assistant_settings WHERE tenant_id=$1`, [t]); await cleanupTenant(t); }
  await closeDb();
});

const officialId = () => BigInt('0x' + randomUUID().replaceAll('-', '').slice(0, 15)).toString();
const META = '16465894168';
const CUSTOMER = '573001112233';

async function setup() {
  const s = await seedScenario({ enableCrm: true });
  tenants.push(s.tenantId);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  const actor = await seedMember(s.tenantId);
  const id = randomUUID(), phone = officialId(), waba = officialId();
  // A connection that passed checks 1–5 a minute ago (what the signup leaves): test send still pending.
  await query(
    `INSERT INTO inbox_channel_accounts(id,tenant_id,client_id,kind,transport,label,state,external_account_id,waba_id,access_token_encrypted,last_verified_at,origin)
     VALUES($1,$2,$3,'whatsapp','meta','Prueba sintética','verification_pending',$4,$5,$6,now()-interval '1 minute','embedded_signup')`,
    [id, s.tenantId, s.clientId, phone, waba, encrypt('synthetic-token-not-live')],
  );
  return { ...s, actor, id, phone, waba };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const message = (a: Setup, from: string, text: string, occurredAt = new Date()) => ({
  kind: 'message' as const, phoneNumberId: a.phone, wabaId: a.waba, externalId: `wamid.${randomUUID()}`,
  sender: { conversationRef: from, identities: [{ kind: 'phone' as const, value: from }], name: from === META ? 'WhatsApp Business' : 'Cliente sintético', username: null },
  type: 'text', text, occurredAt, referral: null, details: {}, contextMessageId: null,
});
const account = async (a: Setup) => (await query<{ state: string; webhook_verified_at: Date | null; send_verified_at: Date | null; connected_at: Date | null }>(
  `SELECT state, webhook_verified_at, send_verified_at, connected_at FROM inbox_channel_accounts WHERE id=$1`, [a.id])).rows[0];
const count = async (sql: string, params: unknown[]) => Number((await query<{ n: string }>(sql, params)).rows[0].n);
const crm = async (a: Setup) => ({
  contacts: await count(`SELECT count(*) n FROM contacts WHERE client_id=$1`, [a.clientId]),
  conversations: await count(`SELECT count(*) n FROM conversations WHERE client_id=$1`, [a.clientId]),
  opportunities: await count(`SELECT count(*) n FROM opportunities WHERE client_id=$1`, [a.clientId]),
  identities: await count(`SELECT count(*) n FROM contact_identities WHERE client_id=$1`, [a.clientId]),
});

/** A test send Meta accepted, then «¿Te llegó?» → «Sí». */
async function confirmTestSend(a: Setup) {
  const logId = await insertConnectionLog({
    tenantId: a.tenantId, clientId: a.clientId, accountId: a.id, runId: randomUUID(), source: 'test_send', step: 6,
    ok: null, code: 'accepted', reason: 'Meta aceptó el mensaje.', detail: { kind: 'text', recipient: '+57•••••2233', messageId: `wamid.${randomUUID()}` }, actorUserId: a.actor,
  });
  const r = await confirmConnectionTest({ tenantId: a.tenantId, clientId: a.clientId, actorUserId: a.actor, accountId: a.id, logId, received: true });
  assert.equal(r.ok, true);
}

test("Meta's official account: nothing registered, no proof of the entry, one notice in the history", async () => {
  const a = await setup();
  const before = getNativeEntryCounters().meta_notice;
  const e = message(a, META, 'Continue setting up your account\n\nFinish setting up your WhatsApp Business account.');
  assert.equal(await ingestMetaEvent(e), 'processed');
  assert.equal(await ingestMetaEvent(e), 'duplicate', 'a retry by Meta adds nothing');
  assert.deepEqual(await crm(a), { contacts: 0, conversations: 0, opportunities: 0, identities: 0 }, 'no contact, conversation, «Lead» or identity');
  assert.equal(await count(`SELECT count(*) n FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.client_id=$1`, [a.clientId]), 0);
  const acc = await account(a);
  assert.equal(acc.state, 'verification_pending');
  assert.equal(acc.webhook_verified_at, null, "Meta's message never proves the entry");
  const notes = (await query<{ code: string; ok: boolean | null; reason: string; detail: Record<string, unknown> }>(
    `SELECT code, ok, reason, detail FROM inbox_channel_connection_log WHERE account_id=$1 AND source='meta_notice'`, [a.id])).rows;
  assert.equal(notes.length, 1);
  assert.equal(notes[0].ok, null);
  assert.match(notes[0].reason, /^Mensaje de la cuenta oficial de Meta «WhatsApp Business»: «Continue setting up your account Finish setting up/);
  assert.equal(notes[0].detail.messageId, e.externalId);
  assert.equal(getNativeEntryCounters().meta_notice - before, 1);
  // Even with the test send confirmed, Meta's message alone leaves it waiting for a real person.
  await confirmTestSend(a);
  assert.equal((await account(a)).state, 'verification_pending');
});

test('a real person first, then the confirmed test send → «Conectada» only after the test send', async () => {
  const a = await setup();
  assert.equal(await ingestMetaEvent(message(a, CUSTOMER, 'hola')), 'processed');
  let acc = await account(a);
  assert.equal(acc.state, 'verification_pending', 'the test send cannot be skipped');
  assert.ok(acc.webhook_verified_at, 'the entry is proven and remembered');
  assert.equal(acc.connected_at, null);
  assert.equal((await crm(a)).contacts, 1, 'a real person is a customer as always');
  await confirmTestSend(a);
  acc = await account(a);
  assert.equal(acc.state, 'connected');
  assert.ok(acc.connected_at && acc.send_verified_at);
});

test('the confirmed test send first, then a real person → «Conectada» on that message', async () => {
  const a = await setup();
  await confirmTestSend(a);
  assert.equal((await account(a)).state, 'verification_pending', '«Lista para enviar», still waiting for the entry');
  assert.equal(await ingestMetaEvent(message(a, META, 'Continue setting up your account')), 'processed');
  assert.equal((await account(a)).state, 'verification_pending', "Meta's message does not count");
  assert.equal(await ingestMetaEvent(message(a, CUSTOMER, 'hola')), 'processed');
  assert.equal((await account(a)).state, 'connected');
});

test('a message older than the last successful check never proves the entry', async () => {
  const a = await setup();
  await ingestMetaEvent(message(a, CUSTOMER, 'hola', new Date(Date.now() - 10 * 60_000)));
  assert.equal((await account(a)).webhook_verified_at, null);
  await confirmTestSend(a);
  assert.equal((await account(a)).state, 'verification_pending');
});

test('who answers, for the Dueño\'s words: the bot only when one really replies', async () => {
  const a = await setup();
  const staging = { MAI_ENV: 'staging', MAI_ENGINE_TEST_CLIENT_IDS: '' } as NodeJS.ProcessEnv;
  assert.equal(await whoAnswers(a.tenantId, a.clientId, staging), 'team', 'no n8n, default mode → the team (saas-C1)');
  await query(`INSERT INTO client_assistant_settings(tenant_id,client_id,mode) VALUES($1,$2,'mai')`, [a.tenantId, a.clientId]);
  assert.equal(await whoAnswers(a.tenantId, a.clientId, staging), 'team', '«mai» without the engine available → nobody answers');
  assert.equal(await whoAnswers(a.tenantId, a.clientId, { ...staging, MAI_ENGINE_TEST_CLIENT_IDS: a.clientId }), 'bot', '«mai» with the engine → MAI answers');
  await query(`UPDATE client_assistant_settings SET mode='n8n' WHERE client_id=$1`, [a.clientId]);
  await seedWorkflow(a.tenantId, a.clientId, `wf-${randomUUID()}`);
  assert.equal(await whoAnswers(a.tenantId, a.clientId, staging), 'bot', 'a business with its n8n bot');
});
