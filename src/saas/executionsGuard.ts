/**
 * saas-2.9 — protect the replay material (design saas-1 §14.1, §14.7).
 *
 * The `executions` table is the ONLY copy of Gallery's past bot turns (n8n keeps 30 days). Each row's
 * `raw_data` holds the whole n8n run, including every tool call with what it asked and what it got
 * (`raw_data.resultData.runData.<tool>`). The replay (piece 3.5) is built from it, so until phase 7
 * nothing may delete those rows or rewrite that JSON.
 *
 * This is a PURE scanner over source text: test/unit/executionsProtection.test.ts runs it over every
 * migration and code path, and fails on any hazard that is not in EXECUTIONS_ALLOWLIST. The cascade
 * side (who can delete executions through a foreign key) is pinned by
 * test/integration/executionsProtection.test.ts against the real schema.
 */

export type HazardRule =
  | 'delete_executions'
  | 'truncate_executions'
  | 'drop_executions'
  | 'drop_column_executions'
  | 'update_executions'
  | 'upsert_overwrites_executions'
  | 'delete_cascade_parent'
  | 'truncate_cascade_parent'
  | 'drop_cascade_parent'
  | 'drop_database_or_schema';

/** `executions`, optionally schema-qualified / quoted — never `execution_llm_usage` & co. */
const EX = String.raw`(?:"?public"?\.)?"?executions"?(?![A-Za-z0-9_])`;
/** The tables whose row deletion CASCADES into executions (pinned by the integration test). */
const PARENT = String.raw`(?:"?public"?\.)?"?(?:tenants|n8n_connections)"?(?![A-Za-z0-9_])`;

