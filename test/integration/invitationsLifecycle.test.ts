import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, type Scenario } from './fixtures.js';
import {
  createOrReplacePendingInvitation,
  generateInviteToken,
  hashInviteToken,
} from '../../src/db/repositories/invitations.js';
import { createTenantWithOwner } from '../../src/db/repositories/tenantMembers.js';

/**
 * INV-1 — invitations you can always manage; email is best-effort. Drives the REAL server
 * actions (web/lib/inviteActions.ts) with a stubbed session + Next boundaries, against the
 * test DB, and a controllable mailer double so delivery failures can be simulated:
 *
 *   - re-inviting a person with a live pending invite returns the invite + actions, never a
 *     dead-end (and never silently replaces it); the production case — a staff profile whose
 *     old invite EXPIRED — no longer blocks;
 *   - revoke kills the link at once; renew an expired one; role change = revoke + new;
 *   - an email failure still returns a working link and stores the failure;
 *   - «Copiar enlace» later returns the same link (encrypted at rest), and rotates for a
 *     pre-INV-1 row with no ciphertext;
 *   - resend is rate-limited per invitation;
 *   - a person who signed up WITHOUT the link (empty personal workspace) accepts into the
 *     right business and role; a workspace with data is never discarded;
 *   - the permission matrix, hitting the actions directly.
 */

let CURRENT: { id: string; email: string } | null = null;
mock.module('../../web/lib/session.ts', {
  namedExports: { getServerSession: async () => (CURRENT ? { user: { id: CURRENT.id, email: CURRENT.email, name: 'Tester' }, session: {} } : null) },
});
const reqFromWeb = createRequire(pathToFileURL(resolvePath(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(reqFromWeb.resolve(spec)).href;
mock.module(urlOf('next/navigation'), {
  namedExports: {
    redirect: () => { throw new Error('refused: redirect()'); },
    notFound: () => { throw new Error('refused: notFound()'); },
  },
});
mock.module(urlOf('next/headers'), {
  namedExports: { headers: async () => new Headers({ host: 'localhost:3999' }), cookies: async () => ({ get: () => undefined, getAll: () => [] }) },
});
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });

/** The mailer double: 'ok' sends, 'quota' fails like Resend's daily quota, 'unconfigured' like a missing key. */
let MAIL: 'ok' | 'quota' | 'unconfigured' = 'ok';
const SENT: Array<{ to: string; html: string; logLink?: boolean }> = [];
mock.module('../../web/lib/email.ts', {
  namedExports: {
    isEmailConfigured: true,
    sendEmail: async (p: { to: string; html: string; logLink?: boolean }) => {
      SENT.push(p);
      if (MAIL === 'quota') return { ok: false, error: 'Email send failed (HTTP 429): daily_quota_exceeded', code: 'quota' };
      if (MAIL === 'unconfigured') return { ok: false, error: 'Email sending is not configured.', code: 'not_configured' };
      return { ok: true, id: 'stub' };
    },
  },
});

const inv = await import('../../web/lib/inviteActions.js');

const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t).catch(() => {});
  await closeDb();
});

const emailOf = async (userId: string) => (await query<{ email: string }>(`SELECT email FROM "user" WHERE id = $1`, [userId])).rows[0]!.email;
async function as(userId: string | null) {
  CURRENT = userId ? { id: userId, email: await emailOf(userId) } : null;
}
const tokenOf = (url: string) => new URL(url).searchParams.get('token')!;
const newEmail = (p = 'p') => `${p}-${randomUUID().slice(0, 8)}@inv.test`;

async function scenario() {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  const agency = await seedMember(s.tenantId, { role: 'owner' });
  return { s, agency };
}

