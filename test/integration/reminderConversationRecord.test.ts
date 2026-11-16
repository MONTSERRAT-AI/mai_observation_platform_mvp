import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { getOrCreateConversation, insertMessage } from '../../src/db/repositories/handoff.js';
import { readConversationContext } from '../../src/db/repositories/handoffContext.js';
import { runDispatchOnce, type DispatchDeps } from '../../src/outbound/dispatch.js';
import { runSchedulerOnce } from '../../src/outbound/scheduler.js';
import { recordSentWhatsapp } from '../../src/outbound/conversationRecord.js';
import { resendDelivery, sendTest, setOutboundNetworkForTests, type OutboundCtx } from '../../src/outbound/service.js';
import type { TransportRequest, TransportResult } from '../../src/outbound/transport.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';

/**
 * rem-2 §2a — a WhatsApp reminder that the receiver confirms with an external_id (the wamid) is
 * written into the contact's conversation as an outbound message by «Recordatorio automático»:
 * into the existing bot conversation, or a new one under the live bot workflow; idempotent on the
 * wamid; never for a test send, a failure, a reply without wamid, or a client without the Inbox.
 * And the bot's /context history then carries it (sender 'bot', what its n8n validator accepts).
 */
const SECRET = 'whsec_test_secret_for_rem2_only_0000000000000';
const BOT_WF = 'wf-gallery-bot';
const PHONE = '+573001234567';
const WA = '573001234567';
const tenants: string[] = [];
after(async () => {
  setOutboundNetworkForTests(null);
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});
const mins = (n: number) => new Date(Date.now() + n * 60_000);

const TEMPLATE = {
  name: 'recordatorio_cita',
  language: 'es_CO',
  body_text: 'Hola {{1}}, te recordamos tu cita de {{2}} hoy a las {{3}}. ¿Nos confirmas?',
  header_text: null,
  body_params: [
    { index: 1, field: 'contact.first_name', fallback: 'cliente' },
    { index: 2, field: 'service.name', fallback: 'tu servicio' },
    { index: 3, field: 'appointment.starts_at_local_time', fallback: null },
  ],
  quick_reply_payloads: ['confirm:{appointment.id}', 'change:{appointment.id}'],
};
const FIELDS = ['appointment.id', 'appointment.starts_at_local_time', 'contact.first_name', 'contact.phone', 'service.name'];
const REMINDER = { anchor: 'appointment.starts_at', offset_minutes: -60, skip_if_created_after_fire: true, quiet_hours: null };

interface Ctx { s: Scenario; dst: string; trigger: string; }

async function fresh(o: { inbox?: boolean; botConversations?: boolean } = {}): Promise<Ctx> {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  const { connectionId } = await seedWorkflow(s.tenantId, s.clientId, BOT_WF);
  await seedWorkflow(s.tenantId, s.clientId, 'wf-idle', connectionId); // a second workflow with no traffic
  if (o.inbox !== false) await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  if (o.botConversations !== false) {
    // The live bot has traffic with someone else → it is the client's most active workflow.
    const other = await getOrCreateConversation(s.tenantId, BOT_WF, '573009999999');
    await insertMessage({ tenantId: s.tenantId, conversationId: other.id, sender: 'user', text: 'hola', status: 'received', occurredAt: mins(-30) });
  }
  const d = await query<{ id: string }>(
    `INSERT INTO outbound_destinations (tenant_id, client_id, name, url, secret_encrypted) VALUES ($1, $2, 'n8n', 'https://hooks.example.com/mai', $3) RETURNING id`,
    [s.tenantId, s.clientId, encrypt(SECRET)],
  );
  const t = await query<{ id: string }>(
    `INSERT INTO outbound_triggers (tenant_id, client_id, name, enabled, enabled_at, kind, schedule, filters, fields, destination_id, whatsapp_template)
     VALUES ($1, $2, 'Recordatorio de cita', true, $3, 'scheduled', $4, '{}', $5, $6, $7) RETURNING id`,
    [s.tenantId, s.clientId, mins(-7 * 24 * 60), JSON.stringify(REMINDER), FIELDS, d.rows[0].id, JSON.stringify(TEMPLATE)],
  );
  return { s, dst: d.rows[0].id, trigger: t.rows[0].id };
}

