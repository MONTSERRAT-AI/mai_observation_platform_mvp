import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { issueToken } from '../../src/db/repositories/handoffTokens.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { createFieldDefinition } from '../../src/db/repositories/clientFieldDefinitions.js';
import { createNote } from '../../src/db/repositories/contactNotes.js';
import { attachTag, createTag } from '../../src/db/repositories/contactTags.js';
import { localWallClockToUtc } from '../../src/scheduling/timezone.js';
import { cleanupTenant, closeDb, seedMember, seedWorkflow } from './fixtures.js';
import { addDays } from './clock.js';
import {
  authCases, BSUID, call, day, n8nIdentities, one, pushInbound, raw, setupTools, ToolSnapshots, WA, WA_E164, WF,
  type CallOpts, type RouteName, type ToolCtx,
} from './toolsContractHarness.js';

/**
 * saas-3.1 — CONTRACT tests for the CRM and handoff tools: buscar_cliente (GET /crm/v1/contacts/
 * lookup), guardar_datos_cliente (POST /crm/v1/contacts/upsert), marcar_calificado (POST
 * /crm/v1/opportunities/qualify) and escalar_a_humano (POST /handoff/v1/escalations). Committed
 * passing on the code BEFORE the move to src/tools; they must pass unchanged after it. Each call
 * pins status + exact ordered body + EVERY database effect, and for escalations the alert emails
 * the mailer recorded (tests never send email). Snapshot: toolsContractCrm.snapshot.json.
 */

const { recordedEmails, clearRecordedEmails } = await import('../../web/lib/email.js');

const snaps = new ToolSnapshots(new URL('./toolsContractCrm.snapshot.json', import.meta.url).pathname);
after(async () => { snaps.save(); await closeDb(); });

async function withCtx(fn: (c: ToolCtx) => Promise<void>): Promise<void> {
  const c = await setupTools();
  c.textLabels[process.env.BETTER_AUTH_URL ?? 'http://localhost:3000'] = '<app-url>';
  clearRecordedEmails();
  try { await fn(c); } finally { await cleanupTenant(c.s.tenantId); }
}

async function expectCall(c: ToolCtx, name: string, route: RouteName, o: CallOpts, status: number, opts: { emails?: boolean } = {}): Promise<any> {
  const before = recordedEmails().length;
  const r = await call(c, route, o);
  const extra = opts.emails
    ? { emails: recordedEmails().slice(before).map((e) => JSON.parse(JSON.stringify(normEmail(c, e)))) }
    : {};
  snaps.record(c, name, r, extra, sortIdentities);
  assert.equal(r.status, status, `${name}: ${r.text}`);
  if (status >= 400 && status !== 503) assert.deepStrictEqual(r.effects, {}, `${name}: a refused request writes nothing`);
  return r;
}
/**
 * `identities` come from listIdentitiesForContact, ordered by created_at only: identities written
 * in ONE transaction (e.g. phone + email on a first upsert) tie, and Postgres may return them in
 * either order — today, in production too (pre-existing; reported in saas-3.1, not changed). The
 * contract therefore compares these lists sorted; everything else stays exact and ordered.
 */
function sortIdentities(b: any): any {
  if (Array.isArray(b)) return b.map(sortIdentities);
  if (!b || typeof b !== 'object') return b;
  const o: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(b)) {
    o[k] = k === 'identities' && Array.isArray(v)
      ? [...v].sort((x: any, y: any) => `${x.kind}|${x.value}`.localeCompare(`${y.kind}|${y.value}`))
      : sortIdentities(v);
  }
  return o;
}

function normEmail(c: ToolCtx, e: { to: string; subject: string; html: string; reason: string }): Record<string, unknown> {
  let { to, subject, html } = e;
  for (const [from, tok] of Object.entries(c.textLabels)) { to = to.split(from).join(tok); subject = subject.split(from).join(tok); html = html.split(from).join(tok); }
  for (const [id, name] of Object.entries(c.labels)) html = html.split(id).join(`<${name}>`);
  return { to, subject, html, reason: e.reason };
}

