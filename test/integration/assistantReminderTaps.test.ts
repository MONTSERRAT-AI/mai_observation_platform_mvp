import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { issueToken } from '../../src/db/repositories/handoffTokens.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { changeAssistantMode } from '../../src/assistant/switch.js';
import { getReminderTapCounters, planReminderTap, TAP_LINK_WINDOW_MINUTES } from '../../src/assistant/reminderTaps.js';
import { confirmAppointmentTool, confirmFromN8nTool, REMINDER_CONFIRM_REASON } from '../../src/tools/scheduling/confirm.js';
import { assistantRoutingForNamespace, getBridgeCounters } from '../../src/assistant/bridge.js';
import { registerInboundMessage } from '../../src/messaging/register.js';
import { buttonAgentTurn, confirmationReply } from '../../src/agentProfile/reminderButton.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';

/**
 * saas-3.4-0 (option C) — the reminder's «Confirmo» while the client is on MAI and its messages still
 * arrive through n8n, proven against the REAL conditions of Gallery's workflow (as saas-2.6 did for
 * the four mode checks).
 *
 * test/fixtures/n8nModeChecks.json (extracted read-only by scripts/saas/n8n-mode-checks.mjs) holds
 * the workflow's sends and, for the two «Enviar confirmación» nodes — the only sends with no mode
 * check — the gate that guards them: «¿Cita confirmada?» (`$json.statusCode === 200`, strict) over
 * «Confirmar cita (recordatorio)» (POST /confirm, fullResponse, neverError). Its other branch goes
 * to «Contexto del botón» and then check ① («IF gate: ¿modo == bot?»).
 *
 * Each scenario replays one tap run through the real route handlers and evaluates those expressions
 * exactly as written:
 *   - client on n8n (and production's stored 'mai' without an engine): 200 → the fixed text goes out,
 *     exactly as today; no tap is recorded;
 *   - client on mai: 202 → the gate is false → the tap is registered through ① → ① says «human» → no
 *     send is reached; the appointment is NOT confirmed by n8n; the tap is linked to that
 *     registration, and the engine's part (shared confirmAppointmentTool + planReminderTap) confirms
 *     and answers — the fixed text in 'bot', a note and no text when a person is handling it;
 *   - client on mai but /confirm CANNOT READ THE SWITCH (fail-safe: it confirms as today): 200 → n8n
 *     sends its fixed text → its registration of the tap reads MAI → the hook answers
 *     'answered_by_n8n', so the engine does NOT answer that tap too.
 */

type Condition = { leftValue: string; rightValue: unknown; operator: { type: string; operation: string } };
type Gate = { node: string; branch: string; typeValidation: 'loose' | 'strict'; combinator: 'and' | 'or'; conditions: Condition[]; reads: { node: string; method: string; path: string; fullResponse: boolean; neverError: boolean } | null };
const FIXTURE = JSON.parse(readFileSync(new URL('../fixtures/n8nModeChecks.json', import.meta.url), 'utf8')) as {
  source: { id: string };
  checks: Array<{ node: string; typeValidation: 'loose' | 'strict'; combinator: 'and' | 'or'; conditions: Condition[] }>;
  sends: Array<{ node: string; kind: string; modeChecksOnEveryPath: string[]; uncheckedGates?: Gate[][] }>;
};
const PUSH_NODE = '① Push message + gate';
const CONFIRM_GATE = '¿Cita confirmada?';
const GATE_ONE = 'IF gate: ¿modo == bot?';

