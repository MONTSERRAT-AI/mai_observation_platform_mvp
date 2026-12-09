import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { query } from '../../src/db/client.js';

/**
 * saas-2.3 — "every database effect" helper for contract tests.
 *
 * captureTenant() reads EVERY row of EVERY public table that has a tenant_id column (discovered
 * from the catalog, so a table added later is covered automatically) for one tenant. diffTenant()
 * compares two captures and returns, per table, the inserted rows, the deleted rows and the changed
 * columns of updated rows. normalizeDiff() turns the raw diff into a stable, run-independent value:
 *
 *   - ids of rows the call inserted become `<table#n>` (n = order inside the table by a content key);
 *   - ids the test passes in `labels` (tenant, client, a seeded contact, …) become `<name>`;
 *   - timestamps at/after `since` become `<now>`; older ones stay as ISO strings;
 *   - uuids inside json values are replaced the same way.
 *
 * Columns listed in IGNORED are left out of the diff because they are written outside the
 * request (fire-and-forget telemetry); tests that care assert them on their own.
 */

const IGNORED: Record<string, ReadonlySet<string>> = {
  // authenticateHandoffRequest → void touchLastUsed(): async, not awaited by the route.
  handoff_tokens: new Set(['last_used_at']),
};

type Row = Record<string, unknown>;
export type Capture = Map<string, { pk: string[]; rows: Map<string, Row> }>;

let tableCache: Array<{ table: string; pk: string[] }> | null = null;

async function tenantTables(): Promise<Array<{ table: string; pk: string[] }>> {
  if (tableCache) return tableCache;
  const r = await query<{ table_name: string; pk: string[] | null }>(
    `SELECT c.table_name,
            (SELECT array_agg(a.attname::text ORDER BY array_position(i.indkey::int2[], a.attnum))
               FROM pg_index i
               JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
              WHERE i.indrelid = format('public.%I', c.table_name)::regclass AND i.indisprimary) AS pk
       FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND t.table_type = 'BASE TABLE'
      ORDER BY c.table_name`,
  );
  tableCache = r.rows.map((x) => ({ table: x.table_name, pk: x.pk ?? [] }));
  return tableCache;
}

const rowKey = (row: Row, pk: string[]): string =>
  pk.length > 0 ? JSON.stringify(pk.map((k) => String(row[k]))) : JSON.stringify(row);

export async function captureTenant(tenantId: string): Promise<Capture> {
  const out: Capture = new Map();
  for (const { table, pk } of await tenantTables()) {
    const r = await query<Row>(`SELECT * FROM "${table}" WHERE tenant_id = $1`, [tenantId]);
    const rows = new Map<string, Row>();
    for (const row of r.rows) {
      for (const col of IGNORED[table] ?? []) delete row[col];
      rows.set(rowKey(row, pk), row);
    }
    out.set(table, { pk, rows });
  }
  return out;
}

const same = (a: unknown, b: unknown): boolean => {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return JSON.stringify(a) === JSON.stringify(b);
};

export interface RawTableDiff {
  pk: string[];
  inserted: Row[];
  deleted: Row[];
  updated: Array<{ key: Row; changes: Record<string, [unknown, unknown]> }>;
}

export function diffTenant(before: Capture, after: Capture): Map<string, RawTableDiff> {
  const out = new Map<string, RawTableDiff>();
  for (const [table, a] of after) {
    const b = before.get(table) ?? { pk: a.pk, rows: new Map<string, Row>() };
    const d: RawTableDiff = { pk: a.pk, inserted: [], deleted: [], updated: [] };
    for (const [k, row] of a.rows) {
      const prev = b.rows.get(k);
      if (!prev) { d.inserted.push(row); continue; }
      const changes: Record<string, [unknown, unknown]> = {};
      for (const col of Object.keys(row)) if (!same(prev[col], row[col])) changes[col] = [prev[col], row[col]];
      if (Object.keys(changes).length > 0) {
        const key: Row = {};
        for (const p of a.pk) key[p] = row[p];
        d.updated.push({ key, changes });
      }
    }
    for (const [k, row] of b.rows) if (!a.rows.has(k)) d.deleted.push(row);
    if (d.inserted.length || d.deleted.length || d.updated.length) out.set(table, d);
  }
  return out;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export interface NormalizeOpts {
  /** Known ids → readable names (tenant, client, seeded rows, agent user id, …). An ISO timestamp
   *  key names a relative instant the test set up (e.g. `now() - 3 days`). */
  labels: Record<string, string>;
  /** Timestamps at or after this instant are written as `<now>`. */
  since: Date;
  /** Called once per id of an inserted row with its label (without brackets). */
  onNewId?: (id: string, label: string) => void;
  /** saas-3.1: render an instant (a Date column, or an ISO string inside a value) yourself.
   *  Return undefined to fall back to the default `<now>` / ISO rule. Absent → unchanged. */
  instant?: (d: Date, col: string) => string | undefined;
  /** saas-3.1: rewrite any other string value (e.g. local day strings) after uuid labelling. */
  text?: (s: string, col: string) => string;
  /** saas-3.1: tables whose inserted rows are ordered (and so labelled) by content only. node-pg
   *  truncates timestamps to milliseconds, so two rows written microseconds apart tie or not
   *  depending on timing, and the `#n` labels flip. Absent → created_at, then content (unchanged). */
  contentOrder?: (table: string) => boolean;
}

export type NormalizedDiff = Record<string, {
  inserted?: Row[];
  deleted?: Row[];
  updated?: Array<{ key: Row; changes: Record<string, [unknown, unknown]> }>;
}>;

/** A content key that ignores ids and volatile timestamps — orders inserted rows deterministically. */
function contentKey(row: Row): string {
  const parts: string[] = [];
  for (const k of Object.keys(row).sort()) {
    const v = row[k];
    if (v instanceof Date) continue;
    if (typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v)) continue;
    if (k === 'id' || ((typeof v === 'number' || /^\d+$/.test(String(v))) && k.endsWith('_id'))) continue;
    parts.push(`${k}=${JSON.stringify(v)}`);
  }
  return parts.join('|');
}