/** A member who receives escalation alerts (owner of the client); its email becomes a token. */
async function alertRecipient(c: ToolCtx, n: number): Promise<string> {
  const userId = await seedMember(c.s.tenantId, { role: 'member', clientId: c.s.clientId, clientRole: 'owner' });
  const u = await one<{ email: string; name: string }>(`SELECT email, name FROM "user" WHERE id = $1`, [userId]);
  c.textLabels[u.email] = `<member${n}-email>`;
  c.textLabels[u.name] = `<member${n}-name>`;
  c.labels[userId] = `member${n}`;
  return userId;
}

/** A past moment in Bogotá wall clock (deterministic). */
const past = (c: ToolCtx, daysAgo: number, hhmm: string): Date => localWallClockToUtc(`${addDays(c.today, -daysAgo)}T${hhmm}`, 'America/Bogota');

// ── auth/scope matrices ───────────────────────────────────────────────────────────────────────

const MATRIX: Array<{ route: RouteName; cap: string; module: 'crm' | null; base: (c: ToolCtx) => CallOpts }> = [
  { route: 'lookup', cap: 'crm.read', module: 'crm', base: () => ({ query: { compact: 'true', phone: WA } }) },
  { route: 'upsert', cap: 'crm.write', module: 'crm', base: () => ({ body: { phone: WA, name: 'Juan', source_label: 'whatsapp', identities: n8nIdentities(WA) } }) },
  { route: 'qualify', cap: 'pipeline.write', module: 'crm', base: () => ({ body: { conversation_ref: WA, service: 'Corte', timeframe: 'mañana', message_ref: 'wamid.q', identities: n8nIdentities(WA) } }) },
  { route: 'escalations', cap: 'handoff', module: null, base: () => ({ body: { workflow_ref: WF, conversation_ref: WA, reason_code: 'user_requested', detail: 'quiere hablar con alguien' } }) },
];
for (const { route, cap, module, base } of MATRIX) {
  for (const ac of authCases(cap, module)) {
    const name = `${route} · auth · ${ac.name}`;
    test(name, () => withCtx(async (c) => {
      const extra = await ac.prepare(c);
      const r = await call(c, route, { ...base(c), ...extra });
      snaps.record(c, name, r, {}, sortIdentities);
      assert.ok(r.status >= 400);
      assert.deepStrictEqual(r.effects, {});
    }));
  }
}

// ── buscar_cliente: GET /crm/v1/contacts/lookup ────────────────────────────────────────────────

test('lookup · refusals: tz, locale, no identity, placeholder, not found', () => withCtx(async (c) => {
  await expectCall(c, 'lookup · invalid tz', 'lookup', { query: { compact: 'true', phone: WA, tz: 'Nope/Nope' } }, 400);
  await expectCall(c, 'lookup · invalid locale', 'lookup', { query: { compact: 'true', phone: WA, locale: 'qq-QQ-x' } }, 400);
  await expectCall(c, 'lookup · no identity', 'lookup', { query: { compact: 'true' } }, 400);
  await expectCall(c, 'lookup · empty phone', 'lookup', { query: { compact: 'true', phone: '' } }, 400);
  await expectCall(c, 'lookup · placeholder phone', 'lookup', { query: { compact: 'true', phone: 'undefined' } }, 422);
  await expectCall(c, 'lookup · placeholder external_id', 'lookup', { query: { compact: 'true', external_id: '{{ $json.user_id }}' } }, 422);
  await expectCall(c, 'lookup · unknown sender', 'lookup', { query: { compact: 'true', phone: WA } }, 404);
}));

