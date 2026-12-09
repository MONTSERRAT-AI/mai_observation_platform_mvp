import { pool } from '../db/client.js';
import { DEC7_TEST_MESSAGE, runTestMessageCleanup, CleanupRefused, type CleanupState } from '../saas/testMessageCleanup.js';

/**
 * saas-2.5 — remove what the 2026-12-07 2.4 text test left in Gallery's data (see the module).
 *
 *   npm run saas:test-message-cleanup              # DRY-RUN (default): read-only, prints the plan
 *   npm run saas:test-message-cleanup -- --apply   # one transaction; refuses unless exactly 2 / 1 / 1
 *
 * Reads DATABASE_URL. Prints counts, timestamps and the fixed row ids only — never names, phones,
 * identity values or message text. Before/after can also be read with
 * `scripts/saas/run-check.sh <env> test-message-cleanup` (SELECT only).
 */
const show = (title: string, s: CleanupState): string[] => [
  title,
  `  target messages (expected 2):      ${s.messages}`,
  `  target identity (expected 1):      ${s.identities}`,
  `  conversation (expected 1):         ${s.conversations}`,
  `  other messages in the window (0):  ${s.strayInWindow}`,
  `  rows pointing at them (0):         ${s.references}`,
  `  other messages (left untouched):   ${s.otherMessages}`,
  `  last activity now:                 ${s.current.lastMessageAt} (customer ${s.current.lastUserMessageAt})`,
  `  last activity after cleanup:       ${s.restoreTo.lastMessageAt} (customer ${s.restoreTo.lastUserMessageAt})`,
];

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  let host = '(unparseable)';
  try { host = new URL(process.env.DATABASE_URL ?? '').hostname; } catch { /* keep */ }
  const out = [`=== saas-2.5 test-message cleanup — ${apply ? 'APPLY' : 'DRY-RUN (read-only)'} — ${host} ===`];
  try {
    const r = await runTestMessageCleanup(pool, DEC7_TEST_MESSAGE, { apply });
    out.push(...show('before:', r.before));
    if (r.mode === 'dry-run') out.push(r.refusal ? `would REFUSE: ${r.refusal}` : 'would delete 2 messages + 1 identity and restore the conversation (run with --apply)');
    else { out.push(`done: ${JSON.stringify(r.deleted)}`); out.push(...show('after:', r.after!)); }
  } catch (err) {
    if (!(err instanceof CleanupRefused)) throw err;
    out.push(`REFUSED, nothing changed: ${err.message}`);
    process.exitCode = 1;
  }
  // eslint-disable-next-line no-console
  console.log(out.join('\n'));
}

main().finally(() => pool.end());
