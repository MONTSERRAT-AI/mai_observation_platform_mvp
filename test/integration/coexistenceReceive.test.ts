import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { parseMetaCoexistenceEvents } from '../../src/inboxChannels/coexistenceWebhook.js';
import { ingestMetaCoexistenceEvent, processPendingCoexistenceEvents } from '../../src/inboxChannels/coexistenceIngress.js';
import { requestCoexistenceSync } from '../../src/inboxChannels/coexistence.js';
import { ingestMetaPayload } from '../../src/inboxChannels/ingress.js';
import { ON_PHONE_ONLY_TEXT } from '../../src/inboxChannels/webhook.js';
import { readGraphResponse, type GraphResult } from '../../src/connections/graph.js';
import { listConversationsForClient } from '../../src/db/repositories/handoff.js';
import { cleanupTenant, closeDb, seedScenario } from './fixtures.js';

/**
 * saas-ES PR 3a — the coexistence receiver against PostgreSQL, fed with the payload fixtures in
 * test/fixtures/meta-coexistence (Meta's documented shapes, synthetic data). Every payload goes the way
 * the entry route sends it: the coexistence parser first, then the single native entry.
 */

const saved = { MAI_ENV: process.env.MAI_ENV, RAILWAY_ENVIRONMENT_NAME: process.env.RAILWAY_ENVIRONMENT_NAME, MAI_ENGINE_TEST_CLIENT_IDS: process.env.MAI_ENGINE_TEST_CLIENT_IDS };
const tenants: string[] = [];
after(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const officialId = () => BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 15)}`).toString();
let n = 0;
const number = () => `57300${String(Date.now()).slice(-4)}${String(++n).padStart(3, '0')}`;
const nowTs = () => Math.floor(Date.now() / 1000);
const OLD = () => nowTs() - 40 * 86_400;

interface Coex { tenantId: string; clientId: string; accountId: string; waba: string; phone: string; business: string; customer: string; customer2: string }

async function setup(opts: { engine?: boolean } = {}): Promise<Coex> {
  const s = await seedScenario({ enableCrm: true });
  tenants.push(s.tenantId);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  if (opts.engine) {
    await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1, $2, 'mai')`, [s.tenantId, s.clientId]);
    process.env.MAI_ENV = 'staging';
    delete process.env.RAILWAY_ENVIRONMENT_NAME;
    process.env.MAI_ENGINE_TEST_CLIENT_IDS = [process.env.MAI_ENGINE_TEST_CLIENT_IDS, s.clientId].filter(Boolean).join(',');
  }
  const phone = officialId(), waba = officialId(), business = number();
  const a = (await query<{ id: string }>(
    `INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,transport,label,address,state,external_account_id,waba_id,
       access_token_encrypted,last_verified_at,catalog_authorized_at,origin,connection_type)
     VALUES($1,$2,'whatsapp','meta','Barbería coexistencia (prueba)',$3,'verification_pending',$4,$5,$6,now()-interval '1 minute',now(),'embedded_signup','coexistence') RETURNING id`,
    [s.tenantId, s.clientId, `+${business}`, phone, waba, encrypt('test-only-token')])).rows[0];
  await query(`INSERT INTO inbox_channel_coexistence(account_id,tenant_id,client_id) VALUES($1,$2,$3)`, [a.id, s.tenantId, s.clientId]);
  return { tenantId: s.tenantId, clientId: s.clientId, accountId: a.id, waba, phone, business, customer: number(), customer2: number() };
}

/** One fixture with its placeholders filled. */
function fixture(name: string, c: Coex, extra: Record<string, string> = {}): unknown {
  const ts = nowTs();
  const values: Record<string, string> = {
    WABA: c.waba, PHONE_ID: c.phone, BUSINESS: c.business, CUSTOMER: c.customer, CUSTOMER2: c.customer2,
    TS: String(ts), TS_LATER: String(ts + 5), TS_OLD: String(OLD()), ID: randomUUID(), ...extra,
  };
  const raw = readFileSync(new URL(`../fixtures/meta-coexistence/${name}.json`, import.meta.url), 'utf8');
  return JSON.parse(raw.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, k: string) => values[k] ?? `{{${k}}}`));
}

