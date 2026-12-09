import type { Pool, PoolClient } from 'pg';

/**
 * saas-2.5 — remove what MAI's 2.4 end-to-end text test (2026-12-07 14:57 Bogotá) left in Gallery's
 * data. That message went to MAI's TEST number, which Gallery's n8n workflow also serves, and n8n
 * registered it (and the bot's reply) in Gallery's thread space under the operator's own phone.
 *
 * The cleanup is exactly three things, and nothing else:
 *   1. delete the 2 messages (the operator's text and the bot's reply);
 *   2. put the conversation's last activity back to what the remaining messages say
 *      (last_message_at, last_user_message_at — the only fields a registered message moves);
 *   3. delete the 1 contact identity the message added (the BSUID of MAI's portfolio).
 *
 * It refuses — and changes nothing — unless it finds EXACTLY 2 / 1 / 1, nothing else arrived in
 * the conversation during the test window, and no other row points at those messages. It never
 * touches n8n's execution mirror, the contact itself, or any other conversation. Dry-run by default.
 */
export interface CleanupTarget {
  tenantId: string;
  conversationId: string;
  messageIds: readonly string[];
  identityId: string;
  /** The test happened inside this window; anything else in it means "not what we think": refuse. */
  windowFrom: string;
  windowTo: string;
}

export const DEC7_TEST_MESSAGE: CleanupTarget = {
  tenantId: 'af134ce1-67bb-484f-93ce-a1a017586bad',
  conversationId: '37994357-adb7-4154-80d4-013c42adaef7',
  messageIds: ['ac347688-da27-4ef7-91e6-11fef777201a', '739f2a7d-0259-462a-bd79-0f70fdd2f9f3'],
  identityId: 'f6e1ac61-21cf-4c37-ac7b-c3e6dd990cc5',
  windowFrom: '2026-12-07T19:50:00Z',
  windowTo: '2026-12-07T20:05:00Z',
};

export const EXPECTED = { messages: 2, identities: 1, conversations: 1 } as const;

export interface CleanupState {
  /** Target messages found (id + conversation + window). Expected 2. */
  messages: number;
  /** Target identity found (id + the conversation's contact + external BSUID + window). Expected 1. */
  identities: number;
  /** The conversation (in this tenant). Expected 1. Its last activity is recomputed from what remains. */
  conversations: number;
  /** Other messages of the conversation inside the window. Must be 0. */
  strayInWindow: number;
  /** Rows elsewhere that point at the target messages. Must be 0. */
  references: number;
  /** Messages of the conversation that are NOT targets (untouched; same before and after). */
  otherMessages: number;
  current: { lastMessageAt: string | null; lastUserMessageAt: string | null };
  restoreTo: { lastMessageAt: string | null; lastUserMessageAt: string | null };
}

type Db = Pick<PoolClient, 'query'>;
const iso = (v: Date | null): string | null => (v ? v.toISOString() : null);

export async function inspectCleanup(db: Db, t: CleanupTarget): Promise<CleanupState> {
  const r = await db.query<{
    messages: number; identities: number; conversations: number; stray: number; refs: number; others: number;
    last_message_at: Date | null; last_user_message_at: Date | null; restore_last: Date | null; restore_user: Date | null;
  }>(
    `WITH conv AS (SELECT * FROM conversations WHERE id = $2 AND tenant_id = $1)
     SELECT
       (SELECT count(*)::int FROM handoff_messages m JOIN conv ON conv.id = m.conversation_id
         WHERE m.id = ANY($3::uuid[]) AND m.tenant_id = $1 AND m.occurred_at >= $5 AND m.occurred_at < $6) AS messages,
       (SELECT count(*)::int FROM contact_identities ci JOIN conv ON conv.contact_id = ci.contact_id
         WHERE ci.id = $4 AND ci.kind = 'external' AND ci.label = 'whatsapp_bsuid' AND ci.created_at >= $5 AND ci.created_at < $6) AS identities,
       (SELECT count(*)::int FROM conv) AS conversations,
       (SELECT count(*)::int FROM handoff_messages m JOIN conv ON conv.id = m.conversation_id
         WHERE m.id <> ALL($3::uuid[]) AND m.occurred_at >= $5 AND m.occurred_at < $6) AS stray,
       ((SELECT count(*) FROM attribution_touches WHERE message_id = ANY($3::uuid[]))
        + (SELECT count(*) FROM inbox_template_attempts WHERE message_id = ANY($3::uuid[]))
        + (SELECT count(*) FROM native_assistant_jobs WHERE inbound_message_id = ANY($3::uuid[]) OR outbound_message_id = ANY($3::uuid[]))
        + (SELECT count(*) FROM opportunities WHERE qualification_message_id = ANY($3::uuid[])))::int AS refs,
       (SELECT count(*)::int FROM handoff_messages m JOIN conv ON conv.id = m.conversation_id WHERE m.id <> ALL($3::uuid[])) AS others,
       (SELECT last_message_at FROM conv) AS last_message_at,
       (SELECT last_user_message_at FROM conv) AS last_user_message_at,
       (SELECT max(m.occurred_at) FROM handoff_messages m JOIN conv ON conv.id = m.conversation_id WHERE m.id <> ALL($3::uuid[])) AS restore_last,
       (SELECT max(m.occurred_at) FROM handoff_messages m JOIN conv ON conv.id = m.conversation_id WHERE m.id <> ALL($3::uuid[]) AND m.sender = 'user') AS restore_user`,
    [t.tenantId, t.conversationId, t.messageIds, t.identityId, t.windowFrom, t.windowTo],
  );
  const x = r.rows[0];
  return {
    messages: x.messages, identities: x.identities, conversations: x.conversations, strayInWindow: x.stray, references: x.refs, otherMessages: x.others,
    current: { lastMessageAt: iso(x.last_message_at), lastUserMessageAt: iso(x.last_user_message_at) },
    restoreTo: { lastMessageAt: iso(x.restore_last), lastUserMessageAt: iso(x.restore_user) },
  };
}