test('lookup · the n8n call (compact + phone) for a known customer: visits, next appointment, notes, tags', () => withCtx(async (c) => {
  await pushInbound(c, { wamid: 'wamid.k1', profileName: 'Juan Perfil' });
  const contactId = (await one<{ contact_id: string }>(`SELECT contact_id FROM conversations WHERE tenant_id = $1`, [c.s.tenantId])).contact_id;
  // a next appointment through the real route, two past visits (one no-show) by direct insert
  const b = await raw(c, 'appointments', { body: { site_id: c.s.siteId, service: 'Haircut', staff: 'Beto', day: day(c, 1), time: '15:00', channel: 'whatsapp', channel_user_id: WA, conversation_ref: WA, customer_name: 'Juan' }, headers: { 'idempotency-key': 'wamid.book' } });
  assert.equal(b.status, 201);
  c.labels[b.json.appointment.id] = 'nextAppointment';
  for (const [daysAgo, status] of [[20, 'completed'], [10, 'no_show']] as const) {
    const start = past(c, daysAgo, '10:00');
    await query(
      `INSERT INTO appointments (tenant_id, client_id, site_id, contact_id, staff_id, service_id, start_at, service_end_at, blocked_from, blocked_until,
          service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7, $8, 'Haircut', 60, 30, 0, 0, $9, 'n8n', 'n8n')`,
      [c.s.tenantId, c.s.clientId, c.s.siteId, contactId, c.s.staffA, c.s.serviceHaircut, start, new Date(start.getTime() + 3_600_000), status],
    );
  }
  const note = await createNote({ tenantId: c.s.tenantId, clientId: c.s.clientId, contactId, body: 'Prefiere la tarde', createdByUserId: null, authorKind: 'automation' });
  await query(`UPDATE contact_notes SET created_at = $2, updated_at = $2 WHERE id = $1`, [note!.id, past(c, 3, '16:20')]);
  c.labels[note!.id] = 'note1';
  const tag = await createTag({ tenantId: c.s.tenantId, clientId: c.s.clientId, name: 'VIP', color: 'blue' as never });
  assert.ok(tag.ok);
  await attachTag({ tenantId: c.s.tenantId, clientId: c.s.clientId, contactId, tagId: (tag as { tag: { id: string } }).tag.id, actorUserId: null, actorKind: 'automation' });
  const r = await expectCall(c, 'lookup · n8n call compact', 'lookup', { query: { compact: 'true', phone: WA } }, 200);
  assert.equal(r.json.contact.visits, 1);
  assert.equal(r.json.contact.no_shows, 1);
  await expectCall(c, 'lookup · full shape', 'lookup', { query: { phone: WA } }, 200);
  await expectCall(c, 'lookup · +57 phone', 'lookup', { query: { compact: 'true', phone: WA_E164 } }, 200);
  await expectCall(c, 'lookup · tz + locale', 'lookup', { query: { compact: 'true', phone: WA, tz: 'America/New_York', locale: 'en-US' } }, 200);
}));

test('lookup · BSUID sender (external_id), email, a brand-new contact', () => withCtx(async (c) => {
  await pushInbound(c, { ref: BSUID, wamid: 'wamid.k2' });
  await expectCall(c, 'lookup · n8n call external_id', 'lookup', { query: { compact: 'true', external_id: BSUID } }, 200);
  await raw(c, 'upsert', { body: { email: 'Ana.Cliente@Example.com', name: 'Ana Cliente' } });
  await expectCall(c, 'lookup · by email (case-insensitive)', 'lookup', { query: { email: 'ana.cliente@example.com', compact: 'true' } }, 200);
}));

// ── guardar_datos_cliente: POST /crm/v1/contacts/upsert ───────────────────────────────────────

/** The guardar_datos_cliente body exactly as the n8n node builds it. */
const n8nSave = (over: Record<string, unknown> = {}, ref = WA): Record<string, unknown> => {
  const isPhone = /^\+?[1-9]\d{7,14}$/.test(ref);
  return { ...(isPhone ? { phone: ref } : { external_id: ref }), source_label: 'whatsapp', identities: n8nIdentities(ref), ...over };
};