/** Exactly what /api/inbox-channels/meta does with a signed payload. */
async function deliver(payload: unknown): Promise<void> {
  for (const event of parseMetaCoexistenceEvents(payload)) await ingestMetaCoexistenceEvent(event);
  const r = await ingestMetaPayload(payload);
  assert.equal(r.retry, false);
}
const drain = async () => { await query(`UPDATE inbox_channel_sync_events SET available_at = now() WHERE state = 'pending'`); return processPendingCoexistenceEvents(100); };

const ns = (c: Coex) => `inbox-channel:${c.accountId}`;
async function conv(c: Coex, ref: string) {
  return (await query(`SELECT * FROM conversations WHERE tenant_id=$1 AND n8n_workflow_id=$2 AND conversation_ref=$3`, [c.tenantId, ns(c), ref])).rows[0];
}
async function messages(c: Coex, ref: string) {
  return (await query(`SELECT m.* FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id
    WHERE c.tenant_id=$1 AND c.n8n_workflow_id=$2 AND c.conversation_ref=$3 ORDER BY m.created_at`, [c.tenantId, ns(c), ref])).rows;
}
const coex = async (c: Coex) => (await query(`SELECT * FROM inbox_channel_coexistence WHERE account_id=$1`, [c.accountId])).rows[0];
const count = async (sql: string, params: unknown[]) => Number((await query<{ n: string }>(sql, params)).rows[0].n);

test('history: phases and chunks out of order, direction from the sender, imported, idempotent; a live chat never moves and nothing opens the window', async () => {
  const c = await setup();
  // A live chat first: the customer wrote today.
  await deliver(fixture('live-text', c));
  const liveBefore = await conv(c, c.customer);
  assert.ok(liveBefore.last_user_message_at);

  // The last chunk (phase 2, progress 100) arrives BEFORE the first one (phase 0).
  await deliver(fixture('history-phase2-final', c));
  const first = fixture('history-phase0-chunk1', c);
  await deliver(first);
  await deliver(first); // Meta redelivers
  await drain();

  const live = await conv(c, c.customer);
  assert.equal(live.last_message_at.getTime(), liveBefore.last_message_at.getTime(), 'old history never moves a live chat');
  assert.equal(live.last_user_message_at.getTime(), liveBefore.last_user_message_at.getTime());
  const rows = await messages(c, c.customer);
  const imported = rows.filter((m) => m.metadata?.imported === true);
  assert.equal(imported.length, 3, 'idempotent by message id');
  assert.deepEqual(imported.map((m) => m.sender).sort(), ['human_agent', 'user', 'user']);
  const out = imported.find((m) => m.sender === 'human_agent');
  assert.equal(out.status, 'sent');
  assert.equal(out.metadata.source, 'history');
  assert.equal(out.metadata.history_phase, 0);
  assert.match(imported.find((m) => m.content_type === 'media_placeholder').text, /llega aparte/);

  const only = await conv(c, c.customer2);
  assert.equal(only.mode, 'bot', 'an import never asks for a person');
  assert.equal(only.last_user_message_at, null, 'an import never opens the 24-hour window');
  assert.ok(Math.abs(only.last_message_at.getTime() / 1000 - OLD()) < 120, 'a history-only chat sits at its own old date');
  assert.equal((await messages(c, c.customer2))[0].text, 'Este corte (prueba)');

  const state = await coex(c);
  assert.equal(state.history_state, 'complete');
  assert.equal(state.history_progress, 100);
  const account = (await query(`SELECT state, webhook_verified_at FROM inbox_channel_accounts WHERE id=$1`, [c.accountId])).rows[0];
  assert.ok(account.webhook_verified_at, 'the live customer message proved the entry');
});

test('history declined (2593109) is recorded apart from a history that simply had no messages', async () => {
  const declined = await setup();
  await deliver(fixture('history-declined', declined));
  await drain();
  assert.equal((await coex(declined)).history_state, 'not_authorized');
  assert.match((await coex(declined)).issue, /2593109/);

  const empty = await setup();
  await deliver({ object: 'whatsapp_business_account', entry: [{ id: empty.waba, time: nowTs(), changes: [{ field: 'history', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: empty.phone }, history: [{ metadata: { phase: 0, chunk_order: 1, progress: 100 }, threads: [] }] } }] }] });
  await drain();
  assert.equal((await coex(empty)).history_state, 'complete');
  assert.equal(await count(`SELECT count(*) n FROM handoff_messages WHERE tenant_id=$1`, [empty.tenantId]), 0);
});

