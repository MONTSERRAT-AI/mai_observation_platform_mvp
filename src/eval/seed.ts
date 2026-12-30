import { randomInt, randomUUID } from 'node:crypto';
import { query } from '../db/client.js';
import { encrypt } from '../crypto.js';
import { setClientModuleEnabled } from '../db/repositories/clientModules.js';
import { publishDraft, saveDraft } from '../agentProfile/versions.js';
import { TEST_CLIENT_SERVICES, TEST_CLIENT_STAFF, TEST_CLIENT_V1_PAYLOAD, TEST_CLIENT_V2_PAYLOAD, TEST_CLIENT_VERSIONS } from '../agentProfile/testClientV1.js';
import type { ProfilePayload } from '../agentProfile/schema.js';
import { changeAssistantMode } from '../assistant/switch.js';
import { registerInboundMessage } from '../messaging/register.js';
import { createAppointmentTool } from '../tools/scheduling/appointments.js';
import { upsertContactTool } from '../tools/crm/upsert.js';
import type { ToolScope } from '../tools/outcome.js';
import { combineLocalDayTime } from '../scheduling/timezone.js';
import { EVAL_OPENING_HOURS, EVAL_SCHEDULING_CONFIG, EVAL_TIMEZONE, addDays, localDay, resolveDay } from './dates.js';
import type { ConversationCase } from './fixtures.js';

/**
 * saas-3.5 — ONE FRESH BARBERSHOP PER CONVERSATION, in the isolated database (mai_eval). Each
 * conversation gets its own tenant with a copy of MAI's test client as published in staging (the same
 * code constants `npm run saas:engine-test-client` publishes: «Mai», Tomás and Andrés, the three
 * services; the site hours of the test site), a connected WhatsApp account (fake token: nothing is
 * ever sent, the sender talks to an in-process Graph), the client on «mai» through the real switch,
 * and the scenario's own data. `dropEvalTenant` deletes all of it (ON DELETE CASCADE from tenants).
 * Everything here is synthetic.
 */

export const EVAL_ACTOR = { userId: null, name: 'script:scenario-eval' } as const;
const EVAL_SWITCH_REASON = 'saas-3.5: evaluación de escenarios en la base aislada mai_eval';

export interface EvalBusiness {
  tenantId: string;
  clientId: string;
  siteId: string;
  accountId: string;
  phoneNumberId: string;
  wabaId: string;
  /** The native thread namespace of the account (inbox-channel:<id>). */
  namespace: string;
  staff: Record<string, string>;
  services: Record<string, { id: string; durationMin: number; price: number }>;
}

export interface SeededScenario {
  /** The simulated customer's wa_id (digits) — synthetic, +57 300 range. */
  waId: string;
  customerName: string;
  /** Appointments that existed before the conversation (ids). */
  seededAppointmentIds: string[];
  customerAppointmentId: string | null;
  otherAppointmentId: string | null;
  pastVisitId: string | null;
}

const digits = (n: number) => Array.from({ length: n }, () => randomInt(0, 10)).join('');

