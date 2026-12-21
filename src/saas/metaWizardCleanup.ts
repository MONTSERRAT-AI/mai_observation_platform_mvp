import type { Pool, PoolClient } from 'pg';

/**
 * Remove the two WhatsApp accounts the archived Inbox «Canales» wizard left in production
 * (2026-11-19/20, before ux-1 removed it): one for Demos, one for Gallery, both «configurando»,
 * never authorized with Meta (no phone-number id, no WABA, no token, no verification), each with
 * one «in progress» wizard row. Nothing reads them today (every 2.4 reader filters `origin IS NOT
 * NULL`); this is hygiene before Gallery's own manual connection.
 *
 * The cleanup is exactly two things, and nothing else:
 *   1. delete the 2 wizard rows (inbox_channel_onboarding);
 *   2. delete the 2 accounts (inbox_channel_accounts).
 *
 * It refuses — and changes nothing — unless every target still looks exactly as it did on
 * 2026-12-09 (same ids, client, creation time, never connected, no Meta identity or token), the
 * accounts have no other wizard row, and NO other row anywhere points at them. Dry-run by default.
 */
export interface WizardAccountTarget { id: string; clientId: string; createdAt: string }
export interface WizardOnboardingTarget { id: string; accountId: string; createdAt: string }
export interface MetaWizardTarget {
  tenantId: string;
  accounts: readonly WizardAccountTarget[];
  onboarding: readonly WizardOnboardingTarget[];
}

export const NOV20_WIZARD_ROWS: MetaWizardTarget = {
  tenantId: 'af134ce1-67bb-484f-93ce-a1a017586bad',
  accounts: [
    // Demos
    { id: 'efcfe640-5a69-461d-9aff-93cec459af59', clientId: '67feb46e-1970-44a3-9537-3d9584b2bd5f', createdAt: '2026-11-20T02:51:01.163211Z' },
    // Gallery
    { id: '82be9cf7-a9ba-45fa-bbac-58e7c2658b1d', clientId: '6790e355-9048-47d0-99c2-7822419aa526', createdAt: '2026-11-20T16:40:02.315421Z' },
  ],
  onboarding: [
    { id: '63e52d61-ca04-46c1-a033-522672aba966', accountId: 'efcfe640-5a69-461d-9aff-93cec459af59', createdAt: '2026-11-20T02:51:01.163211Z' },
    { id: '5fc0c1ba-7966-41d7-9905-139a655af91a', accountId: '82be9cf7-a9ba-45fa-bbac-58e7c2658b1d', createdAt: '2026-11-20T16:40:02.315421Z' },
  ],
};

export const EXPECTED = { accounts: 2, onboarding: 2 } as const;

/**
 * Every place that can point at an account, by column. The integration test fails if a foreign key
 * to inbox_channel_accounts (or an `account_id` / `channel_account_id` column) exists that is not
 * listed here — a new table must be added before this can run.
 */
export const REFERENCES: readonly { table: string; column: string }[] = [
  { table: 'agent_turns', column: 'channel_account_id' },
  { table: 'conversations', column: 'channel_account_id' },
  { table: 'entry_watch_state', column: 'account_id' },
  { table: 'inbox_channel_app_contacts', column: 'account_id' },
  { table: 'inbox_channel_coexistence', column: 'account_id' },
  { table: 'inbox_channel_connection_log', column: 'account_id' },
  { table: 'inbox_channel_conversations', column: 'account_id' },
  { table: 'inbox_channel_events', column: 'account_id' },
  { table: 'inbox_channel_pending_updates', column: 'account_id' },
  { table: 'inbox_channel_sync_events', column: 'account_id' },
  { table: 'inbox_official_templates', column: 'account_id' },
  { table: 'inbox_template_attempts', column: 'account_id' },
  { table: 'inbox_template_catalogs', column: 'account_id' },
  { table: 'native_assistant_accounts', column: 'channel_account_id' },
  { table: 'native_assistant_ai_usage', column: 'channel_account_id' },
  { table: 'native_assistant_charge_reconciliations', column: 'channel_account_id' },
  { table: 'native_assistant_delivery_usage', column: 'channel_account_id' },
  { table: 'native_assistant_execution_usage', column: 'channel_account_id' },
  { table: 'native_assistant_jobs', column: 'channel_account_id' },
  { table: 'whatsapp_signup_sessions', column: 'account_id' },
  { table: 'whatsapp_template_catalog_state', column: 'account_id' }, // saas-4A-3
];
/** The wizard rows themselves: the only reference the cleanup removes. */
export const OWN_TABLE = { table: 'inbox_channel_onboarding', column: 'account_id' } as const;

