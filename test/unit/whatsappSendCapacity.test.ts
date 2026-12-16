import { strict as assert } from 'node:assert';
import { describe, test } from 'node:test';
import type { ConnectionGraph, GraphResult } from '../../src/connections/graph.js';
import { deliveryFailure, evaluateHealthStatus, runChecksOneToFive, sendTestMessage } from '../../src/connections/checks.js';
import { CHECK_FIX, ownerSendNotice, SEND_CAPACITY_STAFF } from '../../src/connections/types.js';

/**
 * saas-ES follow-up — the sending capacity (Meta's health_status) and the delivery receipts of a
 * test send. Found in the staging sandbox on 2026-12-16: checks 1–5 passed, the test was accepted and
 * Meta failed it a second later because the business skipped the payment method.
 */

const APP = '1308753707747423';
const WABA = '30176898751998327';
const PHONE = '1495614596970026';

/** The exact shape Meta returned for the sandbox number (ids kept, nothing secret in it). */
const SANDBOX_HEALTH = {
  health_status: {
    can_send_message: 'BLOCKED',
    entities: [
      { entity_type: 'PHONE_NUMBER', id: PHONE, can_send_message: 'AVAILABLE', can_receive_call_sip: 'BLOCKED',
        errors: [{ error_code: 138024, error_description: 'WhatsApp Business calling cannot use SIP because it is not enabled', possible_solution: 'Configure SIP' }] },
      { entity_type: 'WABA', id: WABA, can_send_message: 'BLOCKED',
        errors: [{ error_code: 141006, error_description: 'There is an error with the payment method. This will block business initiated conversations.', possible_solution: 'Add a new payment method.' }] },
      { entity_type: 'BUSINESS', id: '1008279641950959', can_send_message: 'LIMITED',
        errors: [{ error_code: 141010, error_description: 'The Business has not passed business verification.', possible_solution: 'Verify.' }] },
      { entity_type: 'APP', id: APP, can_send_message: 'AVAILABLE', can_receive_call_sip: 'BLOCKED', errors: [{ error_code: 138025, error_description: 'SIP' }] },
    ],
  },
};

describe('evaluateHealthStatus: Meta health_status → the stored capacity', () => {
  test('the sandbox: blocked for the payment method; calling/SIP errors on entities that can send are ignored', () => {
    const c = evaluateHealthStatus(SANDBOX_HEALTH)!;
    assert.equal(c.code, 'payment_method');
    assert.deepEqual(c.errors.map((e) => [e.entity, e.code]), [['WABA', 141006], ['BUSINESS', 141010]]);
    assert.ok(!JSON.stringify(c).includes('SIP'));
  });
  test('AVAILABLE → nothing to say; LIMITED → limited; BLOCKED without a payment error → blocked', () => {
    assert.deepEqual(evaluateHealthStatus({ health_status: { can_send_message: 'AVAILABLE', entities: [] } }), { code: null, errors: [] });
    assert.equal(evaluateHealthStatus({ health_status: { can_send_message: 'LIMITED', entities: [{ entity_type: 'BUSINESS', can_send_message: 'LIMITED', errors: [{ error_code: 141010 }] }] } })!.code, 'limited');
    assert.equal(evaluateHealthStatus({ health_status: { can_send_message: 'BLOCKED', entities: [{ entity_type: 'WABA', can_send_message: 'BLOCKED', errors: [{ error_code: 141999 }] }] } })!.code, 'blocked');
    // A payment code on an entity that is only LIMITED is not «blocked for payment».
    assert.equal(evaluateHealthStatus({ health_status: { can_send_message: 'BLOCKED', entities: [{ entity_type: 'WABA', can_send_message: 'LIMITED', errors: [{ error_code: 141006 }] }] } })!.code, 'blocked');
  });
  test('anything unreadable is unknown (null), never a guess', () => {
    assert.equal(evaluateHealthStatus({}), null);
    assert.equal(evaluateHealthStatus({ health_status: { can_send_message: 'MAYBE' } }), null);
    assert.equal(evaluateHealthStatus({ health_status: 'BLOCKED' }), null);
  });
  test('descriptions are capped and at most 10 errors are kept', () => {
    const many = { health_status: { can_send_message: 'BLOCKED', entities: Array.from({ length: 4 }, () => ({ entity_type: 'WABA', can_send_message: 'BLOCKED', errors: Array.from({ length: 5 }, () => ({ error_code: 1, error_description: 'x'.repeat(900) })) })) } };
    const c = evaluateHealthStatus(many)!;
    assert.equal(c.errors.length, 10);
    assert.ok(c.errors.every((e) => (e.description ?? '').length === 300));
  });
});

