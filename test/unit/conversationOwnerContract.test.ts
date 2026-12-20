import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  conversationOwnerLateral,
  ownerJoin,
  ownedBy,
  ownedUnambiguouslyBy,
  ownerClientIdOf,
} from '../../src/conversations/owner.js';

/**
 * saas-2.1 — «which client owns this conversation» is decided in ONE place:
 * src/conversations/owner.ts. This contract keeps it that way: it scans every production source
 * file under src/ and web/ and fails when conversation-owner logic shows up anywhere else.
 *
 * Owner logic = deriving a conversation's client from the n8n `workflows` rows
 * (a join on <conversation>.n8n_workflow_id) or from the native channel link
 * (`inbox_channel_conversations`). Workflow-level reads (executions, turns, a client's workflow
 * list) are NOT conversation ownership and are not flagged.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OWNER_FILE = 'src/conversations/owner.ts';
/** Files that MUST contain the pre-resolver rules, on purpose. */
const LEGACY_COMPARISON = new Set([
  // Generates the read-only production equality check: legacy rules vs the resolver.
  'src/scripts/ownerEqualitySql.ts',
]);

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    if (name === 'node_modules' || name === '.next' || name.startsWith('.')) continue;
    const rel = join(dir, name);
    const st = statSync(join(ROOT, rel));
    if (st.isDirectory()) {
      if (name === 'tests' || name === '__tests__') continue;
      sources(rel, out);
    } else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.test\.|\.d\.ts$/.test(name)) {
      out.push(rel.split(sep).join('/'));
    }
  }
  return out;
}

const FILES = [...sources('src'), ...sources('web')];
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

/** Aliases a conversations row takes in this codebase's SQL. */
const CONV_ALIASES = ['c', 'co', 'cv', 'sc', 'v', 'conv'];
const convAlias = `(?:${CONV_ALIASES.join('|')})`;

const FORBIDDEN: Array<{ name: string; re: RegExp }> = [
  {
    // workflows joined on a conversation's n8n id, in either direction.
    name: 'workflows joined to a conversation by n8n_workflow_id',
    // The workflows alias is captured from `FROM|JOIN workflows <alias>` and must be the one
    // compared to a conversation alias within the same statement (either side of the `=`).
    re: new RegExp(
      `\\b(?:FROM|JOIN)\\s+workflows\\s+(?:AS\\s+)?(\\w+)[^;\\\`]{0,600}?(?:\\b\\1\\.n8n_workflow_id\\s*=\\s*${convAlias}\\.n8n_workflow_id\\b|\\b${convAlias}\\.n8n_workflow_id\\s*=\\s*\\1\\.n8n_workflow_id\\b)`,
    ),
  },
  {
    // the canonical-row idiom, re-derived by hand.
    name: 'DISTINCT ON (w.n8n_workflow_id) canonical-row idiom',
    re: /DISTINCT ON \(\s*w\.n8n_workflow_id\s*\)/,
  },
  {
    // the value dashboard's «unambiguous workflow» CTE joined straight to conversations.
    name: 'conversations joined to a workflow-scope CTE',
    re: /\bconversations\s+\w+\s+JOIN\s+wf\w*\b/,
  },
];

/**
 * Files that read `inbox_channel_conversations` for a reason OTHER than deciding ownership.
 * Each entry says why. Adding a file here is a review decision, not a way around the resolver.
 */
const CHANNEL_LINK_ALLOWED: Record<string, string> = {
  'src/db/repositories/inboxChannels.ts': 'owns the link table: creates it and reads a conversation\'s account/recipient',
  'src/inboxChannels/ingress.ts': 'native ingress: delivery receipts matched by the account\'s own link rows',
  'src/inboxChannels/sendText.ts': 'native send: the account + recipient address of an already-authorized thread',
  'src/db/repositories/inboxTemplates.ts': 'native template send: the account of an already-authorized thread',
  'src/handoff/autoReturn.ts': 'transport policy: direct-Meta threads are never auto-returned (not an ownership rule)',
  'src/db/repositories/nativeAssistant.ts': 'native-assistant prototype (to retire in phase 7): job routing per channel account',
  'src/db/repositories/nativeAssistantUsage.ts': 'native-assistant prototype: usage ledger keyed by channel account',
  'src/nativeAssistant/tools.ts': 'native-assistant prototype: account + state checks under an already-scoped job token',
  'src/nativeAssistant/handoff.ts': 'native-assistant prototype: locks the channel account for a return',
  'src/nativeAssistant/worker.ts': 'native-assistant prototype: send routing per channel account',
  'src/staging/sanitize.ts': 'staging sanitizer: masks recipient addresses',
  'src/saas/metaWizardCleanup.ts': 'one-off cleanup: refuses if any link row points at the accounts it deletes (a count, no ownership)',
  'src/saas/coexTestCleanup.ts': 'staging-only cleanup of one coexistence test line: deletes the line account\'s link rows (by account id, no ownership)',
};