test('upsert · refusals: JSON, strict keys, lengths, placeholders, no identity, consent, custom fields', () => withCtx(async (c) => {
  await expectCall(c, 'upsert · body not JSON', 'upsert', { raw: 'name=Juan' }, 422);
  await expectCall(c, 'upsert · unknown key', 'upsert', { body: n8nSave({ apellido: 'Pérez' }) }, 422);
  await expectCall(c, 'upsert · name too long', 'upsert', { body: n8nSave({ name: 'x'.repeat(257) }) }, 422);
  await expectCall(c, 'upsert · placeholder phone', 'upsert', { body: n8nSave({ phone: 'null', identities: undefined }) }, 422);
  await expectCall(c, 'upsert · placeholder identity', 'upsert', { body: n8nSave({ identities: [{ kind: 'phone', value: '{{ $json.wa_id }}' }] }) }, 422);
  await expectCall(c, 'upsert · no identity at all', 'upsert', { body: { name: 'Juan' } }, 422);
  await expectCall(c, 'upsert · bad consent', 'upsert', { body: n8nSave({ consent: 'yes' }) }, 422);
  await expectCall(c, 'upsert · unknown custom field', 'upsert', { body: n8nSave({ custom_fields: { color_favorito: 'azul' } }) }, 422);
}));

test('upsert · the n8n call for a new sender (name + email), repeat, and a BSUID sender', () => withCtx(async (c) => {
  const r = await expectCall(c, 'upsert · n8n call new contact', 'upsert', { body: n8nSave({ name: 'Juan Pérez', email: 'juan.perez@example.com' }) }, 200);
  assert.equal(r.json.contact.name, 'Juan Pérez');
  assert.ok(!('next_appointment' in r.json.contact), 'an enrichment write never looks like a booking');
  await expectCall(c, 'upsert · n8n call repeated', 'upsert', { body: n8nSave({ name: 'Juan Pérez', email: 'juan.perez@example.com' }) }, 200);
  await expectCall(c, 'upsert · n8n call BSUID sender', 'upsert', { body: n8nSave({ name: 'Sofía' }, BSUID) }, 200);
}));

test('upsert · on the contact the inbound push + profile sync created: declared name vs profile name, email only', () => withCtx(async (c) => {
  await pushInbound(c, { wamid: 'wamid.u1', profileName: 'Juancho 🎧' });
  await expectCall(c, 'upsert · declared name over the profile name', 'upsert', { body: n8nSave({ name: 'Juan Pérez' }) }, 200);
  await expectCall(c, 'upsert · email only', 'upsert', { body: n8nSave({ email: 'juan@example.com' }) }, 200);
}));

test('upsert · consent, WhatsApp username, custom fields merge + clear', () => withCtx(async (c) => {
  const def = await createFieldDefinition({ tenantId: c.s.tenantId, clientId: c.s.clientId, key: 'barbero_preferido', label: 'Barbero preferido', type: 'text' });
  assert.ok(def.ok);
  const def2 = await createFieldDefinition({ tenantId: c.s.tenantId, clientId: c.s.clientId, key: 'alergias', label: 'Alergias', type: 'text', position: 1 });
  assert.ok(def2.ok);
  c.labels[(def as { def: { id: string } }).def.id] = 'fieldBarbero';
  c.labels[(def2 as { def: { id: string } }).def.id] = 'fieldAlergias';
  await raw(c, 'upsert', { body: n8nSave({ name: 'Juan' }) });
  await expectCall(c, 'upsert · consent opted_out', 'upsert', { body: n8nSave({ consent: 'opted_out' }) }, 200);
  await expectCall(c, 'upsert · same consent again', 'upsert', { body: n8nSave({ consent: 'opted_out' }) }, 200);
  await expectCall(c, 'upsert · whatsapp username', 'upsert', { body: n8nSave({ whatsapp_username: 'juan.p' }) }, 200);
  await expectCall(c, 'upsert · custom fields set', 'upsert', { body: n8nSave({ custom_fields: { barbero_preferido: 'Ana', alergias: 'ninguna' } }) }, 200);
  await expectCall(c, 'upsert · custom fields clear one', 'upsert', { body: n8nSave({ custom_fields: { alergias: '' } }) }, 200);
}));

