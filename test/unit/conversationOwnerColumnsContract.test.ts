import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  conversationOwnerLateral,
  getOwnerStampFailureCount,
  ownerStampPlanSql,
  stampConversationOwner,
} from '../../src/conversations/owner.js';

/**
 * saas-2.2 — the owner columns' contract, without a database:
 *  1. the resolver's answer never comes from the column (it only compares it);
 *  2. only src/conversations/owner.ts writes conversations.client_id / channel_account_id / site_id;
 *  3. every place that creates a conversation stamps it through stampConversationOwner;
 *  4. the stamp is fail-safe inside a caller transaction (SAVEPOINT, swallowed, counted).
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OWNER_FILE = 'src/conversations/owner.ts';

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    if (name === 'node_modules' || name === '.next' || name.startsWith('.')) continue;
    const rel = join(dir, name);
    const st = statSync(join(ROOT, rel));
    if (st.isDirectory()) sources(rel, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.test\.|\.d\.ts$/.test(name)) out.push(rel.split(sep).join('/'));
  }
  return out;
}
const FILES = [...sources('src'), ...sources('web')];
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

test('the resolver answers the workflow/native rule; the stored column is only compared', () => {
  const sql = conversationOwnerLateral('c');
  assert.match(sql, /SELECT COALESCE\(own_wf\.client_id, own_nat\.client_id\) AS client_id,/);
  // The only reads of the stored columns are the comparison outputs.
  const reads = sql.match(/\bc\.(client_id|channel_account_id)\b/g) ?? [];
  assert.ok(reads.length > 0);
  for (const line of sql.split('\n').filter((l) => /\bc\.(client_id|channel_account_id)\b/.test(l))) {
    assert.match(line, /AS column_client_id|WHEN c\.client_id IS NULL THEN 'empty'|WHEN c\.client_id IS DISTINCT FROM|c\.channel_account_id IS DISTINCT FROM/, line);
  }
  assert.match(sql, /ELSE 'agrees' END AS column_state/);
});

test('the plan fills only resolved, unambiguous, same-tenant owners, and the stamp never overwrites', () => {
  const plan = ownerStampPlanSql();
  assert.match(plan, /WHEN own\.via = 'unresolved' THEN 'skip_unresolved'/);
  assert.match(plan, /WHEN own\.ambiguous THEN 'skip_ambiguous'/);
  assert.match(plan, /own_k\.tenant_id = x\.tenant_id\)\s+THEN 'skip_foreign_client'/);
  assert.match(plan, /ELSE 'fill_' \|\| own\.via END AS action/);
  const owner = read(OWNER_FILE);
  assert.match(owner, /WHERE c\.id = p\.id AND c\.tenant_id = p\.tenant_id AND c\.client_id IS NULL\s+AND p\.action IN \('fill_workflow', 'fill_native'\)/);
  // Pre-migration dry-run: the column-less source reads the columns as NULL.
  assert.match(ownerStampPlanSql({ columnsExist: false }), /NULL::uuid AS client_id, NULL::uuid AS channel_account_id/);
});

test('only src/conversations/owner.ts writes the owner columns', () => {
  const offenders: string[] = [];
  // The SET list of an UPDATE on conversations (up to WHERE / FROM / RETURNING), and INSERT column lists.
  const update = /UPDATE\s+conversations\b(?:\s+(?:AS\s+)?\w+)?\s+SET\s+((?:(?!\bWHERE\b|\bFROM\b|\bRETURNING\b)[^;`])*)/gi;
  const insert = /INSERT\s+INTO\s+conversations\s*\(([^)]*)\)/gi;
  const col = /\b(client_id|channel_account_id|site_id)\b/;
  for (const f of FILES) {
    if (f === OWNER_FILE) continue;
    const text = read(f);
    for (const re of [update, insert]) {
      for (const m of text.matchAll(re)) {
        if (col.test(m[1])) offenders.push(`${f}:${text.slice(0, m.index).split('\n').length} — «${m[0].slice(0, 80)}»`);
      }
    }
  }
  assert.deepEqual(offenders, [], `The owner columns are written only by stampConversationOwner*:\n${offenders.join('\n')}`);
});

test('every place that creates a conversation stamps it', () => {
  const creators = FILES.filter((f) => /INSERT\s+INTO\s+conversations\b/i.test(read(f)));
  // The two INSERT sites; getOrCreateConversation (handoff.ts) serves the single registration (the
  // n8n route AND, since saas-2.5, the native Meta entry), escalations, qualification, booking and
  // the reminder record. coexistenceIngress creates threads for history/echo imports only.
  assert.deepEqual(creators.sort(), [
    'src/db/repositories/handoff.ts',
    'src/inboxChannels/coexistenceIngress.ts',
  ]);
  for (const f of creators) assert.match(read(f), /await stampConversationOwner\(/, `${f} creates conversations without stamping them`);
  const handoff = read('src/db/repositories/handoff.ts');
  assert.match(handoff, /if \(inserted\.rows\[0\]\) \{\s+\/\/ saas-2\.2[^\n]*\n\s+const stamped = await stampConversationOwner\(tenantId, inserted\.rows\[0\]\.id, client\);/);
  // The workflow-reassignment paths re-derive the columns.
  const clients = read('src/db/repositories/clients.ts');
  assert.equal((clients.match(/restampConversationOwnersForNamespace\(/g) ?? []).length, 2);
});

test('inside a caller transaction a failing stamp rolls back to its SAVEPOINT, is counted and never throws', async () => {
  const issued: string[] = [];
  const fake = {
    query: async (sql: string) => {
      issued.push(sql.trim().split(/\s+/).slice(0, 4).join(' '));
      if (/^UPDATE conversations/.test(sql.trim())) throw new Error('boom');
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Parameters<typeof stampConversationOwner>[2];
  const before = getOwnerStampFailureCount();
  assert.equal(await stampConversationOwner('t', 'c', fake), null);
  assert.equal(getOwnerStampFailureCount(), before + 1);
  assert.deepEqual(issued, [
    'SAVEPOINT conversation_owner_stamp',
    'UPDATE conversations c SET',
    'ROLLBACK TO SAVEPOINT conversation_owner_stamp',
  ]);
});