async function contact(c: Ctx, o: { phone?: string | null; channelUserId?: string; name?: string } = {}): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, phone_e164, name) VALUES ($1, $2, 'whatsapp', $3, $4, $5) RETURNING id`,
    [c.s.tenantId, c.s.clientId, o.channelUserId ?? `ref-${Math.random()}`, o.phone === undefined ? PHONE : o.phone, o.name ?? 'María López'],
  );
  return r.rows[0].id;
}
async function appt(c: Ctx, contactId: string, start: Date = mins(50)): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, start_at, service_end_at, blocked_from, blocked_until,
                               service_name_snapshot, duration_min_snapshot, origin, created_by_type, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7, $8, 'Corte', 1, 'internal', 'agent', 'scheduled', $9) RETURNING id`,
    [c.s.tenantId, c.s.clientId, c.s.siteId, c.s.staffA, c.s.serviceHaircut, contactId, start, new Date(start.getTime() + 60_000), mins(-24 * 60)],
  );
  return r.rows[0].id;
}

const reply = (status: number, body: string): TransportResult => ({ kind: 'response', status, retryAfter: null, body, latencyMs: 5 });
async function dispatch(c: Ctx, respond: () => TransportResult) {
  const calls: TransportRequest[] = [];
  const base = (await import('../../src/outbound/dispatch.js')).defaultDispatchDeps();
  const deps: DispatchDeps = {
    ...base,
    transport: async (req) => { calls.push(req); return respond(); },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  };
  await runSchedulerOnce({ tenantId: c.s.tenantId });
  await runDispatchOnce(deps, { tenantId: c.s.tenantId });
  return calls;
}

interface Msg { id: string; conversation_id: string; sender: string; status: string; text: string; external_message_id: string | null; metadata: Record<string, unknown> | null; }
async function reminderMessages(c: Ctx): Promise<Msg[]> {
  const r = await query<Msg>(
    `SELECT id, conversation_id, sender, status, text, external_message_id, metadata FROM handoff_messages
      WHERE tenant_id = $1 AND metadata->>'kind' = 'automated_message' ORDER BY created_at`,
    [c.s.tenantId],
  );
  return r.rows;
}
async function conversationOf(c: Ctx, id: string) {
  const r = await query<{ n8n_workflow_id: string; conversation_ref: string; contact_id: string | null; last_user_message_at: Date | null }>(
    `SELECT n8n_workflow_id, conversation_ref, contact_id, last_user_message_at FROM conversations WHERE tenant_id = $1 AND id = $2`,
    [c.s.tenantId, id],
  );
  return r.rows[0];
}

test('sent with a wamid → recorded in the contact\'s existing bot conversation, by «Recordatorio automático»', async () => {
  const c = await fresh();
  const who = await contact(c);
  const conv = await getOrCreateConversation(c.s.tenantId, BOT_WF, WA);
  await query(`UPDATE conversations SET contact_id = $2 WHERE id = $1`, [conv.id, who]);
  await appt(c, who);

  const calls = await dispatch(c, () => reply(200, '{"external_id":"wamid.HBgM-reminder-1"}'));
  assert.equal(calls.length, 1);
  const sent = JSON.parse(calls[0].body).data.whatsapp.message;
  const time = sent.template.components[0].parameters[2].text;

  const m = await reminderMessages(c);
  assert.equal(m.length, 1);
  assert.equal(m[0].conversation_id, conv.id, 'the existing conversation, not a new one');
  assert.deepEqual([m[0].sender, m[0].status, m[0].external_message_id], ['bot', 'sent', 'wamid.HBgM-reminder-1']);
  assert.equal(m[0].text, `Hola María, te recordamos tu cita de Corte hoy a las ${time}. ¿Nos confirmas?`);
  assert.equal(m[0].metadata?.author_label, 'Recordatorio automático');
  assert.match(String(m[0].metadata?.delivery_id), /^dlv_[0-9a-f]{32}$/);
  assert.equal((await conversationOf(c, conv.id)).last_user_message_at, null, 'a template does not open the customer window');

  // The customer answers → the bot's /context history (what Gallery's bot reads) carries the reminder.
  const answer = await insertMessage({ tenantId: c.s.tenantId, conversationId: conv.id, sender: 'user', text: 'sí, ahí estaré', status: 'received', occurredAt: new Date() });
  const conn = await query<{ n8n_connection_id: string }>(`SELECT n8n_connection_id FROM workflows WHERE tenant_id = $1 AND n8n_workflow_id = $2`, [c.s.tenantId, BOT_WF]);
  const ctx = await readConversationContext({
    tenantId: c.s.tenantId, connectionId: conn.rows[0].n8n_connection_id, clientId: c.s.clientId,
    workflowRef: BOT_WF, conversationRef: WA, throughMessageId: answer.message.id,
  });
  assert.ok(ctx, 'context resolves');
  const hist = ctx!.messages.find((x) => x.id === m[0].id);
  assert.ok(hist, 'the reminder is in the bot history');
  assert.equal(hist!.sender, 'bot', "a sender the bot's validator accepts (user | bot | human_agent)");
});