function evaluate(expression: string, $json: unknown, push: unknown): unknown {
  const body = expression.replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '');
  const $ = (node: string) => {
    if (node !== PUSH_NODE) throw new Error(`fixture references an unmodelled node: ${node}`);
    return { first: () => ({ json: push }) };
  };
  return new Function('$json', '$', `return (${body});`)($json, $);
}
function passes(g: { typeValidation: 'loose' | 'strict'; combinator: 'and' | 'or'; conditions: Condition[] }, $json: unknown, push: unknown = $json): boolean {
  const results = g.conditions.map((c) => {
    const left = evaluate(c.leftValue, $json, push);
    if (c.operator.type === 'string' && c.operator.operation === 'equals') return g.typeValidation === 'loose' ? String(left) === String(c.rightValue) : left === c.rightValue;
    if (c.operator.type === 'boolean' && c.operator.operation === 'true') {
      if (g.typeValidation === 'strict' && typeof left !== 'boolean') throw new Error(`strict boolean check got ${typeof left}`);
      return left === true;
    }
    throw new Error(`operator not modelled: ${JSON.stringify(c.operator)}`);
  });
  return g.combinator === 'and' ? results.every(Boolean) : results.some(Boolean);
}
/** The «¿Cita confirmada?» gate as it guards the unchecked sends (identical on both). */
function confirmGate(): Gate {
  const gates = FIXTURE.sends.filter((s) => s.kind === 'message' && s.modeChecksOnEveryPath.length === 0)
    .flatMap((s) => (s.uncheckedGates ?? []).flat().filter((g) => g.node === CONFIRM_GATE && g.branch === 'true'));
  assert.ok(gates.length >= 1, 'fixture: the confirm gate guards the unchecked sends');
  for (const g of gates) assert.deepEqual(g, gates[0]);
  return gates[0];
}
const gateOne = () => {
  const c = FIXTURE.checks.find((k) => k.node === GATE_ONE);
  assert.ok(c);
  return c;
};

const { POST: confirmRoute } = await import('../../web/app/api/scheduling/v1/appointments/[id]/confirm/route.js');
const { POST: pushRoute } = await import('../../web/app/api/handoff/v1/messages/route.js');

