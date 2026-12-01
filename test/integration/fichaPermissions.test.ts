import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { createAccessRole } from '../../src/db/repositories/accessRoles.js';
import { ensureClientPaymentMethods } from '../../src/db/repositories/scheduling/paymentMethods.js';
import { recordPaymentForCompleted } from '../../src/scheduling/payments.js';
import * as notes from '../../src/db/repositories/contactNotes.js';
import * as tags from '../../src/db/repositories/contactTags.js';
import { SYSTEM_ROLE_PERMISSIONS } from '../../web/lib/permissions/catalog.js';

/**
 * ux-3 — WHAT THE SERVER RETURNS, per role, for a person's ficha. Every surface (Contactos, Inbox,
 * Pipeline, the full record) builds its ficha on the server for the REAL resolved scope of the
 * login (web/lib/access getAccessScope → lib/ficha/viewer → lib/ficha/load), so these assertions
 * are on the data that leaves the server, not on what a component chooses to hide.
 *
 * Roles: agency (tenant owner), Dueño, Recepción (the «setter» system role — Recepción IS the
 * Setter role, one key), Profesional (a login bound to a staff column), a custom role
 * (contacts only), and Recepción without «Ver cobros».
 */
let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', {
  namedExports: { getServerSession: async () => (CURRENT ? { user: { id: CURRENT.id, email: CURRENT.email }, session: {} } : null) },
});
const reqFromWeb = createRequire(pathToFileURL(resolvePath(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(reqFromWeb.resolve(spec)).href;
mock.module(urlOf('next/navigation'), { namedExports: { redirect: () => { throw new Error('redirect'); }, notFound: () => { throw new Error('notFound'); } } });
mock.module(urlOf('next/headers'), { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });

const { getAccessScope } = await import('../../web/lib/access.js');
const { fichaViewerFor } = await import('../../web/lib/ficha/viewer.js');
const { loadPersonFicha } = await import('../../web/lib/ficha/load.js');

const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await query<T>(sql, params)).rows[0];

let s: Scenario;
let contactId: string;
let otherId: string;
let conversationId: string;
let paidOppId: string;
const who: Record<string, string> = {};
after(async () => {
  if (s) await cleanupTenant(s.tenantId);
  await closeDb();
});

async function login(kind: 'staff' | 'custom', accessRoleId?: string): Promise<string> {
  const id = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,$2,$3,true)`, [id, `U ${id.slice(0, 6)}`, `${id.slice(0, 8)}@test.local`]);
  if (kind === 'staff')
    await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, scheduling_site_id, scheduling_staff_id) VALUES ($1,$2,'member',$3,'staff',$4,$5)`, [s.tenantId, id, s.clientId, s.siteId, s.staffA]);
  else
    await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, access_role_id) VALUES ($1,$2,'member',$3,'custom',$4)`, [s.tenantId, id, s.clientId, accessRoleId]);
  return id;
}
async function customRole(name: string, permissions: string[]): Promise<string> {
  const r = await createAccessRole({ tenantId: s.tenantId, clientId: s.clientId, name, description: name, permissions, actorUserId: who.agency, actorEmail: null, auditChanges: {} });
  assert.ok(r.ok, JSON.stringify(r));
  return r.ok ? r.id : '';
}

async function appt(o: { hours: number; status: string; opportunityId?: string }): Promise<string> {
  const r = await one<{ id: string }>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, opportunity_id,
        start_at, service_end_at, blocked_from, blocked_until,
        service_name_snapshot, duration_min_snapshot, price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot,
        status, origin, created_by_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,
        now() + make_interval(hours => $8::int), now() + make_interval(hours => $8::int) + interval '60 min',
        now() + make_interval(hours => $8::int), now() + make_interval(hours => $8::int) + interval '60 min',
        'Corte clásico', 60, '45000', 0, 0, $9, 'n8n', 'n8n')
     RETURNING id`,
    [s.tenantId, s.clientId, s.siteId, s.staffA, s.serviceHaircut, contactId, o.opportunityId ?? null, o.hours, o.status],
  );
  return r.id;
}