test('no conversation yet → opened under the live bot workflow on the wa_id, linked to the contact', async () => {
  const c = await fresh();
  const who = await contact(c);
  await appt(c, who);
  await dispatch(c, () => reply(200, '{"external_id":"wamid.new-conv"}'));
  const m = await reminderMessages(c);
  assert.equal(m.length, 1);
  const conv = await conversationOf(c, m[0].conversation_id);
  assert.deepEqual([conv.n8n_workflow_id, conv.conversation_ref, conv.contact_id], [BOT_WF, WA, who], 'the bot keys the next tap on (workflow, wa_id) → same thread');
});

test('a BSUID-only contact → the conversation keyed on the BSUID', async () => {
  const c = await fresh();
  const who = await contact(c, { phone: null, channelUserId: 'CO.1234567890123' });
  await appt(c, who);
  await dispatch(c, () => reply(200, '{"external_id":"wamid.bsuid"}'));
  const m = await reminderMessages(c);
  assert.equal(m.length, 1);
  assert.equal((await conversationOf(c, m[0].conversation_id)).conversation_ref, 'CO.1234567890123');
});

test('idempotent on the wamid: recording twice, or a resend the receiver answers with the same wamid, writes one message', async () => {
  const c = await fresh();
  const who = await contact(c);
  await appt(c, who);
  await dispatch(c, () => reply(200, '{"external_id":"wamid.same"}'));
  const dl = await query<{ id: string; tenant_id: string; client_id: string; trigger_id: string; is_test: boolean; payload: Record<string, unknown>; entity_type: string; entity_id: string }>(
    `SELECT id, tenant_id, client_id, trigger_id, is_test, payload, entity_type, entity_id FROM outbound_deliveries WHERE trigger_id = $1`,
    [c.trigger],
  );
  const again = await recordSentWhatsapp(dl.rows[0], 'wamid.same');
  assert.ok(again.recorded && again.deduped, 'the same wamid dedups');

  const owner = await seedMember(c.s.tenantId, { role: 'owner' });
  const ctx: OutboundCtx = { tenantId: c.s.tenantId, clientId: c.s.clientId, actorUserId: owner };
  const resent = await resendDelivery(ctx, dl.rows[0].id);
  assert.ok(resent.ok);
  const resentCalls = await dispatch(c, () => reply(200, '{"status":"duplicate","external_id":"wamid.same"}'));
  assert.equal(resentCalls.length, 1, 'the resend really went out');
  assert.equal((await reminderMessages(c)).length, 1, 'never a duplicate');
});

test('never recorded: a 2xx without external_id, a refused send, a client without the Inbox, a test send', async () => {
  const noId = await fresh();
  await appt(noId, await contact(noId));
  await dispatch(noId, () => reply(200, '{"status":"duplicate"}'));
  assert.equal((await reminderMessages(noId)).length, 0, 'no wamid → nothing to anchor the message on');

  const refused = await fresh();
  await appt(refused, await contact(refused));
  await dispatch(refused, () => reply(422, '{"error":{"code":131026,"message":"Message undeliverable"}}'));
  assert.equal((await reminderMessages(refused)).length, 0);

  const noInbox = await fresh({ inbox: false });
  await appt(noInbox, await contact(noInbox));
  await dispatch(noInbox, () => reply(200, '{"external_id":"wamid.noinbox"}'));
  assert.equal((await reminderMessages(noInbox)).length, 0);

  const noBot = await fresh({ botConversations: false });
  await appt(noBot, await contact(noBot));
  await dispatch(noBot, () => reply(200, '{"external_id":"wamid.nobot"}'));
  assert.equal((await reminderMessages(noBot)).length, 0, 'no workflow with conversations → nowhere to open one');

  const t = await fresh();
  const owner = await seedMember(t.s.tenantId, { role: 'owner' });
  setOutboundNetworkForTests({
    transport: async () => reply(200, '{"external_id":"wamid.test-send"}'),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  try {
    const r = await sendTest({ tenantId: t.s.tenantId, clientId: t.s.clientId, actorUserId: owner }, t.dst, { trigger_id: t.trigger, whatsapp_to: '+573005550000' });
    assert.ok(r.ok, JSON.stringify(r));
  } finally {
    setOutboundNetworkForTests(null);
  }
  assert.equal((await reminderMessages(t)).length, 0, 'test sends are never recorded');
});
