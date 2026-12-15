import type { PoolClient, QueryResultRow } from 'pg';
import { query, firstRowOrThrow, withTransaction } from '../client.js';
import { isBsuid, normalizeE164 } from '../../scheduling/phone.js';
import { isSentinelIdentifier } from '../../identity/sentinel.js';
import { recordCrmActivity } from './crmActivityEvents.js';
import { logger } from '../../logger.js';
import { ownerClientIdOf } from '../../conversations/owner.js';
import type { ContactRow, MessagingConsent } from './contacts.js';
import { CUSTOMER_TYPE_CASE, preferredChannelSelect } from './contacts.js';
import type { AdSourceType, OriginKind } from './attribution.js';

/**
 * THE contact-identity spine (C-2). One chokepoint — resolveContactByIdentity —
 * owns how any inbound identity (a WhatsApp wa_id, a typed booking phone, an email)
 * resolves to a contact, the way resolveWorkflowScope owns workflow scope. Nothing
 * here branches on the channel/label: classification looks at the VALUE only.
 */

export type IdentityKind = 'phone' | 'email' | 'external';
export interface NormalizedIdentity {
  kind: IdentityKind;
  value: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * CHANNEL-AGNOSTIC classification (the design principle): inspect the VALUE, never the
 * channel label. A value that normalizes as a phone IS a phone — this is what collapses
 * a WhatsApp wa_id and a typed booking phone into ONE identity. An @-address is an
 * email (lowercased/trimmed). Anything else is an opaque `external` id, stored as-is.
 * Returns null for an empty/unusable value.
 */
export function classifyIdentity(raw: string | null | undefined): NormalizedIdentity | null {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  // ID-H §1 defense in depth: a sentinel value ("undefined", an unrendered expression, …) is
  // NEVER a real identity — never let it key a contact (routes also refuse it with a 422).
  if (isSentinelIdentifier(trimmed)) return null;
  const phone = normalizeE164(trimmed);
  if (phone) return { kind: 'phone', value: phone };
  const lower = trimmed.toLowerCase();
  if (EMAIL_RE.test(lower)) return { kind: 'email', value: lower };
  return { kind: 'external', value: trimmed };
}

/**
 * I-1: classify a workflow-DECLARED identity, HONORING its kind (unlike classifyIdentity,
 * which infers from the value). `external` is stored VERBATIM as opaque — so an opaque id
 * that happens to be all digits is never misfiled as a phone, which is the whole point of
 * letting a workflow declare a phone AND an opaque user id for the same person. phone/email
 * are still normalized (E.164 / lowercased); a value that isn't valid for its declared kind
 * returns null (the caller skips it — one bad identity never fails the write).
 */
export function classifyDeclaredIdentity(kind: IdentityKind, raw: string | null | undefined): NormalizedIdentity | null {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  // ID-H §1 defense in depth: a sentinel value is never a real identity, whatever its declared kind.
  if (isSentinelIdentifier(trimmed)) return null;
  if (kind === 'phone') {
    const p = normalizeE164(trimmed);
    return p ? { kind: 'phone', value: p } : null;
  }
  if (kind === 'email') {
    const l = trimmed.toLowerCase();
    return EMAIL_RE.test(l) ? { kind: 'email', value: l } : null;
  }
  return { kind: 'external', value: trimmed };
}

/**
 * BSUID COMPATIBILITY (no batch repair, no merge — but see the write note below).
 *
 * Before the BSUID fix, normalizeE164 stripped letters, so a WhatsApp business-scoped user
 * id "CO.1234567890" was stored as the PHONE identity "+1234567890". Now a BSUID (isBsuid) is an
 * `external` identity, so a contact created the old way would no longer be found by its
 * own BSUID and a second contact would be created. This returns the phone the OLD code
 * derived, so the resolve/lookup paths can still find that contact — but ONLY the contact
 * whose channel_user_id IS that BSUID (it was created by it). A real phone that happens to
 * equal the digits, on any other contact, never matches. The legacy identity is left as-is
 * (measured by docs/ops/gallery-identity-diagnostic.sql; any repair is a separate,
 * authorised migration). This only READS old rows to find the contact; the caller then
 * writes like any inbound message does (the BSUID is learned as an `external` identity).
 */
export function legacyBsuidPhone(value: string | null | undefined): string | null {
  if (!isBsuid(value)) return null;
  // Exactly the old default path: every digit, 7–15 of them, no leading zero.
  const digits = (value ?? '').replace(/[^0-9]/g, '');
  if (digits.length < 7 || digits.length > 15 || digits[0] === '0') return null;
  return `+${digits}`;
}

/**
 * isBsuid in SQL (POSIX ERE), for a raw column value — surrounding whitespace allowed,
 * as classifyIdentity trims. A constant: never interpolate input into it.
 */
const BSUID_SQL_RE = `'^[[:space:]]*[A-Za-z]{2}([.][A-Za-z0-9]+)+[[:space:]]*$'`;

/** Contacts created by `bsuid` under the old classification (legacy phone identity). */
async function legacyBsuidContactIds(run: Run, tenantId: string, clientId: string, bsuid: string): Promise<string[]> {
  const legacy = legacyBsuidPhone(bsuid);
  if (!legacy) return [];
  const r = await run<{ contact_id: string }>(
    `SELECT DISTINCT ci.contact_id
       FROM contact_identities ci
       JOIN contacts c ON c.id = ci.contact_id AND c.tenant_id = ci.tenant_id AND c.client_id = ci.client_id
      WHERE ci.tenant_id = $1 AND ci.client_id = $2 AND ci.kind = 'phone' AND ci.value = $3
        AND btrim(c.channel_user_id) = $4`,
    [tenantId, clientId, legacy, bsuid.trim()],
  );
  return r.rows.map((row) => row.contact_id);
}

export interface ResolveIdentityInput {
  tenantId: string;
  clientId: string;
  /** How the contact arrived — descriptive SOURCE + the identity label. Never branched. */
  channel: string;
  /** The primary channel id (wa_id / typed phone / external id). */
  channelUserId: string;
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  /**
   * ADDITIONAL phones/emails beyond the primary pair — an operator who typed a person's
   * two numbers, or a contact that already carries two emails. Purely ADDITIVE to the
   * identity set: the scalar contacts.phone_e164 / contacts.email columns still come from
   * `phone` / `email` alone, so every existing caller (booking, handoff, /contacts/upsert)
   * behaves byte-for-byte as before.
   *
   * They go through buildIdentities rather than a separate INSERT after the resolve, and
   * that is the whole point: the lookup below queries the FULL identity set, so a second
   * email already claimed by another contact is found here — oldest still wins and a
   * duplicate candidate is still recorded. Attaching extras afterwards would slip them
   * past exactly the collision rules this chokepoint exists to enforce.
   */
  phones?: string[];
  emails?: string[];
  /**
   * I-1 MULTI-IDENTITY PUSH: every identity a workflow declares for one person in a single
   * call — [{kind, value, label}] using the C-2 vocabulary (phone|email|external), each with
   * its own free-text origin `label`. ADDITIVE to the identity set (like `phones`/`emails`):
   * ALL attach to the resolved contact, and — crucially — they go through the SAME lookup
   * below, so a declared identity already owned by ANOTHER contact triggers the collision
   * rules (oldest wins, duplicate candidate recorded, never auto-merged) instead of forking or
   * stealing. Unlike the value-inferred paths above, the DECLARED kind is honored: an
   * `external` value is stored VERBATIM as opaque (never re-read as a phone), which is exactly
   * what lets a WhatsApp phone (wa_id) and an opaque user id land on one contact. The scalar
   * contacts.phone_e164 / contacts.email columns STILL come from `phone`/`email` alone, so a
   * caller that omits `identities` behaves byte-for-byte as before.
   */
  identities?: Array<{ kind: IdentityKind; value: string; label?: string | null }>;
}

type Run = <T extends QueryResultRow>(text: string, params: unknown[]) => Promise<{ rows: T[]; rowCount: number | null }>;
const runner = (client?: PoolClient): Run =>
  client ? (t, p) => client.query(t, p) : (t, p) => query(t, p);

interface LabeledIdentity extends NormalizedIdentity {
  label: string | null;
}

/** Build the deduped identity set for a write (primary = channelUserId, first). */
function buildIdentities(input: ResolveIdentityInput): LabeledIdentity[] {
  const label = input.channel || null;
  const out: LabeledIdentity[] = [];
  const seen = new Set<string>();
  const add = (raw: string | null | undefined) => {
    const n = classifyIdentity(raw);
    if (!n) return;
    const k = `${n.kind}:${n.value}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ ...n, label });
  };
  add(input.channelUserId); // primary
  add(input.phone);
  add(input.email);
  // Secondary identities last, so `idents[0]` stays the primary the create path claims.
  for (const p of input.phones ?? []) add(p);
  for (const e of input.emails ?? []) add(e);
  // I-1: workflow-DECLARED identities — kind honored (external kept opaque), per-identity label.
  for (const it of input.identities ?? []) {
    const n = classifyDeclaredIdentity(it.kind, it.value);
    if (!n) continue;
    const k = `${n.kind}:${n.value}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ...n, label: it.label ?? label });
  }
  return out;
}

