import { strict as assert } from 'node:assert';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { after, before, test } from 'node:test';
import { query } from '../../src/db/client.js';
import {
  activatePendingSecret,
  deleteWebhook,
  discardPendingSecret,
  getWebhookForWorkflow,
  getWebhookStatus,
  listWebhookAudit,
  prepareWebhookSecret,
  recentHumanReplies,
  revealWebhookSecret,
  setWebhookEnabled,
  upsertWebhook,
} from '../../src/db/repositories/webhooks.js';
import { claimFailedMessageForRetry, insertMessage, updateMessageDelivery } from '../../src/db/repositories/handoff.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';

/**
 * saas-2.8 — the human-reply secret rotates in TWO steps with no overlap (operator decision
 * 2026-12-08): Gallery's n8n node «Verificar firma HMAC» compares the WHOLE X-Handoff-Signature
 * header with one `sha256=<hex>`, so two signatures can never both verify. Proven here against a
 * receiver that copies that node's logic, including its quirk of answering HTTP 200 with the text
 * "invalid signature" (its «Responder: 401» node has no status code set).
 */

const { sendToWebhook, INVALID_SIGNATURE_CODE } = await import('../../web/lib/sendToWebhook.js');

const WF = 'wf-rotation';
const URL_ = 'https://n8n.gallery.example/webhook/gallery-handoff-send';
let s: Scenario;
let actor: string;

before(async () => {
  s = await seedScenario();
  actor = await seedMember(s.tenantId, { role: 'owner' });
});
after(async () => {
  if (s) await cleanupTenant(s.tenantId);
  await closeDb();
});

