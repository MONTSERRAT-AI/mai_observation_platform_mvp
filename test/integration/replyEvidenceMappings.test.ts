import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedScenario, seedWorkflow } from './fixtures.js';
import { applyReplyEvidence, previewReplyEvidence, type ProposedMapping } from '../../src/analytics/replyEvidenceMappings.js';

/** data-3: the reply-evidence mappings script — the dry-run previews the coverage and writes
 *  NOTHING; --apply upserts the roles and the stored coverage then matches the preview. */
const tenants: string[] = [];
after(async () => { for (const t of tenants) await cleanupTenant(t); await closeDb(); });

test('preview is read-only and predicts what apply produces', async () => {
  const s = await seedScenario();
  tenants.push(s.tenantId);
  const { connectionId } = await seedWorkflow(s.tenantId, s.clientId, 'wf-r');
  for (const [role, path] of [['conversation_id', 'contacts.0.wa_id'], ['user_message', 'messages.0.text.body']])
    await query(`INSERT INTO field_mappings (tenant_id, n8n_workflow_id, mapping_kind, role, node_name, json_path) VALUES ($1, 'wf-r', 'conversation', $2, 'In', $3)`, [s.tenantId, role, path]);
  const at = new Date('2026-10-05T15:00:00Z');
  // 3 sent replies (one by a contact without wa_id), 2 registered with their channel id, 1 not.
  for (const [i, contact, registered] of [[1, { wa_id: '571' }, true], [2, { user_id: 'CO.2' }, true], [3, { wa_id: '573' }, false]] as const) {
    const ref = 'wa_id' in contact ? contact.wa_id : contact.user_id;
    const conv = (await query<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1, 'wf-r', $2) RETURNING id`, [s.tenantId, ref])).rows[0].id;
    const raw = { resultData: { runData: {
      In: [{ data: { main: [[{ json: { contacts: [contact], messages: [{ text: { body: 'hola' } }] } }]] } }],
      Out: [{ data: { main: [[{ json: { messages: [{ id: `w${i}` }] } }], []] } }],
    } } };
    await query(`INSERT INTO executions (tenant_id, n8n_connection_id, n8n_execution_id, n8n_workflow_id, status, started_at, raw_data) VALUES ($1, $2, $3, 'wf-r', 'success', $4, $5)`,
      [s.tenantId, connectionId, randomUUID(), new Date(at.getTime() + i * 60_000), JSON.stringify(raw)]);
    if (registered) await query(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, text, status, occurred_at, external_message_id) VALUES ($1, $2, 'bot', 'y', 'received', $3, $4)`, [s.tenantId, conv, at, `w${i}`]);
  }
  const proposed: ProposedMapping[] = [
    { role: 'reply_channel_id', nodeName: 'Out', jsonPath: 'messages.0.id' },
    { role: 'conversation_id_fallback', nodeName: 'In', jsonPath: 'contacts.0.user_id' },
  ];
  const period = { tenantId: s.tenantId, workflowId: 'wf-r', from: '2026-10-01T00:00:00Z', to: '2026-11-01T00:00:00Z' };

  const dry = await previewReplyEvidence({ ...period, proposed });
  assert.equal(dry.clientId, s.clientId);
  assert.equal(dry.coverageNow, null, 'no reply-id role yet: unknown, never 0');
  assert.deepEqual([dry.coverageWithProposed?.respuestas_enviadas, dry.coverageWithProposed?.respuestas_registradas], [3, 2]);
  const stored = await query(`SELECT 1 FROM field_mappings WHERE tenant_id = $1 AND role IN ('reply_channel_id', 'conversation_id_fallback')`, [s.tenantId]);
  assert.equal(stored.rowCount, 0, 'the dry-run wrote nothing');

  assert.equal(await applyReplyEvidence({ tenantId: s.tenantId, workflowId: 'wf-r', proposed }), 2);
  const after1 = await previewReplyEvidence({ ...period, proposed: [] });
  assert.deepEqual(after1.coverageNow, dry.coverageWithProposed, 'apply gives exactly what the preview said');

  // Without the fallback the contact with no wa_id cannot be attributed.
  const noAlt = await previewReplyEvidence({ ...period, proposed: [{ role: 'conversation_id_fallback', nodeName: 'In', jsonPath: 'contacts.0.nope' }] });
  assert.equal(noAlt.coverageWithProposed?.respuestas_registradas, 1);
});
