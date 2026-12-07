import pg from 'pg';
import { decrypt } from '../crypto.js';
import { runTestNumberOverride, TEST_ACCOUNT_ID, type OverrideMode } from '../saas/testNumberOverride.js';

/**
 * saas-2.5 stop point D — CLI for src/saas/testNumberOverride.ts. Run it through
 * scripts/saas/test-number-override.sh, which injects the staging env and a READ-ONLY database URL
 * (SAAS_READONLY_DATABASE_URL) used only to read the test connection's encrypted token.
 *
 *   scripts/saas/test-number-override.sh            # check (GET only)
 *   scripts/saas/test-number-override.sh --apply    # set the override → staging
 *   scripts/saas/test-number-override.sh --remove   # remove it
 */
async function loadAccount(): Promise<{ externalAccountId: string; accessToken: string }> {
  const url = process.env.SAAS_READONLY_DATABASE_URL;
  if (!url) throw new Error('SAAS_READONLY_DATABASE_URL is not set (use scripts/saas/test-number-override.sh)');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const row = (await client.query<{ external_account_id: string; access_token_encrypted: string }>(
      `SELECT external_account_id, access_token_encrypted FROM inbox_channel_accounts WHERE id = $1`, [TEST_ACCOUNT_ID])).rows[0];
    await client.query('ROLLBACK');
    if (!row?.access_token_encrypted) throw new Error('the staging test connection has no token');
    return { externalAccountId: row.external_account_id, accessToken: decrypt(row.access_token_encrypted) };
  } finally {
    await client.end();
  }
}

const mode: OverrideMode = process.argv.includes('--apply') ? 'apply' : process.argv.includes('--remove') ? 'remove' : 'check';
// eslint-disable-next-line no-console
const result = await runTestNumberOverride(mode, { env: process.env, fetch, loadAccount, log: (l) => console.log(l) });
if (result.refused || (result.post && !result.post.ok) || (result.verify && !(result.verify.asExpected && result.verify.othersUntouched))) process.exitCode = 1;