test('echoes: a reply from the phone is a team message and puts the conversation in human mode at once, through the mode chokepoint', async () => {
  const c = await setup();
  await deliver(fixture('live-text', c));
  const before = await conv(c, c.customer);
  assert.equal(before.mode, 'bot');

  const echo = fixture('echo-text', c);
  await deliver(echo);
  const taken = await conv(c, c.customer);
  assert.equal(taken.mode, 'human', 'human before the queued import runs');
  assert.equal(taken.assigned_agent_user_id, null, 'no MAI user answered: unassigned');
  const t = (await query(`SELECT * FROM conversation_mode_transitions WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT 1`, [taken.id])).rows[0];
  assert.equal(t.source, 'platform_rule');
  assert.equal(t.reason_code, 'phone_reply');
  assert.equal(t.from_mode, 'bot');

  await drain();
  await deliver(echo); // redelivery: no second message, no second transition
  await drain();
  const rows = (await messages(c, c.customer)).filter((m) => m.metadata?.source === 'app_echo');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sender, 'human_agent');
  assert.equal(rows[0].status, 'sent');
  assert.equal(rows[0].metadata.imported, false);
  assert.equal(rows[0].metadata.via, 'whatsapp_business_app');
  const after = await conv(c, c.customer);
  assert.equal(after.last_user_message_at.getTime(), before.last_user_message_at.getTime(), 'an echo is never customer activity');
  assert.equal(await count(`SELECT count(*) n FROM conversation_mode_transitions WHERE conversation_id=$1`, [taken.id]), 1);

  await deliver(fixture('echo-image', c));
  await drain();
  assert.ok((await messages(c, c.customer)).some((m) => m.content_type === 'image' && m.text === 'Así quedó (prueba)' && m.sender === 'human_agent'));
});

test('echoes: an edit and a deletion from the phone apply to the original team message; an edit that arrives first waits for it', async () => {
  const c = await setup();
  const original = fixture('echo-text', c) as { entry: { changes: { value: { message_echoes: { id: string }[] } }[] }[] };
  const originalId = original.entry[0].changes[0].value.message_echoes[0].id;

  // The edit arrives before its original: it waits (no error, no stray message).
  await deliver(fixture('echo-edit', c, { ORIGINAL: originalId }));
  await drain();
  const waiting = (await query(`SELECT state, issue FROM inbox_channel_sync_events WHERE account_id=$1 AND field='smb_message_echoes'`, [c.accountId])).rows;
  assert.equal(waiting[0].state, 'pending');
  assert.equal(waiting[0].issue, null);

  await deliver(original);
  await drain(); // the original
  await drain(); // the edit, retried
  await deliver(fixture('echo-revoke', c, { ORIGINAL: originalId }));
  await drain();
  const rows = (await messages(c, c.customer)).filter((m) => m.sender === 'human_agent');
  assert.equal(rows.length, 1, 'an edit or a deletion is never a new message');
  assert.equal(rows[0].external_message_id, originalId);
  assert.equal(rows[0].metadata.whatsapp_update.edits[0].text, 'Te espero a las 11 (corregido, prueba)');
  assert.ok(rows[0].metadata.whatsapp_update.revoked_at);
  assert.equal(await count(`SELECT count(*) n FROM inbox_channel_sync_events WHERE account_id=$1 AND state<>'done'`, [c.accountId]), 0);
});

// saas-ES coexistence follow-up (operator, 2026-12-20): an edit or a deletion is never a new message and
// never dropped in silence (src/inboxChannels/pendingUpdates.ts).
const pending = (c: Coex) => query(`SELECT * FROM inbox_channel_pending_updates WHERE account_id=$1 ORDER BY created_at`, [c.accountId]).then((r) => r.rows);
const notices = (c: Coex) => query(`SELECT code, ok, reason, detail FROM inbox_channel_connection_log WHERE account_id=$1 AND source='whatsapp_app' ORDER BY created_at`, [c.accountId]).then((r) => r.rows);
const historyIds = () => ({
  CUST_ORIG: `wamid.hist.corig.${randomUUID()}`, TEAM_ORIG: `wamid.hist.torig.${randomUUID()}`, LATER_ORIG: `wamid.hist.lorig.${randomUUID()}`,
  TS_OLD_1: String(OLD() + 10), TS_OLD_2: String(OLD() + 20), TS_OLD_3: String(OLD() + 30), TS_OLDER: String(OLD() - 100),
});

