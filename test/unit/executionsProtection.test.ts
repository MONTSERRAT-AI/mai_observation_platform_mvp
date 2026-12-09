import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXECUTIONS_ALLOWLIST, scanSource, unexpectedHazards, type Hazard } from '../../src/saas/executionsGuard.js';

/**
 * saas-2.9 — CI fails if any migration or code path deletes, truncates, drops or rewrites the replay
 * material (`executions` and the tool calls inside its raw_data), directly or through a table whose
 * delete cascades into it. Design saas-1 §14.7. The allowlist (src/saas/executionsGuard.ts) holds the
 * few statements that exist on purpose, with exact counts and why each cannot touch replay rows.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCANNED_DIRS = ['migrations', 'src', 'web/app', 'web/lib', 'web/components', 'scripts', 'n8n'];
const EXT = /\.(?:[cm]?[jt]sx?|sql|sh)$/;
const SKIP = new Set(['node_modules', '.next', 'dist', 'build', 'coverage']);
const SELF = 'src/saas/executionsGuard.ts';

function walk(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (EXT.test(name)) out.push(p);
  }
  return out;
}

function scanRepo(): Hazard[] {
  const found: Hazard[] = [];
  for (const d of SCANNED_DIRS) {
    for (const abs of walk(join(ROOT, d))) {
      const rel = relative(ROOT, abs).split('\\').join('/');
      if (rel === SELF) continue;
      found.push(...scanSource(rel, readFileSync(abs, 'utf8')));
    }
  }
  return found;
}

test('no migration or code path deletes, truncates, drops or rewrites the replay material', () => {
  const found = scanRepo();
  const bad = unexpectedHazards(found);
  assert.deepEqual(
    bad.map((b) => `${b.file} · ${b.rule}: ${b.count} found, ${b.allowed} allowed → ${b.hazards.map((h) => `L${h.line} «${h.excerpt}»`).join('; ')}`),
    [],
    'A statement here would delete or rewrite Gallery\'s replay turns (executions / raw_data tool calls). ' +
      'Until phase 7 that is forbidden (design saas-1 §14.7). If it truly cannot touch replay rows, add it to EXECUTIONS_ALLOWLIST with the reason.',
  );
  // A stale allowlist entry (statement removed) must be removed too, so the list stays honest.
  for (const a of EXECUTIONS_ALLOWLIST) {
    const n = found.filter((h) => h.file === a.file && h.rule === a.rule).length;
    assert.equal(n, a.count, `allowlist entry is stale: ${a.file} · ${a.rule}`);
  }
});

test('the guard catches a sample destructive migration (the test fails on it)', () => {
  const sample = `import type { MigrationBuilder } from 'node-pg-migrate';
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(\`DELETE FROM executions WHERE started_at < now() - interval '30 days'\`);
}`;
  const bad = unexpectedHazards(scanSource('migrations/1899999999999_prune-old-executions.ts', sample));
  assert.equal(bad.length, 1);
  assert.equal(bad[0].rule, 'delete_executions');
  assert.equal(bad[0].hazards[0].line, 3);
});

test('every destructive shape is caught; neighbouring tables and harmless reads are not', () => {
  const caught = (sql: string) => scanSource('x.ts', sql).map((h) => h.rule);
  // Direct.
  assert.deepEqual(caught('TRUNCATE TABLE executions'), ['truncate_executions']);
  assert.deepEqual(caught('truncate conversation_turns, public.executions cascade'), ['truncate_executions']);
  assert.deepEqual(caught('DROP TABLE IF EXISTS "executions"'), ['drop_executions']);
  assert.deepEqual(caught(`pgm.dropTable('executions')`), ['drop_executions']);
  assert.deepEqual(caught('ALTER TABLE executions DROP COLUMN raw_data'), ['drop_column_executions']);
  assert.deepEqual(caught(`pgm.dropColumns('executions', ['raw_data'])`), ['drop_column_executions']);
  assert.deepEqual(caught(`UPDATE executions SET raw_data = NULL WHERE started_at < now()`), ['update_executions']);
  assert.deepEqual(caught(`UPDATE executions e SET raw_data = '{}'`), ['update_executions']);
  assert.deepEqual(caught(`INSERT INTO executions (a) VALUES ($1) ON CONFLICT (n8n_connection_id, n8n_execution_id) DO UPDATE SET raw_data = EXCLUDED.raw_data`), ['upsert_overwrites_executions']);
  assert.deepEqual(caught('delete from ONLY public.executions'), ['delete_executions']);
  // Through a cascade.
  assert.deepEqual(caught('DELETE FROM n8n_connections WHERE id = $1'), ['delete_cascade_parent']);
  assert.deepEqual(caught('DELETE FROM tenants WHERE id = $1'), ['delete_cascade_parent']);
  assert.deepEqual(caught('TRUNCATE tenants CASCADE'), ['truncate_cascade_parent']);
  assert.deepEqual(caught('DROP SCHEMA public CASCADE'), ['drop_database_or_schema']);
  // Not hazards: the ingestion's insert (DO NOTHING), reads, derived tables rebuilt per execution.
  assert.deepEqual(caught('INSERT INTO executions (a) VALUES ($1) ON CONFLICT (n8n_connection_id, n8n_execution_id) DO NOTHING RETURNING id'), []);
  assert.deepEqual(caught('SELECT raw_data FROM executions WHERE id = $1'), []);
  assert.deepEqual(caught('DELETE FROM execution_llm_usage WHERE execution_id = $1'), []);
  assert.deepEqual(caught('DELETE FROM conversation_turns WHERE execution_id = $1'), []);
  assert.deepEqual(caught('DELETE FROM tenant_members WHERE tenant_id = $1'), []);
  assert.deepEqual(caught('UPDATE n8n_connections SET is_active = false'), [], 'deactivating a connection is the documented path');
});
