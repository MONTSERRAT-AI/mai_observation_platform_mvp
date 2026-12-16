import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';
import { loadRecountInput, recountConversations } from '../../src/metrics/conversationRecount.js';
import { buildAssistantSwitchView } from '../../src/assistant/switch.js';
import { ASSISTANT_MODE_LABEL, NO_N8N_MODE_LABEL } from '../../src/assistant/types.js';
import { landingWithoutWorkflows } from '../../src/saas/newBusiness.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';

/**
 * saas-C1 — CREATE A CLIENT WITHOUT N8N, against a real local test database:
 *  - the agency creates a business in a tenant with NO n8n connection: client, CRM/Inbox/Agenda,
 *    one INACTIVE site (no hours, address from the name) and the assistant's UNPUBLISHED draft on
 *    núcleo@2 + barbería@2 — nothing touches n8n, workflows or the assistant switch;
 *  - the same name twice gets its own address; a Dueño cannot create businesses;
 *  - the Dueño's invitation: owner of THAT business, link always returned, no email sent;
 *  - the agency home: no n8n → `usesN8n` false and a WhatsApp line per business; with n8n,
 *    today's numbers;
 *  - the value dashboard counts a native business's conversations (operator, 2026-12-15), the
 *    independent recount agrees, and there is no automation-health card; a workflow business keeps it;
 *  - the staff switch says «Sin bot: responde el equipo» for a business without n8n only;
 *  - the business's workflows route lands a business without workflows on its Inbox.
 * Only the session read and Next's boundaries are stubbed (same technique as valueDashboard.test.ts).
 */
