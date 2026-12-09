import { pool } from '../db/client.js';
import { NOV20_WIZARD_ROWS, runMetaWizardCleanup, WizardCleanupRefused, type WizardCleanupState } from '../saas/metaWizardCleanup.js';

/**
 * Remove the 2 WhatsApp accounts (Demos, Gallery) + their 2 wizard rows left by the archived Inbox
 * «Canales» wizard on 2026-11-19/20 (see the module).
 *
 *   npm run saas:meta-wizard-cleanup              # DRY-RUN (default): read-only, prints the plan
 *   npm run saas:meta-wizard-cleanup -- --apply   # one transaction; refuses unless exactly 2 / 2 and nothing points at them
 *
 * Reads DATABASE_URL. Prints counts and table names only — never names, phones or tokens.
 * Before/after can also be read with `scripts/saas/run-check.sh <env> meta-wizard-cleanup` (SELECT only).
 */
const show = (title: string, s: WizardCleanupState): string[] => [
  title,
  `  target accounts, unchanged since 2026-12-09 (expected 2):  ${s.accounts}`,
  `  target wizard rows, unchanged (expected 2):                ${s.onboarding}`,
  `  all wizard rows of those accounts (expected 2):            ${s.onboardingOfTargets}`,
  `  rows elsewhere pointing at them (expected none):           ${JSON.stringify(s.references)}`,
  `  open alerts naming them (expected 0):                      ${s.alerts}`,
  `  other accounts (left untouched):                           ${s.otherAccounts}`,
  `  other wizard rows (left untouched):                        ${s.otherOnboarding}`,
];

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  let host = '(unparseable)';
  try { host = new URL(process.env.DATABASE_URL ?? '').hostname; } catch { /* keep */ }
  const out = [`=== Meta wizard rows cleanup — ${apply ? 'APPLY' : 'DRY-RUN (read-only)'} — ${host} ===`];
  try {
    const r = await runMetaWizardCleanup(pool, NOV20_WIZARD_ROWS, { apply });
    out.push(...show('before:', r.before));
    if (r.mode === 'dry-run') out.push(r.refusal ? `would REFUSE: ${r.refusal}` : 'would delete 2 wizard rows + 2 accounts (run with --apply)');
    else { out.push(`done: ${JSON.stringify(r.deleted)}`); out.push(...show('after:', r.after!)); }
  } catch (err) {
    if (!(err instanceof WizardCleanupRefused)) throw err;
    out.push(`REFUSED, nothing changed: ${err.message}`);
    process.exitCode = 1;
  }
  // eslint-disable-next-line no-console
  console.log(out.join('\n'));
}

main().finally(() => pool.end());
