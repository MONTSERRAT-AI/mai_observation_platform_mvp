import pg from 'pg';
import { decrypt } from '../crypto.js';
import { recordTestNumberRoute, runTestNumberOverride, TEST_ACCOUNT_ID, type OverrideMode, type WebhookRoute } from '../saas/testNumberOverride.js';

/**
 * saas-2.5 stop point D — CLI for src/saas/testNumberOverride.ts. Run it through
 * scripts/saas/test-number-override.sh, which injects the staging env and a READ-ONLY database URL
 * (SAAS_READONLY_DATABASE_URL) used to read the test connection, and a WRITABLE staging URL
 * (SAAS_STAGING_DATABASE_URL) used for exactly one statement: recording the route on that one
 * connection after Meta confirms the write (saas-2.7; RECORD_ROUTE_SQL names the fixed id and number).
 *
 *   scripts/saas/test-number-override.sh            # check (GET only)
 *   scripts/saas/test-number-override.sh --apply    # set the override → staging
 *   scripts/saas/test-number-override.sh --remove   # remove it
 */
async function loadAccount(): Promise<{ externalAccountId: string; accessToken: string; webhookRoute: WebhookRoute | null }> {
  const url = process.env.SAAS_READONLY_DATABASE_URL;
  if (!url) throw new Error('SAAS_READONLY_DATABASE_URL is not set (use scripts/saas/test-number-override.sh)');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const row = (await client.query<{ external_account_id: string; access_token_encrypted: string; webhook_route: WebhookRoute | null }>(
      `SELECT external_account_id, access_token_encrypted, webhook_route FROM inbox_channel_accounts WHERE id = $1`, [TEST_ACCOUNT_ID])).rows[0];
    await client.query('ROLLBACK');
    if (!row?.access_token_encrypted) throw new Error('the staging test connection has no token');
    return { externalAccountId: row.external_account_id, accessToken: decrypt(row.access_token_encrypted), webhookRoute: row.webhook_route };
  } finally {
    await client.end();
  }
}

/** The one write to the staging database: the route of the fixed test connection. Exactly one row, or rolled back. */
async function recordRoute(m: 'apply' | 'remove'): Promise<number> {
  const url = process.env.SAAS_STAGING_DATABASE_URL;
  if (!url) throw new Error('SAAS_STAGING_DATABASE_URL is not set (use scripts/saas/test-number-override.sh)');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN');
    const n = await recordTestNumberRoute(client, m);
    await client.query(n === 1 ? 'COMMIT' : 'ROLLBACK');
    return n;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

const mode: OverrideMode = process.argv.includes('--apply') ? 'apply' : process.argv.includes('--remove') ? 'remove' : 'check';
// eslint-disable-next-line no-console
const result = await runTestNumberOverride(mode, { env: process.env, fetch, loadAccount, recordRoute, log: (l) => console.log(l) });
const recordedOk = !result.recorded || ('updated' in result.recorded && result.recorded.updated === 1);
if (result.refused || (result.post && !result.post.ok) || (result.verify && !(result.verify.asExpected && result.verify.othersUntouched)) || !recordedOk) process.exitCode = 1;