let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', {
  namedExports: {
    getServerSession: async () => (CURRENT ? { user: { id: CURRENT.id, email: CURRENT.email, name: 'Agencia Prueba' }, session: {} } : null),
  },
});
const reqFromWeb = createRequire(pathToFileURL(resolvePath(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(reqFromWeb.resolve(spec)).href;
class Redirected extends Error { constructor(readonly to: string) { super(`redirect ${to}`); } }
mock.module(urlOf('next/navigation'), {
  namedExports: {
    redirect: (to: string) => { throw new Redirected(to); },
    notFound: () => { throw new Error('unexpected notFound()'); },
  },
});
mock.module(urlOf('next/headers'), {
  namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) },
});
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
mock.module(urlOf('next/server'), { namedExports: { connection: async () => {} } });
mock.module(urlOf('server-only'), { namedExports: {} });
const asUser = (userId: string | null) => { CURRENT = userId ? { id: userId, email: `${userId.slice(0, 8)}@test.local` } : null; };

const { createClientAction } = await import('../../web/lib/clientActions.js');
const { createInvitationAction } = await import('../../web/lib/inviteActions.js');
const { recordedEmails } = await import('../../web/lib/email.js');
const { buildAgencyHome } = await import('../../web/lib/agencyHome.js');
const { buildValueDashboard } = await import('../../web/lib/valueDashboard.js');

after(closeDb);

async function create(name: string): Promise<string> {
  const r = await createClientAction(name);
  assert.ok(r.ok && r.clientId, JSON.stringify(r));
  return r.clientId;
}

test('the agency creates a business with no n8n: modules, an inactive site and an unpublished draft', async () => {
  const s = await seedScenario();
  try {
    const agency = await seedMember(s.tenantId, { role: 'owner' });
    asUser(agency);
    assert.equal((await query(`SELECT 1 FROM n8n_connections WHERE tenant_id = $1`, [s.tenantId])).rowCount, 0, 'the tenant has no n8n at all');
    const r = await createClientAction('  Barbería Ñandú ');
    assert.ok(r.ok && r.clientId);
    assert.equal(r.siteSlug, 'barberia-nandu');
    const id = r.clientId;

    const c = await query<{ tenant_id: string; name: string; is_default: boolean }>(`SELECT tenant_id, name, is_default FROM clients WHERE id = $1`, [id]);
    assert.deepEqual(c.rows[0], { tenant_id: s.tenantId, name: 'Barbería Ñandú', is_default: false }, 'in the agency tenant');
    const mods = await query<{ module_key: string }>(`SELECT module_key FROM client_modules WHERE client_id = $1 AND enabled ORDER BY module_key`, [id]);
    assert.deepEqual(mods.rows.map((m) => m.module_key), ['crm', 'inbox', 'scheduling']);
    const site = await query<{ slug: string; name: string; active: boolean; timezone: string; opening_hours: unknown }>(
      `SELECT slug, name, active, timezone, opening_hours FROM sites WHERE client_id = $1`, [id]);
    assert.equal(site.rowCount, 1);
    assert.deepEqual(site.rows[0], { slug: 'barberia-nandu', name: 'Barbería Ñandú', active: false, timezone: 'America/Bogota', opening_hours: {} });
    const v = await query<{ status: string; core_version: string; pack_version: string; payload: Record<string, unknown>; created_by: string }>(
      `SELECT status, core_version, pack_version, payload, created_by FROM agent_profile_versions WHERE client_id = $1`, [id]);
    assert.equal(v.rowCount, 1);
    assert.equal(v.rows[0].status, 'draft', 'never published');
    assert.deepEqual([v.rows[0].core_version, v.rows[0].pack_version], ['core@2', 'barberia@2']);
    assert.equal(v.rows[0].payload.address_form, 'tu');
    assert.equal(v.rows[0].payload.confirm_before_booking, false);
    assert.equal(v.rows[0].created_by, agency);
    const audit = await query<{ action: string }>(`SELECT action FROM agent_profile_audit WHERE client_id = $1`, [id]);
    assert.deepEqual(audit.rows.map((a) => a.action), ['draft_saved']);
    // Nothing about n8n, workflows or who answers.
    const untouched = await query<{ w: string; n: string; a: string }>(
      `SELECT (SELECT count(*) FROM workflows WHERE client_id = $2) AS w, (SELECT count(*) FROM n8n_connections WHERE tenant_id = $1) AS n,
              (SELECT count(*) FROM client_assistant_settings WHERE client_id = $2) AS a`, [s.tenantId, id]);
    assert.deepEqual(untouched.rows[0], { w: '0', n: '0', a: '0' });

    // The same name again: its own address. A Dueño cannot create businesses.
    const again = await createClientAction('Barbería Ñandú');
    assert.ok(again.ok);
    assert.equal(again.siteSlug, 'barberia-nandu-2');
    const dueno = await seedMember(s.tenantId, { role: 'member', clientId: id, clientRole: 'owner' });
    asUser(dueno);
    await assert.rejects(createClientAction('Otra barbería'), /Forbidden/);
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

test('the Dueño invitation: owner of that business, link always returned, no email sent', async () => {
  const s = await seedScenario();
  try {
    asUser(await seedMember(s.tenantId, { role: 'owner' }));
    const id = await create('Barbería Norte');
    const email = `dueno-${randomUUID().slice(0, 8)}@norte.test`;
    const r = await createInvitationAction({ email, role: 'member', memberClientId: id, clientRole: 'owner' });
    assert.ok(r.ok, JSON.stringify(r));
    assert.match(r.acceptUrl, /^http/);
    // A test run never reaches the network: the mailer only records the message (staging blocks it).
    const rec = recordedEmails().filter((m) => m.to === email);
    assert.deepEqual(rec.map((m) => m.reason), ['test']);
    const inv = await query<{ member_client_id: string; client_role: string; role: string; status: string }>(
      `SELECT member_client_id, client_role, role, status FROM invitations WHERE tenant_id = $1 AND email = $2`, [s.tenantId, email]);
    assert.deepEqual(inv.rows[0], { member_client_id: id, client_role: 'owner', role: 'member', status: 'pending' });
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

test('agency home: without n8n a WhatsApp line per business; with n8n, today’s numbers', async () => {
  const s = await seedScenario();
  try {
    asUser(await seedMember(s.tenantId, { role: 'owner' }));
    const id = await create('Barbería Sur');
    let home = await buildAgencyHome(s.tenantId);
    assert.equal(home.agency.usesN8n, false);
    assert.equal(home.agency.plan, null);
    const b = home.businesses.find((x) => x.id === id)!;
    assert.deepEqual([b.workflows, b.whatsapp, b.hasInbox, b.hasAgenda], [0, 'not_connected', true, true]);
    assert.deepEqual(home.manage.looseWorkflows, []);

    await query(
      `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, address, state, external_account_id,
         waba_id, access_token_encrypted, last_verified_at, webhook_verified_at)
         VALUES ($1, $2, 'whatsapp', 'meta', 'WhatsApp', '+57 300 000 0001', 'connected', $3, '100200300', 'x', now(), now())`, [s.tenantId, id, `test-${randomUUID()}`]);
    home = await buildAgencyHome(s.tenantId);
    assert.equal(home.businesses.find((x) => x.id === id)!.whatsapp, 'connected');

    // A legacy business with n8n: the tenant uses n8n, its row counts its workflows as before.
    await seedWorkflow(s.tenantId, s.clientId, 'wf-legacy');
    home = await buildAgencyHome(s.tenantId);
    assert.equal(home.agency.usesN8n, true);
    assert.equal(home.agency.workflows, 1);
    assert.equal(home.businesses.find((x) => x.id === s.clientId)!.workflows, 1);
    assert.ok(home.agency.plan, 'its active connection still shows its plan line');
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

test('value dashboard: a native business counts its conversations; recount agrees; no health card', async () => {
  const s = await seedScenario();
  try {
    asUser(await seedMember(s.tenantId, { role: 'owner' }));
    const id = await create('Barbería Este');
    const acc = (await query<{ id: string }>(
      `INSERT INTO inbox_channel_accounts (tenant_id, client_id, kind, transport, label, address, state, external_account_id,
         waba_id, access_token_encrypted, last_verified_at, webhook_verified_at)
         VALUES ($1, $2, 'whatsapp', 'meta', 'WhatsApp', '+57 300 000 0002', 'connected', $3, '100200301', 'x', now(), now()) RETURNING id`, [s.tenantId, id, `test-${randomUUID()}`])).rows[0].id;
    const now = new Date();
    const at = (minAgo: number) => new Date(now.getTime() - minAgo * 60_000).toISOString();
    const conv = async (ref: string) => {
      const c = (await query<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref) VALUES ($1, $2, $3) RETURNING id`,
        [s.tenantId, `inbox-channel:${acc}`, ref])).rows[0].id;
      await query(`INSERT INTO inbox_channel_conversations (tenant_id, client_id, account_id, conversation_id, recipient_address) VALUES ($1, $2, $3, $4, $5)`,
        [s.tenantId, id, acc, c, `57${Math.floor(Math.random() * 1e10)}`]);
      return c;
    };
    const msg = (c: string, sender: string, when: string) =>
      query(`INSERT INTO handoff_messages (tenant_id, conversation_id, sender, text, status, occurred_at) VALUES ($1, $2, $3, 'x', $4, $5)`,
        [s.tenantId, c, sender, sender === 'user' ? 'received' : 'sent', when]);
    const A = await conv('a'); await msg(A, 'user', at(3000)); await msg(A, 'human_agent', at(2995));
    const B = await conv('b'); await msg(B, 'user', at(2000));

    const r = await buildValueDashboard(id, { period: 'last_30' }, now);
    assert.ok(r.ok);
    assert.equal(r.data.health.usesN8n, false, 'no automation-health card for a business without n8n');
    const { classes, turns } = r.data.conversations;
    assert.equal(turns.turnos, 2, 'its two native conversations are counted');
    assert.equal(turns.respondidosPorPersona, 1);
    assert.equal(classes.conIntervencionHumana, 1);
    const rc = recountConversations(await loadRecountInput(query, { tenantId: s.tenantId, clientId: id, fromIso: r.data.period.startUtc, toIso: r.data.period.endUtc, now }));
    assert.deepEqual([rc.turnos, rc.persona, rc.conIntervencion, rc.conversaciones], [turns.turnos, turns.respondidosPorPersona, classes.conIntervencionHumana, 2]);

    // A business with a workflow keeps the health card.
    await seedWorkflow(s.tenantId, s.clientId, 'wf-bot');
    const legacy = await buildValueDashboard(s.clientId, { period: 'last_30' }, now);
    assert.ok(legacy.ok);
    assert.equal(legacy.data.health.usesN8n, true);
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

test('staff switch: «Sin bot: responde el equipo» only for a business without n8n', async () => {
  const s = await seedScenario();
  try {
    asUser(await seedMember(s.tenantId, { role: 'owner' }));
    const id = await create('Barbería Oeste');
    const native = await buildAssistantSwitchView(s.tenantId, id, 'Barbería Oeste');
    assert.deepEqual([native.mode, native.label, native.usesN8n], ['n8n', NO_N8N_MODE_LABEL, false]);
    assert.equal(native.options.find((o) => o.mode === 'n8n')!.label, NO_N8N_MODE_LABEL);
    await seedWorkflow(s.tenantId, s.clientId, 'wf-x');
    const legacy = await buildAssistantSwitchView(s.tenantId, s.clientId, 'Business A');
    assert.deepEqual([legacy.label, legacy.usesN8n], [ASSISTANT_MODE_LABEL.n8n, true]);
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

test('a business without workflows lands on its Inbox (its dashboard without that module)', async () => {
  const s = await seedScenario();
  try {
    asUser(await seedMember(s.tenantId, { role: 'owner' }));
    const id = await create('Barbería Plaza');
    assert.equal(await landingWithoutWorkflows(s.tenantId, id), `/clients/${id}/inbox`);
    await setClientModuleEnabled({ tenantId: s.tenantId, clientId: id, moduleKey: 'inbox', enabled: false });
    assert.equal(await landingWithoutWorkflows(s.tenantId, id), `/clients/${id}/analytics`);
  } finally {
    await cleanupTenant(s.tenantId);
  }
});