/** A bare auth user (an invitee who will sign in). */
async function seedUser(email: string): Promise<string> {
  const id = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, 'Invitee', $2, true)`, [id, email]);
  return id;
}
const row = async (id: string) =>
  (await query<Record<string, unknown>>(`SELECT * FROM invitations WHERE id = $1`, [id])).rows[0]!;
const auditActions = async (tenantId: string, invitationId: string) =>
  (await query<{ action: string }>(`SELECT action FROM access_audit_events WHERE tenant_id = $1 AND target_id = $2 ORDER BY created_at, action`, [tenantId, invitationId])).rows.map((r) => r.action);

async function createSetter(s: Scenario, email: string) {
  const r = await inv.createInvitationAction({ email, role: 'member', memberClientId: s.clientId, clientRole: 'setter' });
  assert.equal(r.ok, true, r.ok ? '' : r.error);
  if (!r.ok) throw new Error('unreachable');
  return r;
}

async function acceptAs(email: string, url: string, userId?: string) {
  const id = userId ?? (await seedUser(email));
  CURRENT = { id, email };
  return { id, result: await inv.acceptInvitationAction(tokenOf(url)) };
}

test('re-inviting someone with a pending invitation offers the actions instead of a dead-end (and keeps the first link)', async () => {
  const { s, agency } = await scenario();
  await as(agency);
  const email = newEmail();
  const first = await createSetter(s, email);
  const again = await inv.createInvitationAction({ email, role: 'member', memberClientId: s.clientId, clientRole: 'setter' });
  assert.equal(again.ok, false);
  assert.ok(!again.ok && again.conflict, 'a conflict, not a bare error');
  if (again.ok || !again.conflict) return;
  assert.equal(again.conflict.invitationId, first.invitationId);
  assert.equal(again.conflict.manageable, true);
  assert.match(again.conflict.message, /^Ya tiene una invitación pendiente desde el .+ como Recepción\.$/);
  // Never silently replaced: still ONE invitation, and its link is unchanged.
  const n = await query<{ n: number }>(`SELECT count(*)::int n FROM invitations WHERE tenant_id = $1 AND email = $2`, [s.tenantId, email]);
  assert.equal(n.rows[0].n, 1);
  // The actions the screen offers work on it: copy returns the SAME link…
  const copied = await inv.copyInvitationLinkAction(again.conflict.invitationId);
  assert.ok(copied.ok);
  if (copied.ok) assert.equal(copied.acceptUrl, first.acceptUrl);
  // …and «Revocar y crear nueva» replaces it in one action: old link dead, new one works.
  const replaced = await inv.createInvitationAction({ email, role: 'member', memberClientId: s.clientId, clientRole: 'setter', replaceInvitationId: first.invitationId });
  assert.ok(replaced.ok, replaced.ok ? '' : replaced.error);
  assert.equal((await row(first.invitationId)).status, 'revoked');
  const oldTry = await acceptAs(email, first.acceptUrl);
  assert.equal(oldTry.result.ok, false);
  if (replaced.ok) {
    const ok = await acceptAs(email, replaced.acceptUrl, oldTry.id);
    assert.equal(ok.result.ok, true, ok.result.error);
  }
});

test('PRODUCTION CASE: a staff profile whose old invitation EXPIRED can be invited again (and a live one is offered, not a dead-end)', async () => {
  const { s, agency } = await scenario();
  await as(agency);
  const staffInvite = (email: string) =>
    inv.createInvitationAction({ email, role: 'member', memberClientId: s.clientId, clientRole: 'staff', schedulingSiteId: s.siteId, schedulingStaffId: s.staffA });
  const a = newEmail('pro');
  const first = await staffInvite(a);
  assert.ok(first.ok, first.ok ? '' : first.error);
  if (!first.ok) return;
  // Live pending for that staff profile, another email (e.g. a typo fixed): offered, with actions.
  const b = newEmail('pro2');
  const blocked = await staffInvite(b);
  assert.ok(!blocked.ok && blocked.conflict?.reason === 'staff' && blocked.conflict.manageable, 'staff conflict carries actions');
  if (!blocked.ok && blocked.conflict) assert.match(blocked.conflict.message, new RegExp(`pendiente para ${a.replace('.', '\\.')}`));
  // It EXPIRES (status stays 'pending' in the row, exactly like production) → never blocks.
  await query(`UPDATE invitations SET expires_at = now() - interval '1 day' WHERE id = $1`, [first.invitationId]);
  const now = await staffInvite(b);
  assert.ok(now.ok, now.ok ? '' : now.error);
  assert.equal((await row(first.invitationId)).status, 'expired', 'the lapsed one now says expired');
});

test('revoking kills the old link immediately and is audited with who revoked', async () => {
  const { s, agency } = await scenario();
  await as(agency);
  const email = newEmail();
  const c = await createSetter(s, email);
  await as(agency);
  const r = await inv.revokeInvitationAction(c.invitationId);
  assert.equal(r.ok, true);
  const after = await row(c.invitationId);
  assert.equal(after.status, 'revoked');
  assert.equal(after.revoked_by, agency);
  assert.ok(after.revoked_at);
  const tryIt = await acceptAs(email, c.acceptUrl);
  assert.equal(tryIt.result.ok, false);
  assert.match(tryIt.result.error ?? '', /ya no es válida/);
  assert.deepEqual(await auditActions(s.tenantId, c.invitationId), ['invitation.created', 'invitation.revoked']);
  // Copy / resend refuse a revoked one.
  await as(agency);
  assert.equal((await inv.copyInvitationLinkAction(c.invitationId)).ok, false);
  assert.equal((await inv.resendInvitationAction(c.invitationId)).ok, false);
});

test('renew an expired invitation: same person and role, new expiry, fresh link (the old one stays dead)', async () => {
  const { s, agency } = await scenario();
  await as(agency);
  const email = newEmail();
  const c = await createSetter(s, email);
  // Renewing a LIVE one is refused (only expired ones renew).
  assert.equal((await inv.renewInvitationAction(c.invitationId)).ok, false);
  await query(`UPDATE invitations SET expires_at = now() - interval '1 hour' WHERE id = $1`, [c.invitationId]);
  // A lapsed invite can't be copied / resent — only renewed.
  assert.match(((await inv.copyInvitationLinkAction(c.invitationId)) as { error: string }).error, /venció/);
  const r = await inv.renewInvitationAction(c.invitationId);
  assert.ok(r.ok, r.ok ? '' : r.error);
  if (!r.ok) return;
  assert.equal(r.invitationId, c.invitationId, 'same invitation');
  assert.notEqual(r.acceptUrl, c.acceptUrl, 'fresh link');
  const after = await row(c.invitationId);
  assert.equal(after.status, 'pending');
  assert.equal(after.client_role, 'setter');
  assert.ok((after.expires_at as Date).getTime() > Date.now() + 6 * 86_400_000);
  const old = await acceptAs(email, c.acceptUrl);
  assert.equal(old.result.ok, false, 'the pre-renewal link is dead');
  const ok = await acceptAs(email, r.acceptUrl, old.id);
  assert.equal(ok.result.ok, true, ok.result.error);
  assert.ok((await auditActions(s.tenantId, c.invitationId)).includes('invitation.renewed'));
  assert.ok((await auditActions(s.tenantId, c.invitationId)).includes('invitation.accepted'));
});

test('changing the role of a pending invitation = revoke + new, in one action', async () => {
  const { s, agency } = await scenario();
  await as(agency);
  const email = newEmail();
  const c = await createSetter(s, email);
  const changed = await inv.createInvitationAction({ email, role: 'member', memberClientId: s.clientId, clientRole: 'owner', replaceInvitationId: c.invitationId });
  assert.ok(changed.ok, changed.ok ? '' : changed.error);
  if (!changed.ok) return;
  assert.equal((await row(c.invitationId)).status, 'revoked');
  assert.equal((await row(changed.invitationId)).client_role, 'owner');
  const revokedEvent = await query<{ changes: { replaced?: boolean } }>(
    `SELECT changes FROM access_audit_events WHERE target_id = $1 AND action = 'invitation.revoked'`,
    [c.invitationId],
  );
  assert.equal(revokedEvent.rows[0]?.changes.replaced, true);
  const accepted = await acceptAs(email, changed.acceptUrl);
  assert.equal(accepted.result.ok, true, accepted.result.error);
  const m = await query<{ client_role: string }>(`SELECT client_role FROM tenant_members WHERE tenant_id = $1 AND user_id = $2`, [s.tenantId, accepted.id]);
  assert.equal(m.rows[0]?.client_role, 'owner');
});

test('an email failure never fails the invitation: the link works and the failure is stored', async () => {
  const { s, agency } = await scenario();
  await as(agency);
  try {
    MAIL = 'quota';
    const email = newEmail();
    const r = await inv.createInvitationAction({ email, role: 'member', memberClientId: s.clientId, clientRole: 'setter' });
    assert.ok(r.ok, r.ok ? '' : r.error);
    if (!r.ok) return;
    assert.equal(r.emailSent, false);
    assert.equal(r.delivery.status, 'failed');
    assert.equal(r.delivery.line, 'No pudimos enviar el correo (se alcanzó el límite diario de correos). Copia el enlace y envíalo por WhatsApp.');
    const stored = await row(r.invitationId);
    assert.equal(stored.email_status, 'failed');
    assert.equal(stored.email_error, 'se alcanzó el límite diario de correos');
    assert.equal(stored.email_count, 1);

    MAIL = 'unconfigured';
    const r2 = await inv.createInvitationAction({ email: newEmail(), role: 'member', memberClientId: s.clientId, clientRole: 'setter' });
    assert.ok(r2.ok && r2.delivery.status === 'not_configured');
    if (r2.ok) assert.equal((await row(r2.invitationId)).email_status, 'not_configured');

    MAIL = 'ok';
    const r3 = await inv.createInvitationAction({ email: newEmail(), role: 'member', memberClientId: s.clientId, clientRole: 'setter' });
    assert.ok(r3.ok && r3.delivery.status === 'sent' && /^Enviamos el correo a /.test(r3.delivery.line));

    // The link from the failed send works.
    const ok = await acceptAs(email, r.acceptUrl);
    assert.equal(ok.result.ok, true, ok.result.error);
  } finally {
    MAIL = 'ok';
  }
});

test('«Copiar enlace» works later: the same link (token encrypted at rest, never plain); a pre-INV-1 row rotates with a notice', async () => {
  const { s, agency } = await scenario();
  await as(agency);
  const c = await createSetter(s, newEmail());
  const raw = tokenOf(c.acceptUrl);
  const stored = await row(c.invitationId);
  assert.equal(stored.token_hash, hashInviteToken(raw));
  assert.ok(typeof stored.token_ciphertext === 'string' && !(stored.token_ciphertext as string).includes(raw), 'ciphertext, not the token');
  assert.equal(SENT.at(-1)?.logLink, false, 'the invite email asks the mailer never to log its link');
  const later = await inv.copyInvitationLinkAction(c.invitationId);
  assert.ok(later.ok && later.acceptUrl === c.acceptUrl && !later.notice);
  assert.ok((await auditActions(s.tenantId, c.invitationId)).includes('invitation.link_copied'));

  // A row created before INV-1: hash only, no ciphertext.
  const legacyEmail = newEmail('legacy');
  const legacyRaw = generateInviteToken();
  const legacy = await createOrReplacePendingInvitation({
    tenantId: s.tenantId, email: legacyEmail, role: 'member', memberClientId: s.clientId, clientRole: 'setter',
    tokenHash: hashInviteToken(legacyRaw), invitedBy: agency, expiresAt: new Date(Date.now() + 7 * 86_400_000),
  });
  const rotated = await inv.copyInvitationLinkAction(legacy.id);
  assert.ok(rotated.ok);
  if (!rotated.ok) return;
  assert.match(rotated.notice ?? '', /enlace nuevo/);
  assert.notEqual(tokenOf(rotated.acceptUrl), legacyRaw);
  const again = await inv.copyInvitationLinkAction(legacy.id);
  assert.ok(again.ok && again.acceptUrl === rotated.acceptUrl && !again.notice, 'stable after the one rotation');
  const old = await acceptAs(legacyEmail, `http://x/invite/accept?token=${legacyRaw}`);
  assert.equal(old.result.ok, false, 'the legacy link stopped working');
  const ok = await acceptAs(legacyEmail, rotated.acceptUrl, old.id);
  assert.equal(ok.result.ok, true, ok.result.error);
});

