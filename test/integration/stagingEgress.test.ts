import { strict as assert } from 'node:assert';
import { after, afterEach, before, test } from 'node:test';
import { query, withTransaction } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { STAGING_BLOCKED_MESSAGE } from '../../src/egress.js';
import { emitOutboundEvent } from '../../src/outbound/emit.js';
import { runFanoutOnce } from '../../src/outbound/fanout.js';
import { runDispatchOnce, type DispatchDeps } from '../../src/outbound/dispatch.js';
import { fieldKeysOf } from '../../src/outbound/registry.js';
import type { TransportRequest } from '../../src/outbound/transport.js';
import { cleanupTenant, closeDb, seedScenario, type Scenario } from './fixtures.js';

/**
 * ops-1 §1 — the staging kill switch on the paths that keep a RECORD: an outbound delivery is marked
 * «Bloqueado: entorno de pruebas» with no request made; a handoff reply comes back rejected with that
 * reason (sendActions stores it on the message); email is recorded, never sent. With MAI_ENV unset,
 * the very same calls behave as before. (Pure policy + the other chokepoints: test/unit/stagingEgress.)
 */

const { sendToWebhook } = await import('../../web/lib/sendToWebhook.js');
const { sendEmail, recordedEmails, clearRecordedEmails } = await import('../../web/lib/email.js');

let s: Scenario;
after(async () => {
  if (s) await cleanupTenant(s.tenantId);
  await closeDb();
});
before(async () => {
  s = await seedScenario({ enableScheduling: true });
});
afterEach(() => {
  delete process.env.MAI_ENV;
  delete process.env.STAGING_EGRESS_ALLOW;
});

function fakeDeps() {
  const calls: TransportRequest[] = [];
  const deps: DispatchDeps = {
    transport: async (req) => {
      calls.push(req);
      return { kind: 'response', status: 200, retryAfter: null, body: '{}', latencyMs: 5 };
    },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    now: () => new Date(),
    random: () => 0.5,
  };
  return { deps, calls };
}

/** A fresh destination + trigger + one due delivery for it. */
async function dueDelivery(url: string): Promise<string> {
  // Only this test's trigger fans out the event.
  await query(`UPDATE outbound_triggers SET enabled = false WHERE tenant_id = $1`, [s.tenantId]);
  const dst = await query<{ id: string }>(
    `INSERT INTO outbound_destinations (tenant_id, client_id, name, url, secret_encrypted, status)
     VALUES ($1, $2, 'n8n', $3, $4, 'active') RETURNING id`,
    [s.tenantId, s.clientId, url, encrypt('whsec_ops1_test_secret_0000000000000000')],
  );
  await query(
    `INSERT INTO outbound_triggers (tenant_id, client_id, name, enabled, kind, event_type, filters, fields, destination_id)
     VALUES ($1, $2, 'T', true, 'event', 'appointment.created', '{}', $3, $4)`,
    [s.tenantId, s.clientId, fieldKeysOf('appointment.created'), dst.rows[0].id],
  );
  await runFanoutOnce({ tenantId: s.tenantId });
  await withTransaction((c) =>
    emitOutboundEvent(c, {
      tenantId: s.tenantId,
      clientId: s.clientId,
      type: 'appointment.created',
      entityType: 'appointment',
      entityId: `e-${dst.rows[0].id}`,
      snapshot: { 'appointment.id': 'x' },
      source: 'agenda',
      isTestData: false,
    }),
  );
  await runFanoutOnce({ tenantId: s.tenantId });
  return dst.rows[0].id;
}

async function deliveryOf(destinationId: string) {
  const r = await query<{ status: string; last_error: string | null }>(`SELECT status, last_error FROM outbound_deliveries WHERE destination_id = $1`, [destinationId]);
  assert.equal(r.rows.length, 1);
  return r.rows[0];
}