export interface WizardCleanupState {
  /** Target accounts that still match exactly (id + client + created_at + never connected + no Meta identity). Expected 2. */
  accounts: number;
  /** Target wizard rows that still match exactly (id + account + created_at + not authorized). Expected 2. */
  onboarding: number;
  /** All wizard rows of the target accounts, targets or not. Must equal `onboarding`. */
  onboardingOfTargets: number;
  /** Rows elsewhere that point at the target accounts, by table (only tables with rows). Must be empty. */
  references: Record<string, number>;
  /** Open ops alerts naming a target account. Must be 0. */
  alerts: number;
  /** Accounts / wizard rows that are NOT targets (untouched; same before and after). */
  otherAccounts: number;
  otherOnboarding: number;
}

type Db = Pick<PoolClient, 'query'>;
const ids = (t: MetaWizardTarget) => t.accounts.map((a) => a.id);

export async function inspectWizardCleanup(db: Db, t: MetaWizardTarget): Promise<WizardCleanupState> {
  const accountIds = ids(t);
  const onboardingIds = t.onboarding.map((o) => o.id);
  const main = await db.query<{ accounts: number; onboarding: number; of_targets: number; alerts: number; other_accounts: number; other_onboarding: number }>(
    `WITH want_a AS (SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, "clientId" uuid, "createdAt" timestamptz)),
          want_o AS (SELECT * FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, "accountId" uuid, "createdAt" timestamptz))
     SELECT
       (SELECT count(*)::int FROM inbox_channel_accounts a JOIN want_a w ON w.id = a.id
         WHERE a.tenant_id = $1 AND a.client_id = w."clientId" AND a.created_at = w."createdAt"
           AND a.kind = 'whatsapp' AND a.transport = 'meta' AND a.origin IS NULL AND a.state = 'configuring'
           AND a.external_account_id IS NULL AND a.waba_id IS NULL AND a.access_token_encrypted IS NULL
           AND a.registration_pin_encrypted IS NULL AND a.connected_at IS NULL AND a.last_verified_at IS NULL
           AND a.webhook_verified_at IS NULL AND a.send_verified_at IS NULL) AS accounts,
       (SELECT count(*)::int FROM inbox_channel_onboarding o JOIN want_o w ON w.id = o.id
         WHERE o.tenant_id = $1 AND o.account_id = w."accountId" AND o.created_at = w."createdAt"
           AND o.status = 'in_progress' AND o.authorization_claimed_at IS NULL) AS onboarding,
       (SELECT count(*)::int FROM inbox_channel_onboarding WHERE account_id = ANY($4::uuid[])) AS of_targets,
       (SELECT count(*)::int FROM ops_alerts WHERE subject_ref = ANY($4::text[]) AND resolved_at IS NULL) AS alerts,
       (SELECT count(*)::int FROM inbox_channel_accounts WHERE id <> ALL($4::uuid[])) AS other_accounts,
       (SELECT count(*)::int FROM inbox_channel_onboarding WHERE id <> ALL($5::uuid[])) AS other_onboarding`,
    [t.tenantId, JSON.stringify(t.accounts), JSON.stringify(t.onboarding), accountIds, onboardingIds],
  );
  // Table and column names come from the fixed REFERENCES list above, never from input.
  const refSql = REFERENCES.map((r, i) => `SELECT ${i} AS i, count(*)::int AS n FROM ${r.table} WHERE ${r.column} = ANY($1::uuid[])`).join(' UNION ALL ');
  const refs = await db.query<{ i: number; n: number }>(refSql, [accountIds]);
  const references: Record<string, number> = {};
  for (const r of refs.rows) if (r.n > 0) references[`${REFERENCES[r.i].table}.${REFERENCES[r.i].column}`] = r.n;
  const x = main.rows[0];
  return {
    accounts: x.accounts, onboarding: x.onboarding, onboardingOfTargets: x.of_targets, references, alerts: x.alerts,
    otherAccounts: x.other_accounts, otherOnboarding: x.other_onboarding,
  };
}

