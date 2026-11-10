import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * INV-1 — invitations you can always manage (copy link, resend, revoke, renew) and whose
 * email is best-effort. Additive: every new column is nullable or defaulted, so existing
 * rows keep working unchanged.
 *
 *  - token_ciphertext: the raw invite token ENCRYPTED with the app's secret-encryption
 *    helper (src/crypto.ts, AES-256-GCM, ENCRYPTION_KEY) so «Copiar enlace» can return the
 *    SAME link later. Lookup on accept is still by token_hash (unchanged). NULL for rows
 *    created before this migration — copying one of those rotates a fresh token instead.
 *  - email_status / email_error / email_at / email_count: the LAST delivery attempt
 *    (sent | failed | not_configured), its human reason, when, and how many attempts.
 *    email_at also drives the per-invitation resend rate limit.
 *  - revoked_at / revoked_by, renewed_at, accepted_user_id: lifecycle facts for the list
 *    (who revoked, «Aceptada» links to the member).
 *  - access_audit_events.action gains invitation.resent / .renewed / .accepted /
 *    .link_copied so every invitation action lands in the team history.
 *
 * Reversible: down() drops the columns and restores the previous action CHECK, deleting
 * only the audit rows that use the new action values (they can't exist under the old CHECK).
 */
const OLD_ACTIONS = [
  'role.created', 'role.updated', 'role.deleted',
  'member.role_changed', 'member.client_changed', 'member.tenant_role_changed', 'member.removed',
  'invitation.created', 'invitation.revoked',
];
const NEW_ACTIONS = ['invitation.resent', 'invitation.renewed', 'invitation.accepted', 'invitation.link_copied'];
const list = (xs: string[]) => xs.map((x) => `'${x}'`).join(', ');

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE invitations
      ADD COLUMN token_ciphertext text,
      ADD COLUMN email_status text
        CONSTRAINT invitations_email_status_check CHECK (email_status IS NULL OR email_status IN ('sent', 'failed', 'not_configured')),
      ADD COLUMN email_error text,
      ADD COLUMN email_at timestamptz,
      ADD COLUMN email_count integer NOT NULL DEFAULT 0,
      ADD COLUMN revoked_at timestamptz,
      ADD COLUMN revoked_by text REFERENCES "user" (id) ON DELETE SET NULL,
      ADD COLUMN renewed_at timestamptz,
      ADD COLUMN accepted_user_id text REFERENCES "user" (id) ON DELETE SET NULL;

    ALTER TABLE access_audit_events DROP CONSTRAINT IF EXISTS access_audit_events_action_check;
    ALTER TABLE access_audit_events ADD CONSTRAINT access_audit_events_action_check
      CHECK (action IN (${list([...OLD_ACTIONS, ...NEW_ACTIONS])}));
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DELETE FROM access_audit_events WHERE action IN (${list(NEW_ACTIONS)});
    ALTER TABLE access_audit_events DROP CONSTRAINT IF EXISTS access_audit_events_action_check;
    ALTER TABLE access_audit_events ADD CONSTRAINT access_audit_events_action_check
      CHECK (action IN (${list(OLD_ACTIONS)}));

    ALTER TABLE invitations
      DROP COLUMN IF EXISTS accepted_user_id,
      DROP COLUMN IF EXISTS renewed_at,
      DROP COLUMN IF EXISTS revoked_by,
      DROP COLUMN IF EXISTS revoked_at,
      DROP COLUMN IF EXISTS email_count,
      DROP COLUMN IF EXISTS email_at,
      DROP COLUMN IF EXISTS email_error,
      DROP COLUMN IF EXISTS email_status,
      DROP COLUMN IF EXISTS token_ciphertext;
  `);
}