/** The exported n8n verifier, as a fake fetch: one secret, exact whole-header compare. */
function n8nReceiver(secret: string, opts: { invalidStatus?: number } = {}) {
  const seen: { valid: boolean }[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const received = headers['x-handoff-signature'] || headers['X-Handoff-Signature'] || '';
    const raw = Buffer.from(String(init.body), 'utf8');
    const expected = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
    const a = Buffer.from(received);
    const b = Buffer.from(expected);
    const valid = a.length === b.length && timingSafeEqual(a, b);
    seen.push({ valid });
    if (!valid) return new Response('invalid signature', { status: opts.invalidStatus ?? 200 });
    return new Response(JSON.stringify({ status: 'sent', external_message_id: 'wamid.TEST' }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

const body = {
  type: 'handoff.send_message' as const,
  idempotency_key: '00000000-0000-4000-8000-000000000001',
  workflow_ref: WF,
  conversation_ref: 'ref-1',
  text: 'hola',
  agent: { id: 'u', name: null },
};

/** Sign with what MAI would use NOW and deliver to a receiver holding `receiverSecret`. */
async function deliverTo(receiverSecret: string, opts: { invalidStatus?: number } = {}) {
  const current = await getWebhookForWorkflow(s.tenantId, WF);
  assert.ok(current);
  const { fetchImpl } = n8nReceiver(receiverSecret, opts);
  const real = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await sendToWebhook({ url: current.url, secret: current.secret, body });
  } finally {
    globalThis.fetch = real;
  }
}

test('prepare → activate: MAI signs with the current secret until activation, then only the new one', async () => {
  const created = await upsertWebhook({ tenantId: s.tenantId, n8nWorkflowId: WF, url: URL_, actor: { userId: actor } });
  const oldSecret = created.createdSecret!;
  assert.match(oldSecret, /^whs_/);

  const prepared = await prepareWebhookSecret(s.tenantId, WF, { userId: actor });
  assert.ok(prepared);
  const newSecret = prepared.secret;
  assert.notEqual(newSecret, oldSecret);

  // Prepared, not active: still signs with the old one. n8n with the old value accepts it;
  // n8n already holding the new value would refuse (that is why n8n is saved AFTER «Activar»).
  assert.equal((await getWebhookForWorkflow(s.tenantId, WF))!.secret, oldSecret, 'the pending secret never signs');
  assert.equal((await deliverTo(oldSecret)).kind, 'sent');
  assert.deepEqual(await deliverTo(newSecret), {
    kind: 'rejected',
    code: INVALID_SIGNATURE_CODE,
    detail: 'El flujo rechazó la firma: la clave de n8n no coincide con la de MAI. No se envió; usa «Reintentar».',
  });
  const st = await getWebhookStatus(s.tenantId, WF);
  assert.ok(st?.pending_secret_created_at, 'the card knows a secret is prepared');
  assert.equal(st?.secret_rotated_at, null);

  const activated = await activatePendingSecret(s.tenantId, WF, { userId: actor }, { human_replies_last_30m: 0 });
  assert.equal(activated.ok, true);

  // Active: the new one is accepted, the old one refused from that instant (no overlap).
  assert.equal((await getWebhookForWorkflow(s.tenantId, WF))!.secret, newSecret);
  assert.equal((await deliverTo(newSecret)).kind, 'sent');
  const refused = await deliverTo(oldSecret);
  assert.equal(refused.kind, 'rejected');
  assert.equal(refused.kind === 'rejected' && refused.code, INVALID_SIGNATURE_CODE);
  // A contract-following receiver answering 401 is the same explicit rejection.
  const refused401 = await deliverTo(oldSecret, { invalidStatus: 401 });
  assert.equal(refused401.kind === 'rejected' && refused401.code, INVALID_SIGNATURE_CODE);

  const after_ = await getWebhookStatus(s.tenantId, WF);
  assert.ok(after_?.secret_rotated_at);
  assert.equal(after_?.pending_secret_created_at, null);

  // A second click finds nothing to activate.
  assert.deepEqual(await activatePendingSecret(s.tenantId, WF, { userId: actor }), { ok: false, reason: 'no_pending' });
});

test('a prepared secret older than 24 h cannot be activated and is hidden; discard throws it away', async () => {
  const before_ = (await getWebhookForWorkflow(s.tenantId, WF))!.secret;
  await prepareWebhookSecret(s.tenantId, WF, { userId: actor });
  await query(`UPDATE handoff_webhooks SET pending_secret_created_at = now() - interval '25 hours' WHERE tenant_id = $1`, [s.tenantId]);
  assert.equal((await getWebhookStatus(s.tenantId, WF))?.pending_secret_created_at, null, 'expired = not offered');
  assert.deepEqual(await activatePendingSecret(s.tenantId, WF, { userId: actor }), { ok: false, reason: 'expired' });
  assert.equal((await getWebhookForWorkflow(s.tenantId, WF))!.secret, before_, 'nothing changed');

  assert.equal(await discardPendingSecret(s.tenantId, WF, { userId: actor }), true);
  assert.equal(await discardPendingSecret(s.tenantId, WF, { userId: actor }), false);
  assert.deepEqual(await activatePendingSecret(s.tenantId, WF, { userId: actor }), { ok: false, reason: 'no_pending' });
  assert.deepEqual(await activatePendingSecret(s.tenantId, 'wf-none', { userId: actor }), { ok: false, reason: 'no_webhook' });
  assert.equal(await prepareWebhookSecret(s.tenantId, 'wf-none', { userId: actor }), null);
});

test('the audit records every change with its actor, never a secret, and is insert-only', async () => {
  const revealed = await revealWebhookSecret(s.tenantId, WF, { userId: actor });
  assert.ok(revealed);
  await setWebhookEnabled(s.tenantId, WF, false, { userId: actor });
  await setWebhookEnabled(s.tenantId, WF, false, { userId: actor }); // no change → no row
  await setWebhookEnabled(s.tenantId, WF, true, { userId: actor });
  await upsertWebhook({ tenantId: s.tenantId, n8nWorkflowId: WF, url: URL_ + '-v2', actor: { userId: actor } });
  await upsertWebhook({ tenantId: s.tenantId, n8nWorkflowId: WF, url: URL_ + '-v2', actor: { userId: actor } }); // same URL → no row

  const rows = await listWebhookAudit(s.tenantId, WF, 50);
  assert.deepEqual(
    rows.map((r) => r.action).reverse(),
    ['created', 'secret_prepared', 'secret_activated', 'secret_prepared', 'secret_discarded', 'secret_revealed', 'disabled', 'enabled', 'url_changed'],
  );
  assert.ok(rows.every((r) => r.actor_user_id === actor));
  assert.deepEqual(rows.find((r) => r.action === 'secret_activated')?.detail, { human_replies_last_30m: 0 });

  // No secret anywhere in the audit — not the values, not the prefix, not an encrypted blob.
  const all = await query(`SELECT * FROM handoff_webhook_audit WHERE tenant_id = $1`, [s.tenantId]);
  const dump = JSON.stringify(all.rows);
  assert.doesNotMatch(dump, /whs_/);
  assert.ok(!dump.includes(revealed!));
  const enc = await query<{ secret_encrypted: string }>(`SELECT secret_encrypted FROM handoff_webhooks WHERE tenant_id = $1`, [s.tenantId]);
  assert.ok(!dump.includes(enc.rows[0].secret_encrypted));

  await assert.rejects(query(`UPDATE handoff_webhook_audit SET action = 'deleted' WHERE tenant_id = $1`, [s.tenantId]), /insert-only/);
  await assert.rejects(query(`DELETE FROM handoff_webhook_audit WHERE tenant_id = $1`, [s.tenantId]), /insert-only/);
});

test('recent human replies: counts only this workflow, only human_agent, only the last 30 minutes', async () => {
  const conv = (await query<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1, $2, 'ref-1') RETURNING id`, [s.tenantId, WF])).rows[0].id;
  const other = (await query<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1, 'wf-other', 'ref-2') RETURNING id`, [s.tenantId])).rows[0].id;
  assert.deepEqual(await recentHumanReplies(s.tenantId, WF), { count: 0, lastAt: null });
  const now = Date.now();
  const mk = (conversationId: string, sender: 'human_agent' | 'bot', ago: number) =>
    insertMessage({ tenantId: s.tenantId, conversationId, sender, agentUserId: sender === 'human_agent' ? actor : null, text: 'x', status: 'sent', occurredAt: new Date(now - ago) });
  await mk(conv, 'human_agent', 45 * 60_000); // too old
  await mk(conv, 'bot', 60_000); // not human
  await mk(other, 'human_agent', 60_000); // another workflow
  let r = await recentHumanReplies(s.tenantId, WF);
  assert.equal(r.count, 0);
  assert.ok(r.lastAt, 'the last human reply is still reported, even if old');
  await mk(conv, 'human_agent', 5 * 60_000);
  r = await recentHumanReplies(s.tenantId, WF);
  assert.equal(r.count, 1);
});

test('a reply refused for its signature stays failed with INVALID_SIGNATURE and can be retried', async () => {
  const conv = (await query<{ id: string }>(`SELECT id FROM conversations WHERE tenant_id = $1 AND n8n_workflow_id = $2`, [s.tenantId, WF])).rows[0].id;
  const { message } = await insertMessage({ tenantId: s.tenantId, conversationId: conv, sender: 'human_agent', agentUserId: actor, text: 'en el hueco', status: 'sending', occurredAt: new Date() });
  // What deliverMessage stores for a rejected outcome.
  await updateMessageDelivery({ tenantId: s.tenantId, messageId: message.id, status: 'failed', failureCode: INVALID_SIGNATURE_CODE, failureDetail: 'x' });
  const claimed = await claimFailedMessageForRetry(s.tenantId, conv, message.id);
  assert.equal(claimed?.id, message.id, '«Reintentar» re-sends the SAME message (same idempotency key)');
  assert.equal(claimed?.status, 'sending');
});

test('deleting the webhook is audited and the audit survives it', async () => {
  assert.equal(await deleteWebhook(s.tenantId, WF, { userId: actor }), true);
  const rows = await listWebhookAudit(s.tenantId, WF, 50);
  assert.equal(rows[0].action, 'deleted');
  assert.ok(rows.length >= 10);
});