export const HAZARD_RULES: readonly { rule: HazardRule; re: RegExp; why: string }[] = [
  { rule: 'delete_executions', re: new RegExp(String.raw`\bDELETE\s+FROM\s+(?:ONLY\s+)?${EX}`, 'gi'), why: 'deletes replay rows' },
  {
    rule: 'truncate_executions',
    re: new RegExp(String.raw`\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?(?:[\w".]+\s*,\s*)*${EX}`, 'gi'),
    why: 'empties the replay table',
  },
  {
    rule: 'drop_executions',
    re: new RegExp(String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:[\w".]+\s*,\s*)*${EX}|\bdropTable\(\s*['"\x60]executions['"\x60]`, 'gi'),
    why: 'drops the replay table',
  },
  {
    rule: 'drop_column_executions',
    re: new RegExp(String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${EX}[^;]*?\bDROP\s+COLUMN|\bdropColumns?\(\s*['"\x60]executions['"\x60]`, 'gi'),
    why: 'drops replay data (a column)',
  },
  { rule: 'update_executions', re: new RegExp(String.raw`\bUPDATE\s+(?:ONLY\s+)?${EX}\s+(?:AS\s+\w+\s+|\w+\s+)?SET\b`, 'gi'), why: 'rewrites replay rows (raw_data holds the tool calls)' },
  {
    rule: 'upsert_overwrites_executions',
    re: new RegExp(String.raw`\bINSERT\s+INTO\s+${EX}[^;]*?\bON\s+CONFLICT\b[^;]*?\bDO\s+UPDATE\b`, 'gi'),
    why: 're-ingestion would overwrite stored runs',
  },
  { rule: 'delete_cascade_parent', re: new RegExp(String.raw`\bDELETE\s+FROM\s+(?:ONLY\s+)?${PARENT}`, 'gi'), why: 'cascades into executions' },
  {
    rule: 'truncate_cascade_parent',
    re: new RegExp(String.raw`\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?(?:[\w".]+\s*,\s*)*${PARENT}`, 'gi'),
    why: 'cascades into executions',
  },
  {
    rule: 'drop_cascade_parent',
    re: new RegExp(String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:[\w".]+\s*,\s*)*${PARENT}|\bdropTable\(\s*['"\x60](?:tenants|n8n_connections)['"\x60]`, 'gi'),
    why: 'drops a table executions depends on',
  },
  { rule: 'drop_database_or_schema', re: /\bDROP\s+(?:DATABASE|SCHEMA)\b/gi, why: 'drops everything' },
];

export interface Hazard {
  file: string;
  rule: HazardRule;
  line: number;
  /** The matched statement head, trimmed — source text, never data. */
  excerpt: string;
}

export function scanSource(file: string, text: string): Hazard[] {
  const out: Hazard[] = [];
  for (const { rule, re } of HAZARD_RULES) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const line = text.slice(0, m.index).split('\n').length;
      out.push({ file, rule, line, excerpt: m[0].replace(/\s+/g, ' ').slice(0, 80) });
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  return out;
}

/**
 * Hazards that exist on purpose, each with the EXACT count per file and why it cannot touch the
 * replay material. A new statement in one of these files still fails (the count changes).
 */
export const EXECUTIONS_ALLOWLIST: readonly { file: string; rule: HazardRule; count: number; why: string }[] = [
  // Applied migrations (never edited). Their `down` steps only run on a deliberate rollback.
  { file: 'migrations/1780806820634_create-executions.ts', rule: 'drop_executions', count: 1, why: 'down() of the migration that created the table' },
  { file: 'migrations/1780900000000_tenant-aware-remodel.ts', rule: 'update_executions', count: 1, why: 'up(): one-time tenant_id backfill on 2026 schema remodel, no raw_data' },
  { file: 'migrations/1780900000000_tenant-aware-remodel.ts', rule: 'drop_column_executions', count: 1, why: 'down(): undoes the tenant_id column it added' },
  { file: 'migrations/1780900000000_tenant-aware-remodel.ts', rule: 'drop_cascade_parent', count: 2, why: 'down(): drops the tenants / n8n_connections tables it created' },
  // Staging only: replaces the STAGING database after identity checks refuse production (env name,
  // env id, endpoint, password, DATABASE_URL, ENCRYPTION_KEY and cluster system identifier).
  { file: 'src/scripts/stagingRefresh.ts', rule: 'drop_database_or_schema', count: 3, why: 'drops the scratch DB and the OLD staging DB, never production' },
  // Tenant deletes that refuse a tenant holding data (or only ever touch a throwaway tenant).
  { file: 'src/db/repositories/invitations.ts', rule: 'delete_cascade_parent', count: 1, why: 'discards an EMPTY personal workspace: isDisposablePersonalTenant probes every tenant_id table, executions included' },
  { file: 'src/scripts/linkFounder.ts', rule: 'delete_cascade_parent', count: 1, why: 'deletes a throwaway tenant only when it has 0 connections and 0 executions' },
  { file: 'src/scripts/meetingsStagingCleanup.ts', rule: 'delete_cascade_parent', count: 2, why: 'staging-only cleanup of the meetings test tenant (one statement + one doc comment)' },
  { file: 'src/scripts/seedMachineDemo.ts', rule: 'delete_cascade_parent', count: 1, why: 'dev seed of a fixed demo tenant id' },
  // saas-3.5 scenario evaluation: runs only against the separate database mai_eval (src/eval/guard.ts).
  { file: 'src/eval/seed.ts', rule: 'delete_cascade_parent', count: 1, why: 'drops the throwaway «Eval …» tenant of one evaluation conversation, only when it has 0 executions' },
  { file: 'src/scripts/scenarioEval.ts', rule: 'drop_database_or_schema', count: 1, why: 'teardown drops the database named exactly mai_eval (staging only), never the staging or production database' },
];

/** Hazards found that the allowlist does not cover (by file + rule + exact count). */
export function unexpectedHazards(found: readonly Hazard[]): { file: string; rule: HazardRule; count: number; allowed: number; hazards: Hazard[] }[] {
  const groups = new Map<string, Hazard[]>();
  for (const h of found) {
    const k = `${h.file}\u0000${h.rule}`;
    groups.set(k, [...(groups.get(k) ?? []), h]);
  }
  const bad: { file: string; rule: HazardRule; count: number; allowed: number; hazards: Hazard[] }[] = [];
  for (const [k, hs] of groups) {
    const [file, rule] = k.split('\u0000') as [string, HazardRule];
    const allowed = EXECUTIONS_ALLOWLIST.find((a) => a.file === file && a.rule === rule)?.count ?? 0;
    if (hs.length !== allowed) bad.push({ file, rule, count: hs.length, allowed, hazards: hs });
  }
  return bad;
}