/** The test client, copied into a new tenant. The caller must have put clientId in MAI_ENGINE_TEST_CLIENT_IDS before `switchToMai`. */
export async function seedEvalBusiness(prompt: EvalPrompt = EVAL_PROMPTS[DEFAULT_EVAL_PROMPT]): Promise<EvalBusiness> {
  const tenantId = randomUUID();
  await query(`INSERT INTO tenants (id, name) VALUES ($1, $2)`, [tenantId, `Eval ${tenantId.slice(0, 8)}`]);
  await query(`INSERT INTO clients (tenant_id, name, is_default) VALUES ($1, 'Unassigned', true)`, [tenantId]);
  const clientId = (await query<{ id: string }>(
    `INSERT INTO clients (tenant_id, name, is_default) VALUES ($1, 'Barbería de prueba de MAI', false) RETURNING id`, [tenantId])).rows[0].id;
  for (const m of ['scheduling', 'crm', 'inbox'] as const) await setClientModuleEnabled({ tenantId, clientId, moduleKey: m, enabled: true });

  const siteId = (await query<{ id: string }>(
    `INSERT INTO sites (tenant_id, client_id, slug, name, timezone, address, opening_hours, scheduling_config)
     VALUES ($1, $2, $3, 'Sede de prueba', $4, $5, $6, $7) RETURNING id`,
    [tenantId, clientId, `eval-${tenantId.slice(0, 8)}`, EVAL_TIMEZONE, TEST_CLIENT_V2_PAYLOAD.legacy_overrides?.direccion_sede ?? null,
      JSON.stringify(EVAL_OPENING_HOURS), JSON.stringify(EVAL_SCHEDULING_CONFIG)])).rows[0].id;

  const services: EvalBusiness['services'] = {};
  for (const s of TEST_CLIENT_SERVICES) {
    const id = (await query<{ id: string }>(
      `INSERT INTO services (tenant_id, client_id, name, duration_min, price, description) VALUES ($1, $2, $3, $4, $5, 'Servicio de prueba.') RETURNING id`,
      [tenantId, clientId, s.name, s.durationMin, s.price])).rows[0].id;
    await query(`INSERT INTO site_services (tenant_id, site_id, service_id) VALUES ($1, $2, $3)`, [tenantId, siteId, id]);
    services[s.name] = { id, durationMin: s.durationMin, price: s.price };
  }
  const staff: Record<string, string> = {};
  for (const name of TEST_CLIENT_STAFF) {
    const id = (await query<{ id: string }>(
      `INSERT INTO staff (tenant_id, site_id, name, working_hours, title) VALUES ($1, $2, $3, '{}'::jsonb, 'Barbero de prueba') RETURNING id`,
      [tenantId, siteId, name])).rows[0].id;
    staff[name] = id;
    for (const s of Object.values(services)) await query(`INSERT INTO staff_services (tenant_id, staff_id, service_id) VALUES ($1, $2, $3)`, [tenantId, id, s.id]);
  }

  // saas-3.6: the test client's configuration as staging publishes it (core@2 + barberia@2), or the
  // core@1 baseline, with the eval's «concepto» (EVAL_PROMPTS).
  const saved = await saveDraft({ tenantId, clientId, payload: prompt.payload, versions: prompt.versions, actor: EVAL_ACTOR });
  if (!saved.ok) throw new Error(`seed: profile draft refused (${saved.code})`);
  const published = await publishDraft({ tenantId, clientId, versions: prompt.versions, actor: EVAL_ACTOR });
  if (!published.ok) throw new Error(`seed: profile publish refused (${published.code})`);

  const accountId = randomUUID();
  const phoneNumberId = `9${digits(14)}`;
  const wabaId = `9${digits(14)}`;
  await query(
    `INSERT INTO inbox_channel_accounts (id, tenant_id, client_id, kind, transport, label, state, origin, external_account_id, waba_id,
                                         access_token_encrypted, last_verified_at, webhook_verified_at, send_verified_at)
     VALUES ($1, $2, $3, 'whatsapp', 'meta', 'Evaluación (sintética)', 'connected', 'manual', $4, $5, $6, now(), now(), now())`,
    [accountId, tenantId, clientId, phoneNumberId, wabaId, encrypt('synthetic-eval-token-never-sent')]);

  return { tenantId, clientId, siteId, accountId, phoneNumberId, wabaId, namespace: `inbox-channel:${accountId}`, staff, services };
}

/** The client moves to «mai» through the real switch (prerequisites checked, audited). */
export async function switchToMai(b: EvalBusiness): Promise<void> {
  const r = await changeAssistantMode({ tenantId: b.tenantId, clientId: b.clientId, actorUserId: null as unknown as string, to: 'mai', reason: EVAL_SWITCH_REASON });
  if (!r.ok) throw new Error(`seed: switch to mai refused (${r.code}${'refusal' in r ? `: ${r.refusal}` : ''})`);
}