/** Why the cleanup will not run, or null when it matches exactly. */
export function wizardRefusal(s: WizardCleanupState): string | null {
  if (s.accounts !== EXPECTED.accounts) return `expected ${EXPECTED.accounts} accounts exactly as on 2026-12-09, found ${s.accounts}`;
  if (s.onboarding !== EXPECTED.onboarding) return `expected ${EXPECTED.onboarding} wizard rows exactly as on 2026-12-09, found ${s.onboarding}`;
  if (s.onboardingOfTargets !== s.onboarding) return `the accounts have ${s.onboardingOfTargets - s.onboarding} other wizard row(s)`;
  const refs = Object.entries(s.references);
  if (refs.length) return `rows point at the accounts: ${refs.map(([k, n]) => `${k}=${n}`).join(', ')}`;
  if (s.alerts !== 0) return `${s.alerts} open alert(s) name the accounts`;
  return null;
}

export class WizardCleanupRefused extends Error {}

export interface WizardCleanupReport {
  mode: 'dry-run' | 'apply';
  before: WizardCleanupState;
  refusal: string | null;
  after?: WizardCleanupState;
  deleted?: { onboarding: number; accounts: number };
}

export async function runMetaWizardCleanup(pool: Pick<Pool, 'connect'>, t: MetaWizardTarget, opts: { apply: boolean }): Promise<WizardCleanupReport> {
  const db = await pool.connect();
  try {
    if (!opts.apply) {
      await db.query('BEGIN READ ONLY');
      try {
        const before = await inspectWizardCleanup(db, t);
        return { mode: 'dry-run', before, refusal: wizardRefusal(before) };
      } finally { await db.query('ROLLBACK'); }
    }
    await db.query('BEGIN');
    try {
      // Lock the accounts so nothing can attach to them between the check and the deletes.
      await db.query('SELECT 1 FROM inbox_channel_accounts WHERE id = ANY($1::uuid[]) AND tenant_id = $2 FOR UPDATE', [ids(t), t.tenantId]);
      const before = await inspectWizardCleanup(db, t);
      const why = wizardRefusal(before);
      if (why) throw new WizardCleanupRefused(why);
      const o = await db.query(
        `DELETE FROM inbox_channel_onboarding WHERE id = ANY($1::uuid[]) AND account_id = ANY($2::uuid[]) AND tenant_id = $3 AND status = 'in_progress'`,
        [t.onboarding.map((x) => x.id), ids(t), t.tenantId]);
      const a = await db.query(
        `DELETE FROM inbox_channel_accounts WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND origin IS NULL AND state = 'configuring'
            AND external_account_id IS NULL AND access_token_encrypted IS NULL`,
        [ids(t), t.tenantId]);
      const deleted = { onboarding: o.rowCount ?? 0, accounts: a.rowCount ?? 0 };
      const after = await inspectWizardCleanup(db, t);
      if (deleted.onboarding !== EXPECTED.onboarding || deleted.accounts !== EXPECTED.accounts) {
        throw new WizardCleanupRefused(`deleted ${JSON.stringify(deleted)}, expected exactly 2 / 2 — rolled back`);
      }
      if (after.accounts !== 0 || after.onboardingOfTargets !== 0 || after.otherAccounts !== before.otherAccounts || after.otherOnboarding !== before.otherOnboarding) {
        throw new WizardCleanupRefused(`after-check failed ${JSON.stringify(after)} — rolled back`);
      }
      await db.query('COMMIT');
      return { mode: 'apply', before, refusal: null, after, deleted };
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    }
  } finally {
    db.release();
  }
}