before(async () => {
  s = await seedScenario({ enableScheduling: true, enableCrm: true, enableCampaigns: true });
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  who.agency = await seedMember(s.tenantId, { role: 'owner' });
  who.owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  who.staff = await login('staff');
  who.custom = await login('custom', await customRole('Solo contactos', ['contacts.view', 'contacts.edit']));
  who.setterNoMoney = await login('custom', await customRole('Recepción sin cobros', [...SYSTEM_ROLE_PERMISSIONS.setter].filter((k) => k !== 'payments.view' && k !== 'payments.record')));

  await query(`UPDATE staff SET public_photo_url = 'https://cdn.example.com/ana.jpg' WHERE id = $1`, [s.staffA]);
  contactId = (await one<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name, phone_e164, whatsapp_username, origin_kind)
       VALUES ($1,$2,'whatsapp','CO.STGC1A2B3C4D','Laura Gómez','+573001234567','laura.g','organic_whatsapp') RETURNING id`,
    [s.tenantId, s.clientId],
  )).id;
  otherId = (await one<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name) VALUES ($1,$2,'whatsapp','CO.STGC9Z9Z9Z9Z','Laura G.') RETURNING id`,
    [s.tenantId, s.clientId],
  )).id;
  await query(`INSERT INTO duplicate_contact_candidates (tenant_id, client_id, contact_id_keep, contact_id_duplicate, reason) VALUES ($1,$2,$3,$4,'identity_collision')`, [s.tenantId, s.clientId, contactId, otherId]);

  await seedWorkflow(s.tenantId, s.clientId, 'wf-ficha');
  conversationId = (await one<{ id: string }>(
    `INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref, contact_id) VALUES ($1,'wf-ficha','CO.STGC1A2B3C4D',$2) RETURNING id`,
    [s.tenantId, contactId],
  )).id;
  await query(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, status, text, content_type, occurred_at) VALUES ($1,$2,'user','received','¿Tienen cita el jueves?','text', now() - interval '2 hours')`, [s.tenantId, conversationId]);

  await notes.createNote({ tenantId: s.tenantId, clientId: s.clientId, contactId, body: 'Prefiere la tarde', createdByUserId: who.owner });
  const vip = await tags.createTag({ tenantId: s.tenantId, clientId: s.clientId, name: 'VIP', color: 'amber' });
  await tags.createTag({ tenantId: s.tenantId, clientId: s.clientId, name: 'Referido', color: 'blue' });
  assert.ok(vip.ok);
  if (vip.ok) await tags.attachTag({ tenantId: s.tenantId, clientId: s.clientId, contactId, tagId: vip.tag.id, actorUserId: who.owner });

  const opp = await one<{ id: string }>(
    `INSERT INTO opportunities (tenant_id, client_id, contact_id, conversation_id, status, stage, lead_at, booked_at, attended_at, paid_at, closed_at)
       VALUES ($1,$2,$3,$4,'won','paid', now() - interval '9 days', now() - interval '8 days', now() - interval '3 days', now() - interval '3 days', now() - interval '3 days') RETURNING id`,
    [s.tenantId, s.clientId, contactId, conversationId],
  );
  paidOppId = opp.id;
  await ensureClientPaymentMethods(s.tenantId, s.clientId);
  const done = await appt({ hours: -72, status: 'completed', opportunityId: opp.id });
  const rec = await recordPaymentForCompleted({ tenantId: s.tenantId, clientId: s.clientId, appointmentId: done, draft: { methodKey: 'efectivo', service: {} }, actor: { userId: who.owner } });
  assert.ok(rec.ok, rec.ok ? '' : rec.error);
  await appt({ hours: 48, status: 'confirmed' });
});

async function fichaAs(user: string, context: 'contactos' | 'inbox' | 'pipeline' | 'record' = 'contactos') {
  CURRENT = { id: user, email: `${user.slice(0, 8)}@test.local` };
  const scope = await getAccessScope();
  const view = await loadPersonFicha(scope.tenantId, s.clientId, contactId, fichaViewerFor(scope, s.clientId), context);
  assert.ok(view, 'the ficha resolves');
  return view!;
}

test('Contactos — agency: everything, the sale with its amount, the origin link, «Más acciones», «Detalles técnicos»', async () => {
  const v = await fichaAs(who.agency);
  assert.equal(v.identity.name, 'Laura Gómez');
  assert.equal(v.identity.identityLine, '+57 300 1234567', 'the phone formatted for reading (formatInternational)');
  assert.equal(v.identity.origin?.label, 'WhatsApp');
  assert.equal(v.identity.origin?.href, `/clients/${s.clientId}/contacts?origin=organico`, 'the origin leads to the people who came the same way');
  assert.equal(v.sale?.stage, 'paid');
  assert.equal(v.sale?.href, `/clients/${s.clientId}/pipeline?opp=${v.sale?.id}`);
  assert.match(v.sale?.payment?.amount ?? '', /45\.000/);
  assert.equal(v.next?.staff?.id, s.staffA, 'the appointment carries the professional id');
  assert.equal(v.next?.staff?.photoUrl, 'https://cdn.example.com/ana.jpg', '…and the photo');
  assert.match(v.next?.href ?? '', new RegExp(`^/clients/${s.clientId}/scheduling/agenda\\?date=\\d{4}-\\d{2}-\\d{2}&appt=${v.next?.id}$`), 'opens THAT appointment');
  assert.deepEqual(v.actions.map((a) => [a.key, !!a.href]), [['conversation', true], ['book', true], ['record', true]]);
  assert.equal(v.manage?.canDelete, true);
  assert.deepEqual(v.manage?.duplicates.map((d) => d.otherName), ['Laura G.']);
  assert.ok(v.technical?.some((t) => t.value === 'CO.STGC1A2B3C4D'), 'the agency finds the channel id under «Detalles técnicos»');
  assert.deepEqual(v.tags?.catalogue.map((t) => t.name), ['Referido'], 'the tags not on the person yet');
});

test('Contactos — Dueño: like the agency minus «Detalles técnicos» and delete/merge (contacts.delete is agency-only)', async () => {
  const v = await fichaAs(who.owner);
  assert.match(v.sale?.payment?.amount ?? '', /45\.000/);
  assert.ok(v.identity.origin);
  assert.equal(v.technical, null);
  assert.equal(v.manage, null);
  assert.ok(!JSON.stringify(v).includes('CO.STGC'), 'no channel id leaves the server');
});

test('Contactos — Recepción (Setter): sale with amount (its role has «Ver cobros»), origin, no technical, no merge', async () => {
  const v = await fichaAs(who.setter);
  assert.match(v.sale?.payment?.amount ?? '', /45\.000/);
  assert.ok(v.identity.origin);
  assert.ok(v.messages && v.messages.items.length === 1);
  assert.equal(v.manage, null);
  assert.equal(v.technical, null);
  assert.equal(v.canEditContact, true);
  assert.ok(!JSON.stringify(v).includes('CO.STGC'));
});

test('Contactos — Recepción without «Ver cobros»: the sale arrives WITHOUT money', async () => {
  const v = await fichaAs(who.setterNoMoney);
  assert.ok(v.sale, 'still sees the sale (pipeline.view)');
  assert.equal(v.sale?.payment, null, 'but not the amount');
  assert.ok(!/45\.000|45000/.test(JSON.stringify(v)), 'no amount anywhere in what the server sent');
});

test('Contactos — custom role «Solo contactos»: no sale, no origin, no agenda, no messages — not even in the payload', async () => {
  const v = await fichaAs(who.custom);
  assert.equal(v.sale, null, 'no pipeline.view → no sale');
  assert.equal(v.identity.origin, null, 'no campaigns.view → no origin');
  assert.equal(v.next, null);
  assert.equal(v.appointments, null);
  assert.equal(v.visits, null);
  assert.equal(v.messages, null, 'no inbox.view → no messages');
  assert.deepEqual(v.actions.map((a) => a.key), ['record'], 'no Conversación (no Inbox), no Agendar (no agenda.book)');
  assert.equal(v.notes?.canAdd, true);
  assert.equal(v.tags?.canEdit, true);
  const json = JSON.stringify(v);
  for (const leak of ['45.000', 'pipeline?opp=', 'Corte clásico', '¿Tienen cita', 'origin=']) assert.ok(!json.includes(leak), `nothing of «${leak}»`);
});

test('Profesional: no contact points, no CRM or Inbox doors (and the Contactos page itself needs contacts.view)', async () => {
  const v = await fichaAs(who.staff);
  assert.equal(v.identity.identityLine, null, 'no phone for a professional login');
  assert.equal(v.sale, null);
  assert.equal(v.notes, null);
  assert.equal(v.messages, null);
  assert.ok(!v.actions.some((a) => a.key === 'conversation' || a.key === 'record'));
  assert.ok(!JSON.stringify(v).includes('+57'), 'the phone never leaves the server');
});

// ── ux-3 B: the Inbox «Ficha del cliente» endpoint ──────────────────────────────────

const { GET: inboxContact } = await import('../../web/app/api/inbox/[clientId]/conversations/[conversationId]/contact/route.js');
type InboxBody = Record<string, unknown> & { kind?: string; view?: import('../../web/lib/ficha/model.js').PersonFichaView };

async function inboxAs(user: string, conversation?: string): Promise<{ status: number; body: InboxBody }> {
  CURRENT = { id: user, email: `${user.slice(0, 8)}@test.local` };
  const res = await inboxContact(new Request('http://x/'), { params: Promise.resolve({ clientId: s.clientId, conversationId: conversation ?? conversationId }) });
  return { status: res.status, body: (await res.json()) as InboxBody };
}

test('Inbox — the endpoint returns the person (stored name, @usuario, stored phone) and the sale, never the conversation ref as identity', async () => {
  const { status, body } = await inboxAs(who.setter);
  assert.equal(status, 200);
  assert.equal(body.kind, 'person');
  const v = body.view!;
  assert.equal(v.context, 'inbox');
  assert.equal(v.identity.name, 'Laura Gómez');
  assert.equal(v.identity.identityLine, '+57 300 1234567', 'the stored phone, formatted');
  assert.equal(v.sale?.stage, 'paid', "the person's sale comes back");
  assert.ok(v.notes && v.tags, 'contact details (Recepción has contacts.view)');
  assert.equal(v.actions[0].href, `/clients/${s.clientId}/inbox?c=${conversationId}`, '«Conversación» is this conversation');
  assert.ok(!JSON.stringify(body).includes('CO.STGC'), 'no raw channel id for a business login');
});

test('Inbox — agency: the raw channel id only under «Detalles técnicos»', async () => {
  const v = (await inboxAs(who.agency)).body.view!;
  assert.ok(v.technical?.some((t) => t.label === 'ID del canal' && t.value === 'CO.STGC1A2B3C4D'));
  assert.notEqual(v.identity.identityLine, 'CO.STGC1A2B3C4D');
  assert.notEqual(v.identity.name, 'CO.STGC1A2B3C4D');
});

test('Inbox — Dueño: everything but «Detalles técnicos»', async () => {
  const v = (await inboxAs(who.owner)).body.view!;
  assert.match(v.sale?.payment?.amount ?? '', /45\.000/);
  assert.equal(v.technical, null);
});

test('Inbox — a custom role with the Inbox but WITHOUT contacts.view gets only the name and phone the conversation already shows', async () => {
  const inboxOnly = await login('custom', await customRole('Solo conversaciones', ['inbox.view', 'inbox.reply']));
  const { status, body } = await inboxAs(inboxOnly);
  assert.equal(status, 200);
  const v = body.view!;
  assert.equal(v.identity.name, 'Laura Gómez');
  assert.equal(v.identity.identityLine, '+57 300 1234567');
  for (const k of ['notes', 'tags', 'sale', 'businessData', 'consent', 'next', 'appointments', 'technical'] as const) assert.equal(v[k], null, `${k} is not sent`);
  assert.equal(v.identity.clientType, null);
  assert.equal(v.identity.origin, null);
  assert.deepEqual(v.actions.map((a) => a.key), ['conversation'], 'no full record without contacts.view');
  const json = JSON.stringify(body);
  for (const leak of ['Prefiere la tarde', 'VIP', '45.000', 'Corte clásico']) assert.ok(!json.includes(leak), `nothing of «${leak}»`);
});

test('Inbox — no Inbox access (Profesional, «Solo contactos»): the endpoint is a 404', async () => {
  assert.equal((await inboxAs(who.staff)).status, 404);
  assert.equal((await inboxAs(who.custom)).status, 404);
});

test('Inbox — a conversation with no contact: no raw id as identity; a phone ref is formatted; agency sees the id under «Detalles técnicos»', async () => {
  const bsuid = (await one<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1,'wf-ficha','CO.STGC5555AAAA') RETURNING id`, [s.tenantId])).id;
  const phone = (await one<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1,'wf-ficha','573109998877') RETURNING id`, [s.tenantId])).id;
  const asSetter = await inboxAs(who.setter, bsuid);
  assert.equal(asSetter.body.kind, 'unlinked');
  assert.equal((asSetter.body.identity as { identityLine: string | null }).identityLine, null);
  assert.equal(asSetter.body.canLink, true);
  assert.equal(asSetter.body.technical, null);
  assert.ok(!JSON.stringify(asSetter.body).includes('CO.STGC'));
  const asAgency = await inboxAs(who.agency, bsuid);
  assert.deepEqual(asAgency.body.technical, [{ label: 'ID del canal', value: 'CO.STGC5555AAAA' }]);
  const byPhone = await inboxAs(who.setter, phone);
  assert.equal((byPhone.body.identity as { identityLine: string }).identityLine, '+57 310 9998877');
});

// ── ux-3 C: the Pipeline sale drawer ───────────────────────────────────────────────────

const pipelineActions = await import('../../web/lib/pipelineActions.js');

async function saleAs(user: string, opportunityId: string) {
  CURRENT = { id: user, email: `${user.slice(0, 8)}@test.local` };
  return pipelineActions.loadPipelineFichaAction(s.clientId, opportunityId);
}
async function openLead(): Promise<string> {
  return (await one<{ id: string }>(
    `INSERT INTO opportunities (tenant_id, client_id, contact_id, conversation_id, status, stage, lead_at) VALUES ($1,$2,$3,$4,'open','lead', now() - interval '2 days') RETURNING id`,
    [s.tenantId, s.clientId, contactId, conversationId],
  )).id;
}

test('Pipeline — the drawer is about THIS sale: Venta first, its messages, Próxima cita; amount by payments.view', async () => {
  const lead = await openLead();
  const r = await saleAs(who.setter, lead);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.view.sale?.id, lead, 'this sale, not the latest paid one');
  assert.equal(r.view.sale?.payment, null, 'a lead has no payment');
  assert.deepEqual(r.view.sale?.actions, { qualify: true, unqualify: false, lose: true, reopen: false }, 'Recepción has pipeline.edit');
  assert.equal(r.view.messages?.items.length, 1, 'the sale\'s conversation');
  assert.ok(r.view.next, 'Próxima cita');
  const paid = await saleAs(who.setterNoMoney, paidOppId);
  assert.ok(paid.ok && paid.view.sale && paid.view.sale.payment === null, 'no «Ver cobros» → no amount');
  const owner = await saleAs(who.owner, paidOppId);
  assert.ok(owner.ok && /45\.000/.test(owner.view.sale?.payment?.amount ?? ''), 'Dueño sees the amount');
  const agency = await saleAs(who.agency, paidOppId);
  assert.ok(agency.ok && agency.view.technical, 'agency: «Detalles técnicos»');
  await query(`DELETE FROM opportunities WHERE id = $1`, [lead]);
});

test('Pipeline — a role that may SEE the pipeline but not edit it gets no actions, and the server refuses them', async () => {
  const lead = await openLead();
  const reader = await login('custom', await customRole('Pipeline lectura', ['contacts.view', 'pipeline.view']));
  const r = await saleAs(reader, lead);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.view.sale?.actions, { qualify: false, unqualify: false, lose: false, reopen: false });
  CURRENT = { id: reader, email: 'x@test.local' };
  const q = await pipelineActions.qualifyOpportunityAction(s.clientId, lead, { service: 'Corte', timeframe: 'hoy' });
  assert.equal(q.ok, false, 'Calificar is refused');
  const l = await pipelineActions.markOpportunityLostAction(s.clientId, lead, { reason: 'precio', note: '' });
  assert.equal(l.ok, false, 'Marcar perdida is refused');
  const still = await one<{ stage: string; status: string }>(`SELECT stage, status FROM opportunities WHERE id = $1`, [lead]);
  assert.deepEqual(still, { stage: 'lead', status: 'open' }, 'nothing changed');
  await query(`DELETE FROM opportunities WHERE id = $1`, [lead]);
});

test('Pipeline — no pipeline.view (Profesional, «Solo contactos»): the drawer is refused', async () => {
  assert.equal((await saleAs(who.staff, paidOppId)).ok, false);
  assert.equal((await saleAs(who.custom, paidOppId)).ok, false);
});

test('Pipeline — a lost sale keeps its stage marker; Reabrir only inside the window, else the reason', async () => {
  const lost = (await one<{ id: string }>(
    `INSERT INTO opportunities (tenant_id, client_id, contact_id, status, stage, lead_at, qualified_at, closed_at, lost_reason)
       VALUES ($1,$2,$3,'lost','qualified', now() - interval '60 days', now() - interval '59 days', now() - interval '40 days', 'precio') RETURNING id`,
    [s.tenantId, s.clientId, contactId],
  )).id;
  const r = await saleAs(who.setter, lost);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.view.sale?.steps.map((x) => x.state), ['done', 'lost', 'todo', 'todo', 'todo'], 'the stage where it was lost is marked');
  assert.equal(r.view.sale?.lost?.reason, 'Precio');
  assert.equal(r.view.sale?.actions.reopen, false, '40 days > the default window');
  assert.match(r.view.sale?.reopenNote ?? '', /No se puede reabrir: pasaron 40 días/);
  await query(`DELETE FROM opportunities WHERE id = $1`, [lost]);
});

// ── ux-3 D: the full contact page ─────────────────────────────────────────────────────

const { loadContactTimelineAction } = await import('../../web/lib/crmActions.js');
const { timelineSourcesFor, loadModules } = await import('../../web/lib/ficha/load.js');

async function recordAs(user: string) {
  return fichaAs(user, 'record');
}

test('Record — agency: the value («Ha gastado»), habits, sale, origin, «Más acciones», «Detalles técnicos»; no «Abrir ficha completa»', async () => {
  const v = await recordAs(who.agency);
  assert.equal(v.context, 'record');
  assert.match(v.visits?.value?.spent ?? '', /45\.000/, 'customer value with payments.view');
  assert.equal(v.visits?.habits?.service, 'Corte clásico');
  assert.ok(v.sale && v.identity.origin && v.manage && v.technical);
  assert.deepEqual(v.actions.map((a) => a.key), ['conversation', 'book'], 'the page IS the full record');
});

test('Record — Recepción without «Ver cobros»: no customer value and no sale amount anywhere in the payload', async () => {
  const v = await recordAs(who.setterNoMoney);
  assert.equal(v.visits?.value, null);
  assert.equal(v.sale?.payment, null);
  assert.ok(!/45\.000|45000/.test(JSON.stringify(v)));
});

test('Record — custom «Solo contactos»: no value, no origin, no sale, no appointments; the timeline has notes + activity only', async () => {
  const v = await recordAs(who.custom);
  assert.equal(v.visits, null);
  assert.equal(v.identity.origin, null);
  assert.equal(v.sale, null);
  assert.equal(v.appointments, null);
  CURRENT = { id: who.custom, email: 'c@test.local' };
  const scope = await getAccessScope();
  const sources = timelineSourcesFor(await loadModules(scope.tenantId, s.clientId), fichaViewerFor(scope, s.clientId));
  assert.deepEqual(sources, ['note', 'activity'], 'no conversations without inbox.view, no appointments without agenda.view');
  const widened = await loadContactTimelineAction(s.clientId, contactId, null, ['conversation']);
  assert.ok(widened.ok && widened.page.items.length === 0, '«Cargar más» can\'t ask for conversations either');
  const all = await loadContactTimelineAction(s.clientId, contactId, null, []);
  assert.ok(all.ok && all.page.items.every((it) => it.kind !== 'conversation'), 'nor get them through «Todo»');
});

test('Record — Dueño: value and sale, no technical, no merge/delete; the timeline includes conversations', async () => {
  const v = await recordAs(who.owner);
  assert.match(v.visits?.value?.spent ?? '', /45\.000/);
  assert.equal(v.manage, null);
  assert.equal(v.technical, null);
  CURRENT = { id: who.owner, email: 'o@test.local' };
  const t = await loadContactTimelineAction(s.clientId, contactId, null, []);
  assert.ok(t.ok && t.page.items.some((it) => it.kind === 'conversation'));
});