test('history: old edits and deletions land on their original (customer and team), never as messages; one waiting for a later chunk applies when it arrives; what never gets an original leaves ONE notice when the history is complete', async () => {
  const c = await setup();
  const ids = historyIds();
  const chunk = fixture('history-edits', c, ids);
  await deliver(chunk);
  await deliver(chunk); // Meta redelivers
  await drain();
  let rows = await messages(c, c.customer);
  assert.equal(rows.length, 2, 'only the two originals are messages');
  assert.ok(rows.every((m) => m.content_type !== 'edit' && m.content_type !== 'revoke'));
  const customer = rows.find((m) => m.external_message_id === ids.CUST_ORIG);
  assert.equal(customer.sender, 'user');
  assert.equal(customer.text, '¿Hay turno a las 10? (prueba)', 'the original text is kept');
  assert.deepEqual(customer.metadata.whatsapp_update.edits.map((e: { text: string }) => e.text), ['Mejor a las 11 (corregido, prueba)'],
    'the edit listed BEFORE its original in the chunk still lands on it');
  const team = rows.find((m) => m.external_message_id === ids.TEAM_ORIG);
  assert.equal(team.sender, 'human_agent');
  assert.ok(team.metadata.whatsapp_update.revoked_at);
  assert.deepEqual((await pending(c)).map((p) => [p.origin, p.original_sender, p.action, p.noticed_at]).sort(),
    [['history', 'human_agent', 'edit', null], ['history', 'user', 'edit', null]], 'two wait for their original; no notice while the history is coming');
  assert.equal((await pending(c)).every((p) => !String(p.payload_encrypted).includes('prueba')), true, 'the waiting text is encrypted');
  assert.equal((await notices(c)).length, 0);

  // The older chunk brings one of the originals and completes the history.
  await deliver(fixture('history-edits-final', c, ids));
  await drain();
  rows = await messages(c, c.customer);
  assert.equal(rows.length, 3);
  const later = rows.find((m) => m.external_message_id === ids.LATER_ORIG);
  assert.equal(later.text, 'Soy Ane (prueba)');
  assert.equal(later.metadata.whatsapp_update.edits[0].text, 'Soy Ana, no Ane (corregido, prueba)');
  assert.equal((await coex(c)).history_state, 'complete');
  const left = await pending(c);
  assert.equal(left.length, 1, 'only the one whose original never came');
  assert.ok(left[0].noticed_at);
  const [note, ...more] = await notices(c);
  assert.equal(more.length, 0, 'one notice');
  assert.equal(note.code, 'update_without_original');
  assert.equal(note.ok, null);
  assert.deepEqual([note.detail.origin, note.detail.count, note.detail.edits, note.detail.deletions], ['history', 1, 1, 0]);
  assert.doesNotMatch(JSON.stringify(note), /Nunca llega/, 'no message text in the notice');

  // The Inbox list shows today's text: the last message (the team's) was deleted.
  const listed = (await listConversationsForClient(c.tenantId, c.clientId)).find((r) => r.conversation_ref === c.customer);
  assert.equal(listed?.last_message_text, 'Mensaje eliminado');
});