test('no conversation-owner logic outside src/conversations/owner.ts', () => {
  const offenders: string[] = [];
  for (const f of FILES) {
    if (f === OWNER_FILE || LEGACY_COMPARISON.has(f)) continue;
    const text = read(f);
    for (const rule of FORBIDDEN) {
      const m = rule.re.exec(text);
      if (m) {
        const line = text.slice(0, m.index).split('\n').length;
        offenders.push(`${f}:${line} — ${rule.name}: «${m[0]}»`);
      }
    }
    if (/\binbox_channel_conversations\b/.test(text) && !(f in CHANNEL_LINK_ALLOWED)) {
      offenders.push(`${f} — reads inbox_channel_conversations outside the allowed channel-link modules`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Conversation ownership must come from src/conversations/owner.ts (ownerJoin / ownedBy / ownerClientIdOf):\n${offenders.join('\n')}`,
  );
});

test('every allowed channel-link file still exists and still needs the exception', () => {
  for (const f of Object.keys(CHANNEL_LINK_ALLOWED)) {
    assert.ok(FILES.includes(f), `${f} is allow-listed but no longer exists — remove it from the list`);
    assert.match(read(f), /\binbox_channel_conversations\b/, `${f} no longer reads the link table — remove its exception`);
  }
});

test('the resolver resolves workflow first, then native, else unresolved — and exposes the strict facts', () => {
  const sql = conversationOwnerLateral('c');
  // Canonical workflow row: most recently synced, deterministic tie-break.
  assert.match(sql, /ORDER BY own_w\.last_synced_at DESC NULLS LAST, own_w\.id/);
  // Native only when there is NO workflow row, and only for the exact namespace of a same-client account.
  assert.match(sql, /own_nat ON own_wf\.client_id IS NULL/);
  assert.match(sql, /c\.n8n_workflow_id = 'inbox-channel:' \|\| own_a\.id::text/);
  assert.match(sql, /own_a\.client_id = own_cc\.client_id/);
  // Unresolved is explicit.
  assert.match(sql, /ELSE 'unresolved' END AS via/);
  for (const col of ['client_id', 'via', 'ambiguous', 'workflow_name', 'workflow_client_ids', 'workflow_connection_ids']) {
    assert.match(sql, new RegExp(`AS ${col}\\b`));
  }
});

test('helpers compose the resolver and refuse unsafe aliases', () => {
  assert.match(ownerJoin('cv', 'o2'), /^JOIN LATERAL \([\s\S]+\) o2 ON true$/);
  assert.match(ownerJoin('cv', 'o2'), /cv\.n8n_workflow_id/);
  assert.equal(ownedBy('own', '$2'), 'own.client_id = $2');
  assert.equal(ownedUnambiguouslyBy('own', '$2'), "(((own.via = 'workflow' AND NOT own.ambiguous) OR own.via = 'native') AND own.client_id = $2)");
  assert.match(ownerClientIdOf('sc'), /^\(SELECT own_x\.client_id FROM \([\s\S]+\) own_x\)$/);
  assert.throws(() => conversationOwnerLateral('c; DROP TABLE x'), /invalid SQL alias/);
  assert.throws(() => conversationOwnerLateral('own_w'), /invalid SQL alias/);
  assert.throws(() => ownerJoin('c', 'own_x'), /invalid SQL alias/);
});

test('the per-workflow inbox and the execution link take the client and gate on the resolver', () => {
  const handoff = read('src/db/repositories/handoff.ts');
  assert.match(handoff, /export async function listConversationsForWorkflow\(\s*tenantId: string,\s*clientId: string,/);
  assert.match(handoff, /export async function getHandoffConversationIdByRef\(\s*tenantId: string,\s*clientId: string,/);
  const inboxData = read('web/lib/inboxData.ts');
  assert.match(inboxData, /listConversationsForWorkflow\(tenantId, clientId, n8nWorkflowId\)/);
  const panel = read('web/components/ExecutionDetailPanel.tsx');
  assert.match(panel, /getHandoffConversationIdByRef\(\s*tenantId,\s*clientId,/);
  const ficha = read('web/lib/ficha/load.ts');
  assert.match(ficha, /isConversationOwnedBy\(tenantId, clientId, candidateConversationId\)/);
});