test('resend is rate-limited per invitation (once a minute), then sends the same link and records it', async () => {
  const { s, agency } = await scenario();
  await as(agency);
  const c = await createSetter(s, newEmail());
  const sentBefore = SENT.length;
  const tooSoon = await inv.resendInvitationAction(c.invitationId);
  assert.equal(tooSoon.ok, false);
  assert.ok(!tooSoon.ok && typeof tooSoon.retryInSeconds === 'number' && tooSoon.retryInSeconds > 0 && tooSoon.retryInSeconds <= 60);
  assert.equal(SENT.length, sentBefore, 'nothing was sent');
  // Concurrent clicks after the window: exactly one passes.
  await query(`UPDATE invitations SET email_at = now() - interval '2 minutes' WHERE id = $1`, [c.invitationId]);
  const [x, y] = await Promise.all([inv.resendInvitationAction(c.invitationId), inv.resendInvitationAction(c.invitationId)]);
  assert.equal([x, y].filter((r) => r.ok).length, 1, 'one of two simultaneous resends');
  const ok = (x.ok ? x : y) as Extract<typeof x, { ok: true }>;
  assert.equal(ok.acceptUrl, c.acceptUrl, 'same link');
  assert.equal(SENT.length, sentBefore + 1);
  assert.equal((await row(c.invitationId)).email_count, 2);
  assert.ok((await auditActions(s.tenantId, c.invitationId)).includes('invitation.resent'));
});