test('echoes: an edit whose original never came waits for it after its retries and leaves ONE notice on the connection (no silent drop); the original arriving later gets it', async () => {
  const c = await setup();
  const original = fixture('echo-text', c) as { entry: { changes: { value: { message_echoes: { id: string }[] } }[] }[] };
  const originalId = original.entry[0].changes[0].value.message_echoes[0].id;
  const edit = fixture('echo-edit', c, { ORIGINAL: originalId });
  await deliver(edit);
  for (let i = 0; i < 4; i++) await drain();
  assert.equal(await count(`SELECT count(*) n FROM inbox_channel_sync_events WHERE account_id=$1 AND state<>'done'`, [c.accountId]), 0);
  assert.equal(await count(`SELECT count(*) n FROM inbox_channel_sync_events WHERE account_id=$1 AND issue IS NOT NULL`, [c.accountId]), 0);
  const [held] = await pending(c);
  assert.deepEqual([held.origin, held.original_sender, held.action, held.original_message_id], ['app_echo', 'human_agent', 'edit', originalId]);
  assert.ok(held.noticed_at);
  const [note, ...more] = await notices(c);
  assert.equal(more.length, 0);
  assert.deepEqual([note.detail.origin, note.detail.count], ['app_echo', 1]);
  assert.match(note.reason, /WhatsApp Business/);
  assert.equal((await messages(c, c.customer)).filter((m) => m.sender === 'human_agent').length, 0, 'never a message of its own');

  await deliver(edit); // a redelivery adds nothing
  await drain();
  assert.equal((await notices(c)).length, 1);

  await deliver(original);
  await drain();
  const rows = (await messages(c, c.customer)).filter((m) => m.sender === 'human_agent');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].metadata.whatsapp_update.edits[0].text, 'Te espero a las 11 (corregido, prueba)');
  assert.equal((await pending(c)).length, 0, 'applied, so it no longer waits');
});

test('live: a customer edit whose original MAI does not have waits and leaves a notice on a coexistence number; the history brings the original and it applies — n8n-era and new-number connections keep ignoring it', async () => {
  const c = await setup();
  const ids = historyIds();
  await deliver(fixture('live-edit', c, { ORIGINAL: ids.CUST_ORIG }));
  assert.equal((await messages(c, c.customer)).length, 0, 'an edit is never a message');
  const [held] = await pending(c);
  assert.deepEqual([held.origin, held.original_sender], ['live', 'user']);
  const [note] = await notices(c);
  assert.deepEqual([note.detail.origin, note.detail.count], ['live', 1]);

  await deliver(fixture('history-edits', c, ids));
  await drain();
  const customer = (await messages(c, c.customer)).find((m) => m.external_message_id === ids.CUST_ORIG);
  assert.deepEqual(customer.metadata.whatsapp_update.edits.map((e: { text: string }) => e.text),
    ['Mejor a las 11 (corregido, prueba)', 'Era el jueves (corregido, prueba)'], 'both edits, in time order: the live one is the latest');
  assert.equal((await pending(c)).filter((p) => p.origin === 'live').length, 0);

  const plain = await setup();
  await query(`UPDATE inbox_channel_accounts SET connection_type='api_only' WHERE id=$1`, [plain.accountId]);
  await deliver(fixture('live-edit', plain, { ORIGINAL: `wamid.unknown.${randomUUID()}` }));
  assert.equal((await pending(plain)).length, 0);
  assert.equal((await notices(plain)).length, 0);
});

test('contacts: add upserts the MAI contact; remove on the phone never deletes anything in MAI', async () => {
  const c = await setup();
  await deliver(fixture('contacts-add', c));
  await drain();
  const contact = (await query(`SELECT * FROM contacts WHERE tenant_id=$1 AND client_id=$2 AND phone_e164=$3`, [c.tenantId, c.clientId, `+${c.customer2}`])).rows[0];
  assert.equal(contact.name, 'Cliente Importado Prueba');
  await deliver(fixture('contacts-add', c)); // replay
  await deliver(fixture('contacts-remove', c));
  await drain();
  assert.equal((await query(`SELECT active FROM inbox_channel_app_contacts WHERE account_id=$1`, [c.accountId])).rows[0].active, false);
  assert.equal(await count(`SELECT count(*) n FROM contacts WHERE tenant_id=$1 AND client_id=$2 AND phone_e164=$3`, [c.tenantId, c.clientId, `+${c.customer2}`]), 1);
  assert.equal((await coex(c)).contacts_state, 'receiving');
});