const tenants: string[] = [];
const savedEnv = { MAI_ENV: process.env.MAI_ENV, RAILWAY_ENVIRONMENT_NAME: process.env.RAILWAY_ENVIRONMENT_NAME, MAI_ENGINE_TEST_CLIENT_IDS: process.env.MAI_ENGINE_TEST_CLIENT_IDS };
const engineClients = new Set<string>();
function allowEngineFor(clientId: string) {
  engineClients.add(clientId);
  process.env.MAI_ENV = 'staging';
  delete process.env.RAILWAY_ENVIRONMENT_NAME;
  process.env.MAI_ENGINE_TEST_CLIENT_IDS = [...engineClients].join(',');
}
function production() {
  delete process.env.MAI_ENV;
  process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
}
before(() => { delete process.env.MAI_ENGINE_TEST_CLIENT_IDS; });
after(async () => {
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

interface Ctx extends Scenario { wfRef: string; token: string; connectionId: string; staff: string }

async function setup(): Promise<Ctx> {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  const wfRef = `wf-${randomUUID()}`;
  const { connectionId } = await seedWorkflow(s.tenantId, s.clientId, wfRef);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  // Gallery's bot token: handoff + scheduling.
  const token = (await issueToken(s.tenantId, connectionId, ['handoff', 'handoff.context.read', 'scheduling.read', 'scheduling.write'])).rawToken;
  const staff = await seedMember(s.tenantId, { role: 'owner' });
  return { ...s, wfRef, token, connectionId, staff };
}
async function putOnMai(c: Ctx): Promise<void> {
  await query(
    `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, state, external_account_id, origin, send_verified_at)
     VALUES ($1,$2,'whatsapp','meta','Prueba','verification_pending',$3,'manual',now())`,
    [c.tenantId, c.clientId, `${Math.floor(Math.random() * 1e12)}`]);
  allowEngineFor(c.clientId);
  const r = await changeAssistantMode({ tenantId: c.tenantId, clientId: c.clientId, actorUserId: c.staff, to: 'mai', reason: 'prueba de los toques' });
  assert.ok(r.ok && r.changed, JSON.stringify(r));
}

async function push(c: Ctx, ref: string, wamid: string, text: string, wfRef = c.wfRef): Promise<{ status: number; json: any }> {
  const res = await pushRoute(new Request('http://t/api/handoff/v1/messages', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${c.token}` },
    body: JSON.stringify({ workflow_ref: wfRef, conversation_ref: ref, sender: 'user', text, content_type: 'text', external_message_id: wamid, identity_label: 'whatsapp' }),
  }));
  return { status: res.status, json: await res.json() };
}

/** A customer who booked through this conversation: the conversation exists, the appointment is
 *  theirs (same contact) and was booked in it (source_conversation_id). */
async function bookedCustomer(c: Ctx, ref: string, o: { linkConversation?: boolean } = {}): Promise<{ conversationId: string; contactId: string; appointmentId: string }> {
  const seed = await push(c, ref, `wamid.seed.${randomUUID()}`, 'quiero una cita');
  assert.ok(seed.status === 201 || seed.status === 200, JSON.stringify(seed));
  const conversationId = seed.json.conversation.id as string;
  const contactId = (await query<{ contact_id: string }>(`SELECT contact_id FROM conversations WHERE id=$1`, [conversationId])).rows[0].contact_id;
  assert.ok(contactId, 'the CRM linked a contact');
  await query(`UPDATE contacts SET name='María López' WHERE id=$1`, [contactId]);
  const start = new Date(Date.now() + 26 * 3600_000);
  const a = await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, source_conversation_id, start_at, service_end_at, blocked_from, blocked_until,
                               service_name_snapshot, duration_min_snapshot, origin, created_by_type, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$8,$9,'Corte',60,'internal','agent','scheduled') RETURNING id`,
    [c.tenantId, c.clientId, c.siteId, c.staffA, c.serviceHaircut, contactId, o.linkConversation === false ? null : conversationId, start, new Date(start.getTime() + 3600_000)]);
  return { conversationId, contactId, appointmentId: a.rows[0].id };
}

/**
 * One n8n run for a «Confirmo» tap, node by node:
 *   «Confirmar cita (recordatorio)» → «¿Cita confirmada?»
 *     true  → «Inbox: toque del cliente» (registers the tap) → «Enviar confirmación …» (NO check: sent)
 *     false → «Contexto del botón» → ① Push (registers the tap) → «IF gate» → (false: stop)
 */
async function tapRun(c: Ctx, ref: string, wamid: string, appointmentId: string, body = '{"source":"reminder"}') {
  const res = await confirmRoute(
    new Request(`http://t/api/scheduling/v1/appointments/${appointmentId}/confirm`, {
      method: 'POST', headers: { authorization: `Bearer ${c.token}`, 'x-workflow-ref': c.wfRef, 'content-type': 'application/json' }, body,
    }),
    { params: Promise.resolve({ id: appointmentId }) },
  );
  // n8n's HTTP node with fullResponse + neverError: { body, headers, statusCode, statusMessage }.
  const confirmOutput = { body: await res.json(), headers: {}, statusCode: res.status, statusMessage: '' };
  const confirmed = passes(confirmGate(), confirmOutput);
  if (confirmed) {
    const tap = await push(c, ref, wamid, 'Confirmo'); // «Inbox: toque del cliente»
    return { confirmOutput, confirmed, registered: tap.json, gateOne: null as boolean | null, fixedTextSent: true };
  }
  // «Contexto del botón» (ported verbatim, golden-checked): the Inbox text of the tap.
  const code = confirmOutput.body && confirmOutput.body.error && confirmOutput.body.error.code;
  const { textoInbox } = buttonAgentTurn({ tap: { payload: `confirm:${appointmentId}`, text: 'Confirmo' }, confirmErrorCode: code ?? null });
  const p = await push(c, ref, wamid, textoInbox); // ① Push message + gate
  assert.ok(p.status === 201 || p.status === 200, JSON.stringify(p));
  return { confirmOutput, confirmed, registered: p.json, gateOne: passes(gateOne(), p.json), fixedTextSent: false };
}

const apptStatus = async (c: Ctx, id: string) => (await query<{ status: string }>(`SELECT status FROM appointments WHERE id=$1 AND tenant_id=$2`, [id, c.tenantId])).rows[0].status;
const taps = async (c: Ctx) => (await query<{ id: string; client_id: string; appointment_id: string; contact_id: string | null; conversation_id: string | null; thread_namespace: string; linked_message_id: string | null; action: string; source: string }>(
  `SELECT id, client_id, appointment_id, contact_id, conversation_id, thread_namespace, linked_message_id, action, source FROM assistant_reminder_taps WHERE tenant_id=$1 ORDER BY received_at`, [c.tenantId])).rows;

// ── the fixture is the real workflow ─────────────────────────────────────────────────────────────

test('fixture: the unchecked confirmation sends are guarded by statusCode === 200 over POST /confirm', () => {
  assert.equal(FIXTURE.source.id, 'QgFYQ30VWaup56zH');
  const g = confirmGate();
  assert.equal(g.reads?.node, 'Confirmar cita (recordatorio)');
  assert.equal(`${g.reads?.method} ${g.reads?.path}`, 'POST /api/scheduling/v1/appointments/:param/confirm');
  assert.equal(g.reads?.fullResponse, true);
  assert.equal(g.reads?.neverError, true);
  assert.equal(passes(g, { statusCode: 200 }), true);
  assert.equal(passes(g, { statusCode: 202 }), false);
});

// ── client on n8n / production: exactly today ───────────────────────────────────────────────────

test('client on n8n: /confirm confirms (200) and n8n sends its fixed text — no tap recorded', async () => {
  const c = await setup();
  const b = await bookedCustomer(c, '573004440001');
  const r = await tapRun(c, '573004440001', 'wamid.tap.n8n', b.appointmentId);
  assert.equal(r.confirmOutput.statusCode, 200);
  assert.equal(r.confirmed, true);
  assert.equal(r.fixedTextSent, true);
  assert.equal(await apptStatus(c, b.appointmentId), 'confirmed');
  assert.deepEqual(await taps(c), []);
});

test('production: a stored «mai» without a ready connection changes nothing — 200 and the fixed text, as today', async () => {
  const c = await setup();
  const b = await bookedCustomer(c, '573004440002');
  production();
  await query(`INSERT INTO client_assistant_settings (tenant_id, client_id, mode) VALUES ($1,$2,'mai')`, [c.tenantId, c.clientId]);
  const r = await tapRun(c, '573004440002', 'wamid.tap.prod', b.appointmentId);
  assert.equal(r.confirmOutput.statusCode, 200);
  assert.equal(r.fixedTextSent, true);
  assert.equal(await apptStatus(c, b.appointmentId), 'confirmed');
  assert.deepEqual(await taps(c), []);
});

// ── client on mai: n8n sends nothing; the engine confirms and answers ───────────────────────────

test('client on mai: 202, n8n takes the other branch, ① says «human» — no send reached, nothing confirmed by n8n', async () => {
  const c = await setup();
  const b = await bookedCustomer(c, '573005550001');
  await putOnMai(c);
  const before = getReminderTapCounters();
  const r = await tapRun(c, '573005550001', 'wamid.tap.mai', b.appointmentId);
  assert.equal(r.confirmOutput.statusCode, 202);
  assert.deepEqual(r.confirmOutput.body, { deferred_to: 'assistant' });
  assert.equal(r.confirmed, false);
  assert.equal(r.fixedTextSent, false);
  assert.equal(r.gateOne, false, '① stops the run: n8n sends nothing');
  assert.equal(r.registered.conversation.mode, 'human');
  assert.equal(await apptStatus(c, b.appointmentId), 'scheduled', 'n8n did not confirm');
  // The tap is registered as always (the Inbox shows «Confirmo»)…
  const msg = await query<{ sender: string; text: string; external_message_id: string }>(
    `SELECT sender, text, external_message_id FROM handoff_messages WHERE id=$1`, [r.registered.message_id]);
  assert.deepEqual(msg.rows[0], { sender: 'user', text: 'Confirmo', external_message_id: 'wamid.tap.mai' });
  // …and linked to the recorded tap, for the engine.
  const t = await taps(c);
  assert.equal(t.length, 1);
  assert.deepEqual({ ...t[0], id: undefined }, {
    id: undefined, client_id: c.clientId, appointment_id: b.appointmentId, contact_id: b.contactId, conversation_id: b.conversationId,
    thread_namespace: c.wfRef, linked_message_id: r.registered.message_id, action: 'confirm', source: 'n8n_bridge',
  });
  const after_ = getReminderTapCounters();
  assert.equal(after_.deferred, before.deferred + 1);
  assert.equal(after_.linked, before.linked + 1);
});

test('the engine part: confirms through the shared tool, then the fixed text in «bot», a note and no text with a person', async () => {
  const c = await setup();
  const b = await bookedCustomer(c, '573005550002');
  await putOnMai(c);
  await tapRun(c, '573005550002', 'wamid.tap.engine', b.appointmentId);
  const [tap] = await taps(c);
  // The engine confirms the linked tap with the same function n8n's route uses.
  const scope = { tenantId: c.tenantId, clientId: c.clientId, workflowRef: c.wfRef };
  const out = await confirmAppointmentTool(scope, { appointmentId: tap.appointment_id, bodyText: '{"source":"reminder"}' });
  assert.ok(out.ok, JSON.stringify(out));
  assert.equal(await apptStatus(c, b.appointmentId), 'confirmed');
  const ev = await query<{ detail: Record<string, unknown> }>(`SELECT detail FROM appointment_events WHERE appointment_id=$1 AND event_type='appointment_confirmed'`, [b.appointmentId]);
  assert.equal(ev.rows[0].detail.reason, REMINDER_CONFIRM_REASON);
  const appointment = (out.body as { appointment: { contact: { name: string }; start_label: string } }).appointment;

  const bot = planReminderTap({ conversationMode: 'bot', tapText: 'Confirmo', confirmation: { ok: true, appointment } });
  assert.equal(bot.fixedReply, confirmationReply(appointment), 'the same text n8n sends today');
  assert.match(bot.fixedReply ?? '', /^¡Gracias, María! Te esperamos a las /);
  assert.equal(bot.internalNote, null);
  assert.equal(bot.agentTurn, null);

  for (const mode of ['human', 'pending'] as const) {
    const p = planReminderTap({ conversationMode: mode, tapText: 'Confirmo', confirmation: { ok: true, appointment } });
    assert.equal(p.confirm, true);
    assert.equal(p.fixedReply, null, `${mode}: no automatic text`);
    assert.equal(p.agentTurn, null);
    assert.match(p.internalNote ?? '', /^El cliente confirmó su cita \(.+\) desde el recordatorio\. No se envió respuesta automática/);
  }
});

test('client on mai: validation still answers 400 (nothing deferred, nothing recorded)', async () => {
  const c = await setup();
  await putOnMai(c);
  const bad = await confirmRoute(new Request('http://t/api/scheduling/v1/appointments/not-a-uuid/confirm', {
    method: 'POST', headers: { authorization: `Bearer ${c.token}`, 'x-workflow-ref': c.wfRef }, body: '',
  }), { params: Promise.resolve({ id: 'not-a-uuid' }) });
  assert.equal(bad.status, 400);
  const b = await bookedCustomer(c, '573005550003');
  const r = await tapRun(c, '573005550003', 'wamid.tap.badbody', b.appointmentId, '{"source":"otra"}');
  assert.equal(r.confirmOutput.statusCode, 400);
  assert.deepEqual(await taps(c), []);
});

test('linking: by contact when the appointment was not booked in this conversation; once per tap; a duplicate wamid links nothing', async () => {
  const c = await setup();
  const b = await bookedCustomer(c, '573006660001', { linkConversation: false });
  await putOnMai(c);
  const r = await tapRun(c, '573006660001', 'wamid.tap.contact', b.appointmentId);
  let t = await taps(c);
  assert.equal(t[0].conversation_id, null);
  assert.equal(t[0].linked_message_id, r.registered.message_id, 'matched by contact');
  // n8n retries the same push (same wamid): a duplicate — no second link, no error.
  const dup = await push(c, '573006660001', 'wamid.tap.contact', 'Confirmo');
  assert.equal(dup.json.message_id, r.registered.message_id);
  // A later text from the customer is not a tap.
  await push(c, '573006660001', 'wamid.later', 'gracias');
  t = await taps(c);
  assert.equal(t.length, 1);
  assert.equal(t[0].linked_message_id, r.registered.message_id);
});

test('linking is scoped: another conversation, another namespace, or a stale tap never links', async () => {
  const c = await setup();
  const b = await bookedCustomer(c, '573007770001');
  // Another workflow (namespace) of the OTHER client in the same tenant, same customer phone.
  const otherWf = `wf-${randomUUID()}`;
  await seedWorkflow(c.tenantId, c.otherClientId, otherWf, c.connectionId);
  await setClientModuleEnabled({ tenantId: c.tenantId, clientId: c.otherClientId, moduleKey: 'inbox', enabled: true });
  await putOnMai(c);
  await confirmRoute(new Request(`http://t/api/scheduling/v1/appointments/${b.appointmentId}/confirm`, {
    method: 'POST', headers: { authorization: `Bearer ${c.token}`, 'x-workflow-ref': c.wfRef }, body: '{"source":"reminder"}',
  }), { params: Promise.resolve({ id: b.appointmentId }) });
  // A text from a different customer of the same namespace: not theirs.
  await push(c, '573007779999', 'wamid.stranger', 'Confirmo');
  // The same phone in the other namespace: not this namespace.
  await push(c, '573007770001', 'wamid.othernamespace', 'Confirmo', otherWf);
  let [t] = await taps(c);
  assert.equal(t.linked_message_id, null);
  // Older than the window: never linked.
  await query(`UPDATE assistant_reminder_taps SET received_at = now() - make_interval(mins => $2) WHERE id=$1`, [t.id, TAP_LINK_WINDOW_MINUTES + 1]);
  await push(c, '573007770001', 'wamid.late', 'Confirmo');
  [t] = await taps(c);
  assert.equal(t.linked_message_id, null);
});

test('client on mai, unknown appointment id: still deferred (202), recorded without contact; the engine\'s confirmation refuses it', async () => {
  const c = await setup();
  await bookedCustomer(c, '573008880001');
  await putOnMai(c);
  const ghost = randomUUID();
  const r = await tapRun(c, '573008880001', 'wamid.tap.ghost', ghost);
  assert.equal(r.confirmOutput.statusCode, 202);
  assert.equal(r.gateOne, false);
  const [t] = await taps(c);
  assert.equal(t.contact_id, null);
  assert.equal(t.linked_message_id, null, 'no contact or booking conversation to match by');
  const out = await confirmAppointmentTool({ tenantId: c.tenantId, clientId: c.clientId, workflowRef: c.wfRef }, { appointmentId: ghost, bodyText: '{"source":"reminder"}' });
  assert.equal(out.ok, false);
  const code = (out.body as { error: { code: string } }).error.code;
  assert.equal(code, 'appointment_not_found');
  const bot = planReminderTap({ conversationMode: 'bot', tapText: 'Confirmo', confirmation: { ok: false, code } });
  assert.match(bot.agentTurn ?? '', /no se pudo confirmar: no encontramos esa cita en la agenda\./);
  const human = planReminderTap({ conversationMode: 'human', tapText: 'Confirmo', confirmation: { ok: false, code } });
  assert.equal(human.fixedReply, null);
  assert.equal(human.agentTurn, null);
  assert.match(human.internalNote ?? '', /no se pudo confirmar: no encontramos esa cita en la agenda\. No se envió respuesta automática/);
});

// ── the fail-safe: /confirm cannot read the switch and confirms as today ───────────────────────

/** n8n's «Inbox: toque del cliente» / ① registration, through the shared registration (the same
 *  function the route calls), so the engine hook's answer is visible. */
async function register(c: Ctx, ref: string, wamid: string, text: string, sender: 'user' | 'bot' = 'user') {
  const r = await registerInboundMessage({
    tenantId: c.tenantId, clientId: c.clientId, threadNamespace: c.wfRef, conversationRef: ref, sender, text,
    contentType: 'text', contentDetail: null, externalMessageId: wamid, occurredAt: new Date(), metadata: null, identityLabel: 'whatsapp',
  });
  assert.ok(r.ok, JSON.stringify(r));
  return r;
}
/** /confirm with the routing read FAILING for real (the real assistantRoutingForNamespace, whose
 *  query fails on a malformed tenant → its own fail-safe: n8n answers). */
async function confirmWithUnreadableSwitch(c: Ctx, appointmentId: string) {
  const out = await confirmFromN8nTool({ tenantId: c.tenantId, clientId: c.clientId, workflowRef: c.wfRef },
    { appointmentId, bodyText: '{"source":"reminder"}' },
    { routing: (_tenant, namespace) => assistantRoutingForNamespace('not-a-uuid', namespace) });
  assert.ok(out.ok && !out.accepted && !out.created, JSON.stringify(out));
  return { body: out.body, headers: {}, statusCode: 200, statusMessage: '' }; // what n8n's node sees
}

test('client on mai, /confirm cannot read the switch: it confirms as today, n8n sends its text — and the engine does NOT answer that tap', async () => {
  const c = await setup();
  const ref = '573009990001';
  const b = await bookedCustomer(c, ref);
  await putOnMai(c);
  const failuresBefore = getBridgeCounters().readFailures;
  const confirmOutput = await confirmWithUnreadableSwitch(c, b.appointmentId);
  assert.equal(getBridgeCounters().readFailures, failuresBefore + 1, 'the routing read really failed');
  assert.equal(passes(confirmGate(), confirmOutput), true, 'n8n takes the fixed-text branch and sends it');
  assert.equal(await apptStatus(c, b.appointmentId), 'confirmed');
  assert.deepEqual(await taps(c), [], '/confirm itself wrote no tap');

  // «Inbox: toque del cliente»: the registration reads the switch fine → MAI.
  const tap = await register(c, ref, 'wamid.tap.failsafe', 'Confirmo');
  assert.equal(tap.assistant.routing.relay, true);
  assert.deepEqual(tap.assistant.engine, { triggered: false, reason: 'answered_by_n8n', reminderTap: { tapId: (await taps(c))[0].id, appointmentId: b.appointmentId, action: 'confirm' } });
  const [row] = await query<{ outcome: string; linked_message_id: string; appointment_id: string }>(
    `SELECT outcome, linked_message_id, appointment_id FROM assistant_reminder_taps WHERE tenant_id=$1`, [c.tenantId]).then((r) => r.rows);
  assert.deepEqual(row, { outcome: 'answered_by_n8n', linked_message_id: tap.message.id, appointment_id: b.appointmentId });

  // «Inbox: respuesta de confirmación» (bot) and an n8n retry of the tap: nothing for the engine.
  assert.equal((await register(c, ref, 'wamid.reply.failsafe', '¡Gracias, María!', 'bot')).assistant.engine.reason, 'not_customer_text');
  assert.equal((await register(c, ref, 'wamid.tap.failsafe', 'Confirmo')).assistant.engine.reason, 'duplicate');
  // The customer's NEXT text is a normal one: the engine answers it (claimed once only).
  assert.equal((await register(c, ref, 'wamid.after.failsafe', '¿puedo llegar 10 min antes?')).assistant.engine.triggered, true, 'a normal text: the engine queues its turn (saas-3.4a)');
  assert.equal((await taps(c)).length, 1);
});

test('the engine\'s own confirmation of a deferred tap is never taken for an n8n answer', async () => {
  const c = await setup();
  const ref = '573009990002';
  const b = await bookedCustomer(c, ref);
  await putOnMai(c);
  const r = await tapRun(c, ref, 'wamid.tap.deferred2', b.appointmentId);
  assert.equal(r.confirmOutput.statusCode, 202);
  // saas-3.4a: the deferred tap's registration queued the engine's turn (3.4b confirms and answers it).
  const [tapRow] = await taps(c);
  const waiting = (await query<{ inbound_message_ids: string[] }>(`SELECT inbound_message_ids FROM agent_turns WHERE tenant_id=$1 AND status='waiting'`, [c.tenantId])).rows;
  assert.deepEqual(waiting.map((w) => w.inbound_message_ids), [[tapRow.linked_message_id]]);
  // The engine confirms (same shared tool — today it also stamps «n8n» with the reminder reason).
  const out = await confirmAppointmentTool({ tenantId: c.tenantId, clientId: c.clientId, workflowRef: c.wfRef }, { appointmentId: b.appointmentId, bodyText: '{"source":"reminder"}' });
  assert.ok(out.ok);
  // The customer writes again right away: a normal text for the engine, not «answered by n8n».
  assert.equal((await register(c, ref, 'wamid.after.deferred2', 'gracias')).assistant.engine.triggered, true, 'a normal text: the engine queues its turn (saas-3.4a)');
  assert.deepEqual((await taps(c)).map((t) => t.linked_message_id === null), [false]);
});

test('an n8n reminder confirmation older than the window, another customer, or a client on n8n never silences the engine', async () => {
  const c = await setup();
  const ref = '573009990003';
  const b = await bookedCustomer(c, ref);
  await putOnMai(c);
  await confirmWithUnreadableSwitch(c, b.appointmentId);
  // Another customer of the same namespace writes «Confirmo»: not theirs.
  assert.equal((await register(c, '573009999999', 'wamid.stranger.fs', 'Confirmo')).assistant.engine.triggered, true, 'a normal text: the engine queues its turn (saas-3.4a)');
  // The confirmation is older than the window: not this text's.
  await query(`UPDATE appointment_events SET created_at = now() - make_interval(mins => $2) WHERE appointment_id=$1`, [b.appointmentId, TAP_LINK_WINDOW_MINUTES + 1]);
  assert.equal((await register(c, ref, 'wamid.late.fs', 'Confirmo')).assistant.engine.triggered, true, 'a normal text: the engine queues its turn (saas-3.4a)');
  assert.deepEqual(await taps(c), []);
  // A client on n8n: the hook stops before looking (nothing written, n8n answers as always).
  const n = await setup();
  const nb = await bookedCustomer(n, '573009990004');
  await confirmWithUnreadableSwitch(n, nb.appointmentId);
  assert.deepEqual((await register(n, '573009990004', 'wamid.n8n.fs', 'Confirmo')).assistant.engine, { triggered: false, reason: 'not_on_mai' });
  assert.deepEqual(await taps(n), []);
});

test('pending shared connection keeps /confirm and the corresponding n8n response together', async () => {
  const c = await setup();
  const ref = '573000001105';
  const b = await bookedCustomer(c, ref);
  await putOnMai(c);
  await query('UPDATE inbox_channel_accounts SET thread_namespace=$1 WHERE tenant_id=$2', [c.wfRef, c.tenantId]);
  const r = await tapRun(c, ref, 'wamid.pending.confirm', b.appointmentId);
  assert.equal(r.confirmOutput.statusCode, 200);
  assert.equal(r.fixedTextSent, true);
  assert.equal(await apptStatus(c, b.appointmentId), 'confirmed');
  const recorded = await taps(c);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].linked_message_id, r.registered.message_id);
  assert.equal((await query('SELECT 1 FROM agent_turns WHERE tenant_id=$1', [c.tenantId])).rowCount, 0);
  await query("UPDATE inbox_channel_accounts SET thread_namespace=NULL WHERE tenant_id=$1", [c.tenantId]);
  const next = await register(c, ref, 'wamid.after.pending', 'Hola');
  assert.equal(next.assistant.engine.triggered, true, 'the pending tap cannot consume the next text');
});
