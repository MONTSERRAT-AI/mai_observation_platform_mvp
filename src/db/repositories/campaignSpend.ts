import type { PoolClient } from 'pg';
import { isUniqueViolation, query, withTransaction } from '../client.js';

/**
 * PHASE 4 §1 — campaign SPEND (Inversión) by week. Plain data entry at campaign level; a future
 * Meta sync writes the SAME table with source='meta' (see migration 1836). Every write records an
 * audit event (who, when, before → after) in the same transaction; a delete is SOFT, so the history
 * of a week is never lost. Tenant + client + campaign scoped on every statement. No permission
 * logic here — the web actions gate (web/lib/campaignSpendActions.ts).
 */

export type SpendSource = 'manual' | 'meta';

export interface SpendEntryRow {
  id: string;
  campaign_id: string;
  /** The Monday of the week, "YYYY-MM-DD". */
  week_start: string;
  amount: string;
  note: string | null;
  source: SpendSource;
  created_by: string;
  created_by_name: string | null;
  created_at: Date;
  updated_by: string | null;
  updated_by_name: string | null;
  updated_at: Date;
}

export interface SpendEventRow {
  id: string;
  entry_id: string;
  action: 'created' | 'updated' | 'deleted';
  actor: string;
  actor_name: string | null;
  before: SpendSnapshot | null;
  after: SpendSnapshot | null;
  created_at: Date;
}

export interface SpendSnapshot {
  week_start: string;
  amount: string;
  note: string | null;
}

const ENTRY_COLS = `e.id, e.campaign_id, to_char(e.week_start, 'YYYY-MM-DD') AS week_start, e.amount::text AS amount, e.note, e.source,
       e.created_by, cu.name AS created_by_name, e.created_at, e.updated_by, uu.name AS updated_by_name, e.updated_at`;

/** Live entries of one campaign, most recent week first. */
export async function listSpendEntries(tenantId: string, clientId: string, campaignId: string): Promise<SpendEntryRow[]> {
  const r = await query<SpendEntryRow>(
    `SELECT ${ENTRY_COLS}
       FROM campaign_spend_entries e
       LEFT JOIN "user" cu ON cu.id = e.created_by
       LEFT JOIN "user" uu ON uu.id = e.updated_by
      WHERE e.tenant_id = $1 AND e.client_id = $2 AND e.campaign_id = $3 AND e.deleted_at IS NULL
      ORDER BY e.week_start DESC, e.source`,
    [tenantId, clientId, campaignId],
  );
  return r.rows;
}

/** The change history of one campaign's spend, newest first. */
export async function listSpendEvents(tenantId: string, clientId: string, campaignId: string, limit = 100): Promise<SpendEventRow[]> {
  const r = await query<SpendEventRow>(
    `SELECT ev.id, ev.entry_id, ev.action, ev.actor, u.name AS actor_name, ev.before, ev.after, ev.created_at
       FROM campaign_spend_events ev
       LEFT JOIN "user" u ON u.id = ev.actor
      WHERE ev.tenant_id = $1 AND ev.client_id = $2 AND ev.campaign_id = $3
      ORDER BY ev.created_at DESC, ev.id DESC
      LIMIT $4`,
    [tenantId, clientId, campaignId, Math.min(Math.max(limit, 1), 500)],
  );
  return r.rows;
}

export type SpendWriteResult =
  | { ok: true; id: string }
  | { ok: false; reason: 'campaign_not_found' | 'not_found' | 'duplicate_week' };

interface Scope {
  tenantId: string;
  clientId: string;
  campaignId: string;
  actor: string;
}

async function campaignExists(c: PoolClient, s: Scope): Promise<boolean> {
  const r = await c.query(`SELECT 1 FROM campaigns WHERE id = $1 AND tenant_id = $2 AND client_id = $3`, [s.campaignId, s.tenantId, s.clientId]);
  return (r.rowCount ?? 0) > 0;
}