// ── marcar_calificado: POST /crm/v1/opportunities/qualify ─────────────────────────────────────

/** The marcar_calificado body exactly as the n8n node builds it. */
const n8nQualify = (over: Record<string, unknown> = {}, ref = WA): Record<string, unknown> => ({
  conversation_ref: ref, service: 'Corte + barba', timeframe: 'mañana', message_ref: 'wamid.q1', identities: n8nIdentities(ref), ...over,
});

/** Make one write path fail for this tenant only (BEFORE trigger that raises) — the saas-2.3 recipe. */
async function withFailure<T>(tenantId: string, table: string, fn: () => Promise<T>): Promise<T> {
  const name = `saas31_fail_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await query(`CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.tenant_id = '${tenantId}' THEN RAISE EXCEPTION 'forced failure (saas-3.1 contract test)'; END IF; RETURN NEW; END $$`);
  await query(`CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION public.${name}()`);
  try { return await fn(); } finally {
    await query(`DROP TRIGGER IF EXISTS ${name} ON ${table}`);
    await query(`DROP FUNCTION IF EXISTS public.${name}()`);
  }
}

test('qualify · refusals: JSON, schema, strict keys, placeholders, quarantined ref', () => withCtx(async (c) => {
  await expectCall(c, 'qualify · body not JSON', 'qualify', { raw: '' }, 422);
  await expectCall(c, 'qualify · no service', 'qualify', { body: n8nQualify({ service: undefined }) }, 422);
  await expectCall(c, 'qualify · empty timeframe', 'qualify', { body: n8nQualify({ timeframe: '   ' }) }, 422);
  await expectCall(c, 'qualify · service over 120', 'qualify', { body: n8nQualify({ service: 'x'.repeat(121) }) }, 422);
  await expectCall(c, 'qualify · unknown key', 'qualify', { body: n8nQualify({ stage: 'booked' }) }, 422);
  await expectCall(c, 'qualify · placeholder conversation_ref', 'qualify', { body: n8nQualify({ conversation_ref: 'undefined' }) }, 422);
  await expectCall(c, 'qualify · quarantined conversation_ref', 'qualify', { body: n8nQualify({ conversation_ref: 'quarantined:573001234567' }) }, 422);
  await expectCall(c, 'qualify · placeholder service', 'qualify', { body: n8nQualify({ service: '{{ $fromAI("servicio") }}' }) }, 422);
  await expectCall(c, 'qualify · placeholder identity', 'qualify', { body: n8nQualify({ identities: [{ kind: 'phone', value: 'null' }] }) }, 422);
}));

test('qualify · the n8n call after the inbound push: qualifies once, then idempotent; foreign message_ref ignored', () => withCtx(async (c) => {
  await pushInbound(c, { wamid: 'wamid.q1' });
  const r = await expectCall(c, 'qualify · n8n call', 'qualify', { body: n8nQualify() }, 200);
  assert.deepStrictEqual(r.json, { stage: 'qualified', status: 'open', changed: true });
  const again = await expectCall(c, 'qualify · n8n call again', 'qualify', { body: n8nQualify({ service: 'Barba', timeframe: 'hoy' }) }, 200);
  assert.equal(again.json.changed, false);
  await pushInbound(c, { ref: '573009990009', wamid: 'wamid.other' });
  await expectCall(c, 'qualify · message_ref of another conversation', 'qualify', { body: n8nQualify({ message_ref: 'wamid.other' }, '573009990009') }, 200);
}));

test('qualify · without a prior push, BSUID, after a booking, won, lost recently, failure → 503', () => withCtx(async (c) => {
  await expectCall(c, 'qualify · no prior conversation', 'qualify', { body: n8nQualify({ message_ref: undefined }) }, 200);
  await pushInbound(c, { ref: BSUID, wamid: 'wamid.b' });
  await expectCall(c, 'qualify · BSUID sender', 'qualify', { body: n8nQualify({ message_ref: 'wamid.b' }, BSUID) }, 200);
  // after a booking the sale is "booked" → nothing changes
  const ref2 = '573009990002';
  await pushInbound(c, { ref: ref2, wamid: 'wamid.2' });
  const b = await raw(c, 'appointments', { body: { site_id: c.s.siteId, service: 'Haircut', staff: 'Ana', day: day(c, 0), time: '10:00', channel: 'whatsapp', channel_user_id: ref2, conversation_ref: ref2, customer_name: 'Dos' }, headers: { 'idempotency-key': 'wamid.2' } });
  assert.equal(b.status, 201);
  c.labels[b.json.appointment.id] = 'booking2';
  await expectCall(c, 'qualify · after a booking', 'qualify', { body: n8nQualify({ message_ref: 'wamid.2' }, ref2) }, 200);
  // a won sale is terminal; a sale lost minutes ago comes back
  const ref3 = '573009990003';
  await pushInbound(c, { ref: ref3, wamid: 'wamid.3' });
  const won = await query(`UPDATE opportunities SET status = 'won', stage = 'attended', closed_at = now() WHERE tenant_id = $1 AND contact_id = (SELECT contact_id FROM conversations WHERE tenant_id = $1 AND conversation_ref = $2)`, [c.s.tenantId, ref3]);
  assert.equal(won.rowCount, 1);
  await expectCall(c, 'qualify · won sale', 'qualify', { body: n8nQualify({ message_ref: 'wamid.3' }, ref3) }, 200);
  const ref4 = '573009990004';
  await pushInbound(c, { ref: ref4, wamid: 'wamid.4' });
  const lost = await query(`UPDATE opportunities SET status = 'lost', closed_at = now(), lost_reason = 'no_respondio' WHERE tenant_id = $1 AND contact_id = (SELECT contact_id FROM conversations WHERE tenant_id = $1 AND conversation_ref = $2)`, [c.s.tenantId, ref4]);
  assert.equal(lost.rowCount, 1);
  await expectCall(c, 'qualify · sale lost minutes ago', 'qualify', { body: n8nQualify({ message_ref: 'wamid.4' }, ref4) }, 200);
  const ref5 = '573009990005';
  await pushInbound(c, { ref: ref5, wamid: 'wamid.5' });
  const fail = await withFailure(c.s.tenantId, 'opportunities', () => call(c, 'qualify', { body: n8nQualify({ message_ref: 'wamid.5' }, ref5) }));
  snaps.record(c, 'qualify · the pipeline write fails → 503', fail, {}, sortIdentities);
  assert.equal(fail.status, 503);
}));

// ── escalar_a_humano: POST /handoff/v1/escalations ────────────────────────────────────────────

/** The escalar_a_humano body exactly as the n8n node builds it (no X-Workflow-Ref header). */
const n8nEscalate = (over: Record<string, unknown> = {}, ref = WA): Record<string, unknown> => ({
  workflow_ref: WF, conversation_ref: ref, reason_code: 'user_requested', detail: 'Pide hablar con una persona', ...over,
});

test('escalate · refusals: JSON, schema, unknown/foreign workflow', () => withCtx(async (c) => {
  await expectCall(c, 'escalate · body not JSON', 'escalations', { raw: '{"workflow_ref": "wf-main", "detail": "dice "hola""}' }, 422);
  await expectCall(c, 'escalate · no workflow_ref', 'escalations', { body: n8nEscalate({ workflow_ref: undefined }) }, 422);
  await expectCall(c, 'escalate · conversation_ref too long', 'escalations', { body: n8nEscalate({ conversation_ref: '5'.repeat(257) }) }, 422);
  await expectCall(c, 'escalate · reason_code not a string', 'escalations', { body: n8nEscalate({ reason_code: 3 }) }, 422);
  await expectCall(c, 'escalate · unknown workflow', 'escalations', { body: n8nEscalate({ workflow_ref: 'wf-unknown' }) }, 404);
  const other = await seedWorkflow(c.s.tenantId, c.s.clientId, 'wf-other-conn');
  c.labels[other.connectionId] = 'otherConnection';
  await expectCall(c, 'escalate · workflow of another connection', 'escalations', { body: n8nEscalate({ workflow_ref: 'wf-other-conn' }) }, 404);
}));

test('escalate · the n8n call after the inbound push: bot → pending (201) with the alert email; again → 200', () => withCtx(async (c) => {
  await alertRecipient(c, 1);
  await pushInbound(c, { wamid: 'wamid.e1', profileName: 'Juan Perfil' });
  const r = await expectCall(c, 'escalate · n8n call', 'escalations', { body: n8nEscalate() }, 201, { emails: true });
  assert.equal(r.json.conversation.mode, 'pending');
  await expectCall(c, 'escalate · n8n call again (already pending)', 'escalations', { body: n8nEscalate({ detail: 'insiste' }) }, 200, { emails: true });
}));

test('escalate · alert rules: cooldown across conversations, alerts off, no recipients, no reason/detail', () => withCtx(async (c) => {
  await alertRecipient(c, 1);
  await pushInbound(c, { wamid: 'wamid.e1' });
  await expectCall(c, 'escalate · first conversation', 'escalations', { body: n8nEscalate({ reason_code: undefined, detail: undefined }) }, 201, { emails: true });
  await pushInbound(c, { ref: '573009990002', wamid: 'wamid.e2' });
  await expectCall(c, 'escalate · second conversation within the cooldown', 'escalations', { body: n8nEscalate({}, '573009990002') }, 201, { emails: true });
  await query(`UPDATE inbox_settings SET escalation_alert_enabled = false, escalation_alert_last_sent_at = NULL WHERE tenant_id = $1`, [c.s.tenantId]);
  await pushInbound(c, { ref: '573009990003', wamid: 'wamid.e3' });
  await expectCall(c, 'escalate · alerts disabled', 'escalations', { body: n8nEscalate({ detail: 'Queja: "me cobraron doble"\nurgente' }, '573009990003') }, 201, { emails: true });
}));

test('escalate · a conversation never pushed, a human already on it, BSUID, no recipients', () => withCtx(async (c) => {
  await expectCall(c, 'escalate · conversation never pushed (no recipients)', 'escalations', { body: n8nEscalate() }, 201, { emails: true });
  const agent = await alertRecipient(c, 1);
  const { conversationId } = await pushInbound(c, { ref: '573009990002', wamid: 'wamid.h' });
  await query(`UPDATE conversations SET mode = 'human', assigned_agent_user_id = $2 WHERE id = $1`, [conversationId, agent]);
  await expectCall(c, 'escalate · a human is already on it', 'escalations', { body: n8nEscalate({}, '573009990002') }, 200, { emails: true });
  await pushInbound(c, { ref: BSUID, wamid: 'wamid.bs' });
  await expectCall(c, 'escalate · BSUID sender', 'escalations', { body: n8nEscalate({}, BSUID) }, 201, { emails: true });
}));

test('escalate · the inbox module is off → 403 module_disabled; a default-client workflow', () => withCtx(async (c) => {
  await pushInbound(c, { wamid: 'wamid.e1' });
  await setClientModuleEnabled({ tenantId: c.s.tenantId, clientId: c.s.clientId, moduleKey: 'inbox', enabled: false });
  await expectCall(c, 'escalate · inbox off', 'escalations', { body: n8nEscalate() }, 403, { emails: true });
  await seedWorkflow(c.s.tenantId, c.s.defaultClientId, 'wf-default', c.connectionId);
  const r = await call(c, 'escalations', { body: n8nEscalate({ workflow_ref: 'wf-default' }) });
  snaps.record(c, 'escalate · workflow on the default client', r, {}, sortIdentities);
  void issueToken;
}));