test('a person who signed up WITHOUT the link (empty personal workspace) accepts into the right business and role', async () => {
  const { s, agency } = await scenario();
  const email = newEmail('stranded');
  const userId = await seedUser(email);
  const personal = await createTenantWithOwner({ userId, tenantName: 'Personal' });
  tenants.push(personal);
  // Their personal workspace has lazily-seeded settings only (not data).
  await query(`INSERT INTO client_modules (tenant_id, client_id, module_key, enabled) SELECT $1, id, 'crm', true FROM clients WHERE tenant_id = $1`, [personal]).catch(() => {});
  await as(agency);
  const c = await createSetter(s, email);
  const r = await acceptAs(email, c.acceptUrl, userId);
  assert.equal(r.result.ok, true, r.result.error);
  const m = await query<{ tenant_id: string; client_role: string; member_client_id: string }>(`SELECT tenant_id, client_role, member_client_id FROM tenant_members WHERE user_id = $1`, [userId]);
  assert.deepEqual(m.rows, [{ tenant_id: s.tenantId, client_role: 'setter', member_client_id: s.clientId }]);
  assert.equal((await query(`SELECT 1 FROM tenants WHERE id = $1`, [personal])).rowCount, 0, 'the empty personal workspace was discarded');
  const ev = await query<{ changes: { discardedPersonalWorkspace?: boolean } }>(`SELECT changes FROM access_audit_events WHERE target_id = $1 AND action = 'invitation.accepted'`, [c.invitationId]);
  assert.equal(ev.rows[0]?.changes.discardedPersonalWorkspace, true);
});