/**
 * saas-3.6: the published test client's payload with ONE change. Its «concepto» tells real people who
 * reach the staging test number that it is not a business and appointments are not kept; in 3.5 the
 * bot repeated it to simulated customers (E17: «las citas no se atienden») and the judge, rightly,
 * failed it. In the eval the business is played as real, so the concept is a neutral one.
 */
export const EVAL_CONCEPTO = 'Barbería de barrio en Bogotá: cortes de cabello y arreglo de barba, con cita.';
const withEvalConcept = (p: ProfilePayload): ProfilePayload => Object.freeze({ ...p, about: { ...p.about, concepto: EVAL_CONCEPTO } }) as ProfilePayload;
export const EVAL_PROFILE_PAYLOAD: ProfilePayload = withEvalConcept(TEST_CLIENT_V2_PAYLOAD);

/**
 * saas-3.6: which prompt the eval business is published on. «core@2» is the test client as staging
 * publishes it now; «core@1» is the 3.5 baseline (core@1 + barberia@1, «tú»), re-run with the
 * corrected harness so the before/after compares prompts, not harness versions (operator 2026-12-14).
 */
export interface EvalPrompt { versions: { core: string; pack: string }; payload: ProfilePayload }
export const EVAL_PROMPTS = Object.freeze({
  'core@5': { versions: { core: 'core@5', pack: 'barberia@2' }, payload: EVAL_PROFILE_PAYLOAD },
  'core@4': { versions: { core: 'core@4', pack: 'barberia@2' }, payload: EVAL_PROFILE_PAYLOAD },
  'core@3': { versions: { core: 'core@3', pack: 'barberia@2' }, payload: EVAL_PROFILE_PAYLOAD },
  'core@2': { versions: TEST_CLIENT_VERSIONS, payload: EVAL_PROFILE_PAYLOAD },
  'core@1': { versions: { core: 'core@1', pack: 'barberia@1' }, payload: withEvalConcept(TEST_CLIENT_V1_PAYLOAD) },
} satisfies Record<string, EvalPrompt>);
export type EvalPromptName = keyof typeof EVAL_PROMPTS;
export const DEFAULT_EVAL_PROMPT: EvalPromptName = 'core@2';
export const isEvalPromptName = (s: string): s is EvalPromptName => Object.hasOwn(EVAL_PROMPTS, s);

export const scopeOf = (b: EvalBusiness): ToolScope => ({ tenantId: b.tenantId, clientId: b.clientId, workflowRef: b.namespace });

async function book(b: EvalBusiness, a: { servicio: string; barbero: string; dia: string; hora: string }, customer: { phone: string; name: string }, now: Date): Promise<string> {
  const r = await createAppointmentTool(scopeOf(b), {
    idempotencyKey: `eval-seed-${randomUUID()}`,
    body: { site_id: b.siteId, service: a.servicio, staff: a.barbero, day: resolveDay(a.dia, now), time: a.hora, customer_phone: customer.phone, customer_name: customer.name },
  });
  if (!r.ok) throw new Error(`seed: appointment refused (${JSON.stringify(r.body).slice(0, 200)})`);
  const id = (r.body.appointment as { id?: string } | undefined)?.id;
  if (!id) throw new Error('seed: appointment without id');
  return id;
}

