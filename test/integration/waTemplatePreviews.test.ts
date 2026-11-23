import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query, withTransaction } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { getOrCreateConversation, insertMessage, listThreadMessages } from '../../src/db/repositories/handoff.js';
import { metaTemplatesByName, officialSnapshots, sentTemplateRefs, triggerTemplates } from '../../src/db/repositories/templateBubbles.js';
import { runDispatchOnce, type DispatchDeps } from '../../src/outbound/dispatch.js';
import { runSchedulerOnce } from '../../src/outbound/scheduler.js';
import { buildAppointmentSnapshot } from '../../src/outbound/snapshot.js';
import { setOutboundNetworkForTests } from '../../src/outbound/service.js';
import type { TransportRequest, TransportResult } from '../../src/outbound/transport.js';
import { resolveTemplateBubbles, type BubbleSources } from '../../src/whatsappMeta/inboxBubbles.js';
import { cleanupTenant, closeDb, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';

/**
 * wa-2 — the Inbox's read-only recovery of a sent template's layout, against the real schema:
 * a real rem-2 reminder (scheduler → dispatch → recorded message) whose trigger maps {{3}} to the NEW
 * «Hora de la cita» key; the bubble gets header + buttons from the WA-1 catalog by the sent name +
 * language, falls back to the trigger once the payload is purged, ignores another client's catalog,
 * and writes nothing. Plus the new key in a real appointment snapshot next to the unchanged old one.
 */
const SECRET = 'whsec_test_secret_for_wa2_only_00000000000000';
const BOT_WF = 'wf-gallery-bot-wa2';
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
  name: 'recordatorio_cita_final',
  language: 'es',
  body_text: 'Hola {{1}}, tu cita de {{2}} es a las {{3}}.',
  header_text: 'Recordatorio de tu cita',
  body_params: [
    { index: 1, field: 'contact.first_name', fallback: 'cliente' },
    { index: 2, field: 'service.name', fallback: 'tu servicio' },
    { index: 3, field: 'appointment.starts_at_time_ampm', fallback: null },
  ],
  quick_reply_payloads: ['confirm:{appointment.id}', 'change:{appointment.id}'],
};
const FIELDS = ['appointment.id', 'contact.first_name', 'contact.phone', 'service.name'];
const REMINDER = { anchor: 'appointment.starts_at', offset_minutes: -60, skip_if_created_after_fire: true, quiet_hours: null };
const COMPONENTS = [
  { type: 'HEADER', format: 'TEXT', text: 'Recordatorio de tu cita' },
  { type: 'BODY', text: 'Hola {{1}}, tu cita de {{2}} es a las {{3}}.' },
  { type: 'FOOTER', text: 'Gallery Barbería' },
  { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmo' }, { type: 'QUICK_REPLY', text: 'Necesito cambiarla' }] },
];

async function scenario(): Promise<{ s: Scenario; trigger: string; apptId: string; conversationId: string }> {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  await seedWorkflow(s.tenantId, s.clientId, BOT_WF);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  const d = await query<{ id: string }>(
    `INSERT INTO outbound_destinations (tenant_id, client_id, name, url, secret_encrypted) VALUES ($1, $2, 'n8n', 'https://hooks.example.com/mai', $3) RETURNING id`,
    [s.tenantId, s.clientId, encrypt(SECRET)],
  );
  const t = await query<{ id: string }>(
    `INSERT INTO outbound_triggers (tenant_id, client_id, name, enabled, enabled_at, kind, schedule, filters, fields, destination_id, whatsapp_template)
     VALUES ($1, $2, 'Recordatorio de cita', true, $3, 'scheduled', $4, '{}', $5, $6, $7) RETURNING id`,
    [s.tenantId, s.clientId, mins(-7 * 24 * 60), JSON.stringify(REMINDER), FIELDS, d.rows[0].id, JSON.stringify(TEMPLATE)],
  );
  const who = (
    await query<{ id: string }>(
      `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, phone_e164, name) VALUES ($1, $2, 'whatsapp', $3, $4, 'María López') RETURNING id`,
      [s.tenantId, s.clientId, WA, PHONE],
    )
  ).rows[0].id;
  const conv = await getOrCreateConversation(s.tenantId, BOT_WF, WA);
  await query(`UPDATE conversations SET contact_id = $2 WHERE id = $1`, [conv.id, who]);
  await insertMessage({ tenantId: s.tenantId, conversationId: conv.id, sender: 'user', text: 'hola', status: 'received', occurredAt: mins(-30) });
  const start = mins(50);
  const a = await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, start_at, service_end_at, blocked_from, blocked_until,
                               service_name_snapshot, duration_min_snapshot, origin, created_by_type, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7, $8, 'Corte', 1, 'internal', 'agent', 'scheduled', $9) RETURNING id`,
    [s.tenantId, s.clientId, s.siteId, s.staffA, s.serviceHaircut, who, start, new Date(start.getTime() + 60_000), mins(-24 * 60)],
  );
  return { s, trigger: t.rows[0].id, apptId: a.rows[0].id, conversationId: conv.id };
}

async function dispatch(tenantId: string, respond: () => TransportResult): Promise<TransportRequest[]> {
  const calls: TransportRequest[] = [];
  const base = (await import('../../src/outbound/dispatch.js')).defaultDispatchDeps();
  const deps: DispatchDeps = { ...base, transport: async (req) => (calls.push(req), respond()), lookup: async () => [{ address: '93.184.216.34', family: 4 }] };
  await runSchedulerOnce({ tenantId });
  await runDispatchOnce(deps, { tenantId });
  return calls;
}

const sourcesFor = (tenantId: string, clientId: string): BubbleSources => ({
  sentTemplateRefs: (ids) => sentTemplateRefs(tenantId, clientId, ids),
  triggerTemplates: (ids) => triggerTemplates(tenantId, clientId, ids),
  metaTemplatesByName: (names) => metaTemplatesByName(tenantId, clientId, names),
  officialSnapshots: (ids) => officialSnapshots(tenantId, clientId, ids),
});

async function catalogRow(tenantId: string, clientId: string, name: string, language: string) {
  await query(
    `INSERT INTO whatsapp_meta_templates (tenant_id, client_id, meta_id, name, language, status, category, parameter_format, components, structure_hash, fetched_at)
     VALUES ($1, $2, $3, $4, $5, 'APPROVED', 'UTILITY', 'POSITIONAL', $6, $7, now())`,
    [tenantId, clientId, String(Math.floor(Math.random() * 1e9)), name, language, JSON.stringify(COMPONENTS), 'a'.repeat(64)],
  );
}

const snapshotOfDb = async (tenantId: string) =>
  (await query<{ t: string }>(`SELECT md5(string_agg(m.id::text || m.text || coalesce(m.metadata::text, ''), ',' ORDER BY m.id)) t FROM handoff_messages m WHERE m.tenant_id = $1`, [tenantId])).rows[0].t;

test('a real reminder sent with «Hora de la cita» → the Inbox bubble recovers header / footer / buttons read-only', async () => {
  const c = await scenario();
  const calls = await dispatch(c.s.tenantId, () => ({ kind: 'response', status: 200, retryAfter: null, body: '{"external_id":"wamid.wa2-1"}', latencyMs: 4 }));
  assert.equal(calls.length, 1);
  const time = JSON.parse(calls[0].body).data.whatsapp.message.template.components.find((x: { type: string }) => x.type === 'body').parameters[2].text;
  assert.match(time, /^(1[0-2]|[1-9]):[0-5]\d [ap]\.m\.$/, '«Hora de la cita» goes out as «3:30 p.m.»');

  const rows = await listThreadMessages(c.s.tenantId, c.conversationId);
  const reminder = rows.find((r) => (r.metadata as Record<string, unknown> | null)?.kind === 'automated_message')!;
  assert.equal(reminder.text, `Recordatorio de tu cita\nHola María, tu cita de Corte es a las ${time}.`);

  // Not connected to Meta yet → the trigger's header; manual config → no button labels.
  let out = await resolveTemplateBubbles(rows, sourcesFor(c.s.tenantId, c.s.clientId));
  assert.deepEqual(out.get(reminder.id), { header: 'Recordatorio de tu cita', media: null, body: `Hola María, tu cita de Corte es a las ${time}.`, footer: null, buttons: [] });
  assert.equal(out.size, 1, 'the customer message is not a template');

  // Another client's catalog is never read.
  await catalogRow(c.s.tenantId, c.s.otherClientId, 'recordatorio_cita_final', 'es');
  assert.deepEqual((await resolveTemplateBubbles(rows, sourcesFor(c.s.tenantId, c.s.clientId))).get(reminder.id)!.buttons, []);

  // Connected (WA-1 catalog cached) → header, footer and buttons, by the SENT name + language.
  await catalogRow(c.s.tenantId, c.s.clientId, 'recordatorio_cita_final', 'es');
  const before = await snapshotOfDb(c.s.tenantId);
  out = await resolveTemplateBubbles(rows, sourcesFor(c.s.tenantId, c.s.clientId));
  assert.deepEqual(out.get(reminder.id), {
    header: 'Recordatorio de tu cita', media: null, body: `Hola María, tu cita de Corte es a las ${time}.`, footer: 'Gallery Barbería', buttons: ['Confirmo', 'Necesito cambiarla'],
  });
  assert.equal(await snapshotOfDb(c.s.tenantId), before, 'read-only: no message row changed');

  // 30 days later the payload is purged → the trigger's saved name + language still find it.
  await query(`UPDATE outbound_deliveries SET payload = NULL, payload_purged_at = now() WHERE tenant_id = $1`, [c.s.tenantId]);
  assert.deepEqual((await resolveTemplateBubbles(rows, sourcesFor(c.s.tenantId, c.s.clientId))).get(reminder.id)!.buttons, ['Confirmo', 'Necesito cambiarla']);
});

test('the snapshot carries the new key beside the unchanged old one (same instant, two formats)', async () => {
  const c = await scenario();
  await query(`UPDATE appointments SET start_at = $2, service_end_at = $3, blocked_from = $2, blocked_until = $3 WHERE id = $1`, [
    c.apptId, new Date(Date.UTC(2025, 10, 24, 20, 30)), new Date(Date.UTC(2025, 10, 24, 21, 30)),
  ]);
  await query(`UPDATE sites SET timezone = 'America/Bogota' WHERE id = $1`, [c.s.siteId]);
  const built = await withTransaction((tx) => buildAppointmentSnapshot(tx, c.s.tenantId, c.apptId));
  assert.ok(built);
  assert.equal(built!.snapshot['appointment.starts_at_time_ampm'], '3:30 p.m.');
  assert.equal(built!.snapshot['appointment.starts_at_local_time'], '3:30 p. m.', 'the old key is untouched');
  assert.equal(built!.snapshot['appointment.starts_at_local_date'], 'lunes 24 de noviembre');
  assert.equal(built!.snapshot['appointment.starts_at'], '2025-11-24T15:30:00-05:00');
  assert.equal(built!.snapshot['appointment.previous_starts_at_time_ampm'], null);
});
