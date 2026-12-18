import { pool } from '../db/client.js';
import { CoexCleanupRefused, GUARDS, runCoexTestCleanup, type CoexCleanupState } from '../saas/coexTestCleanup.js';

/**
 * saas-ES 3 — remove from STAGING everything one coexistence test line brought in (see the module).
 *
 *   MAI_ENV=staging npm run saas:coex-test-cleanup -- --client <uuid> --account <uuid>            # DRY-RUN (default)
 *   MAI_ENV=staging npm run saas:coex-test-cleanup -- --client <uuid> --account <uuid> --apply    # one transaction
 *
 * Reads DATABASE_URL. Prints counts and table names only — never names, phones, identities or text.
 * Before/after can also be read with
 * `scripts/saas/run-check.sh staging coex-test-cleanup client=<uuid> account=<uuid>` (SELECT only).
 */
export function parseArgs(argv: readonly string[]): { clientId: string; accountId: string; apply: boolean } | null {
  const value = (flag: string) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] ?? '' : ''; };
  const clientId = value('--client'), accountId = value('--account');
  if (!clientId || !accountId) return null;
  return { clientId, accountId, apply: argv.includes('--apply') };
}

const show = (title: string, s: CoexCleanupState): string[] => {
  const lines = [title];
  for (const g of GUARDS) lines.push(`  guard ${g.key.padEnd(36)} ${String(s.guards[g.key] ?? '—').padStart(6)}   (expected ${g.want})`);
  const tables = Object.keys(s.target);
  const sum = tables.reduce((n, t) => n + s.target[t], 0);
  lines.push(`  line rows: ${sum} in total`);
  for (const t of tables) if (s.target[t] > 0) lines.push(`    ${t.padEnd(34)} ${String(s.target[t]).padStart(7)} of ${s.total[t]}`);
  return lines;
};

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    // eslint-disable-next-line no-console
    console.error('usage: MAI_ENV=staging npm run saas:coex-test-cleanup -- --client <uuid> --account <uuid> [--apply]');
    process.exitCode = 2;
    return;
  }
  let host = '(unparseable)';
  try { host = new URL(process.env.DATABASE_URL ?? '').hostname; } catch { /* keep */ }
  const out = [`=== saas-ES coexistence test-line cleanup — ${args.apply ? 'APPLY' : 'DRY-RUN (read-only)'} — ${host} ===`];
  try {
    const r = await runCoexTestCleanup(pool, args, { apply: args.apply });
    out.push(...show('before:', r.before));
    if (r.mode === 'dry-run') out.push(r.refusal ? `would REFUSE: ${r.refusal}` : 'would delete the line rows above in one transaction (run with --apply)');
    else {
      out.push(`done: ${Object.values(r.deleted!).reduce((n, x) => n + x, 0)} rows deleted`);
      out.push(...show('after:', r.after!));
    }
  } catch (err) {
    if (!(err instanceof CoexCleanupRefused)) throw err;
    out.push(`REFUSED, nothing changed: ${err.message}`);
    process.exitCode = 1;
  }
  // eslint-disable-next-line no-console
  console.log(out.join('\n'));
}

if (process.argv[1]?.endsWith('saasCoexTestCleanup.ts')) void main().finally(() => pool.end());