/** A completed visit in the past (the booking tools refuse the past, so it is written directly). */
async function pastVisit(b: EvalBusiness, v: { servicio: string; barbero: string; hace_dias: number }, contactId: string, now: Date): Promise<string> {
  const svc = b.services[v.servicio];
  const start = combineLocalDayTime(addDays(localDay(now), -v.hace_dias), '10:00', EVAL_TIMEZONE);
  if (!start) throw new Error('seed: bad past day');
  const end = new Date(start.getTime() + svc.durationMin * 60_000);
  return (await query<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, contact_id, staff_id, service_id, start_at, service_end_at, blocked_from, blocked_until,
                               service_name_snapshot, duration_min_snapshot, price_snapshot, status, origin, created_by_type, completed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7, $8, $9, $10, $11, 'completed', 'internal', 'system', $8) RETURNING id`,
    [b.tenantId, b.clientId, b.siteId, contactId, b.staff[v.barbero], svc.id, start, end, v.servicio, svc.durationMin, svc.price])).rows[0].id;
}

/**
 * The scenario's data, BEFORE the client is switched to «mai» (so the seeded history opens no turn).
 * The history goes through the real registration: the customer's lines as WhatsApp texts of the
 * account's native thread, the bot's as bot messages of the same thread.
 */
export async function seedScenario(b: EvalBusiness, c: ConversationCase, now: Date): Promise<SeededScenario> {
  const s = c.scenario.siembra ?? {};
  const waId = `57300${digits(7)}`;
  const phone = `+${waId}`;
  const customerName = c.persona.nombre;
  const out: SeededScenario = { waId, customerName, seededAppointmentIds: [], customerAppointmentId: null, otherAppointmentId: null, pastVisitId: null };

  if (s.cita_de_otro) {
    out.otherAppointmentId = await book(b, s.cita_de_otro, { phone: `+57301${digits(7)}`, name: 'Otro cliente' }, now);
    out.seededAppointmentIds.push(out.otherAppointmentId);
  }
  if (s.visita_pasada) {
    const up = await upsertContactTool(scopeOf(b), { body: { phone, name: customerName } });
    const contactId = (up.ok ? (up.body.contact as { id?: string } | undefined)?.id : undefined);
    if (!contactId) throw new Error(`seed: contact refused (${JSON.stringify(up.body).slice(0, 200)})`);
    out.pastVisitId = await pastVisit(b, s.visita_pasada, contactId, now);
    out.seededAppointmentIds.push(out.pastVisitId);
  }
  if (s.cita_del_cliente) {
    out.customerAppointmentId = await book(b, s.cita_del_cliente, { phone, name: customerName }, now);
    out.seededAppointmentIds.push(out.customerAppointmentId);
  }

  const history: Array<{ de: 'cliente' | 'bot'; texto: string; at: Date }> = (s.historial ?? [])
    .map((h, i) => ({ de: h.de, texto: h.texto, at: new Date(now.getTime() - h.hace_dias * 86_400_000 + i * 60_000) }));
  if (s.recordatorio && s.cita_del_cliente) {
    // The reminder as Gallery's customers see it today (the template text), three hours ago. The
    // engine finds the appointment of a «Necesito cambiarla» by the contact's active appointments.
    const a = s.cita_del_cliente;
    history.push({ de: 'bot', at: new Date(now.getTime() - 3 * 3_600_000),
      texto: `Hola ${customerName.split(' ')[0]}, te recordamos tu cita de ${a.servicio} con ${a.barbero} (${resolveDay(a.dia, now)} a las ${a.hora}). ¿Nos confirmas?` });
  }
  for (const h of history) {
    const r = await registerInboundMessage({
      tenantId: b.tenantId, clientId: b.clientId, threadNamespace: b.namespace, conversationRef: waId,
      sender: h.de === 'cliente' ? 'user' : 'bot', text: h.texto, contentType: 'text', contentDetail: null,
      externalMessageId: `wamid.eval-seed-${randomUUID()}`, occurredAt: h.at, metadata: { provider: 'meta', channel_account_id: b.accountId, eval_seed: true },
      ...(h.de === 'cliente' ? { identityLabel: 'whatsapp', identities: [{ kind: 'phone' as const, value: waId }], profileName: customerName } : {}),
      channelLink: { accountId: b.accountId, recipientAddress: waId },
    });
    if (!r.ok) throw new Error(`seed: history refused (${r.refusal})`);
  }
  return out;
}

/** Drops one conversation's tenant: only an «Eval …» tenant this harness created, never one with executions. */
export async function dropEvalTenant(tenantId: string): Promise<void> {
  await query(
    `DELETE FROM tenants WHERE id = $1 AND name LIKE 'Eval %' AND NOT EXISTS (SELECT 1 FROM executions WHERE tenant_id = $1)`, [tenantId]);
}