test('131060: the expected unsupported message on a Business app number tells the team to read it on the phone, with no bot turn', async () => {
  const c = await setup({ engine: true });
  await deliver(fixture('unsupported-131060', c));
  const [m] = await messages(c, c.customer);
  assert.equal(m.text, ON_PHONE_ONLY_TEXT);
  assert.equal(m.content_type, 'unsupported');
  assert.equal(m.metadata.whatsapp.unsupported.errors[0].code, 131060);
  assert.equal(await count(`SELECT count(*) n FROM agent_turns WHERE tenant_id=$1`, [c.tenantId]), 0);
});

const answers = JSON.parse(readFileSync(new URL('../fixtures/meta-coexistence/sync-answers.json', import.meta.url), 'utf8')) as Record<string, { status: number; body: unknown }>;
const answer = (name: string) => () => readGraphResponse(new Response(JSON.stringify(answers[name].body), { status: answers[name].status, headers: { 'content-type': 'application/json' } }));

test('sync requests: once each, independent, and Meta\'s codes become states the MAI team can read', async () => {
  const run = async (contacts: () => Promise<GraphResult>, history: () => Promise<GraphResult>) => {
    const c = await setup();
    const calls: string[] = [];
    const graph = { post: async (path: string, body?: Record<string, unknown>) => { calls.push(`${path}:${String(body?.sync_type)}`); return body?.sync_type === 'history' ? history() : contacts(); } };
    const result = await requestCoexistenceSync({ tenantId: c.tenantId, clientId: c.clientId, accountId: c.accountId, phoneNumberId: c.phone, graph });
    return { c, calls, result, row: await coex(c) };
  };

  const ok = await run(answer('accepted'), answer('accepted'));
  assert.deepEqual(ok.result, { contacts: 'requested', history: 'requested' });
  assert.deepEqual(ok.calls, [`${ok.c.phone}/smb_app_data:smb_app_state_sync`, `${ok.c.phone}/smb_app_data:history`]);
  assert.equal(ok.row.history_request_id, 'sync-request-test');
  assert.ok(ok.row.history_requested_at);

  const already = await run(answer('already_requested'), answer('generic_135000'));
  assert.deepEqual(already.result, { contacts: 'requested', history: 'unconfirmed' });
  assert.equal(already.row.contacts_error_code, 2593107);
  assert.equal(already.row.history_error_code, 135000, '135000 stays visible to the MAI team');
  assert.match(already.row.issue, /135000/);

  const late = await run(answer('window_ended'), answer('ok_without_request_id'));
  assert.deepEqual(late.result, { contacts: 'expired', history: 'unknown' }, 'one failing never blocks the other');
  assert.equal(late.row.contacts_error_code, 2593108);

  const lost = await run(async () => { throw new Error('simulated network loss'); }, answer('accepted'));
  assert.equal(lost.result.contacts, 'unknown');
  assert.equal(lost.result.history, 'requested');

  // Never twice, even concurrently and on a later call.
  const c = await setup();
  let calls = 0;
  const graph = { post: async () => { calls++; return answer('accepted')(); } };
  const input = { tenantId: c.tenantId, clientId: c.clientId, accountId: c.accountId, phoneNumberId: c.phone, graph };
  await Promise.all([requestCoexistenceSync(input), requestCoexistenceSync(input)]);
  await requestCoexistenceSync(input);
  assert.equal(calls, 2);

  // Past the 24-hour window: nothing is sent.
  const old = await setup();
  await query(`UPDATE inbox_channel_coexistence SET authorized_at = now() - interval '25 hours' WHERE account_id=$1`, [old.accountId]);
  let oldCalls = 0;
  const r = await requestCoexistenceSync({ tenantId: old.tenantId, clientId: old.clientId, accountId: old.accountId, phoneNumberId: old.phone, graph: { post: async () => { oldCalls++; return answer('accepted')(); } } });
  assert.deepEqual(r, { contacts: 'expired', history: 'expired' });
  assert.equal(oldCalls, 0);
});