test('a workspace that holds DATA is never discarded: the accept is refused and nothing changes', async () => {
  const { s, agency } = await scenario();
  const email = newEmail('owner-elsewhere');
  const userId = await seedUser(email);
  const other = await createTenantWithOwner({ userId, tenantName: 'Real business' });
  tenants.push(other);
  await query(`INSERT INTO clients (tenant_id, name, is_default) VALUES ($1, 'A real client', false)`, [other]);
  await as(agency);
  const c = await createSetter(s, email);
  const r = await acceptAs(email, c.acceptUrl, userId);
  assert.equal(r.result.ok, false);
  assert.match(r.result.error ?? '', /otro espacio de trabajo/);
  assert.equal((await query(`SELECT 1 FROM tenants WHERE id = $1`, [other])).rowCount, 1);
  assert.equal((await row(c.invitationId)).status, 'pending', 'invite untouched');
});

test('permission matrix: agency any client; Client Owner own client only; Setter / Staff never — every action, hit directly', async () => {
  const { s, agency } = await scenario();
  const admin = await seedMember(s.tenantId, { role: 'admin' });
  const owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  const setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  const staff = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  await query(`UPDATE tenant_members SET client_role = 'staff', scheduling_site_id = $3, scheduling_staff_id = $4 WHERE tenant_id = $1 AND user_id = $2`, [s.tenantId, staff, s.siteId, s.staffB]);
  const otherOwner = await seedMember(s.tenantId, { role: 'member', clientId: s.otherClientId, clientRole: 'owner' });

  const fresh = async () => {
    await as(agency);
    return createSetter(s, newEmail('m'));
  };
  const expired = async () => {
    const c = await fresh();
    await query(`UPDATE invitations SET expires_at = now() - interval '1 hour' WHERE id = $1`, [c.invitationId]);
    return c;
  };
  const refused = async (fn: () => Promise<{ ok: boolean }>) => {
    try {
      return (await fn()).ok === false;
    } catch (e) {
      return /refused:/.test(String((e as Error).message));
    }
  };

  // Who may manage a business invitation of client A.
  for (const [who, uid, allowed] of [
    ['agency owner', agency, true],
    ['agency admin', admin, true],
    ['client owner (own client)', owner, true],
    ['client owner (OTHER client)', otherOwner, false],
    ['setter', setter, false],
    ['staff', staff, false],
  ] as const) {
    const c1 = await fresh();
    await as(uid);
    const copy = await inv.copyInvitationLinkAction(c1.invitationId);
    assert.equal(copy.ok, allowed, `${who} → copy link`);
    await query(`UPDATE invitations SET email_at = now() - interval '2 minutes' WHERE id = $1`, [c1.invitationId]);
    await as(uid);
    assert.equal((await inv.resendInvitationAction(c1.invitationId)).ok, allowed, `${who} → resend`);
    await as(uid);
    assert.equal((await inv.revokeInvitationAction(c1.invitationId)).ok, allowed, `${who} → revoke`);
    const c2 = await expired();
    await as(uid);
    assert.equal((await inv.renewInvitationAction(c2.invitationId)).ok, allowed, `${who} → renew`);
    await as(uid);
    const created = await inv.createInvitationAction({ email: newEmail('n'), role: 'member', memberClientId: s.clientId, clientRole: 'setter' }).catch(() => ({ ok: false }));
    assert.equal(created.ok, allowed, `${who} → create`);
    // Replacing (revoke + new) someone else's invitation is managing it.
    const c3 = await fresh();
    await as(uid);
    const replaced = await inv.createInvitationAction({ email: newEmail('r'), role: 'member', memberClientId: s.clientId, clientRole: 'setter', replaceInvitationId: c3.invitationId }).catch(() => ({ ok: false }));
    assert.equal(replaced.ok, allowed, `${who} → replace`);
    assert.equal((await row(c3.invitationId)).status, allowed ? 'revoked' : 'pending', `${who} → replace effect`);
  }

  // A client owner can't touch a Dueño invitation (only the agency gives that tier).
  await as(agency);
  const dueno = await inv.createInvitationAction({ email: newEmail('d'), role: 'member', memberClientId: s.clientId, clientRole: 'owner' });
  assert.ok(dueno.ok);
  if (dueno.ok) {
    await as(owner);
    assert.ok(await refused(() => inv.revokeInvitationAction(dueno.invitationId)), 'client owner → revoke a Dueño invite');
    assert.ok(await refused(() => inv.copyInvitationLinkAction(dueno.invitationId)), 'client owner → copy a Dueño invite link');
  }

  // Admin invitations: the tenant owner only.
  await as(agency);
  const adm = await inv.createInvitationAction({ email: newEmail('adm'), role: 'admin' });
  assert.ok(adm.ok, adm.ok ? '' : adm.error);
  if (adm.ok) {
    await as(admin);
    assert.ok(await refused(() => inv.copyInvitationLinkAction(adm.invitationId)), 'agency admin → copy an admin invite');
    assert.ok(await refused(() => inv.revokeInvitationAction(adm.invitationId)), 'agency admin → revoke an admin invite');
    await as(agency);
    assert.equal((await inv.copyInvitationLinkAction(adm.invitationId)).ok, true, 'tenant owner → copy an admin invite');
  }

  // A foreign tenant never resolves another tenant's invitation.
  const foreign = await seedScenario({});
  tenants.push(foreign.tenantId);
  const foreignOwner = await seedMember(foreign.tenantId, { role: 'owner' });
  const c = await fresh();
  await as(foreignOwner);
  assert.ok(await refused(() => inv.copyInvitationLinkAction(c.invitationId)), 'foreign tenant → copy');
  assert.ok(await refused(() => inv.revokeInvitationAction(c.invitationId)), 'foreign tenant → revoke');
  assert.equal((await row(c.invitationId)).status, 'pending');
});