/** Why the cleanup will not run, or null when it matches exactly. */
export function refusal(s: CleanupState): string | null {
  if (s.messages !== EXPECTED.messages) return `expected ${EXPECTED.messages} messages, found ${s.messages}`;
  if (s.identities !== EXPECTED.identities) return `expected ${EXPECTED.identities} identity, found ${s.identities}`;
  if (s.conversations !== EXPECTED.conversations) return `expected ${EXPECTED.conversations} conversation, found ${s.conversations}`;
  if (s.strayInWindow !== 0) return `${s.strayInWindow} other message(s) arrived during the test window`;
  if (s.references !== 0) return `${s.references} row(s) point at the test messages`;
  if (!s.restoreTo.lastMessageAt) return 'the conversation would have no message left';
  return null;
}

export class CleanupRefused extends Error {}

export interface CleanupReport {
  mode: 'dry-run' | 'apply';
  before: CleanupState;
  refusal: string | null;
  after?: CleanupState;
  deleted?: { messages: number; identities: number; conversationsRestored: number };
}

export async function runTestMessageCleanup(pool: Pick<Pool, 'connect'>, t: CleanupTarget, opts: { apply: boolean }): Promise<CleanupReport> {
  const db = await pool.connect();
  try {
    if (!opts.apply) {
      await db.query('BEGIN READ ONLY');
      try {
        const before = await inspectCleanup(db, t);
        return { mode: 'dry-run', before, refusal: refusal(before) };
      } finally { await db.query('ROLLBACK'); }
    }
    await db.query('BEGIN');
    try {
      // Lock the conversation so no message can land in it between the check and the writes.
      await db.query('SELECT 1 FROM conversations WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [t.conversationId, t.tenantId]);
      const before = await inspectCleanup(db, t);
      const why = refusal(before);
      if (why) throw new CleanupRefused(why);
      const m = await db.query('DELETE FROM handoff_messages WHERE id = ANY($1::uuid[]) AND conversation_id = $2 AND tenant_id = $3', [t.messageIds, t.conversationId, t.tenantId]);
      const c = await db.query(
        `UPDATE conversations SET last_message_at = $3, last_user_message_at = $4 WHERE id = $1 AND tenant_id = $2`,
        [t.conversationId, t.tenantId, before.restoreTo.lastMessageAt, before.restoreTo.lastUserMessageAt],
      );
      const i = await db.query(`DELETE FROM contact_identities WHERE id = $1 AND kind = 'external' AND label = 'whatsapp_bsuid'`, [t.identityId]);
      const deleted = { messages: m.rowCount ?? 0, identities: i.rowCount ?? 0, conversationsRestored: c.rowCount ?? 0 };
      if (deleted.messages !== EXPECTED.messages || deleted.identities !== EXPECTED.identities || deleted.conversationsRestored !== EXPECTED.conversations) {
        throw new CleanupRefused(`wrote ${JSON.stringify(deleted)}, expected exactly 2 / 1 / 1 — rolled back`);
      }
      await db.query('COMMIT');
      return { mode: 'apply', before, refusal: null, after: await inspectCleanup(db, t), deleted };
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    }
  } finally {
    db.release();
  }
}