async function insertContact(run: Run, input: ResolveIdentityInput): Promise<ContactRow> {
  const r = await run<ContactRow>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name, phone_e164, email, last_contact_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now()) RETURNING *`,
    [input.tenantId, input.clientId, input.channel, input.channelUserId, input.name ?? null, normalizeE164(input.phone), input.email ?? null],
  );
  return firstRowOrThrow(r as never, 'insertContact');
}

/** Attach identities to a contact, skipping any value already claimed (by this or any
 * contact) — a claimed-by-another value is a collision handled by the caller. */
async function attachIdentities(run: Run, input: ResolveIdentityInput, contactId: string, idents: LabeledIdentity[]): Promise<void> {
  for (const i of idents) {
    await run(
      `INSERT INTO contact_identities (tenant_id, client_id, contact_id, kind, value, label)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id, client_id, kind, value) DO NOTHING`,
      [input.tenantId, input.clientId, contactId, i.kind, i.value, i.label],
    );
  }
}

async function getContact(run: Run, tenantId: string, clientId: string, id: string): Promise<ContactRow> {
  const r = await run<ContactRow>(`SELECT * FROM contacts WHERE id=$1 AND tenant_id=$2 AND client_id=$3`, [id, tenantId, clientId]);
  return firstRowOrThrow(r as never, 'getContact');
}

/** Fill only the empty survivor fields from this write; advance last_contact_at. */
async function fillEmptyAndTouch(run: Run, input: ResolveIdentityInput, id: string): Promise<ContactRow> {
  const r = await run<ContactRow>(
    `UPDATE contacts
        SET name = COALESCE(name, $4),
            phone_e164 = COALESCE(phone_e164, $5),
            email = COALESCE(email, $6),
            last_contact_at = now(), updated_at = now()
      WHERE id=$1 AND tenant_id=$2 AND client_id=$3 RETURNING *`,
    [id, input.tenantId, input.clientId, input.name ?? null, normalizeE164(input.phone), input.email ?? null],
  );
  return firstRowOrThrow(r as never, 'fillEmptyAndTouch');
}

async function recordCandidate(run: Run, tenantId: string, clientId: string, keep: string, dup: string, reason: string): Promise<number> {
  if (keep === dup) return 0;
  const r = await run(
    `INSERT INTO duplicate_contact_candidates (tenant_id, client_id, contact_id_keep, contact_id_duplicate, reason)
       VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id, client_id, contact_id_keep, contact_id_duplicate) DO NOTHING`,
    [tenantId, clientId, keep, dup, reason],
  );
  return r.rowCount ?? 0;
}

/**
 * E-5: link this client's UNLINKED conversations to `contactId` when their conversation_ref
 * (raw channel id, e.g. "573058830676") normalizes to one of the contact's PHONE identities
 * (stored E.164, "+573058830676"). ONE indexed UPDATE that:
 *  - fills only NULL contact_id — NEVER overwrites an existing link;
 *  - is strictly tenant+client scoped (the conversation's CANONICAL workflow must belong to
 *    the client — the same rule the inbox + contact record use), so a phone in another
 *    client can never link across;
 *  - links ALL matches (a contact may have conversations across several client workflows).
 * The ref is normalized in SQL exactly as normalizeE164 treats a digit string — strip
 * non-digits, prepend '+' — and compared to the C-2-normalized phone identities (never raw
 * string equality). Because a phone identity is UNIQUE per (tenant,client), a NULL match
 * can only be this contact's; a conversation already linked to a different contact is left
 * untouched (the identity spine already records duplicate candidates for real collisions).
 * A BSUID ref ("CO.…", isBsuid) is never digit-normalized; it links only by EXACT equality
 * with one of the contact's `external` identities.
 * Returns the number of conversations newly linked.
 */
export async function linkNullConversationsByPhone(
  tenantId: string,
  clientId: string,
  contactId: string,
  client?: PoolClient,
): Promise<number> {
  const run = runner(client);
  const r = await run(
    `UPDATE conversations c
        SET contact_id = $3, updated_at = now()
      WHERE c.tenant_id = $1
        AND c.contact_id IS NULL
        AND (
          -- Any other ref matches the contact's phone by its digits (the original rule).
          -- A BSUID ("CO.…") is NOT a phone: stripping its letters would link the
          -- conversation to whoever has those digits as a real phone.
          (c.conversation_ref !~ ${BSUID_SQL_RE}
            AND ('+' || regexp_replace(c.conversation_ref, '[^0-9]', '', 'g')) IN (
              SELECT ci.value FROM contact_identities ci
               WHERE ci.tenant_id = $1 AND ci.client_id = $2 AND ci.contact_id = $3 AND ci.kind = 'phone'
            ))
          -- A BSUID matches only that exact opaque id, held as the contact's external identity.
          OR (c.conversation_ref ~ ${BSUID_SQL_RE}
            AND btrim(c.conversation_ref) IN (
              SELECT ci.value FROM contact_identities ci
               WHERE ci.tenant_id = $1 AND ci.client_id = $2 AND ci.contact_id = $3 AND ci.kind = 'external'
            ))
        )
        AND ${ownerClientIdOf('c')} = $2`,
    [tenantId, clientId, contactId],
  );
  return r.rowCount ?? 0;
}

/**
 * Best-effort auto-link at the chokepoint. When inside a caller transaction (booking), the
 * UPDATE runs in a SAVEPOINT so a failure ROLLS BACK ONLY the link and NEVER aborts the
 * caller — the appointment matters more than the association (log + continue).
 */
async function tryLinkConversationsByPhone(
  client: PoolClient | undefined,
  tenantId: string,
  clientId: string,
  contactId: string,
): Promise<void> {
  const run = runner(client);
  const inTxn = !!client;
  try {
    if (inTxn) await run('SAVEPOINT e5_link_conv', []);
    await linkNullConversationsByPhone(tenantId, clientId, contactId, client);
    if (inTxn) await run('RELEASE SAVEPOINT e5_link_conv', []);
  } catch (err) {
    if (inTxn) {
      try {
        await run('ROLLBACK TO SAVEPOINT e5_link_conv', []);
      } catch {
        /* the txn is already aborted; nothing more we can do here */
      }
    }
    logger.warn({ err: String(err), tenantId, clientId, contactId }, 'E-5: conversation auto-link failed; continuing');
  }
}

/**
 * D-2: on a first inbound user message, make sure the person exists in the CRM. Reuses the
 * C-2 spine — CHANNEL-BLIND: `conversationRef` is classified by VALUE (phone/email/external),
 * never assumed to be a phone. resolveContactByIdentity resolves-or-creates the contact
 * (name NULL, stage 'new', channel/source = `label`) and is concurrency-safe (the UNIQUE
 * identity index makes two simultaneous first messages converge on one contact). Then THIS
 * conversation is linked with a NULL-guarded UPDATE, so an existing link is NEVER overwritten
 * even under a race. The caller (the hot message endpoint) gates on sender='user' + a NULL
 * conversation contact + CRM enabled, and wraps this best-effort so a failure never fails the
 * push. One indexed identity lookup + an occasional insert; runs only on the FIRST inbound
 * message of a conversation (afterwards contact_id is set and the caller skips it).
 */
export async function ensureContactForInboundMessage(
  tenantId: string,
  clientId: string,
  conversationId: string,
  conversationRef: string,
  label: string,
  identities?: ResolveIdentityInput['identities'],
  /** saas-2.5: the WhatsApp profile name the native entry sees (used only when the contact is NEW). */
  name?: string | null,
): Promise<{ contactId: string; created: boolean }> {
  // I-1: pass the DECLARED identities through the same chokepoint. On the first message they
  // seed a new contact carrying every id; on a later message (conversation already linked) the
  // resolve still ATTACHES any newly-learned identity to the existing contact — the NULL-guarded
  // UPDATE below simply no-ops, so an existing link is never re-pointed.
  const { contact, created } = await resolveContactByIdentity({ tenantId, clientId, channel: label, channelUserId: conversationRef, identities, ...(name ? { name } : {}) });
  await query(
    `UPDATE conversations SET contact_id = $3, updated_at = now()
      WHERE id = $2 AND tenant_id = $1 AND contact_id IS NULL`,
    [tenantId, conversationId, contact.id],
  );
  // AT-1 §3: the caller needs the contact id + whether it was NEW (origin is set only for a
  // genuinely new contact; an existing one just gets a touch).
  return { contactId: contact.id, created };
}

// The NULL-contact conversations + their canonical client + phone-normalized ref, and the
// contacts each matches — shared by the E-5 backfill's count + link passes.
// A BSUID ref is never read as a phone (its digits could be a real person's number). It
// matches the contact holding that exact `external` identity, or — compatibility, read
// only — the contact the OLD code created from it (legacy phone identity AND
// channel_user_id = that BSUID; see legacyBsuidPhone). If both exist (the split the old
// code could leave), the conversation is ambiguous and is left unlinked.
const BACKFILL_CTE = `
  nullconv AS (
    SELECT c.id AS conv_id, c.tenant_id,
           (c.conversation_ref ~ ${BSUID_SQL_RE}) AS is_bsuid,
           btrim(c.conversation_ref) AS ref,
           ('+' || regexp_replace(c.conversation_ref, '[^0-9]', '', 'g')) AS e164,
           ${ownerClientIdOf('c')} AS client_id
      FROM conversations c
     WHERE c.contact_id IS NULL
  ),
  matched AS (
    SELECT nc.conv_id, nc.tenant_id, array_agg(DISTINCT ci.contact_id) AS contact_ids
      FROM nullconv nc
      JOIN contact_identities ci
        ON ci.tenant_id = nc.tenant_id AND ci.client_id = nc.client_id
      JOIN contacts ct
        ON ct.id = ci.contact_id AND ct.tenant_id = ci.tenant_id AND ct.client_id = ci.client_id
     WHERE nc.client_id IS NOT NULL
       AND (
         (NOT nc.is_bsuid AND ci.kind = 'phone' AND ci.value = nc.e164)
         OR (nc.is_bsuid AND ci.kind = 'external' AND ci.value = nc.ref)
         OR (nc.is_bsuid AND ci.kind = 'phone' AND ci.value = nc.e164 AND btrim(ct.channel_user_id) = nc.ref)
       )
     GROUP BY nc.conv_id, nc.tenant_id
  )`;

/**
 * saas-B — Meta said a customer's business-scoped id changed (src/inboxChannels/webhook.ts,
 * MetaIdentityChange). The contact holding the PREVIOUS BSUID (exactly one, in this client) also gets
 * the new BSUID — and the new phone when Meta shared it — so the customer's next message resolves to
 * the SAME contact instead of creating a second one. Nothing is re-pointed: an identity another
 * contact already holds stays where it is (ON CONFLICT DO NOTHING; the dedup queue handles real
 * duplicates). Unknown previous id → nothing to do. Idempotent.
 */
export async function attachChangedWhatsappIdentity(input: {
  tenantId: string; clientId: string; previousUserId: string; userId: string; phone: string | null;
}): Promise<{ contactId: string | null; attached: number }> {
  if (!isBsuid(input.previousUserId) || !isBsuid(input.userId)) return { contactId: null, attached: 0 };
  const holders = await query<{ contact_id: string }>(
    `SELECT DISTINCT ci.contact_id FROM contact_identities ci
       JOIN contacts ct ON ct.id = ci.contact_id AND ct.tenant_id = ci.tenant_id AND ct.client_id = ci.client_id
      WHERE ci.tenant_id = $1 AND ci.client_id = $2 AND ci.kind = 'external' AND ci.value = $3`,
    [input.tenantId, input.clientId, input.previousUserId.trim()]);
  if (holders.rows.length !== 1) return { contactId: null, attached: 0 };
  const contactId = holders.rows[0].contact_id;
  const phone = input.phone ? normalizeE164(`+${input.phone.replace(/^\+/, '')}`) : null;
  const rows: Array<[string, string, string]> = [['external', input.userId.trim(), 'whatsapp_bsuid'], ...(phone ? [['phone', phone, 'whatsapp'] as [string, string, string]] : [])];
  let attached = 0;
  for (const [kind, value, label] of rows) {
    const r = await query(
      `INSERT INTO contact_identities (tenant_id, client_id, contact_id, kind, value, label)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id, client_id, kind, value) DO NOTHING`,
      [input.tenantId, input.clientId, contactId, kind, value, label]);
    attached += r.rowCount ?? 0;
  }
  return { contactId, attached };
}

/**
 * E-5 backfill (idempotent, no migration). Links every NULL-contact conversation whose
 * conversation_ref normalizes (phone) — or, for a BSUID, equals an external identity
 * (see BACKFILL_CTE) — to EXACTLY ONE contact in the same tenant+client;
 * leaves ambiguous (>1) and no-match untouched. Running twice is a no-op (linked rows leave
 * the NULL set). Never overwrites an existing link.
 */
export async function backfillConversationContacts(): Promise<{ scanned: number; linked: number; ambiguous: number; noMatch: number }> {
  const scanned = (await query<{ n: number }>(`SELECT count(*)::int n FROM conversations WHERE contact_id IS NULL`)).rows[0].n;
  const ambiguous = (await query<{ n: number }>(`WITH ${BACKFILL_CTE} SELECT count(*)::int n FROM matched WHERE array_length(contact_ids, 1) > 1`)).rows[0].n;
  const linkRes = await query(
    `WITH ${BACKFILL_CTE}
     UPDATE conversations c
        SET contact_id = m.contact_ids[1], updated_at = now()
       FROM matched m
      WHERE c.id = m.conv_id AND c.tenant_id = m.tenant_id
        AND c.contact_id IS NULL
        AND array_length(m.contact_ids, 1) = 1`,
  );
  const linked = linkRes.rowCount ?? 0;
  return { scanned, linked, ambiguous, noMatch: scanned - linked - ambiguous };
}

/**
 * THE resolution chokepoint. Normalizes the inbound identities, resolves them through
 * contact_identities (creating the contact + identities on first sight), and returns
 * the contact. A value already claimed by an EXISTING contact resolves to that contact
 * — so a wa_id and a later typed phone for the same number can never become two
 * contacts. If the write's identities split across MULTIPLE existing contacts, the
 * OLDEST wins and a duplicate candidate is recorded for each other (never auto-merged).
 *
 * E-5: after resolving, it AUTO-LINKS the client's unlinked conversations of the same phone
 * (best-effort — never fails the caller). This is why a contact created by the booking/CRM
 * API now shows its WhatsApp chat, not just its appointments.
 */
export async function resolveContactByIdentity(
  input: ResolveIdentityInput,
  client?: PoolClient,
): Promise<{ contact: ContactRow; candidatesRecorded: number; created: boolean }> {
  const run = runner(client);
  const idents = buildIdentities(input);
  if (idents.length === 0) {
    // Defensive: no usable identity → a bare contact with no identity row.
    return { contact: await insertContact(run, input), candidatesRecorded: 0, created: true };
  }

  const pred = idents.map((_, k) => `($${3 + 2 * k}, $${4 + 2 * k})`).join(', ');
  const found = await run<{ contact_id: string }>(
    `SELECT DISTINCT contact_id FROM contact_identities
       WHERE tenant_id=$1 AND client_id=$2 AND (kind, value) IN (${pred})`,
    [input.tenantId, input.clientId, ...idents.flatMap((i) => [i.kind, i.value])],
  );
  const matchedIds = found.rows.map((r) => r.contact_id);

  // BSUID compatibility: a contact created before the fix carries the legacy phone, not the
  // BSUID. Exactly one such contact (created BY this BSUID) is the same person; more than
  // one is ambiguous and is not guessed.
  if (matchedIds.length === 0) {
    const bsuid = idents.find((i) => i.kind === 'external' && legacyBsuidPhone(i.value));
    if (bsuid) {
      const legacy = await legacyBsuidContactIds(run, input.tenantId, input.clientId, bsuid.value);
      if (legacy.length === 1) matchedIds.push(legacy[0]);
    }
  }

  if (matchedIds.length === 0) {
    // CREATE — race-safe: create, then claim the primary identity; if lost, adopt the winner.
    const fresh = await insertContact(run, input);
    const primary = idents[0];
    const claim = await run<{ contact_id: string }>(
      `INSERT INTO contact_identities (tenant_id, client_id, contact_id, kind, value, label)
         VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (tenant_id, client_id, kind, value) DO NOTHING RETURNING contact_id`,
      [input.tenantId, input.clientId, fresh.id, primary.kind, primary.value, primary.label],
    );
    if ((claim.rowCount ?? 0) === 0) {
      const owner = await run<{ contact_id: string }>(
        `SELECT contact_id FROM contact_identities WHERE tenant_id=$1 AND client_id=$2 AND kind=$3 AND value=$4`,
        [input.tenantId, input.clientId, primary.kind, primary.value],
      );
      // Drop our just-created orphan (no children yet) and adopt the existing contact.
      await run(`DELETE FROM contacts WHERE id=$1 AND tenant_id=$2 AND client_id=$3`, [fresh.id, input.tenantId, input.clientId]);
      const existingId = owner.rows[0].contact_id;
      await attachIdentities(run, input, existingId, idents);
      const adopted = await fillEmptyAndTouch(run, input, existingId);
      await tryLinkConversationsByPhone(client, input.tenantId, input.clientId, adopted.id);
      return { contact: adopted, candidatesRecorded: 0, created: false };
    }
    await attachIdentities(run, input, fresh.id, idents.slice(1));
    await tryLinkConversationsByPhone(client, input.tenantId, input.clientId, fresh.id);
    return { contact: fresh, candidatesRecorded: 0, created: true };
  }

  // One or more existing contacts matched. Oldest wins (deterministic).
  const winnerRow = await run<ContactRow>(
    `SELECT * FROM contacts WHERE tenant_id=$1 AND client_id=$2 AND id = ANY($3::uuid[]) ORDER BY created_at ASC, id ASC LIMIT 1`,
    [input.tenantId, input.clientId, matchedIds],
  );
  const winner = firstRowOrThrow(winnerRow as never, 'resolveContactByIdentity.winner') as ContactRow;

  if (matchedIds.length === 1) {
    // SAME person: every declared identity resolved to this one contact. Attach the ones it
    // doesn't have yet (a claimed value skips), fill only empty survivor fields, touch.
    await attachIdentities(run, input, winner.id, idents);
    const finalWinner = await fillEmptyAndTouch(run, input, winner.id);
    await tryLinkConversationsByPhone(client, input.tenantId, input.clientId, finalWinner.id);
    return { contact: finalWinner, candidatesRecorded: 0, created: false };
  }

  // I-1: the declared identities span DIFFERENT existing contacts. NEVER auto-merge on a
  // workflow's assertion — that would silently fuse two real customers. Record the collision
  // for a human (one directed row per other contact — the candidate query is symmetric, so it
  // surfaces on BOTH contacts; a reverse row would falsely suggest keeping the newer), resolve
  // DETERMINISTICALLY to the oldest, and MUTATE NOTHING: attach no identity, steal none, fill
  // nothing — so both originals keep their data exactly as it was.
  let candidatesRecorded = 0;
  for (const other of matchedIds.filter((id) => id !== winner.id)) {
    candidatesRecorded += await recordCandidate(run, input.tenantId, input.clientId, winner.id, other, 'identity_collision');
  }
  return { contact: winner, candidatesRecorded, created: false };
}

// ── READ-ONLY lookups for the book-by-contact path (C-4.1) ──────────────────────────
// These never create or mutate a contact. The booking domain uses them when an explicit
// contact_id is supplied: validate it belongs to the client, and refuse if typed identity
// strings point at a DIFFERENT existing contact.

/** Does this contact belong to (tenant, client)? Pure existence check, no mutation. */
export async function contactBelongsToClient(
  tenantId: string,
  clientId: string,
  contactId: string,
  client?: PoolClient,
): Promise<boolean> {
  const run = runner(client);
  const r = await run(
    `SELECT 1 FROM contacts WHERE id=$1 AND tenant_id=$2 AND client_id=$3`,
    [contactId, tenantId, clientId],
  );
  return (r.rowCount ?? 0) > 0;
}

export interface ContactCard {
  id: string;
  name: string | null;
  primary_identity: string | null;
}

/** A contact's display card — id, name, and main phone-or-email — for a machine response
 *  (C-7). ONE query, client-scoped (null for a missing/cross-client id). */
export async function getContactCardById(
  tenantId: string,
  clientId: string,
  contactId: string,
  client?: PoolClient,
): Promise<ContactCard | null> {
  const run = runner(client);
  const r = await run<ContactCard>(
    `SELECT c.id, c.name,
            (SELECT ci.value FROM contact_identities ci
              WHERE ci.tenant_id = c.tenant_id AND ci.client_id = c.client_id AND ci.contact_id = c.id
                AND ci.kind IN ('phone','email')
              ORDER BY (ci.kind = 'phone') DESC, ci.created_at ASC, ci.id ASC LIMIT 1) AS primary_identity
       FROM contacts c
      WHERE c.id = $1 AND c.tenant_id = $2 AND c.client_id = $3`,
    [contactId, tenantId, clientId],
  );
  return r.rows[0] ?? null;
}

/** The DISTINCT contact ids the given identity strings currently map to within this
 *  client (via contact_identities). Empty when none are claimed yet. Read-only — used to
 *  detect a contact_id-vs-typed-identity conflict WITHOUT resolving (which would create). */
export async function findContactIdsByIdentity(
  input: { tenantId: string; clientId: string; channelUserId?: string | null; phone?: string | null; email?: string | null },
  client?: PoolClient,
): Promise<string[]> {
  const run = runner(client);
  const pairs: Array<{ kind: string; value: string }> = [];
  const seen = new Set<string>();
  for (const raw of [input.channelUserId, input.phone, input.email]) {
    const n = classifyIdentity(raw);
    if (!n) continue;
    const k = `${n.kind}:${n.value}`;
    if (seen.has(k)) continue;
    seen.add(k);
    pairs.push(n);
  }
  if (pairs.length === 0) return [];
  const kinds = pairs.map((p) => p.kind);
  const values = pairs.map((p) => p.value);
  const r = await run<{ contact_id: string }>(
    `SELECT DISTINCT contact_id FROM contact_identities
      WHERE tenant_id=$1 AND client_id=$2
        AND (kind, value) IN (SELECT * FROM unnest($3::text[], $4::text[]))`,
    [input.tenantId, input.clientId, kinds, values],
  );
  const ids = r.rows.map((row) => row.contact_id);
  // BSUID compatibility (read-only): see legacyBsuidPhone.
  if (ids.length === 0) {
    const bsuid = pairs.find((p) => p.kind === 'external' && legacyBsuidPhone(p.value));
    if (bsuid) {
      const legacy = await legacyBsuidContactIds(run, input.tenantId, input.clientId, bsuid.value);
      if (legacy.length === 1) return legacy;
    }
  }
  return ids;
}

export interface IdentityMatch {
  contact_id: string;
  name: string | null;
  /** The stored identity that matched — E.164 for a phone, lowercased for an email. */
  matched_value: string;
  stage: string;
  last_contact_at: Date;
  created_at: Date;
}

/**
 * The contacts that already carry one typed identity — the form's inline duplicate
 * check. STRICTLY READ-ONLY: it resolves nothing and creates nothing, which is what
 * lets the form run it on every keystroke-settle without a half-typed number minting
 * a contact. (resolveContactByIdentity would create; findContactIdsByIdentity doesn't
 * but returns bare ids, and the operator needs to SEE who they'd be duplicating.)
 *
 * IT SEARCHES TWO SURFACES, AND MUST. `contact_identities` is UNIQUE per
 * (tenant, client, kind, value), so an identities-only query could never return more
 * than ONE row — it would be structurally incapable of reporting "ya existen 3
 * contactos con este número". The duplicates that actually exist live in the SCALAR
 * columns: contacts predating the C-2 spine (and any row insertContact created without
 * identity rows) have a phone_e164 / channel_user_id and no identity at all, and
 * contacts_tenant_client_phone_idx is a plain index, not a unique one. On the dev
 * database today that is 4 of 5 contacts, with one phone already shared by two of them
 * — so the identities-only version reported "no existe un contacto con este dato" for a
 * number that visibly duplicates, which is precisely the failure this feature exists to
 * prevent.
 *
 * Both surfaces are compared NORMALIZED, never as raw strings: the phone side strips
 * non-digits and re-prefixes '+' in SQL exactly as normalizeE164 treats a digit string
 * (the same expression linkNullConversationsByPhone uses), so a stored "573043906303"
 * and a stored "+57 304 390 6303" both match one typed value. The email side lowercases.
 *
 * Returns at most `limit` rows plus the TRUE total, because the UI says "Ya existen 3
 * contactos" while showing two — a count taken from the truncated array would say 2.
 * Oldest first: that is the contact the spine would pick as the survivor, so the first
 * card is the one the operator most likely wants to open.
 */
export async function findContactMatchesByIdentity(
  tenantId: string,
  clientId: string,
  rawValue: string,
  opts: { limit?: number; excludeContactId?: string | null } = {},
): Promise<{ matches: IdentityMatch[]; total: number }> {
  const n = classifyIdentity(rawValue);
  // `external` is not an identity a human types into the phone/email fields.
  if (!n || n.kind === 'external') return { matches: [], total: 0 };
  const limit = Math.min(Math.max(opts.limit ?? 3, 1), 10);

  // The scalar-column predicate, per kind. `channel_user_id` is included because a
  // contact born from a WhatsApp message keeps the raw wa_id there and may have nothing
  // else; it is NOT included for email-kind matching of a phone value (classifyIdentity
  // already decided which kind we are looking for).
  const digits = `('+' || regexp_replace($4, '[^0-9]', '', 'g'))`;
  const scalarMatch =
    n.kind === 'phone'
      ? `('+' || regexp_replace(coalesce(c.phone_e164, ''), '[^0-9]', '', 'g')) = ${digits}
         OR (coalesce(c.channel_user_id, '') !~ ${BSUID_SQL_RE}
             AND ('+' || regexp_replace(coalesce(c.channel_user_id, ''), '[^0-9]', '', 'g')) = ${digits})`
      : `lower(coalesce(c.email, '')) = $4 OR lower(coalesce(c.channel_user_id, '')) = $4`;

  const params: unknown[] = [tenantId, clientId, n.kind, n.value];
  let exclude = '';
  if (opts.excludeContactId) {
    params.push(opts.excludeContactId);
    exclude = ` AND c.id <> $${params.length}::uuid`;
  }
  params.push(limit);

  // ONE query. The window count is the untruncated total, so the heading and the cards
  // can never disagree (a second COUNT round-trip could also race against a write).
  // `matched_value` prefers the stored identity when there is one, else the scalar the
  // row actually matched on — the card shows what is ON RECORD, not what was typed.
  const r = await query<IdentityMatch & { total: string }>(
    `SELECT c.id AS contact_id, c.name,
            COALESCE(
              (SELECT ci.value FROM contact_identities ci
                WHERE ci.tenant_id = c.tenant_id AND ci.client_id = c.client_id
                  AND ci.contact_id = c.id AND ci.kind = $3 AND ci.value = $4),
              CASE WHEN $3 = 'phone' THEN COALESCE(c.phone_e164, c.channel_user_id)
                   ELSE COALESCE(c.email, c.channel_user_id) END
            ) AS matched_value,
            c.stage, c.last_contact_at, c.created_at,
            COUNT(*) OVER () AS total
       FROM contacts c
      WHERE c.tenant_id = $1 AND c.client_id = $2${exclude}
        AND (
          EXISTS (
            SELECT 1 FROM contact_identities ci
             WHERE ci.tenant_id = c.tenant_id AND ci.client_id = c.client_id
               AND ci.contact_id = c.id AND ci.kind = $3 AND ci.value = $4
          )
          OR (${scalarMatch})
        )
      ORDER BY c.created_at ASC, c.id ASC
      LIMIT $${params.length}`,
    params,
  );
  return {
    matches: r.rows.map(({ total: _total, ...m }) => m),
    total: Number(r.rows[0]?.total ?? 0),
  };
}

// ── Identity display / candidate management ────────────────────────────────────────

export interface IdentityRow {
  id: string;
  kind: IdentityKind;
  value: string;
  label: string | null;
  created_at: Date;
}
export async function listIdentitiesForContact(tenantId: string, clientId: string, contactId: string): Promise<IdentityRow[]> {
  const r = await query<IdentityRow>(
    `SELECT id, kind, value, label, created_at FROM contact_identities
      WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3 ORDER BY created_at ASC, id ASC`,
    [tenantId, clientId, contactId],
  );
  return r.rows;
}

export interface CandidateRow {
  id: string;
  contact_id_keep: string;
  keep_name: string | null;
  keep_ref: string;
  contact_id_duplicate: string;
  dup_name: string | null;
  dup_ref: string;
  reason: string | null;
  detected_at: Date;
}
/** Open (unresolved) duplicate candidates for a client, with both contacts' display fields. */
export async function listOpenCandidates(tenantId: string, clientId: string): Promise<CandidateRow[]> {
  const r = await query<CandidateRow>(
    `SELECT d.id, d.contact_id_keep, k.name AS keep_name, k.channel_user_id AS keep_ref,
            d.contact_id_duplicate, u.name AS dup_name, u.channel_user_id AS dup_ref,
            d.reason, d.detected_at
       FROM duplicate_contact_candidates d
       JOIN contacts k ON k.id = d.contact_id_keep
       JOIN contacts u ON u.id = d.contact_id_duplicate
      WHERE d.tenant_id=$1 AND d.client_id=$2 AND d.resolved_at IS NULL
      ORDER BY d.detected_at ASC`,
    [tenantId, clientId],
  );
  return r.rows;
}

/** Open (unresolved) duplicate candidates involving THIS contact (either side) — for the
 *  record's duplicate banner. Same display join as listOpenCandidates, filtered to rows
 *  where the contact is the keep OR the duplicate. Client-scoped. */
export async function listCandidatesForContact(
  tenantId: string,
  clientId: string,
  contactId: string,
): Promise<CandidateRow[]> {
  const r = await query<CandidateRow>(
    `SELECT d.id, d.contact_id_keep, k.name AS keep_name, k.channel_user_id AS keep_ref,
            d.contact_id_duplicate, u.name AS dup_name, u.channel_user_id AS dup_ref,
            d.reason, d.detected_at
       FROM duplicate_contact_candidates d
       JOIN contacts k ON k.id = d.contact_id_keep
       JOIN contacts u ON u.id = d.contact_id_duplicate
      WHERE d.tenant_id=$1 AND d.client_id=$2 AND d.resolved_at IS NULL
        AND (d.contact_id_keep=$3 OR d.contact_id_duplicate=$3)
      ORDER BY d.detected_at ASC`,
    [tenantId, clientId, contactId],
  );
  return r.rows;
}

export async function dismissCandidate(tenantId: string, clientId: string, candidateId: string): Promise<boolean> {
  const r = await query(
    `UPDATE duplicate_contact_candidates SET resolved_at = now(), reason = 'dismissed'
      WHERE id=$1 AND tenant_id=$2 AND client_id=$3 AND resolved_at IS NULL`,
    [candidateId, tenantId, clientId],
  );
  return (r.rowCount ?? 0) > 0;
}

// ── Merge (transactional, auditable, no silent data loss) ───────────────────────────

export interface MergeResult {
  ok: boolean;
  reason?: string;
  keptId?: string;
}

/**
 * Merge `dropId` INTO `keepId` in one transaction: move identities, appointments and
 * conversations to keep; keep the earliest created_at; fill empty survivor fields from
 * the duplicate (never overwrite); delete the duplicate (a JSON snapshot is written to
 * contact_merges so a human could reverse it); resolve/cascade the candidate row. Derived
 * values (visits, "customer") recompute at read time from the moved appointments.
 *
 * EVERY table with an FK to `contacts` must be handled here (re-point, or an intentional delete),
 * or the drop-row DELETE at the end CASCADE-deletes / orphans its data. The set is pinned by
 * test/integration/mergeContactFkCoverage.test.ts, which reads the live FK catalog and fails the
 * build if a referencing table is not explicitly covered — so a future table can't reintroduce the
 * opportunities data-loss bug (FIX-1 §1). Handled: contact_identities, appointments, conversations,
 * contact_notes, contact_tag_links, attribution_touches, contacts.origin_ref_contact_id,
 * duplicate_contact_candidates, opportunities (+stage events), payments, crm_activity_events,
 * meeting_speakers.
 */
export async function mergeContacts(
  tenantId: string,
  clientId: string,
  keepId: string,
  dropId: string,
  mergedByUserId: string | null,
): Promise<MergeResult> {
  if (keepId === dropId) return { ok: false, reason: 'same_contact' };
  return withTransaction(async (client) => {
    const run = runner(client);
    const both = await run<ContactRow>(
      `SELECT * FROM contacts WHERE tenant_id=$1 AND client_id=$2 AND id = ANY($3::uuid[]) FOR UPDATE`,
      [tenantId, clientId, [keepId, dropId]],
    );
    const keep = both.rows.find((c) => c.id === keepId);
    const drop = both.rows.find((c) => c.id === dropId);
    if (!keep || !drop) return { ok: false, reason: 'not_found' };

    // Snapshot the duplicate (fields + identities) BEFORE moving anything.
    const dropIdentities = (await run(`SELECT kind, value, label FROM contact_identities WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3`, [tenantId, clientId, dropId])).rows;
    const snapshot = { contact: drop, identities: dropIdentities };

    // Move identities that keep doesn't already have; drop the rest (true value-dups).
    await run(
      `UPDATE contact_identities ci SET contact_id=$4
        WHERE ci.tenant_id=$1 AND ci.client_id=$2 AND ci.contact_id=$3
          AND NOT EXISTS (SELECT 1 FROM contact_identities k
                           WHERE k.tenant_id=$1 AND k.client_id=$2 AND k.contact_id=$4 AND k.kind=ci.kind AND k.value=ci.value)`,
      [tenantId, clientId, dropId, keepId],
    );
    await run(`DELETE FROM contact_identities WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3`, [tenantId, clientId, dropId]);

    // Move child rows. Appointments + conversations re-point by id.
    await run(`UPDATE appointments SET contact_id=$4, updated_at=now() WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3`, [tenantId, clientId, dropId, keepId]);
    await run(`UPDATE conversations SET contact_id=$3, updated_at=now() WHERE tenant_id=$1 AND contact_id=$2`, [tenantId, dropId, keepId]);
    // ID-H §3: notes move wholesale — they'd otherwise CASCADE-delete with the drop row, losing
    // history on exactly the human-reviewed merges that I-1's duplicate candidates create. (§5
    // retired crm_tasks, so there is nothing to reparent there any more.)
    await run(`UPDATE contact_notes SET contact_id=$4 WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3`, [tenantId, clientId, dropId, keepId]);
    // Tag links move only where the survivor doesn't already carry the tag (UNIQUE(contact_id,tag_id));
    // the rest are true duplicates and are dropped.
    await run(
      `UPDATE contact_tag_links l SET contact_id=$4
        WHERE l.tenant_id=$1 AND l.client_id=$2 AND l.contact_id=$3
          AND NOT EXISTS (SELECT 1 FROM contact_tag_links k
                           WHERE k.tenant_id=$1 AND k.client_id=$2 AND k.contact_id=$4 AND k.tag_id=l.tag_id)`,
      [tenantId, clientId, dropId, keepId],
    );
    await run(`DELETE FROM contact_tag_links WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3`, [tenantId, clientId, dropId]);

    // FIX-1 §1: re-point the tables added AFTER this merge was written, so a merge never silently
    // CASCADE-deletes (opportunities, crm_activity_events) or detaches (payments, meeting_speakers)
    // the dropped contact's data. The one-open-per-contact rule for OPPORTUNITIES: if BOTH contacts
    // have an OPEN sale, the survivor keeps its open one and the dropped contact's open sale is closed
    // as lost ('otro', note "fusionado con <survivor>", one stage event) so re-pointing can't violate
    // the opportunities_one_open_per_contact unique index. Coverage is enforced for EVERY table with
    // an FK to contacts by test/integration/mergeContactFkCoverage.test.ts.
    const closedOpps = await run<{ id: string; stage: string }>(
      `UPDATE opportunities d
          SET status='lost', lost_reason='otro', lost_note=$5, closed_at=now(), updated_at=now()
        WHERE d.tenant_id=$1 AND d.client_id=$2 AND d.contact_id=$3 AND d.status='open'
          AND EXISTS (SELECT 1 FROM opportunities k
                       WHERE k.tenant_id=$1 AND k.client_id=$2 AND k.contact_id=$4 AND k.status='open')
        RETURNING id, stage`,
      [tenantId, clientId, dropId, keepId, `fusionado con ${keep.name ?? keepId}`],
    );
    for (const o of closedOpps.rows) {
      await run(
        `INSERT INTO opportunity_stage_events
           (tenant_id, client_id, opportunity_id, from_stage, to_stage, from_status, to_status, actor, reason)
         VALUES ($1,$2,$3,$4,$4,'open','lost',$5,'merged')`,
        [tenantId, clientId, o.id, o.stage, mergedByUserId ?? 'system'],
      );
    }
    // None of the dropped contact's sales are open now → re-point them all. Their stage events and
    // appointment links ride along (keyed on opportunity_id, not contact_id).
    await run(`UPDATE opportunities SET contact_id=$4, updated_at=now() WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3`, [tenantId, clientId, dropId, keepId]);
    // Financial history: the recorded payments move to the survivor (payment_lines follow by
    // payment_id). The CRM activity timeline and meeting-speaker labels move too.
    await run(`UPDATE payments SET contact_id=$4, updated_at=now() WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3`, [tenantId, clientId, dropId, keepId]);
    await run(`UPDATE crm_activity_events SET contact_id=$4 WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3`, [tenantId, clientId, dropId, keepId]);
    await run(`UPDATE meeting_speakers SET contact_id=$4 WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3`, [tenantId, clientId, dropId, keepId]);
    // saas-3.4-0: an open reminder tap deferred to the engine keeps matching the surviving contact.
    await run(`UPDATE assistant_reminder_taps SET contact_id=$4 WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3`, [tenantId, clientId, dropId, keepId]);

    // ID-H §3: consent = the MOST RESTRICTIVE of the two (never widen permission on a merge):
    // opted_out beats unknown beats opted_in.
    const consentRank: Record<MessagingConsent, number> = { opted_out: 2, unknown: 1, opted_in: 0 };
    const mergedConsent: MessagingConsent =
      consentRank[drop.messaging_consent] > consentRank[keep.messaging_consent] ? drop.messaging_consent : keep.messaging_consent;
    const consentChanged = mergedConsent !== keep.messaging_consent;

    // Survivor: keep earliest created_at; fill only empty fields; union custom_fields (keep wins);
    // apply the most-restrictive consent.
    await run(
      `UPDATE contacts
          SET created_at = LEAST(created_at, $4::timestamptz),
              name = COALESCE(name, $5), phone_e164 = COALESCE(phone_e164, $6), email = COALESCE(email, $7),
              custom_fields = $8::jsonb || custom_fields,
              messaging_consent = $9,
              updated_at = now()
        WHERE id=$1 AND tenant_id=$2 AND client_id=$3`,
      [keepId, tenantId, clientId, drop.created_at, drop.name, drop.phone_e164, drop.email, JSON.stringify(drop.custom_fields ?? {}), mergedConsent],
    );
    // §7 (G-01): the survivor absorbed the dropped contact's completed appointments → recompute its
    // derived "Tipo de cliente" atomically (single-sourced derivation; the appointments moved above).
    await run(
      `UPDATE contacts c SET customer_type = sub.ct
         FROM (SELECT ${CUSTOMER_TYPE_CASE} AS ct
                 FROM contacts ct LEFT JOIN appointments a ON a.contact_id = ct.id AND a.tenant_id = ct.tenant_id
                WHERE ct.id = $1 AND ct.tenant_id = $2 GROUP BY ct.id) sub
        WHERE c.id = $1 AND c.tenant_id = $2`,
      [keepId, tenantId],
    );
    // §3: the survivor's bookings changed too → recompute its derived "Canal preferido" atomically,
    // using the same single-sourced derivation the hooks + backfill use.
    await run(
      `UPDATE contacts c
          SET preferred_booking_channel = sub.ch,
              preferred_booking_channel_is_first_contact = sub.is_first
         FROM (${preferredChannelSelect('ct.id = $1 AND ct.tenant_id = $2')}) sub
        WHERE c.id = $1 AND c.tenant_id = $2`,
      [keepId, tenantId],
    );
    if (consentChanged) {
      await run(`UPDATE contacts SET consent_updated_at = now(), consent_source = 'merge' WHERE id=$1 AND tenant_id=$2 AND client_id=$3`, [keepId, tenantId, clientId]);
    }

    // Resolve the candidate (best-effort; it also cascades when the drop row is deleted).
    await run(
      `UPDATE duplicate_contact_candidates SET resolved_at=now(), reason='merged'
        WHERE tenant_id=$1 AND client_id=$2 AND resolved_at IS NULL
          AND ((contact_id_keep=$3 AND contact_id_duplicate=$4) OR (contact_id_keep=$4 AND contact_id_duplicate=$3))`,
      [tenantId, clientId, keepId, dropId],
    );

    // Audit BEFORE deleting the drop (delete cascades its remaining candidate rows).
    await run(
      `INSERT INTO contact_merges (tenant_id, client_id, kept_contact_id, dropped_contact_id, merged_by, dropped_snapshot)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [tenantId, clientId, keepId, dropId, mergedByUserId, JSON.stringify(snapshot)],
    );

    // AT-1 §2: move attribution touches to the survivor; re-point any contact booked BY the
    // dropped contact. The merged contact keeps the EARLIEST first touch across both.
    await run(`UPDATE attribution_touches SET contact_id=$4 WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3`, [tenantId, clientId, dropId, keepId]);
    await run(`UPDATE contacts SET origin_ref_contact_id=$4, updated_at=now() WHERE tenant_id=$1 AND client_id=$2 AND origin_ref_contact_id=$3`, [tenantId, clientId, dropId, keepId]);
    const earliestTouch = (await run<{ id: string; source_type: AdSourceType }>(
      `SELECT t.id, a.source_type FROM attribution_touches t JOIN ads a ON a.id = t.ad_id
        WHERE t.tenant_id=$1 AND t.client_id=$2 AND t.contact_id=$3
        ORDER BY t.occurred_at ASC, t.id ASC LIMIT 1`, [tenantId, clientId, keepId])).rows[0];
    const latestTouch = (await run<{ id: string }>(
      `SELECT id FROM attribution_touches WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3
        ORDER BY occurred_at DESC, id DESC LIMIT 1`, [tenantId, clientId, keepId])).rows[0];
    const isKnown = (o: OriginKind | null): boolean => o != null && o !== 'unknown';
    // The earliest touch (an ad/post) is the truest first contact → it defines the origin.
    // With no touch, prefer a known origin over 'unknown' between the two; invent nothing.
    let mergedOrigin: OriginKind | null = keep.origin_kind;
    if (earliestTouch) mergedOrigin = earliestTouch.source_type === 'post' ? 'meta_post' : 'meta_ad';
    else if (!isKnown(keep.origin_kind) && isKnown(drop.origin_kind)) mergedOrigin = drop.origin_kind;
    const mergedFirstTouch = earliestTouch?.id ?? null;
    const mergedLatestTouch = latestTouch?.id ?? null;
    const originChanged = mergedOrigin !== keep.origin_kind || mergedFirstTouch !== keep.first_touch_id || mergedLatestTouch !== keep.latest_touch_id;
    await run(
      `UPDATE contacts
          SET origin_kind=$4, first_touch_id=$5, latest_touch_id=$6,
              origin_ref_contact_id = COALESCE(origin_ref_contact_id, $7),
              origin_set_at = CASE WHEN $8 THEN now() ELSE origin_set_at END,
              origin_set_by = CASE WHEN $8 THEN $9 ELSE origin_set_by END,
              updated_at = now()
        WHERE id=$1 AND tenant_id=$2 AND client_id=$3`,
      [keepId, tenantId, clientId, mergedOrigin, mergedFirstTouch, mergedLatestTouch, drop.origin_ref_contact_id, originChanged, mergedByUserId ?? 'system'],
    );
    if (originChanged) {
      await recordCrmActivity(client, {
        tenantId, clientId, contactId: keepId, eventType: 'origin_set',
        actorUserId: mergedByUserId, actorKind: mergedByUserId ? 'user' : 'automation',
        detail: { origin_kind: mergedOrigin ?? 'unknown', via: 'merge', first_touch_id: mergedFirstTouch },
      });
    }

    // ID-H §3: a contact_merged timeline event so the merge shows in the survivor's history
    // (same transaction — it must not survive a rolled-back merge).
    await recordCrmActivity(client, {
      tenantId,
      clientId,
      contactId: keepId,
      eventType: 'contact_merged',
      actorUserId: mergedByUserId,
      actorKind: mergedByUserId ? 'user' : 'automation',
      detail: { kept_contact_id: keepId, dropped_contact_id: dropId, dropped_name: drop.name ?? null },
    });

    await run(`DELETE FROM contacts WHERE id=$1 AND tenant_id=$2 AND client_id=$3`, [dropId, tenantId, clientId]);
    return { ok: true, keptId: keepId };
  });
}