test('NOTHING imported or echoed starts a bot turn, a reminder, an automation, an escalation or a «Lead» (control: a live message does)', async () => {
  const c = await setup({ engine: true });
  const turns = () => count(`SELECT count(*) n FROM agent_turns WHERE tenant_id=$1`, [c.tenantId]);
  const leads = () => count(`SELECT count(*) n FROM opportunities WHERE tenant_id=$1`, [c.tenantId]);
  const automations = () => count(`SELECT count(*) n FROM outbound_events WHERE tenant_id=$1`, [c.tenantId]);
  const escalations = () => count(`SELECT count(*) n FROM conversation_mode_transitions WHERE tenant_id=$1 AND to_mode='pending'`, [c.tenantId]);

  // Control: the same connection's live customer message does reach the engine and the pipeline.
  await deliver(fixture('live-text', c));
  const control = { turns: await turns(), leads: await leads() };
  assert.ok(control.turns >= 1, 'control: a live message queues a bot turn');
  assert.ok(control.leads >= 1, 'control: a live message opens a «Lead»');
  const baseline = { turns: await turns(), leads: await leads(), automations: await automations(), escalations: await escalations() };

  // Imported customer texts (new and known contacts), echoes (new and known chats), contacts.
  await deliver(fixture('history-phase0-chunk1', c));
  await deliver(fixture('history-phase2-final', c));
  await deliver(fixture('echo-text', c));
  await deliver(fixture('echo-text', c, { CUSTOMER: number() }));
  await deliver(fixture('echo-image', c));
  await deliver(fixture('contacts-add', c, { CUSTOMER2: number() }));
  await drain();

  assert.deepEqual(
    { turns: await turns(), leads: await leads(), automations: await automations(), escalations: await escalations() },
    baseline,
    'no turn, «Lead», automation event or escalation from imports, echoes or contacts',
  );
  const reminders = await count(`SELECT count(*) n FROM appointments WHERE tenant_id=$1`, [c.tenantId]);
  assert.equal(reminders, 0, 'nothing scheduled, so no reminder can exist');
  // Only the live message moved the 24-hour window.
  const windows = (await query(`SELECT conversation_ref, last_user_message_at FROM conversations WHERE tenant_id=$1 AND n8n_workflow_id=$2`, [c.tenantId, ns(c)])).rows;
  assert.deepEqual(windows.filter((w) => w.last_user_message_at).map((w) => w.conversation_ref), [c.customer]);
});

test('saas-ES 3b: while a coexistence signup is still saving (routed, not yet checked), Meta is told to deliver again; nothing is dropped', async () => {
  const c = await setup();
  // The same number, seconds after Meta routed it to MAI: the row exists, routed, not yet verified.
  await query(`UPDATE inbox_channel_accounts SET state='configuring', last_verified_at=NULL, webhook_route='waba_override' WHERE id=$1`, [c.accountId]);
  const live = fixture('live-text', c);
  for (const event of parseMetaCoexistenceEvents(live)) assert.notEqual(await ingestMetaCoexistenceEvent(event), 'processed');
  assert.equal((await ingestMetaPayload(live)).retry, true, 'a live message → 503, Meta delivers it again');
  const echo = fixture('echo-text', c);
  const outcomes: string[] = [];
  for (const event of parseMetaCoexistenceEvents(echo)) outcomes.push(await ingestMetaCoexistenceEvent(event));
  assert.deepEqual(outcomes, ['retry'], 'an echo → 503 as well');
  assert.equal(await count(`SELECT count(*) n FROM handoff_messages WHERE tenant_id=$1`, [c.tenantId]), 0, 'nothing stored yet');

  // A new-number signup in the same state is NOT live (unregistered): unchanged, ignored.
  await query(`UPDATE inbox_channel_accounts SET connection_type='api_only' WHERE id=$1`, [c.accountId]);
  assert.equal((await ingestMetaPayload(fixture('live-text', c))).retry, false);
  // Not routed yet (route not confirmed): nothing of MAI's on Meta's side, so nothing can arrive; ignored.
  await query(`UPDATE inbox_channel_accounts SET connection_type='coexistence', webhook_route='app' WHERE id=$1`, [c.accountId]);
  assert.equal((await ingestMetaPayload(fixture('live-text', c))).retry, false);

  // Once the signup saved the connection, the redelivery is processed normally.
  await query(`UPDATE inbox_channel_accounts SET state='verification_pending', last_verified_at=now(), webhook_route='waba_override' WHERE id=$1`, [c.accountId]);
  await deliver(live);
  assert.equal(await count(`SELECT count(*) n FROM handoff_messages WHERE tenant_id=$1 AND sender='user'`, [c.tenantId]), 1);
});