async function writeEvent(c: PoolClient, s: Scope, entryId: string, action: SpendEventRow['action'], before: SpendSnapshot | null, after: SpendSnapshot | null) {
  await c.query(
    `INSERT INTO campaign_spend_events (tenant_id, client_id, entry_id, campaign_id, action, actor, before, after)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
    [s.tenantId, s.clientId, entryId, s.campaignId, action, s.actor, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null],
  );
}

/** Normalize a numeric amount to the stored text form ("700000.00") so before/after compare cleanly. */
const amountText = (n: number) => n.toFixed(2);

export interface SpendInput {
  /** A Monday, "YYYY-MM-DD" (validated by the caller and by the column CHECK). */
  weekStart: string;
  /** COP, ≥ 0. */
  amount: number;
  note: string | null;
}

export async function createSpendEntry(s: Scope, input: SpendInput): Promise<SpendWriteResult> {
  try {
    return await withTransaction(async (c) => {
      if (!(await campaignExists(c, s))) return { ok: false, reason: 'campaign_not_found' } as const;
      const r = await c.query<{ id: string }>(
        `INSERT INTO campaign_spend_entries (tenant_id, client_id, campaign_id, week_start, amount, note, source, created_by, updated_by)
         VALUES ($1, $2, $3, $4::date, $5, $6, 'manual', $7, $7)
         RETURNING id`,
        [s.tenantId, s.clientId, s.campaignId, input.weekStart, amountText(input.amount), input.note, s.actor],
      );
      const id = r.rows[0]!.id;
      await writeEvent(c, s, id, 'created', null, { week_start: input.weekStart, amount: amountText(input.amount), note: input.note });
      return { ok: true, id } as const;
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { ok: false, reason: 'duplicate_week' };
    throw err;
  }
}

async function lockLive(c: PoolClient, s: Scope, id: string): Promise<SpendSnapshot | null> {
  const r = await c.query<SpendSnapshot & { source: SpendSource }>(
    `SELECT to_char(week_start, 'YYYY-MM-DD') AS week_start, amount::text AS amount, note, source
       FROM campaign_spend_entries
      WHERE id = $1 AND tenant_id = $2 AND client_id = $3 AND campaign_id = $4 AND deleted_at IS NULL
      FOR UPDATE`,
    [id, s.tenantId, s.clientId, s.campaignId],
  );
  const row = r.rows[0];
  // Only hand-entered rows are editable here; a future synced row is owned by the sync.
  if (!row || row.source !== 'manual') return null;
  return { week_start: row.week_start, amount: row.amount, note: row.note };
}

export async function updateSpendEntry(s: Scope, id: string, input: SpendInput): Promise<SpendWriteResult> {
  try {
    return await withTransaction(async (c) => {
      const before = await lockLive(c, s, id);
      if (!before) return { ok: false, reason: 'not_found' } as const;
      const after: SpendSnapshot = { week_start: input.weekStart, amount: amountText(input.amount), note: input.note };
      if (before.week_start === after.week_start && before.amount === after.amount && before.note === after.note) {
        return { ok: true, id } as const; // nothing changed — no event
      }
      await c.query(
        `UPDATE campaign_spend_entries
            SET week_start = $2::date, amount = $3, note = $4, updated_by = $5, updated_at = now()
          WHERE id = $1`,
        [id, after.week_start, after.amount, after.note, s.actor],
      );
      await writeEvent(c, s, id, 'updated', before, after);
      return { ok: true, id } as const;
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { ok: false, reason: 'duplicate_week' };
    throw err;
  }
}

export async function deleteSpendEntry(s: Scope, id: string): Promise<SpendWriteResult> {
  return withTransaction(async (c) => {
    const before = await lockLive(c, s, id);
    if (!before) return { ok: false, reason: 'not_found' } as const;
    await c.query(`UPDATE campaign_spend_entries SET deleted_at = now(), deleted_by = $2, updated_at = now() WHERE id = $1`, [id, s.actor]);
    await writeEvent(c, s, id, 'deleted', before, null);
    return { ok: true, id } as const;
  });
}