// ── checks: the capacity never fails a check, but it is said and kept ──────────────────────────────

function fakeGraph(health: GraphResult): { graph: ConnectionGraph; gets: string[] } {
  const gets: string[] = [];
  const ok = (body: Record<string, unknown>): GraphResult => ({ ok: true, status: 200, body } as GraphResult);
  const graph: ConnectionGraph = {
    async debugToken() {
      return ok({ data: { is_valid: true, app_id: APP, type: 'SYSTEM_USER', expires_at: 0, scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'] } });
    },
    async get(path, params) {
      gets.push(`${path}?${params?.fields ?? ''}`);
      if (path === WABA) return ok({ id: WABA, name: 'Sandbox Messaging Account' });
      if (path === `${WABA}/phone_numbers`) return ok({ data: [{ id: PHONE }] });
      if (path === PHONE && params?.fields === 'is_on_biz_app') return ok({ is_on_biz_app: false });
      if (path === PHONE && params?.fields === 'health_status') return health;
      if (path === PHONE) return ok({ display_phone_number: '+1 555-640-1727', verified_name: 'Test Number', quality_rating: 'GREEN', platform_type: 'CLOUD_API', status: 'CONNECTED' });
      if (path === `${WABA}/subscribed_apps`) return ok({ data: [{ whatsapp_business_api_data: { id: APP }, override_callback_uri: 'https://mai.example/api/inbox-channels/meta' }] });
      if (path === `${WABA}/message_templates`) return ok({ data: [{ name: 'hello_world', language: 'en_US', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hello World' }] }] });
      return { ok: false, kind: 'graph', status: 400, code: 100 } as GraphResult;
    },
    async post() { return { ok: false, kind: 'graph', status: 400, code: 100 } as GraphResult; },
    async appSubscriptions() { return ok({ data: [] }); },
  };
  return { graph, gets };
}

describe('checks 1–5 with the sending capacity', () => {
  test('blocked for payment: the checks still pass (replies work), check 3 warns in staff words, facts keep it', async () => {
    const { graph, gets } = fakeGraph({ ok: true, status: 200, body: SANDBOX_HEALTH } as GraphResult);
    const run = await runChecksOneToFive({ graph, appId: APP, wabaId: WABA, phoneNumberId: PHONE, subscribe: false });
    assert.equal(run.passed, true);
    assert.equal(run.facts.sendCapacity!.code, 'payment_method');
    const c3 = run.results[2];
    assert.equal(c3.status, 'ok');
    assert.equal(c3.code, 'number_ok', 'the check code is unchanged');
    assert.equal(c3.detail.warning, true);
    assert.equal(c3.detail.sendCapacity, 'payment_method');
    assert.match(c3.reason, /método de pago/);
    assert.ok(gets.includes(`${PHONE}?health_status`), 'one extra, separate read');
  });
  test('a Meta that does not know health_status (or fails) changes nothing: passed, capacity unknown, no warning', async () => {
    const { graph } = fakeGraph({ ok: false, kind: 'graph', status: 400, code: 100 } as GraphResult);
    const run = await runChecksOneToFive({ graph, appId: APP, wabaId: WABA, phoneNumberId: PHONE, subscribe: false });
    assert.equal(run.passed, true);
    assert.equal(run.facts.sendCapacity, null);
    assert.equal(run.results[2].detail.warning, undefined);
    assert.equal(run.results[2].detail.sendCapacity, undefined);
  });
  test('available: «available» in the detail, no warning', async () => {
    const { graph } = fakeGraph({ ok: true, status: 200, body: { health_status: { can_send_message: 'AVAILABLE', entities: [] } } } as GraphResult);
    const run = await runChecksOneToFive({ graph, appId: APP, wabaId: WABA, phoneNumberId: PHONE, subscribe: false });
    assert.equal(run.results[2].detail.sendCapacity, 'available');
    assert.equal(run.results[2].detail.warning, undefined);
  });
});

// ── delivery failures ──────────────────────────────────────────────────────────────────────────────

describe('deliveryFailure / sendTestMessage: Meta message error codes', () => {
  test('131042 (payment) at send time and in a failed receipt map to payment_method, with a staff fix', async () => {
    const f = deliveryFailure(131042);
    assert.equal(f.code, 'payment_method');
    assert.match(f.reason, /código 131042/);
    assert.match(f.reason, /método de pago/);
    assert.ok(CHECK_FIX.payment_method);
    const graph = { post: async () => ({ ok: false, kind: 'graph', status: 400, code: 131042 }) } as unknown as ConnectionGraph;
    const r = await sendTestMessage(graph, PHONE, { kind: 'template', to: '573001112233', name: 'hello_world', language: 'en_US' });
    assert.deepEqual([r.outcome, 'code' in r ? r.code : null], ['rejected', 'payment_method']);
  });
  test('known codes keep their MAI code; an unknown one says Meta\'s number; none says no number', () => {
    assert.equal(deliveryFailure(131026).code, 'undeliverable');
    assert.equal(deliveryFailure(131049).code, 'meta_held_back');
    assert.equal(deliveryFailure(131050).code, 'recipient_opted_out');
    assert.deepEqual(deliveryFailure(130472), { code: 'delivery_failed', reason: 'Meta lo aceptó, pero informó que no lo entregó (código 130472).' });
    assert.deepEqual(deliveryFailure(null), { code: 'delivery_failed', reason: 'Meta lo aceptó, pero informó que no lo entregó.' });
    for (const code of ['delivery_failed', 'meta_held_back', 'recipient_opted_out']) assert.ok(CHECK_FIX[code], `a staff fix for ${code}`);
  });
});

// ── the Dueño's words ─────────────────────────────────────────────────────────────────────────────

describe('ownerSendNotice: plain words and what to do, only when Meta blocks', () => {
  const JARGON = /token|WABA|API|health|141\d{3}|131\d{3}|Graph|BLOCKED|plantilla/i;
  /** What the Dueño reads (the `kind` key is a machine value, not shown). */
  const shown = (n: { title: string; what: string; steps: string[]; impact: string }) => JSON.stringify([n.title, n.what, n.steps, n.impact]);
  test('payment method: title, what, three steps ending in «Ya lo agregué», impact; self-service; no jargon', () => {
    const n = ownerSendNotice('payment_method')!;
    assert.equal(n.kind, 'payment_method');
    assert.equal(n.selfService, true);
    assert.equal(n.steps.length, 3);
    assert.match(n.steps.join(' '), /Agregar método de pago/);
    assert.match(n.steps[2], /Ya lo agregué/);
    assert.match(n.impact, /responder a los clientes que te escriban/);
    assert.match(n.impact, /recordatorios/);
    assert.ok(!JARGON.test(shown(n)), shown(n));
  });
  test('another block: contact MAI (not self-service); limited or nothing → no notice for the Dueño', () => {
    const n = ownerSendNotice('blocked')!;
    assert.equal(n.selfService, false);
    assert.match(n.steps[0], /equipo de MAI/);
    assert.ok(!JARGON.test(shown(n)), shown(n));
    assert.equal(ownerSendNotice('limited'), null);
    assert.equal(ownerSendNotice(null), null);
    assert.equal(ownerSendNotice('something_new'), null);
  });
  test('staff words exist for every stored capacity', () => {
    for (const code of ['payment_method', 'blocked', 'limited'] as const) assert.ok(SEND_CAPACITY_STAFF[code]);
  });
});
