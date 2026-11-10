import { randomBytes, createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool, query } from '../client.js';
import { decrypt, encrypt } from '../../crypto.js';
import type { ClientRole } from './tenantMembers.js';
import { insertAccessAuditEvent, type AccessAuditEvent } from './accessRoles.js';

/** Roles that can be invited (never 'owner' — owner = the tenant creator). */
export type InvitationRole = 'admin' | 'member';
export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';
/** INV-1: the outcome of the last email attempt for an invitation. */
export type InvitationEmailStatus = 'sent' | 'failed' | 'not_configured';

type Db = Pick<PoolClient, 'query'>;

/** A raw invitation row (token material deliberately omitted from the read shapes). */
export interface InvitationRow {
  id: string;
  tenant_id: string;
  email: string;
  role: InvitationRole;
  member_client_id: string | null;
  client_role: ClientRole | null;
  scheduling_site_id: string | null;
  scheduling_staff_id: string | null;
  access_role_id: string | null;
  status: InvitationStatus;
  expires_at: Date;
  created_at: Date;
  accepted_at: Date | null;
}

const ROW_COLUMNS = `id, tenant_id, email, role, member_client_id, client_role,
  scheduling_site_id, scheduling_staff_id, access_role_id, status,
  expires_at, created_at, accepted_at`;

/** Invitation + the display names the accept page needs (no token material). */
export interface InvitationWithNames {
  id: string;
  tenant_id: string;
  email: string;
  role: InvitationRole;
  member_client_id: string | null;
  client_role: ClientRole | null;
  scheduling_site_id: string | null;
  scheduling_site_name: string | null;
  scheduling_staff_id: string | null;
  scheduling_staff_name: string | null;
  access_role_id: string | null;
  access_role_name: string | null;
  status: InvitationStatus;
  expires_at: Date;
  tenant_name: string;
  client_name: string | null;
  /** Who invited (display only — the accept page and the "ask for a new one" copy). */
  invited_by_name: string | null;
  invited_by_email: string | null;
}