export function normalizeDiff(raw: Map<string, RawTableDiff>, opts: NormalizeOpts): NormalizedDiff {
  const names = new Map<string, string>();
  for (const [id, name] of Object.entries(opts.labels)) names.set(id.toLowerCase(), `<${name}>`);

  // 1) label the primary key of every inserted row (single-column pk only).
  const sortedInserted = new Map<string, Row[]>();
  for (const [table, d] of raw) {
    const byContent = opts.contentOrder?.(table) ?? false;
    const rows = [...d.inserted].sort((x, y) => {
      if (byContent) return contentKey(x).localeCompare(contentKey(y));
      const cx = x.created_at instanceof Date ? x.created_at.getTime() : 0;
      const cy = y.created_at instanceof Date ? y.created_at.getTime() : 0;
      return cx - cy || contentKey(x).localeCompare(contentKey(y));
    });
    sortedInserted.set(table, rows);
    if (d.pk.length === 1) {
      rows.forEach((row, i) => {
        const v = row[d.pk[0]];
        if (v != null && !names.has(String(v).toLowerCase())) {
          names.set(String(v).toLowerCase(), `<${table}#${i + 1}>`);
          opts.onNewId?.(String(v), `${table}#${i + 1}`);
        }
      });
    }
  }

  const norm = (col: string, v: unknown): unknown => {
    if (v === null || v === undefined) return v ?? null;
    if (v instanceof Date) {
      const named = names.get(v.toISOString().toLowerCase());
      if (named) return named;
      const custom = opts.instant?.(v, col);
      if (custom !== undefined) return custom;
      return v.getTime() >= opts.since.getTime() ? '<now>' : v.toISOString();
    }
    if (typeof v === 'string') {
      if ((col === 'id' || col.endsWith('_id')) && names.has(v.toLowerCase())) return names.get(v.toLowerCase());
      if (/^\d{4}-\d{2}-\d{2}T/.test(v) && !Number.isNaN(Date.parse(v))) {
        const custom = opts.instant?.(new Date(v), col);
        if (custom !== undefined) return custom;
        if (Date.parse(v) >= opts.since.getTime()) return '<now>';
      }
      const labelled = v.replace(UUID_RE, (m) => names.get(m.toLowerCase()) ?? '<unlabeled-uuid>');
      return opts.text ? opts.text(labelled, col) : labelled;
    }
    if ((typeof v === 'number' || typeof v === 'bigint') && (col === 'id' || col.endsWith('_id'))) {
      return names.get(String(v)) ?? v;
    }
    if (Array.isArray(v)) return v.map((x) => norm(col, x));
    if (typeof v === 'object') {
      const o: Row = {};
      for (const k of Object.keys(v as Row).sort()) o[k] = norm(k, (v as Row)[k]);
      return o;
    }
    return v;
  };
  const normRow = (row: Row): Row => {
    const o: Row = {};
    for (const k of Object.keys(row).sort()) o[k] = norm(k, row[k]);
    return o;
  };

  const out: NormalizedDiff = {};
  for (const table of [...raw.keys()].sort()) {
    const d = raw.get(table)!;
    const t: NormalizedDiff[string] = {};
    const ins = sortedInserted.get(table)!;
    if (ins.length) t.inserted = ins.map(normRow);
    if (d.deleted.length) t.deleted = d.deleted.map(normRow).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    if (d.updated.length) {
      t.updated = d.updated
        .map((u) => {
          const changes: Record<string, [unknown, unknown]> = {};
          for (const c of Object.keys(u.changes).sort()) changes[c] = [norm(c, u.changes[c][0]), norm(c, u.changes[c][1])];
          return { key: normRow(u.key), changes };
        })
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    }
    out[table] = t;
  }
  return out;
}

/**
 * A committed JSON snapshot of normalized effects, keyed by test name. Compare by default;
 * write when CONTRACT_SNAPSHOT_UPDATE=1. A missing entry FAILS (never silently recorded in CI).
 */
export class EffectSnapshots {
  private data: Record<string, unknown>;
  private dirty = false;
  constructor(private readonly file: string) {
    this.data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  }
  private get updating(): boolean { return process.env.CONTRACT_SNAPSHOT_UPDATE === '1'; }
  match(name: string, value: unknown): void {
    const plain = JSON.parse(JSON.stringify(value));
    if (this.updating) { this.data[name] = plain; this.dirty = true; return; }
    assert.ok(name in this.data, `no committed snapshot for "${name}" (run once with CONTRACT_SNAPSHOT_UPDATE=1 and review it)`);
    assert.deepStrictEqual(plain, this.data[name], `effects of "${name}" differ from the committed snapshot`);
  }
  save(): void {
    if (!this.dirty) return;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(this.data).sort()) sorted[k] = this.data[k];
    writeFileSync(this.file, JSON.stringify(sorted, null, 2) + '\n');
  }
}