test('outbound delivery in staging: no request, recorded as failed with «Bloqueado: entorno de pruebas»', async () => {
  process.env.MAI_ENV = 'staging';
  const dst = await dueDelivery('https://hooks.example.com/mai');
  const { deps, calls } = fakeDeps();
  await runDispatchOnce(deps, { tenantId: s.tenantId, awaitSends: true });
  assert.equal(calls.length, 0, 'nothing left the process');
  assert.deepEqual(await deliveryOf(dst), { status: 'failed', last_error: STAGING_BLOCKED_MESSAGE });
  const attempts = await query<{ error: string }>(`SELECT a.error FROM outbound_delivery_attempts a JOIN outbound_deliveries d ON d.id = a.delivery_id WHERE d.destination_id = $1`, [dst]);
  assert.deepEqual(attempts.rows.map((r) => r.error), [STAGING_BLOCKED_MESSAGE], 'the attempt log shows the reason');
});

test('outbound delivery in staging to an allow-listed test receiver is sent on purpose', async () => {
  process.env.MAI_ENV = 'staging';
  process.env.STAGING_EGRESS_ALLOW = 'n8n-test.example.com';
  const dst = await dueDelivery('https://n8n-test.example.com/webhook/mai');
  const { deps, calls } = fakeDeps();
  await runDispatchOnce(deps, { tenantId: s.tenantId, awaitSends: true });
  assert.equal(calls.length, 1);
  assert.equal((await deliveryOf(dst)).status, 'succeeded');
});

test('outbound delivery with MAI_ENV unset: sent exactly as before', async () => {
  const dst = await dueDelivery('https://hooks2.example.com/mai');
  const { deps, calls } = fakeDeps();
  await runDispatchOnce(deps, { tenantId: s.tenantId, awaitSends: true });
  assert.equal(calls.length, 1);
  assert.equal((await deliveryOf(dst)).status, 'succeeded');
});

test('handoff reply in staging: rejected with the reason, no request; unchanged when unset', async () => {
  const real = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ status: 'sent', external_message_id: 'wamid.1' }), { status: 200 });
  }) as typeof fetch;
  try {
    const body = {
      type: 'handoff.send_message' as const,
      idempotency_key: 'k',
      workflow_ref: 'w',
      conversation_ref: 'c',
      text: 'hola',
      agent: { id: 'a', name: null },
    };
    process.env.MAI_ENV = 'staging';
    assert.deepEqual(await sendToWebhook({ url: 'https://n8n.gallery.example/webhook/reply', secret: 's', body }), {
      kind: 'rejected',
      code: 'STAGING_BLOCKED',
      detail: STAGING_BLOCKED_MESSAGE,
    });
    assert.deepEqual(urls, []);
    delete process.env.MAI_ENV;
    assert.equal((await sendToWebhook({ url: 'https://n8n.gallery.example/webhook/reply', secret: 's', body })).kind, 'sent');
    assert.equal(urls.length, 1);
  } finally {
    globalThis.fetch = real;
  }
});

test('email in staging: recorded with reason "staging", never sent, reported as not configured', async () => {
  clearRecordedEmails();
  const real = globalThis.fetch;
  let reached = 0;
  globalThis.fetch = (async () => {
    reached += 1;
    throw new Error('email must never reach the network');
  }) as typeof fetch;
  try {
    process.env.MAI_ENV = 'staging';
    const r = await sendEmail({ to: 'owner@gallery.example', subject: 'Invitación', html: '<a href="https://x">x</a>' });
    assert.deepEqual(r, { ok: false, error: STAGING_BLOCKED_MESSAGE, code: 'not_configured' });
    assert.equal(recordedEmails().at(-1)?.reason, 'staging');
    assert.equal(reached, 0);
    delete process.env.MAI_ENV;
    const t = await sendEmail({ to: 'owner@gallery.example', subject: 'x', html: 'x' });
    assert.equal(t.ok, true, 'unset: the test-run stub behaves exactly as before');
    assert.equal(recordedEmails().at(-1)?.reason, 'test');
  } finally {
    globalThis.fetch = real;
  }
});