/** Invitation row for the team lists (joins client + inviter; no token material). */
export interface InvitationListRow {
  id: string;
  email: string;
  role: InvitationRole;
  member_client_id: string | null;
  client_name: string | null;
  client_role: ClientRole | null;
  scheduling_site_id: string | null;
  scheduling_site_name: string | null;
  scheduling_staff_id: string | null;
  scheduling_staff_name: string | null;
  access_role_id: string | null;
  access_role_name: string | null;
  status: InvitationStatus;
  expires_at: Date;
  created_at: Date;
  accepted_at: Date | null;
  invited_by_email: string | null;
  /** INV-1: last email delivery attempt (null = never attempted / pre-INV-1 row). */
  email_status: InvitationEmailStatus | null;
  email_error: string | null;
  email_at: Date | null;
  email_count: number;
  revoked_at: Date | null;
  revoked_by_email: string | null;
  renewed_at: Date | null;
  accepted_user_id: string | null;
  /** The encrypted token is on file → «Copiar enlace» returns the SAME link (never the token itself here). */
  has_stored_link: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Normalize an email for storage/comparison (case-insensitive, trimmed). */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * A cryptographically-random, URL-safe invite token (256 bits of entropy). The
 * RAW token goes only into the accept link; the DB stores its hash (lookup) and, since
 * INV-1, its AES-256-GCM ciphertext (so the same link can be copied again).
 */
export function generateInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Hash a token for storage/lookup. SHA-256 is correct here (unlike passwords):
 * the input is high-entropy + random, so there's nothing to brute-force and no
 * need for a slow KDF — we just need a one-way, collision-resistant lookup key.
 */
export function hashInviteToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

/** INV-1: the at-rest forms of a fresh token — the lookup hash and the encrypted token. */
export interface SealedInviteToken {
  raw: string;
  tokenHash: string;
  tokenCiphertext: string;
}

/** Mint a token and seal it for storage (src/crypto.ts, the same helper as the n8n API keys). */
export function mintInviteToken(): SealedInviteToken {
  const raw = generateInviteToken();
  return { raw, tokenHash: hashInviteToken(raw), tokenCiphertext: encrypt(raw) };
}

/**
 * Create a pending invitation, or REPLACE the existing pending one for the same
 * (tenant, email) — re-inviting issues a fresh token/role/expiry and invalidates
 * the previous link (its hash is overwritten). Upserts via the partial unique
 * index on (tenant_id, email) WHERE status='pending'. Returns the row.
 *
 * Kept for the interim CLI (src/scripts/rbac2CreateInvite.ts) and test fixtures. The app
 * (web/lib/inviteActions.ts) uses createPendingInvitation, which never silently replaces.
 */
export async function createOrReplacePendingInvitation(params: {
  tenantId: string;
  email: string;
  role: InvitationRole;
  memberClientId: string | null;
  clientRole?: ClientRole | null;
  schedulingSiteId?: string | null;
  schedulingStaffId?: string | null;
  accessRoleId?: string | null;
  tokenHash: string;
  /** INV-1: the raw token encrypted at rest (src/crypto.ts) so the link can be copied again. */
  tokenCiphertext?: string | null;
  invitedBy: string;
  expiresAt: Date;
  /** Written in the same transaction as the invitation (target_id filled in here). */
  audit?: Omit<AccessAuditEvent, 'targetId'>;
}): Promise<InvitationRow> {
  const email = normalizeEmail(params.email);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<InvitationRow>(
    `INSERT INTO invitations
       (tenant_id, email, role, member_client_id, client_role,
        scheduling_site_id, scheduling_staff_id, token_hash, invited_by, expires_at, access_role_id,
        token_ciphertext)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (tenant_id, email) WHERE status = 'pending'
     DO UPDATE SET
       role = EXCLUDED.role,
       member_client_id = EXCLUDED.member_client_id,
       client_role = EXCLUDED.client_role,
       scheduling_site_id = EXCLUDED.scheduling_site_id,
       scheduling_staff_id = EXCLUDED.scheduling_staff_id,
       access_role_id = EXCLUDED.access_role_id,
       token_hash = EXCLUDED.token_hash,
       token_ciphertext = EXCLUDED.token_ciphertext,
       invited_by = EXCLUDED.invited_by,
       expires_at = EXCLUDED.expires_at,
       created_at = now(),
       accepted_at = NULL
     RETURNING ${ROW_COLUMNS}`,
    [
      params.tenantId,
      email,
      params.role,
      params.memberClientId,
      params.role === 'member' ? (params.clientRole ?? null) : null,
      params.role === 'member' ? (params.schedulingSiteId ?? null) : null,
      params.role === 'member' ? (params.schedulingStaffId ?? null) : null,
      params.tokenHash,
      params.invitedBy,
      params.expiresAt,
      params.role === 'member' && params.clientRole === 'custom' ? (params.accessRoleId ?? null) : null,
      params.tokenCiphertext ?? null,
    ],
    );
    const row = result.rows[0];
    if (params.audit) await insertAccessAuditEvent({ ...params.audit, targetId: row.id }, client);
    await client.query('COMMIT');
    return row;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function inTransaction<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * INV-1: flip LAPSED pending invitations (past expires_at) to 'expired' so they stop
 * occupying the one-pending-per-email / one-pending-per-staff unique slots. A lapsed link
 * can't be accepted anyway (acceptInvitation re-checks expires_at); this only makes the
 * status tell the truth and stops an expired invite from blocking a new one.
 */
async function expireLapsed(db: Db, tenantId: string, match: { email?: string | null; staffId?: string | null }): Promise<void> {
  await db.query(
    `UPDATE invitations SET status = 'expired'
      WHERE tenant_id = $1 AND status = 'pending' AND expires_at <= now()
        AND ((($2::text) IS NOT NULL AND email = $2) OR (($3::uuid) IS NOT NULL AND scheduling_staff_id = $3))`,
    [tenantId, match.email ?? null, match.staffId ?? null],
  );
}

/** Why a new pending invitation can't be created as asked. */
export type PendingConflict =
  /** That email already has a LIVE pending invitation in this tenant. */
  | { kind: 'conflict'; reason: 'email'; invitationId: string }
  /** That staff profile already has a LIVE pending invitation for ANOTHER email. */
  | { kind: 'conflict'; reason: 'staff'; invitationId: string }
  /** That staff profile is already linked to a login. */
  | { kind: 'staff_taken' };

async function findPendingConflict(
  db: Db,
  tenantId: string,
  email: string,
  staffId: string | null,
  exceptId: string | null,
): Promise<PendingConflict | null> {
  const byEmail = await db.query<{ id: string }>(
    `SELECT id FROM invitations
      WHERE tenant_id = $1 AND email = $2 AND status = 'pending' AND ($3::uuid IS NULL OR id <> $3)
      FOR UPDATE`,
    [tenantId, email, exceptId],
  );
  if (byEmail.rows[0]) return { kind: 'conflict', reason: 'email', invitationId: byEmail.rows[0].id };
  if (!staffId) return null;
  const byStaff = await db.query<{ id: string }>(
    `SELECT id FROM invitations
      WHERE tenant_id = $1 AND scheduling_staff_id = $2 AND status = 'pending' AND ($3::uuid IS NULL OR id <> $3)
      FOR UPDATE`,
    [tenantId, staffId, exceptId],
  );
  if (byStaff.rows[0]) return { kind: 'conflict', reason: 'staff', invitationId: byStaff.rows[0].id };
  const login = await db.query(
    `SELECT 1 FROM tenant_members WHERE tenant_id = $1 AND scheduling_staff_id = $2 LIMIT 1`,
    [tenantId, staffId],
  );
  if ((login.rowCount ?? 0) > 0) return { kind: 'staff_taken' };
  return null;
}

/** A unique-slot race (another request created the same pending invite meanwhile). */
const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === '23505';

/**
 * INV-1 — create a pending invitation WITHOUT ever silently replacing another one. In ONE
 * transaction:
 *   1. lapsed pending invites for this email / staff profile become 'expired' (never block);
 *   2. if `replaceInvitationId` names a LIVE pending invite of this tenant, it is revoked
 *      (with its own audit event) — «Revocar y crear nueva», and a role change;
 *   3. any remaining live pending invite for this email (or this staff profile) is returned
 *      as a conflict for the caller to offer actions on; a staff profile already linked to
 *      a login is refused;
 *   4. the invitation is inserted with its sealed token, plus its audit event.
 */
export async function createPendingInvitation(params: {
  tenantId: string;
  email: string;
  role: InvitationRole;
  memberClientId: string | null;
  clientRole?: ClientRole | null;
  schedulingSiteId?: string | null;
  schedulingStaffId?: string | null;
  accessRoleId?: string | null;
  token: SealedInviteToken;
  invitedBy: string;
  expiresAt: Date;
  replaceInvitationId?: string | null;
  audit: Omit<AccessAuditEvent, 'targetId'>;
  /** Audit for the revoked invitation when one is replaced (target filled in here). */
  replaceAudit?: Omit<AccessAuditEvent, 'targetId' | 'targetLabel'>;
}): Promise<{ kind: 'created'; row: InvitationRow; replacedId: string | null } | PendingConflict | { kind: 'race' }> {
  const email = normalizeEmail(params.email);
  const member = params.role === 'member';
  const staffId = member ? (params.schedulingStaffId ?? null) : null;
  try {
    return await inTransaction(async (db) => {
      await expireLapsed(db, params.tenantId, { email, staffId });
      let replacedId: string | null = null;
      if (params.replaceInvitationId && UUID_RE.test(params.replaceInvitationId)) {
        const rev = await db.query<{ id: string; email: string; member_client_id: string | null; client_role: string | null; access_role_id: string | null }>(
          `UPDATE invitations SET status = 'revoked', revoked_at = now(), revoked_by = $3
            WHERE id = $1 AND tenant_id = $2 AND status = 'pending'
            RETURNING id, email, member_client_id, client_role, access_role_id`,
          [params.replaceInvitationId, params.tenantId, params.invitedBy],
        );
        const r = rev.rows[0];
        if (r) {
          replacedId = r.id;
          if (params.replaceAudit) {
            await insertAccessAuditEvent(
              {
                ...params.replaceAudit,
                clientId: r.member_client_id,
                targetId: r.id,
                targetLabel: r.email,
                changes: { ...params.replaceAudit.changes, clientRole: r.client_role, accessRoleId: r.access_role_id },
              },
              db,
            );
          }
        }
      }
      const conflict = await findPendingConflict(db, params.tenantId, email, staffId, null);
      // Nothing (not even the replacement's revoke) commits when we can't create the new one.
      if (conflict) throw new AbortWith(conflict);
      const result = await db.query<InvitationRow>(
        `INSERT INTO invitations
           (tenant_id, email, role, member_client_id, client_role, scheduling_site_id,
            scheduling_staff_id, access_role_id, token_hash, token_ciphertext, invited_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING ${ROW_COLUMNS}`,
        [
          params.tenantId,
          email,
          params.role,
          params.memberClientId,
          member ? (params.clientRole ?? null) : null,
          member ? (params.schedulingSiteId ?? null) : null,
          staffId,
          member && params.clientRole === 'custom' ? (params.accessRoleId ?? null) : null,
          params.token.tokenHash,
          params.token.tokenCiphertext,
          params.invitedBy,
          params.expiresAt,
        ],
      );
      const row = result.rows[0];
      await insertAccessAuditEvent({ ...params.audit, targetId: row.id }, db);
      return { kind: 'created' as const, row, replacedId };
    });
  } catch (err) {
    if (err instanceof AbortWith) return err.result;
    if (isUniqueViolation(err)) return { kind: 'race' };
    throw err;
  }
}

/** Rolls the transaction back (inTransaction rethrows) and carries the result out. */
class AbortWith extends Error {
  constructor(readonly result: PendingConflict) {
    super('aborted');
  }
}

/**
 * INV-1 «Renovar»: give an EXPIRED invitation (status 'expired', or 'pending' past its
 * expiry) a new expiry and a fresh sealed token — same person, same role, same row. Refused
 * when the person (or the staff profile) has meanwhile got another live pending invite.
 */
export async function renewInvitation(params: {
  tenantId: string;
  invitationId: string;
  token: SealedInviteToken;
  expiresAt: Date;
  audit: Omit<AccessAuditEvent, 'targetId'>;
}): Promise<{ kind: 'renewed'; row: InvitationRow } | { kind: 'not_renewable' } | PendingConflict | { kind: 'race' }> {
  try {
    return await inTransaction(async (db) => {
      const cur = await db.query<{ email: string; scheduling_staff_id: string | null }>(
        `SELECT email, scheduling_staff_id FROM invitations
          WHERE id = $1 AND tenant_id = $2
            AND (status = 'expired' OR (status = 'pending' AND expires_at <= now()))
          FOR UPDATE`,
        [params.invitationId, params.tenantId],
      );
      const c = cur.rows[0];
      if (!c) return { kind: 'not_renewable' as const };
      await expireLapsed(db, params.tenantId, { email: c.email, staffId: c.scheduling_staff_id });
      const conflict = await findPendingConflict(db, params.tenantId, c.email, c.scheduling_staff_id, params.invitationId);
      if (conflict) return conflict;
      const upd = await db.query<InvitationRow>(
        `UPDATE invitations
            SET status = 'pending', expires_at = $3, token_hash = $4, token_ciphertext = $5,
                renewed_at = now(), accepted_at = NULL
          WHERE id = $1 AND tenant_id = $2
          RETURNING ${ROW_COLUMNS}`,
        [params.invitationId, params.tenantId, params.expiresAt, params.token.tokenHash, params.token.tokenCiphertext],
      );
      await insertAccessAuditEvent({ ...params.audit, targetId: params.invitationId }, db);
      return { kind: 'renewed' as const, row: upd.rows[0] };
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { kind: 'race' };
    throw err;
  }
}

/**
 * INV-1 «Copiar enlace»: the RAW token of a LIVE pending invitation, decrypted from its
 * at-rest ciphertext — or, when there is none (rows created before INV-1) or it can't be
 * decrypted (key rotated), a FRESH token is sealed in its place: the old link stops working
 * and `rotated` says so. Writes the `invitation.link_copied` audit event in the same
 * transaction. Null when the invitation isn't a live pending one of this tenant.
 */
export async function revealOrRotateInvitationToken(params: {
  tenantId: string;
  invitationId: string;
  /** The link_copied event; omitted when the caller (resend) writes its own event. */
  audit?: Omit<AccessAuditEvent, 'targetId' | 'changes'>;
  /** Force a fresh token even when one is on file. */
  forceRotate?: boolean;
}): Promise<{ raw: string; rotated: boolean } | null> {
  if (!UUID_RE.test(params.invitationId)) return null;
  return inTransaction(async (db) => {
    const cur = await db.query<{ token_ciphertext: string | null }>(
      `SELECT token_ciphertext FROM invitations
        WHERE id = $1 AND tenant_id = $2 AND status = 'pending' AND expires_at > now()
        FOR UPDATE`,
      [params.invitationId, params.tenantId],
    );
    if (!cur.rows[0]) return null;
    let raw: string | null = null;
    const stored = cur.rows[0].token_ciphertext;
    if (stored && !params.forceRotate) {
      try {
        raw = decrypt(stored);
      } catch {
        raw = null; // wrong/rotated key or tampered → fall back to a fresh token
      }
    }
    let rotated = false;
    if (!raw) {
      const fresh = mintInviteToken();
      await db.query(
        `UPDATE invitations SET token_hash = $3, token_ciphertext = $4 WHERE id = $1 AND tenant_id = $2`,
        [params.invitationId, params.tenantId, fresh.tokenHash, fresh.tokenCiphertext],
      );
      raw = fresh.raw;
      rotated = true;
    }
    if (params.audit) await insertAccessAuditEvent({ ...params.audit, targetId: params.invitationId, changes: { rotated } }, db);
    return { raw, rotated };
  });
}

/**
 * INV-1 resend rate limit: atomically CLAIM the right to email this invitation now — at most
 * one attempt per `minIntervalSeconds` per invitation, whoever clicks. Returns the seconds to
 * wait when the slot is taken. The claim stamps email_at, so two concurrent clicks can't both pass.
 */
export async function claimInvitationEmailSlot(
  tenantId: string,
  invitationId: string,
  minIntervalSeconds: number,
): Promise<{ ok: true } | { ok: false; retryInSeconds: number }> {
  const claimed = await query(
    `UPDATE invitations SET email_at = now()
      WHERE id = $1 AND tenant_id = $2
        AND (email_at IS NULL OR email_at <= now() - make_interval(secs => $3))`,
    [invitationId, tenantId, minIntervalSeconds],
  );
  if ((claimed.rowCount ?? 0) > 0) return { ok: true };
  const cur = await query<{ wait: number }>(
    `SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (email_at + make_interval(secs => $3) - now()))))::int AS wait
       FROM invitations WHERE id = $1 AND tenant_id = $2`,
    [invitationId, tenantId, minIntervalSeconds],
  );
  return { ok: false, retryInSeconds: cur.rows[0]?.wait ?? minIntervalSeconds };
}

/** INV-1: store the outcome of an email attempt (the human reason only — never the link). */
export async function recordInvitationEmail(
  tenantId: string,
  invitationId: string,
  outcome: { status: InvitationEmailStatus; error: string | null },
): Promise<void> {
  await query(
    `UPDATE invitations
        SET email_status = $3, email_error = $4, email_at = now(), email_count = email_count + 1
      WHERE id = $1 AND tenant_id = $2`,
    [invitationId, tenantId, outcome.status, outcome.error ? outcome.error.slice(0, 300) : null],
  );
}

/**
 * Look up an invitation by its token HASH (the caller hashes the raw token). The
 * status/expiry are returned so the accept flow can distinguish pending vs
 * already-used/revoked/expired. Joins the tenant + (optional) client display
 * names for the accept page. Null when no row matches that hash.
 */
export async function getInvitationByTokenHash(
  tokenHash: string,
): Promise<InvitationWithNames | null> {
  const result = await query<InvitationWithNames>(
    `SELECT i.id, i.tenant_id, i.email, i.role, i.member_client_id,
            i.client_role, i.scheduling_site_id, s.name AS scheduling_site_name,
            i.scheduling_staff_id, st.name AS scheduling_staff_name,
            i.access_role_id, ar.name AS access_role_name, i.status,
            i.expires_at, t.name AS tenant_name, c.name AS client_name,
            iu.name AS invited_by_name, iu.email AS invited_by_email
       FROM invitations i
       JOIN tenants t ON t.id = i.tenant_id
       LEFT JOIN "user" iu ON iu.id = i.invited_by
       LEFT JOIN clients c ON c.id = i.member_client_id
       LEFT JOIN sites s ON s.id = i.scheduling_site_id AND s.tenant_id = i.tenant_id
       LEFT JOIN staff st ON st.id = i.scheduling_staff_id AND st.tenant_id = i.tenant_id
       LEFT JOIN access_roles ar ON ar.id = i.access_role_id AND ar.tenant_id = i.tenant_id
      WHERE i.token_hash = $1`,
    [tokenHash],
  );
  return result.rows[0] ?? null;
}

/**
 * Whether a VALID pending (unexpired) invitation exists for an email. The signup
 * hook consults this to SKIP personal-tenant creation for an invited user (they
 * join the inviting tenant on accept instead). Case-insensitive.
 */
export async function hasValidPendingInvitationForEmail(email: string): Promise<boolean> {
  const result = await query(
    `SELECT 1 FROM invitations
      WHERE email = $1 AND status = 'pending' AND expires_at > now()
      LIMIT 1`,
    [normalizeEmail(email)],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Tables a freshly auto-created personal workspace may hold rows in WITHOUT that counting as
 * "data": settings/bookkeeping rows that pages seed lazily (defaults, counters, the audit
 * trail). tenant_members and clients are checked separately (only this user; only the
 * default client). EVERY OTHER tenant-scoped table must be empty — so a table added later
 * counts as data by default (fail-safe: we refuse rather than delete something real).
 */
const PERSONAL_TENANT_IGNORABLE = new Set([
  'tenant_members', 'clients', 'access_audit_events', 'client_modules', 'inbox_settings',
  'pipeline_settings', 'payment_settings', 'payment_methods', 'attribution_settings',
  'ingestion_state', 'value_estimate_assumptions', 'worker_pools', 'occupancy_dirty_days',
  'public_booking_rate_buckets',
]);

/**
 * INV-1 §4 — is `tenantId` a DISPOSABLE personal workspace of `userId`? True only when the
 * user is its sole member (as owner), it has nothing but its default client, and every
 * data-bearing tenant table is empty. That is what the signup hook auto-creates for someone
 * who registered WITHOUT the invite link; it holds nothing, so it can be discarded when that
 * person accepts an invitation into the real business. Runs on `db` (pass the caller's
 * transaction, with the tenant row locked, when acting on the answer).
 */
export async function isDisposablePersonalTenant(db: Db, tenantId: string, userId: string): Promise<boolean> {
  const members = await db.query<{ user_id: string; role: string }>(
    `SELECT user_id, role FROM tenant_members WHERE tenant_id = $1`,
    [tenantId],
  );
  if (members.rows.length !== 1 || members.rows[0].user_id !== userId || members.rows[0].role !== 'owner') return false;
  const realClients = await db.query(`SELECT 1 FROM clients WHERE tenant_id = $1 AND NOT is_default LIMIT 1`, [tenantId]);
  if ((realClients.rowCount ?? 0) > 0) return false;
  const tables = await db.query<{ table_name: string }>(
    `SELECT DISTINCT c.table_name
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id'`,
  );
  const dataTables = tables.rows.map((r) => r.table_name).filter((t) => !PERSONAL_TENANT_IGNORABLE.has(t));
  if (dataTables.length === 0) return true;
  // Identifiers come from information_schema (not user input) and are quoted regardless.
  const probe = dataTables.map((t) => `EXISTS (SELECT 1 FROM "${t.replace(/"/g, '""')}" WHERE tenant_id = $1)`).join(' OR ');
  const any = await db.query<{ has: boolean }>(`SELECT (${probe}) AS has`, [tenantId]);
  return !any.rows[0].has;
}

/** Read-only convenience for the accept flow's pre-check (outside a transaction). */
export function isDisposablePersonalTenantNow(tenantId: string, userId: string): Promise<boolean> {
  return isDisposablePersonalTenant(pool, tenantId, userId);
}

/**
 * Atomically ACCEPT an invitation: create the tenant membership (in the INVITING
 * tenant, with the invited role/client) and flip the invite to 'accepted', in
 * ONE transaction. The invite is re-checked under FOR UPDATE so two concurrent
 * accepts can't both succeed (single-use). Returns:
 *  - 'accepted'      — membership created, invite consumed.
 *  - 'already_member'— the user was already a member of this tenant (idempotent);
 *                      the invite is still consumed.
 *  - 'already_used'  — the invite was no longer pending/valid (lost the race).
 *  - 'other_tenant'  — `discardTenantId` was given but is no longer a disposable personal
 *                      workspace of this user (re-checked under lock): nothing changed.
 * The caller MUST have already verified the accepting user's email matches. When the user
 * sits in an auto-created personal workspace, pass it as `discardTenantId`: it is re-verified
 * empty under lock and DELETED (cascade) in the same transaction as the accept.
 */
export async function acceptInvitation(params: {
  invitationId: string;
  tenantId: string;
  userId: string;
  discardTenantId?: string | null;
  /** INV-1: the accept event, written in the same transaction. */
  audit?: Omit<AccessAuditEvent, 'targetId' | 'tenantId'>;
}): Promise<'accepted' | 'already_member' | 'already_used' | 'other_tenant'> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock + re-validate the invite is still consumable (guards double-accept).
    const inv = await client.query<{
      role: InvitationRole;
      member_client_id: string | null;
      client_role: ClientRole | null;
      scheduling_site_id: string | null;
      scheduling_staff_id: string | null;
      access_role_id: string | null;
    }>(
      `SELECT role, member_client_id, client_role, scheduling_site_id,
              scheduling_staff_id, access_role_id
         FROM invitations
        WHERE id = $1 AND tenant_id = $2 AND status = 'pending' AND expires_at > now()
        FOR UPDATE`,
      [params.invitationId, params.tenantId],
    );
    if (inv.rowCount === 0) {
      await client.query('ROLLBACK');
      return 'already_used';
    }
    let discarded = false;
    if (params.discardTenantId && params.discardTenantId !== params.tenantId) {
      await client.query(`SELECT 1 FROM tenants WHERE id = $1 FOR UPDATE`, [params.discardTenantId]);
      if (!(await isDisposablePersonalTenant(client, params.discardTenantId, params.userId))) {
        await client.query('ROLLBACK');
        return 'other_tenant';
      }
      // Cascades the membership, default client and any seeded settings of that empty workspace.
      await client.query(`DELETE FROM tenants WHERE id = $1`, [params.discardTenantId]);
      discarded = true;
    }
    // Create the membership in the INVITING tenant (idempotent for this tenant).
    const grant = inv.rows[0];
    const ins = await client.query(
      `INSERT INTO tenant_members
         (tenant_id, user_id, role, member_client_id, client_role,
          scheduling_site_id, scheduling_staff_id, access_role_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (tenant_id, user_id) DO NOTHING`,
      [
        params.tenantId,
        params.userId,
        grant.role,
        grant.member_client_id,
        grant.client_role,
        grant.scheduling_site_id,
        grant.scheduling_staff_id,
        grant.access_role_id,
      ],
    );
    await client.query(
      `UPDATE invitations SET status = 'accepted', accepted_at = now(), accepted_user_id = $2 WHERE id = $1`,
      [params.invitationId, params.userId],
    );
    if (params.audit) {
      await insertAccessAuditEvent(
        {
          ...params.audit,
          tenantId: params.tenantId,
          targetId: params.invitationId,
          changes: { ...params.audit.changes, ...(discarded ? { discardedPersonalWorkspace: true } : {}) },
        },
        client,
      );
    }
    await client.query('COMMIT');
    return (ins.rowCount ?? 0) === 0 ? 'already_member' : 'accepted';
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

const LIST_SELECT = `
  SELECT i.id, i.email, i.role, i.member_client_id, c.name AS client_name,
         i.client_role, i.scheduling_site_id, s.name AS scheduling_site_name,
         i.scheduling_staff_id, st.name AS scheduling_staff_name,
         i.access_role_id, ar.name AS access_role_name,
         i.status, i.expires_at, i.created_at, i.accepted_at,
         iu.email AS invited_by_email,
         i.email_status, i.email_error, i.email_at, i.email_count,
         i.revoked_at, ru.email AS revoked_by_email, i.renewed_at, i.accepted_user_id,
         (i.token_ciphertext IS NOT NULL) AS has_stored_link
    FROM invitations i
    LEFT JOIN clients c ON c.id = i.member_client_id
    LEFT JOIN sites s ON s.id = i.scheduling_site_id AND s.tenant_id = i.tenant_id
    LEFT JOIN staff st ON st.id = i.scheduling_staff_id AND st.tenant_id = i.tenant_id
    LEFT JOIN access_roles ar ON ar.id = i.access_role_id AND ar.tenant_id = i.tenant_id
    LEFT JOIN "user" iu ON iu.id = i.invited_by
    LEFT JOIN "user" ru ON ru.id = i.revoked_by`;

/** All invitations for a tenant (team lists). No token material exposed. */
export async function listInvitationsForTenant(tenantId: string): Promise<InvitationListRow[]> {
  const result = await query<InvitationListRow>(
    `${LIST_SELECT}
      WHERE i.tenant_id = $1
      ORDER BY i.created_at DESC`,
    [tenantId],
  );
  return result.rows;
}

/** One invitation of THIS tenant (a foreign id never resolves). No token material. */
export async function getInvitationForTenant(tenantId: string, invitationId: string): Promise<InvitationListRow | null> {
  if (!UUID_RE.test(invitationId)) return null;
  const result = await query<InvitationListRow>(`${LIST_SELECT} WHERE i.tenant_id = $1 AND i.id = $2`, [tenantId, invitationId]);
  return result.rows[0] ?? null;
}

/**
 * Revoke a PENDING invitation (tenant-scoped — a foreign id can never take
 * effect). Returns true when a pending invite was revoked. Already
 * accepted/revoked invites are left untouched (returns false). The link stops working
 * immediately: acceptInvitation only consumes status='pending'.
 */
export async function revokeInvitation(params: {
  tenantId: string;
  invitationId: string;
  revokedBy?: string | null;
  audit?: AccessAuditEvent;
}): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE invitations SET status = 'revoked', revoked_at = now(), revoked_by = $3
        WHERE id = $1 AND tenant_id = $2 AND status = 'pending'`,
      [params.invitationId, params.tenantId, params.revokedBy ?? null],
    );
    const revoked = (result.rowCount ?? 0) > 0;
    if (revoked && params.audit) await insertAccessAuditEvent(params.audit, client);
    await client.query('COMMIT');
    return revoked;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
