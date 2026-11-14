import type { PoolClient } from 'pg';
import { query, withTransaction } from '../client.js';
import { normalizeE164 } from '../../scheduling/phone.js';
import { recordCrmActivity, type ActorKind } from './crmActivityEvents.js';
import { isSentinelIdentifier } from '../../identity/sentinel.js';
import { logger } from '../../logger.js';

/** Who drove a contact write — the attribution recorded on stage_changed / owner_changed. */
export interface ContactWriteActor {
  kind: ActorKind;
  userId: string | null;
}

/**
 * CRM repository for the canonical PERSON entity (contacts) and the
 * conversation↔contact link. Every function is tenant-scoped. resolveOrCreate is
 * the race-safe chokepoint the scheduling API uses to attach a booking to a person.
 *
 * "Is a customer" is DERIVED, never stored: a contact with ≥1 completed
 * appointment. listContacts / getContact compute it in SQL.
 */

export type BotHumanMode = 'bot' | 'human';
export type ContactStage = 'new' | 'active' | 'customer' | 'archived';
export type MessagingConsent = 'unknown' | 'opted_in' | 'opted_out';

/**
 * PHASE 1 §7 (G-01) — "Tipo de cliente": the DERIVED relationship type, computed from completed
 * appointments and never edited by hand (it replaces the manual `stage` lifecycle, which never
 * auto-advanced). Stored + maintained (not per page view): the app recomputes it on every
 * completion / correction / cancellation / merge, plus a periodic worker refresh so `inactivo` stays
 * current as time passes.
 */
export type CustomerType = 'sin_visitas' | 'cliente' | 'recurrente' | 'inactivo';
/** A contact with visits but none in this many days is `inactivo`. Constant, reported (§7). */
export const CUSTOMER_TYPE_INACTIVE_DAYS = 60;

/** The single source of the derivation (shared by one-contact and bulk recomputes, and mirrored by
 *  migration 1833's initial populate): 0 completed → sin_visitas; last completed older than the
 *  inactivity window → inactivo; exactly 1 → cliente; 2+ → recurrente (inactivo wins over count). */
export const CUSTOMER_TYPE_CASE = `CASE
  WHEN count(a.*) FILTER (WHERE a.status = 'completed') = 0 THEN 'sin_visitas'
  WHEN max(a.start_at) FILTER (WHERE a.status = 'completed') < now() - interval '${CUSTOMER_TYPE_INACTIVE_DAYS} days' THEN 'inactivo'
  WHEN count(a.*) FILTER (WHERE a.status = 'completed') = 1 THEN 'cliente'
  ELSE 'recurrente' END`;

/**
 * Recompute the derived customer_type — for one contact (after a completion / correction /
 * cancellation / merge) or in bulk (the backfill + the periodic worker refresh). Set-based and
 * idempotent: only rows whose type actually changed are written. Returns how many changed.
 */
export async function recomputeCustomerType(scope: { tenantId?: string | null; clientId?: string | null; contactId?: string | null } = {}): Promise<number> {
  const params: unknown[] = [];
  const filt: string[] = [];
  if (scope.tenantId) { params.push(scope.tenantId); filt.push(`ct.tenant_id = $${params.length}`); }
  if (scope.clientId) { params.push(scope.clientId); filt.push(`ct.client_id = $${params.length}`); }
  if (scope.contactId) { params.push(scope.contactId); filt.push(`ct.id = $${params.length}`); }
  const where = filt.length ? `WHERE ${filt.join(' AND ')}` : ''; // no scope → all tenants (the worker refresh)
  const r = await query(
    `UPDATE contacts c
        SET customer_type = v.ct, updated_at = now()
       FROM (
         SELECT ct.id, ${CUSTOMER_TYPE_CASE} AS ct
           FROM contacts ct
           LEFT JOIN appointments a ON a.contact_id = ct.id AND a.tenant_id = ct.tenant_id
          ${where}
          GROUP BY ct.id
       ) v
      WHERE c.id = v.id AND c.customer_type IS DISTINCT FROM v.ct`, // contacts.id is a global PK
    params,
  );
  return r.rowCount ?? 0;
}

/** Fail-safe one-contact recompute for the write-path hooks: a recompute error must never fail the
 *  underlying completion/cancel/correction/merge write. */
export async function recomputeCustomerTypeSafe(tenantId: string, clientId: string, contactId: string): Promise<void> {
  try {
    await recomputeCustomerType({ tenantId, clientId, contactId });
  } catch (err) {
    logger.warn({ clientId, contactId, err: String(err) }, 'customer-type: recompute failed (swallowed)');
  }
}

/** The reach-channel vocabulary for channelLabel / the list's "Última interacción" column (the kind of
 *  a contact's most recent identity). Formerly also the manual "Canal preferido" field; §3 retired that
 *  field (now derived — see PreferredBookingChannel), so this is display-only now. */
export const PREFERRED_CHANNELS = ['whatsapp', 'email', 'phone', 'sms'] as const;
export type PreferredChannel = (typeof PREFERRED_CHANNELS)[number];

/** §3: the DERIVED "Canal preferido" vocabulary — the channel a contact BOOKS through. */
export type PreferredBookingChannel = 'whatsapp' | 'pagina_reservas' | 'presencial';

/** appointments.origin → the booking channel. n8n = the bot (WhatsApp); public = the booking page;
 *  internal / walk_in = created in the agenda (Presencial). The single source of the mapping. */
export const BOOKING_CHANNEL_CASE =
  `CASE a.origin WHEN 'n8n' THEN 'whatsapp' WHEN 'public' THEN 'pagina_reservas' ELSE 'presencial' END`;

/**
 * The SELECT that derives (id, ch, is_first) for every contact matched by `ctWhere` — the single source
 * of the Canal preferido derivation, shared by recomputePreferredChannel() and the merge path.
 *   ch       = the mode channel over the last ≤10 non-cancelled bookings (ties → most recent), else the
 *              first-contact channel (whatsapp for an organic/ad origin, pagina_reservas for a
 *              booking-page origin). NULL when neither is determinable.
 *   is_first = the booking mode was empty and the first-contact fallback supplied the channel.
 * The per-contact LATERALs keep a single-contact recompute an index scan, not a full table pass.
 */
export function preferredChannelSelect(ctWhere: string): string {
  return `SELECT ct.id,
                 COALESCE(b.ch, fc.ch) AS ch,
                 (b.ch IS NULL AND fc.ch IS NOT NULL) AS is_first
            FROM contacts ct
            LEFT JOIN LATERAL (
              SELECT ch
                FROM (
                  SELECT ${BOOKING_CHANNEL_CASE} AS ch, a.start_at
                    FROM appointments a
                   WHERE a.contact_id = ct.id AND a.tenant_id = ct.tenant_id AND a.status <> 'cancelled'
                   ORDER BY a.start_at DESC
                   LIMIT 10
                ) last10
               GROUP BY ch
               ORDER BY count(*) DESC, max(start_at) DESC
               LIMIT 1
            ) b ON true
            LEFT JOIN LATERAL (
              SELECT CASE
                WHEN ct.origin_kind = 'booking_page' THEN 'pagina_reservas'
                WHEN ct.origin_kind IN ('organic_whatsapp','meta_ad','meta_post') THEN 'whatsapp'
                ELSE NULL END AS ch
            ) fc ON true
           WHERE ${ctWhere}`;
}

/**
 * Recompute the derived "Canal preferido" — for one contact (after a booking / cancellation / merge)
 * or in bulk (the backfill + the periodic worker refresh). Set-based and idempotent: only rows whose
 * value actually changed are written. Returns how many changed.
 */
export async function recomputePreferredChannel(scope: { tenantId?: string | null; clientId?: string | null; contactId?: string | null } = {}): Promise<number> {
  const params: unknown[] = [];
  const filt: string[] = [];
  if (scope.tenantId) { params.push(scope.tenantId); filt.push(`ct.tenant_id = $${params.length}`); }
  if (scope.clientId) { params.push(scope.clientId); filt.push(`ct.client_id = $${params.length}`); }
  if (scope.contactId) { params.push(scope.contactId); filt.push(`ct.id = $${params.length}`); }
  const ctWhere = filt.length ? filt.join(' AND ') : 'true'; // no scope → all tenants (the worker refresh)
  const r = await query(
    `UPDATE contacts c
        SET preferred_booking_channel = v.ch,
            preferred_booking_channel_is_first_contact = v.is_first,
            updated_at = now()
       FROM (${preferredChannelSelect(ctWhere)}) v
      WHERE c.id = v.id
        AND (c.preferred_booking_channel IS DISTINCT FROM v.ch
             OR c.preferred_booking_channel_is_first_contact IS DISTINCT FROM v.is_first)`,
    params,
  );
  return r.rowCount ?? 0;
}

/** Fail-safe one-contact recompute for the write-path hooks: a recompute error must never fail the
 *  underlying booking/cancel/merge write. */
export async function recomputePreferredChannelSafe(tenantId: string, clientId: string, contactId: string): Promise<void> {
  try {
    await recomputePreferredChannel({ tenantId, clientId, contactId });
  } catch (err) {
    logger.warn({ clientId, contactId, err: String(err) }, 'canal-preferido: recompute failed (swallowed)');
  }
}

export interface ContactRow {
  id: string;
  tenant_id: string;
  client_id: string;
  /** SOURCE (C-2): how the contact first arrived — descriptive, never a unique key. */
  channel: string;
  channel_user_id: string;
  phone_e164: string | null;
  name: string | null;
  email: string | null;
  bot_human_mode: BotHumanMode;
  stage: ContactStage;
  /** §7 (G-01): the DERIVED "Tipo de cliente" (maintained, never hand-edited). */
  customer_type: CustomerType;
  assigned_to: string | null;
  /** Consent is STORE-ONLY (C-2): recorded, never gates service replies. */
  messaging_consent: MessagingConsent;
  consent_updated_at: Date | null;
  consent_source: string | null;
  /** §3: the DERIVED "Canal preferido" — the channel the contact books through most (over their last
   *  ≤10 non-cancelled bookings; ties → most recent), or their first-contact channel when they have
   *  no bookings yet. Maintained, never hand-edited. NULL = not determinable. */
  preferred_booking_channel: PreferredBookingChannel | null;
  /** True when preferred_booking_channel came from the first-contact fallback (no bookings yet) —
   *  the UI labels it "(primer contacto)". */
  preferred_booking_channel_is_first_contact: boolean;
  /** JP-3: the customer's visible WhatsApp username (stored without "@"), or null. DISPLAY/contact-
   *  point ONLY — never a match key. `whatsapp_username_seen_at` is when it was last seen. */
  whatsapp_username: string | null;
  whatsapp_username_seen_at: Date | null;
  /** The SHOP suppressing its own sends — a different statement from the customer's
   *  consent, which is why it is a separate column. Stored this phase; the send paths
   *  adopt it when they exist (same staging as consent). */
  do_not_contact: boolean;
  custom_fields: Record<string, unknown>;
  first_contact_at: Date;
  last_contact_at: Date;
  message_count: number;
  // ── Lead origin (AT-1), stored WITH provenance. origin_kind is a FACT, never inference. ──
  origin_kind: import('./attribution.js').OriginKind | null;
  first_touch_id: string | null;
  latest_touch_id: string | null;
  origin_set_at: Date | null;
  /** 'system' or a user id (the actor that set the origin). */
  origin_set_by: string | null;
  /** The BOOKER's contact id when this contact's origin is booked_by_contact. */
  origin_ref_contact_id: string | null;
  /** PHASE 2 §4 (B-02): the data-processing authorization from the public booking page. `_at` set =
   *  authorized; absent = "No aplica" (never "Sin confirmar"). Separate from messaging_consent. */
  data_authorization_at: Date | null;
  data_authorization_source: string | null;
  data_authorization_policy_hash: string | null;
  data_authorization_policy_version: string | null;
  data_authorization_reconstructed: boolean;
  created_at: Date;
  updated_at: Date;
}

// resolveOrCreateContact was removed in C-2: contact resolution now goes through the
// identity spine — see resolveContactByIdentity in ./contactIdentities.ts (the single
// chokepoint). The old ON CONFLICT keyed on (channel, channel_user_id), a unique that
// C-2 dropped.

/** Get a contact by id, tenant-scoped. When clientId is provided (a member), the
 * contact must belong to that client too — else null (no cross-client read). */
export async function getContactById(
  tenantId: string,
  id: string,
  clientId?: string | null,
): Promise<ContactRow | null> {
  const params: unknown[] = [id, tenantId];
  let where = 'id = $1 AND tenant_id = $2';
  if (clientId) {
    params.push(clientId);
    where += ` AND client_id = $${params.length}`;
  }
  const r = await query<ContactRow>(`SELECT * FROM contacts WHERE ${where}`, params);
  return r.rows[0] ?? null;
}

export interface DataAuthorizationInput {
  source: string; // 'booking_page'
  policyHash: string | null;
  policyVersion: string | null;
  at?: Date; // defaults to now(); the backfill passes the booking's timestamp
  reconstructed?: boolean; // the §4 backfill marks these true
}

export interface DataAuthorizationPolicyRow {
  hash: string;
  version: string;
  text: string;
  first_seen_at: Date;
}

/**
 * PHASE 2 §4 — store a policy's exact text ONCE, content-addressed by its hash (ON CONFLICT DO
 * NOTHING keeps the first_seen_at of the first acceptance). A contact references it by
 * data_authorization_policy_hash, so the text stays recoverable even after the policy changes.
 */
export async function registerDataAuthorizationPolicy(
  input: { hash: string; version: string; text: string },
  client?: PoolClient,
): Promise<void> {
  const run = <T extends import('pg').QueryResultRow>(text: string, params: unknown[]) =>
    client ? client.query<T>(text, params) : query<T>(text, params);
  await run(
    `INSERT INTO data_authorization_policies (hash, version, text)
       VALUES ($1, $2, $3) ON CONFLICT (hash) DO NOTHING`,
    [input.hash, input.version, input.text],
  );
}

/** The exact policy text + version a hash refers to (for showing what a contact accepted). */
export async function getDataAuthorizationPolicy(hash: string): Promise<DataAuthorizationPolicyRow | null> {
  const r = await query<DataAuthorizationPolicyRow>(
    `SELECT hash, version, text, first_seen_at FROM data_authorization_policies WHERE hash = $1`,
    [hash],
  );
  return r.rows[0] ?? null;
}

/**
 * PHASE 2 §4 (B-02) — record the data-processing authorization from the booking page on a contact.
 * FIRST authorization wins (COALESCE): re-booking re-affirms but keeps the original date, source and
 * policy. Idempotent, so the backfill can run repeatedly. Never clears an existing authorization.
 */
export async function setContactDataAuthorization(
  tenantId: string,
  clientId: string,
  contactId: string,
  input: DataAuthorizationInput,
  client?: PoolClient,
): Promise<void> {
  const run = <T extends import('pg').QueryResultRow>(text: string, params: unknown[]) =>
    client ? client.query<T>(text, params) : query<T>(text, params);
  await run(
    `UPDATE contacts SET
        data_authorization_reconstructed = CASE WHEN data_authorization_at IS NULL THEN $4 ELSE data_authorization_reconstructed END,
        data_authorization_at = COALESCE(data_authorization_at, $5),
        data_authorization_source = COALESCE(data_authorization_source, $6),
        data_authorization_policy_hash = COALESCE(data_authorization_policy_hash, $7),
        data_authorization_policy_version = COALESCE(data_authorization_policy_version, $8),
        updated_at = now()
      WHERE id = $1 AND tenant_id = $2 AND client_id = $3`,
    [contactId, tenantId, clientId, input.reconstructed ?? false, input.at ?? new Date(), input.source, input.policyHash, input.policyVersion],
  );
}

export interface ContactListItem extends ContactRow {
  is_customer: boolean;
  completed_count: number;
  next_appointment_at: Date | null;
  last_conversation_at: Date | null;
  visit_count: number;
  /** EVERY appointment on record (any status) — the list's "appts" column. */
  appointment_count: number;
  /** The last COMPLETED appointment that has already happened: "last visit" in the
   *  operational sense, distinct from last_contact_at (a message counts as contact,
   *  not as a visit). */
  last_visit_at: Date | null;
  /** §4 "Barbero habitual": the staff with the MOST COMPLETED appointments, ties broken by the
   *  MOST RECENT visit. null when the contact has no completed visit (shown as "—"). */
  usual_staff_name: string | null;
  /** Open (not completed/cancelled) tasks on this contact. */
  open_task_count: number;
  /** Of those, the ones whose due_at is in the past. */
  overdue_task_count: number;
  /**
   * Appointments this contact did not show up for. Distinct from `cancelled`: a
   * cancellation is a message, a no-show is a cost, and the redesign's client panel
   * surfaces it beside the visit count precisely so the two are never conflated.
   */
  no_show_count: number;
  /**
   * The channel we would REACH them on — their stated preference when they have one,
   * else the kind of their most recently added identity.
   *
   * Deliberately not the same field as `channel`, which is how they first ARRIVED
   * ('walk-in', 'referral', 'imported') and never changes. The contacts table shows
   * both, in the `Origen` and `Última interacción` columns, and they legitimately
   * differ: someone referred by a friend who now messages on Instagram is
   * `channel: 'referral'` and `last_channel: 'instagram'`.
   */
  last_channel: string | null;
  /**
   * The ORIGIN ad + campaign for the Origen column, via the contact's FIRST (origin) touch.
   * Batched into the list query (1:1 joins), never a per-row lookup. `origin_kind` already comes
   * from `c.*`. All null for a contact with no ad origin (organic/manual/unknown).
   */
  origin_ad_name: string | null;
  origin_ad_headline: string | null;
  origin_ad_is_test: boolean | null;
  origin_campaign_name: string | null;
  /**
   * PL-2: the contact's PIPELINE position — the stage + status of its open opportunity, or of its
   * latest closed one. Batched (one LATERAL), never a per-row lookup. Null = no opportunity yet.
   * Distinct from `stage` (the relationship lifecycle), which is untouched.
   */
  pipeline_stage: import('./pipeline.js').OpportunityStage | null;
  pipeline_status: import('./pipeline.js').OpportunityStatus | null;
}

/** The Tasks facet on the contacts list. */
export type ContactTaskFilter = 'open' | 'overdue';

/** Sentinel owner value meaning "no owner assigned" (a real filter, not a user id). */
export const UNASSIGNED_OWNER = 'unassigned';

/**
 * Compact counters for the contacts list summary strip. ONE grouped query over
 * the same client-scoped set the list pages through — never a per-row lookup and
 * never a second round-trip per metric.
 */
export interface ContactsSummary {
  total: number;
  /** §7 (G-01): counts by the DERIVED customer_type. */
  sinVisitas: number;
  cliente: number;
  recurrente: number;
  inactivo: number;
  overdueTasks: number;
  unassigned: number;
}

export interface ListContactsResult {
  items: ContactListItem[];
  /** Opaque keyset cursor for the NEXT page, or null when this is the last page. */
  nextCursor: string | null;
  /** How many rows match the filters — only present when `withTotal` was set. */
  total?: number;
}

/**
 * Immutable "search document" expression (aliased to `c`). MUST stay byte-identical
 * to the GIN trigram index in migrations/1782500000000_contacts-search.ts (minus the
 * `c.` alias) or the planner won't use it. Includes a digits-only copy of the phone
 * so a phone typed with +/spaces/dashes still matches the stored E.164.
 */
const CONTACT_SEARCH_DOC =
  `lower(coalesce(c.name,'') || ' ' || coalesce(c.email,'') || ' ' || coalesce(c.channel_user_id,'') || ' ' || coalesce(c.phone_e164,'') || ' ' || regexp_replace(coalesce(c.phone_e164,''), '[^0-9]', '', 'g') || ' ' || coalesce(c.whatsapp_username,''))`;

/** Keyset cursor codec: opaque base64url of `<micro-precise ISO ts>|<id>`. The
 * timestamp MUST carry Postgres's microsecond precision — a JS Date only has
 * millisecond precision, and a ms-truncated cursor makes the keyset comparison SKIP
 * every row that shares a millisecond with the cursor row. So the ts is taken from the
 * DB as text (to_char … .US) in the query, never from the row's Date. */
function encodeContactCursor(cursorTs: string, id: string): string {
  return Buffer.from(`${cursorTs}|${id}`, 'utf8').toString('base64url');
}
function decodeContactCursor(cursor: string | null | undefined): { ts: string; id: string } | null {
  if (!cursor) return null;
  try {
    const s = Buffer.from(cursor, 'base64url').toString('utf8');
    const i = s.indexOf('|');
    if (i <= 0) return null;
    const ts = s.slice(0, i);
    const id = s.slice(i + 1);
    // Reject a malformed cursor rather than letting it 500 on a bad cast.
    if (Number.isNaN(new Date(ts).getTime())) return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
    return { ts, id };
  } catch {
    return null;
  }
}

/**
 * Contact list with derived customer status, next upcoming appointment, visits
 * (completed appts), and last conversation activity. Tenant-scoped.
 *
 * Search is index-served (pg_trgm GIN over CONTACT_SEARCH_DOC): one substring match
 * across name/email/channel_user_id/phone, and a phone typed with any punctuation
 * matches the stored E.164 via the digits-only token. Pagination is KEYSET on
 * (last_contact_at DESC, id DESC) — stable under the constantly-changing
 * last_contact_at (offset pagination would skip/duplicate rows as contacts reorder),
 * and index-served by contacts_client_recency_idx. Fetches pageSize+1 to know whether
 * a next page exists.
 */
export async function listContacts(
  tenantId: string,
  opts: {
    search?: string;
    stage?: ContactStage;
    /** Owner filter: a user id, or 'unassigned' for contacts with no owner. */
    owner?: string;
    /** Task filter: contacts with ≥1 open task, or ≥1 OVERDUE open task. */
    tasks?: ContactTaskFilter;
    limit?: number;
    clientId?: string | null;
    /** Opaque cursor from a previous result's nextCursor. Malformed → ignored. */
    cursor?: string | null;
    /**
     * Zero-based OFFSET, for the redesign's numbered pagination.
     *
     * Mutually exclusive with `cursor` — passing both is a caller bug, and `cursor`
     * wins so an existing keyset caller can never be silently re-paged. The trade
     * against the cursor is real and deliberate: offset paging can skip or repeat a
     * row if the set changes while someone is on page 3. For a contacts book that
     * changes a few times an hour that is acceptable and page NUMBERS are worth more;
     * for the executions log it is not, which is why that list keeps its cursor.
     */
    offset?: number;
    /**
     * Also return how many rows match, so the caller can render `Mostrando 1–15 de
     * 312` and a page count. Off by default because it costs a second COUNT over the
     * same predicate set, and the keyset callers do not need it.
     */
    withTotal?: boolean;
    /** Lead-origin filter (AT-2): contacts whose origin_kind is one of these. */
    originKinds?: import('./attribution.js').OriginKind[];
    /** With originKinds, also match a NULL origin (never classified) — the "Desconocido" group. */
    includeNullOrigin?: boolean;
    /** PHASE 1 §4: include test data (a contact named "TEST" or whose origin ad is a test ad).
     *  Default false → hidden, the SAME definition the pipeline board/strip/tabs use. */
    includeTest?: boolean;
    /** Campaign filter (AT-2): contacts whose FIRST touch (their origin ad) is on an ad
     *  assigned to this campaign — i.e. the campaign's leads. */
    campaignId?: string;
    /** Sort order. 'recent' (default) = last_contact_at DESC; 'origin' = by origin group then
     *  recency; 'visits' (§2) = by Visitas atendidas (completed count) DESC then recency. Both
     *  'origin' and 'visits' are OFFSET-only (the keyset cursor is built on recency), so a cursor
     *  is ignored when either is set. */
    sort?: 'recent' | 'origin' | 'visits';
  } = {},
): Promise<ListContactsResult> {
  const pageSize = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const params: unknown[] = [tenantId];
  const where: string[] = ['c.tenant_id = $1'];
  if (opts.clientId) {
    params.push(opts.clientId);
    where.push(`c.client_id = $${params.length}`);
  }
  if (opts.stage) {
    params.push(opts.stage);
    where.push(`c.stage = $${params.length}`);
  }
  // Owner: a concrete user, or the "nobody owns this" bucket. Both are plain
  // predicates on the already client-scoped contacts row (no extra join).
  if (opts.owner === UNASSIGNED_OWNER) {
    where.push('c.assigned_to IS NULL');
  } else if (opts.owner) {
    params.push(opts.owner);
    where.push(`c.assigned_to = $${params.length}`);
  }
  // Tasks: served by the `t` aggregate below (open counts per contact), which is
  // index-backed by crm_tasks_contact_idx / crm_tasks_open_due_idx.
  if (opts.tasks === 'open') {
    where.push('COALESCE(t.open_count, 0) > 0');
  } else if (opts.tasks === 'overdue') {
    where.push('COALESCE(t.overdue_count, 0) > 0');
  }
  const search = opts.search?.trim();
  if (search) {
    params.push(`%${search}%`);
    const clauses = [`${CONTACT_SEARCH_DOC} ILIKE $${params.length}`];
    // When the user typed punctuation (e.g. "+57 300-123"), also match the
    // digits-only phone token so it finds the stored E.164.
    const digits = search.replace(/\D/g, '');
    if (digits.length >= 2 && digits !== search) {
      params.push(`%${digits}%`);
      clauses.push(`${CONTACT_SEARCH_DOC} ILIKE $${params.length}`);
    }
    where.push(`(${clauses.join(' OR ')})`);
  }
  // AT-2 lead-origin facets. Both are plain predicates on the already client-scoped contact
  // (the campaign one via its origin ad), pushed BEFORE the cursor/limit/offset params so the
  // withTotal COUNT — which drops only that trailing pair/quartet — still sees them.
  if (opts.originKinds && opts.originKinds.length > 0) {
    params.push(opts.originKinds);
    const anyClause = `c.origin_kind = ANY($${params.length}::text[])`;
    where.push(opts.includeNullOrigin ? `(${anyClause} OR c.origin_kind IS NULL)` : anyClause);
  }
  if (opts.campaignId) {
    params.push(opts.campaignId);
    where.push(
      `EXISTS (SELECT 1 FROM attribution_touches att JOIN ads ad ON ad.id = att.ad_id
                WHERE att.id = c.first_touch_id AND ad.campaign_id = $${params.length})`,
    );
  }
  // PHASE 1 §4: hide test data by default, aligning the contacts list + CSV with the pipeline board
  // (G-10 was exactly this divergence). A contact is test when literally named "TEST" or when its
  // origin ad is a test ad. Self-contained EXISTS (like the campaign facet) so the withTotal COUNT
  // sees it too; IS DISTINCT FROM keeps a null name non-test.
  if (!opts.includeTest) {
    where.push(
      `(upper(btrim(c.name)) IS DISTINCT FROM 'TEST'
        AND NOT EXISTS (SELECT 1 FROM attribution_touches att JOIN ads ad ON ad.id = att.ad_id
                         WHERE att.id = c.first_touch_id AND ad.is_test IS TRUE))`,
    );
  }
  // 'origin' and 'visits' sorts are OFFSET-only (the keyset cursor orders by recency), so a cursor
  // is ignored for either.
  const sortByOrigin = opts.sort === 'origin';
  const sortByVisits = opts.sort === 'visits';
  const offsetOnlySort = sortByOrigin || sortByVisits;
  const cursor = offsetOnlySort ? null : decodeContactCursor(opts.cursor);
  // Group rank matching the 4 origin groups (anuncio/organico/manual/desconocido), so the sort
  // agrees with the Origen filter. Recency breaks ties and is the secondary order.
  const orderBy = sortByVisits
    ? // §2: most-attended first. COALESCE because a contact with no appointments has a NULL rollup.
      `ORDER BY COALESCE(a.completed_count, 0) DESC, c.last_contact_at DESC, c.id DESC`
    : sortByOrigin
    ? `ORDER BY (CASE
         WHEN c.origin_kind IN ('meta_ad','meta_post') THEN 0
         WHEN c.origin_kind IN ('organic_whatsapp','booking_page','booked_by_contact') THEN 1
         WHEN c.origin_kind = 'manual' THEN 2
         ELSE 3 END), c.last_contact_at DESC, c.id DESC`
    : `ORDER BY c.last_contact_at DESC, c.id DESC`;
  // A keyset caller must never be silently re-paged by an offset it did not intend, so
  // the cursor takes precedence and the offset is dropped when both arrive.
  const offset = cursor ? 0 : Math.max(0, Math.trunc(opts.offset ?? 0));
  if (cursor) {
    params.push(cursor.ts);
    const tsIdx = params.length;
    params.push(cursor.id);
    where.push(`(c.last_contact_at, c.id) < ($${tsIdx}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(pageSize + 1);
  const limitIdx = params.length;
  // Bound, not interpolated — `offset` is already clamped to a non-negative integer
  // above, but every other value in this query is a parameter and a lone `${}` in the
  // SQL is exactly the pattern that stops being safe the day someone widens the type.
  params.push(offset);
  const offsetIdx = params.length;
  // READ-SIDE CLIENT DEFENSE on the aggregates: appointment counts join on
  // contact_id AND client_id (a mislinked cross-client appointment never counts),
  // and last_conversation_at only considers conversations whose CANONICAL
  // workflow (most recently synced row for tenant + n8n_workflow_id) belongs to
  // the contact's own client.
  const r = await query<ContactListItem & { cursor_ts: string }>(
    `SELECT c.*,
            COALESCE(a.completed_count, 0) AS completed_count,
            (COALESCE(a.completed_count, 0) > 0) AS is_customer,
            COALESCE(a.completed_count, 0) AS visit_count,
            COALESCE(a.appointment_count, 0)::int AS appointment_count,
            a.last_visit_at,
            us.name AS usual_staff_name,
            a.next_appointment_at,
            COALESCE(t.open_count, 0)::int AS open_task_count,
            COALESCE(t.overdue_count, 0)::int AS overdue_task_count,
            COALESCE(a.no_show_count, 0)::int AS no_show_count,
            -- The channel we'd REACH them on: the kind of their most recent identity. (§3 retired the
            -- manual preferred_channel that used to take precedence here; it was empty in practice.)
            ident.last_kind AS last_channel,
            conv.last_conversation_at,
            -- AT: the ORIGIN ad + campaign for the Origen column (origin_kind already comes via c.*).
            ad.name AS origin_ad_name,
            ad.headline AS origin_ad_headline,
            ad.is_test AS origin_ad_is_test,
            camp.name AS origin_campaign_name,
            opp.stage AS pipeline_stage, opp.status AS pipeline_status,
            -- Microsecond-precise cursor key (a JS Date would drop precision; see codec).
            to_char(c.last_contact_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
       FROM contacts c
       -- ONE grouped rollup over appointments feeds every operational column on the
       -- row (count, last visit, usual barber, next appointment). Adding them as
       -- separate joins — or worse, per-row lookups — is what turns this list into an
       -- N+1 the moment a shop has a few hundred customers.
       LEFT JOIN (
         SELECT contact_id, client_id,
                COUNT(*)::int AS appointment_count,
                (COUNT(*) FILTER (WHERE status = 'completed'))::int AS completed_count,
                (COUNT(*) FILTER (WHERE status = 'no_show'))::int AS no_show_count,
                MIN(start_at) FILTER (WHERE status IN ('scheduled','confirmed') AND start_at >= now()) AS next_appointment_at,
                MAX(start_at) FILTER (WHERE status = 'completed' AND start_at <= now()) AS last_visit_at
           FROM appointments
          WHERE tenant_id = $1 AND contact_id IS NOT NULL
          GROUP BY contact_id, client_id
       ) a ON a.contact_id = c.id AND a.client_id = c.client_id
       -- §4 "Barbero habitual": the staff with the MOST COMPLETED visits, ties broken by the MOST
       -- RECENT visit (plain mode() breaks ties by the lowest staff_id — arbitrary). One grouped
       -- window pass over completed appointments per contact+staff, ranked; no per-row lookup.
       LEFT JOIN (
         SELECT contact_id, client_id, staff_id FROM (
           SELECT contact_id, client_id, staff_id,
                  ROW_NUMBER() OVER (PARTITION BY contact_id, client_id
                                     ORDER BY COUNT(*) DESC, MAX(start_at) DESC, staff_id) AS rk
             FROM appointments
            WHERE tenant_id = $1 AND contact_id IS NOT NULL AND status = 'completed' AND staff_id IS NOT NULL
            GROUP BY contact_id, client_id, staff_id
         ) z WHERE z.rk = 1
       ) ub ON ub.contact_id = c.id AND ub.client_id = c.client_id
       LEFT JOIN staff us ON us.id = ub.staff_id AND us.tenant_id = $1
       -- OPEN TASKS (the list column + the Tasks filter). ONE grouped aggregate,
       -- never a per-row lookup, and client-scoped on both sides of the join so a
       -- mislinked cross-client task can never be counted onto a contact.
       LEFT JOIN (
         SELECT contact_id, client_id,
                COUNT(*)::int AS open_count,
                (COUNT(*) FILTER (WHERE due_at IS NOT NULL AND due_at < now()))::int AS overdue_count
           FROM crm_tasks
          WHERE tenant_id = $1 AND status = 'open'
          GROUP BY contact_id, client_id
       ) t ON t.contact_id = c.id AND t.client_id = c.client_id
       -- The most recently added identity's KIND, as one grouped pass over the spine.
       -- DISTINCT ON inside a grouped subquery rather than a LATERAL per row: this list
       -- pages 50 at a time and a correlated lookup here is the difference between one
       -- index scan and fifty.
       LEFT JOIN (
         SELECT DISTINCT ON (contact_id, client_id)
                contact_id, client_id, kind AS last_kind
           FROM contact_identities
          WHERE tenant_id = $1
          ORDER BY contact_id, client_id, created_at DESC, id DESC
       ) ident ON ident.contact_id = c.id AND ident.client_id = c.client_id
       LEFT JOIN (
         SELECT co.contact_id, cw.client_id,
                MAX(COALESCE(co.last_message_at, co.updated_at)) AS last_conversation_at
           FROM conversations co
           JOIN LATERAL (
             SELECT DISTINCT ON (w.n8n_workflow_id) w.client_id
               FROM workflows w
              WHERE w.tenant_id = co.tenant_id AND w.n8n_workflow_id = co.n8n_workflow_id
              ORDER BY w.n8n_workflow_id, w.last_synced_at DESC NULLS LAST
           ) cw ON true
          WHERE co.tenant_id = $1 AND co.contact_id IS NOT NULL
          GROUP BY co.contact_id, cw.client_id
       ) conv ON conv.contact_id = c.id AND conv.client_id = c.client_id
       -- AT: the contact's origin ad + campaign, via its FIRST (origin) touch. 1:1 joins on an
       -- indexed PK/FK chain (first_touch_id → touch PK → ad PK → campaign PK): no row
       -- multiplication, no N+1 — one pass feeds the Origen column for the whole page.
       LEFT JOIN attribution_touches ft ON ft.id = c.first_touch_id AND ft.tenant_id = c.tenant_id
       LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = c.tenant_id
       LEFT JOIN campaigns camp ON camp.id = ad.campaign_id AND camp.tenant_id = c.tenant_id
       -- PL-2: the contact's pipeline position — its OPEN opportunity if any, else the latest closed.
       LEFT JOIN LATERAL (
         SELECT op.stage, op.status FROM opportunities op
          WHERE op.tenant_id = c.tenant_id AND op.client_id = c.client_id AND op.contact_id = c.id
          ORDER BY (op.status = 'open') DESC, op.created_at DESC, op.id DESC LIMIT 1
       ) opp ON true
      WHERE ${where.join(' AND ')}
      ${orderBy}
      LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    params,
  );
  const hasMore = r.rows.length > pageSize;
  const kept = hasMore ? r.rows.slice(0, pageSize) : r.rows;
  const last = kept[kept.length - 1];
  // No keyset cursor under an OFFSET-only sort — the cursor orders by recency and would mis-page.
  const nextCursor = !offsetOnlySort && hasMore && last ? encodeContactCursor(last.cursor_ts, last.id) : null;

  // THE TOTAL, for numbered pagination. It re-derives the same WHERE from the same
  // params rather than counting a second, hand-written predicate set — two copies of
  // "which contacts match" is how a page count starts disagreeing with its own list.
  //
  // The `t` aggregate is joined because the Tasks facet filters ON it; the appointment,
  // identity and conversation rollups are NOT, because nothing in `where` reads them,
  // and joining them here would make the count several times more expensive than the
  // question deserves. The cursor predicate is excluded for the same reason it must be:
  // a total is about the whole filtered set, not the page's remainder.
  let total: number | undefined;
  if (opts.withTotal) {
    const countWhere = where.filter((w) => !w.startsWith('(c.last_contact_at, c.id) <'));
    const cr = await query<{ n: string }>(
      `SELECT COUNT(*)::text AS n
         FROM contacts c
         LEFT JOIN (
           SELECT contact_id, client_id,
                  COUNT(*)::int AS open_count,
                  (COUNT(*) FILTER (WHERE due_at IS NOT NULL AND due_at < now()))::int AS overdue_count
             FROM crm_tasks
            WHERE tenant_id = $1 AND status = 'open'
            GROUP BY contact_id, client_id
         ) t ON t.contact_id = c.id AND t.client_id = c.client_id
        WHERE ${countWhere.join(' AND ')}`,
      // Only the params the surviving predicates actually reference. The cursor pushes
      // its two values LAST before the limit/offset pair, so dropping the tail is safe
      // precisely because of that ordering — asserted by the slice length below.
      params.slice(0, cursor ? params.length - 4 : params.length - 2),
    );
    total = Number(cr.rows[0]?.n ?? 0);
  }

  // `kept` rows carry the internal cursor_ts; it never reaches the client (the page
  // reads named fields), and `ContactListItem & {cursor_ts}` is assignable to the
  // ContactListItem[] contract.
  return { items: kept, nextCursor, total };
}

/**
 * The contacts-list summary counters, in ONE grouped query over the SAME
 * tenant+client scope (and the same search facet) the list itself uses — so the
 * strip can never disagree with the table, and adding it costs a single bounded
 * round-trip rather than one query per metric or an N+1 over the rows.
 *
 * NOTE the deliberate asymmetry: `total`/stage/owner counters describe the whole
 * FILTERED set (not just the current keyset page), which is what an operator
 * needs from a summary. `overdueTasks` counts CONTACTS carrying ≥1 overdue open
 * task, matching the row-level OVERDUE marker.
 */
export async function summarizeContacts(
  tenantId: string,
  opts: {
    search?: string;
    stage?: ContactStage;
    owner?: string;
    tasks?: ContactTaskFilter;
    clientId?: string | null;
  } = {},
): Promise<ContactsSummary> {
  const params: unknown[] = [tenantId];
  const where: string[] = ['c.tenant_id = $1'];
  if (opts.clientId) {
    params.push(opts.clientId);
    where.push(`c.client_id = $${params.length}`);
  }
  if (opts.stage) {
    params.push(opts.stage);
    where.push(`c.stage = $${params.length}`);
  }
  if (opts.owner === UNASSIGNED_OWNER) {
    where.push('c.assigned_to IS NULL');
  } else if (opts.owner) {
    params.push(opts.owner);
    where.push(`c.assigned_to = $${params.length}`);
  }
  if (opts.tasks === 'open') {
    where.push('COALESCE(t.open_count, 0) > 0');
  } else if (opts.tasks === 'overdue') {
    where.push('COALESCE(t.overdue_count, 0) > 0');
  }
  const search = opts.search?.trim();
  if (search) {
    params.push(`%${search}%`);
    const clauses = [`${CONTACT_SEARCH_DOC} ILIKE $${params.length}`];
    const digits = search.replace(/\D/g, '');
    if (digits.length >= 2 && digits !== search) {
      params.push(`%${digits}%`);
      clauses.push(`${CONTACT_SEARCH_DOC} ILIKE $${params.length}`);
    }
    where.push(`(${clauses.join(' OR ')})`);
  }
  const r = await query<{
    total: string;
    sin_visitas_count: string;
    cliente_count: string;
    recurrente_count: string;
    inactivo_count: string;
    overdue_tasks: string;
    unassigned: string;
  }>(
    // §7 (G-01): counts by the DERIVED customer_type (the old manual stage never auto-advanced).
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE c.customer_type = 'sin_visitas') AS sin_visitas_count,
            COUNT(*) FILTER (WHERE c.customer_type = 'cliente') AS cliente_count,
            COUNT(*) FILTER (WHERE c.customer_type = 'recurrente') AS recurrente_count,
            COUNT(*) FILTER (WHERE c.customer_type = 'inactivo') AS inactivo_count,
            COUNT(*) FILTER (WHERE COALESCE(t.overdue_count, 0) > 0) AS overdue_tasks,
            COUNT(*) FILTER (WHERE c.assigned_to IS NULL) AS unassigned
       FROM contacts c
       LEFT JOIN (
         SELECT contact_id, client_id,
                COUNT(*)::int AS open_count,
                (COUNT(*) FILTER (WHERE due_at IS NOT NULL AND due_at < now()))::int AS overdue_count
           FROM crm_tasks
          WHERE tenant_id = $1 AND status = 'open'
          GROUP BY contact_id, client_id
       ) t ON t.contact_id = c.id AND t.client_id = c.client_id
      WHERE ${where.join(' AND ')}`,
    params,
  );
  const row = r.rows[0];
  return {
    total: Number(row?.total ?? 0),
    sinVisitas: Number(row?.sin_visitas_count ?? 0),
    cliente: Number(row?.cliente_count ?? 0),
    recurrente: Number(row?.recurrente_count ?? 0),
    inactivo: Number(row?.inactivo_count ?? 0),
    overdueTasks: Number(row?.overdue_tasks ?? 0),
    unassigned: Number(row?.unassigned ?? 0),
  };
}

/**
 * Conversations belonging to a contact (for the contact detail view), READ-SIDE
 * DEFENDED by client: only conversations whose CANONICAL workflow (same criterion
 * as the inbox's getConversationForClient — tenant + n8n_workflow_id, most
 * recently synced row wins) belongs to `clientId` are returned. The DB does not
 * guarantee conversations.contact_id stays within one client, so a mislinked
 * cross-client conversation must never surface on another client's contact.
 */
export async function listContactConversations(
  tenantId: string,
  contactId: string,
  clientId: string,
): Promise<Array<{ id: string; n8n_workflow_id: string; conversation_ref: string; mode: string; last_message_at: Date | null }>> {
  // Fail closed on a runtime-missing clientId (the join's cw.client_id = $3
  // would match nothing on NULL anyway; this makes the contract explicit).
  if (!clientId || typeof clientId !== 'string') return [];
  const r = await query(
    `SELECT c.id, c.n8n_workflow_id, c.conversation_ref, c.mode, c.last_message_at
       FROM conversations c
       JOIN LATERAL (
         SELECT DISTINCT ON (w.n8n_workflow_id) w.client_id
           FROM workflows w
          WHERE w.tenant_id = c.tenant_id AND w.n8n_workflow_id = c.n8n_workflow_id
          ORDER BY w.n8n_workflow_id, w.last_synced_at DESC NULLS LAST
       ) cw ON cw.client_id = $3
      WHERE c.tenant_id = $1 AND c.contact_id = $2
      ORDER BY COALESCE(c.last_message_at, c.updated_at) DESC`,
    [tenantId, contactId, clientId],
  );
  return r.rows as Array<{ id: string; n8n_workflow_id: string; conversation_ref: string; mode: string; last_message_at: Date | null }>;
}

/** Attach a conversation to a contact (tenant-scoped, idempotent). */
export async function linkConversationToContact(
  tenantId: string,
  conversationId: string,
  contactId: string,
  client?: PoolClient,
): Promise<void> {
  const run = (text: string, params: unknown[]) =>
    client ? client.query(text, params) : query(text, params);
  await run(
    `UPDATE conversations SET contact_id = $3, updated_at = now()
      WHERE id = $2 AND tenant_id = $1 AND contact_id IS DISTINCT FROM $3`,
    [tenantId, conversationId, contactId],
  );
}

/**
 * Link a conversation to a contact ONLY when it is not already linked (contact_id IS NULL).
 * Unlike linkConversationToContact, it NEVER overwrites an existing link — so a booking can
 * attach a NEW conversation to the customer without re-pointing a conversation that already
 * belongs to someone else (the third-party-booking corruption guard, QA-3). No-op if the
 * conversation is already linked to anyone (including this same contact).
 */
export async function linkConversationToContactIfUnlinked(
  tenantId: string,
  conversationId: string,
  contactId: string,
  client?: PoolClient,
): Promise<void> {
  const run = (text: string, params: unknown[]) =>
    client ? client.query(text, params) : query(text, params);
  await run(
    `UPDATE conversations SET contact_id = $3, updated_at = now()
      WHERE id = $2 AND tenant_id = $1 AND contact_id IS NULL`,
    [tenantId, conversationId, contactId],
  );
}

export interface UpdateContactInput {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  stage?: ContactStage;
  bot_human_mode?: BotHumanMode;
  assigned_to?: string | null;
  messaging_consent?: MessagingConsent;
  consent_source?: string | null;
  do_not_contact?: boolean;
  /** Custom-fields to SET, already validated against the client's field definitions (see
   * validateCustomFieldValues). PARTIAL: these keys are merged into the stored blob; every
   * key NOT named here is preserved. To remove a key, name it in `custom_fields_clear`. */
  custom_fields?: Record<string, unknown>;
  /** Custom-field keys to REMOVE from the stored blob (the caller emptied them). Applied
   * after the merge, so a key can't be both set and cleared. */
  custom_fields_clear?: string[];
}

export async function updateContact(
  tenantId: string,
  id: string,
  patch: UpdateContactInput,
  clientId: string | null,
  actor: ContactWriteActor,
): Promise<ContactRow | null> {
  // SET clause (values only); WHERE params are appended AFTER these in the UPDATE.
  const sets: string[] = [];
  const setParams: unknown[] = [];
  const add = (col: string, val: unknown) => {
    setParams.push(val);
    sets.push(`${col} = $${setParams.length}`);
  };
  if (patch.name !== undefined) add('name', patch.name);
  if (patch.phone !== undefined) add('phone_e164', normalizeE164(patch.phone));
  if (patch.email !== undefined) add('email', patch.email);
  if (patch.stage !== undefined) add('stage', patch.stage);
  if (patch.bot_human_mode !== undefined) add('bot_human_mode', patch.bot_human_mode);
  if (patch.assigned_to !== undefined) add('assigned_to', patch.assigned_to);
  if (patch.do_not_contact !== undefined) add('do_not_contact', patch.do_not_contact);
  if (patch.messaging_consent !== undefined) {
    add('messaging_consent', patch.messaging_consent);
    sets.push('consent_updated_at = now()');
    // consent_source moves with the consent change (null clears it).
    add('consent_source', patch.consent_source ?? null);
  }
  if (patch.custom_fields !== undefined || patch.custom_fields_clear !== undefined) {
    // PARTIAL MERGE — never a destructive replace. Merge the sent keys into the stored
    // blob (`||`), then remove ONLY the keys the caller explicitly cleared (`- text[]`).
    // Keys not mentioned are preserved. A bot enriching one field must never erase another
    // — a silent full-object replace was the data-loss bug this guards against. Atomic in
    // SQL, so concurrent enrichments don't clobber via read-modify-write.
    setParams.push(JSON.stringify(patch.custom_fields ?? {}));
    const setIdx = setParams.length;
    setParams.push(patch.custom_fields_clear ?? []);
    const clearIdx = setParams.length;
    sets.push(`custom_fields = (COALESCE(custom_fields, '{}'::jsonb) || $${setIdx}::jsonb) - $${clearIdx}::text[]`);
  }
  if (sets.length === 0) return getContactById(tenantId, id, clientId);
  sets.push('updated_at = now()');

  // MF-1 item 6: the stage/owner change AND its audit event are written in ONE
  // transaction, so every caller (web actions, machine API, imports) leaves identical
  // history and the audit can never drift from the row. Lock the row, read the old
  // auditable values, update, then record an event only for a field that actually changed.
  return withTransaction(async (client) => {
    const whereSel = ['id = $1', 'tenant_id = $2'];
    const selParams: unknown[] = [id, tenantId];
    if (clientId) { selParams.push(clientId); whereSel.push(`client_id = $${selParams.length}`); }
    const before = (await client.query<ContactRow>(
      `SELECT * FROM contacts WHERE ${whereSel.join(' AND ')} FOR UPDATE`, selParams)).rows[0];
    if (!before) return null;

    const updParams = [...setParams];
    const whereUpd = [`id = $${updParams.length + 1}`, `tenant_id = $${updParams.length + 2}`];
    updParams.push(id, tenantId);
    if (clientId) { updParams.push(clientId); whereUpd.push(`client_id = $${updParams.length}`); }
    const after = (await client.query<ContactRow>(
      `UPDATE contacts SET ${sets.join(', ')} WHERE ${whereUpd.join(' AND ')} RETURNING *`, updParams)).rows[0];
    if (!after) return null;

    if (patch.stage !== undefined && before.stage !== after.stage) {
      await recordCrmActivity(client, {
        tenantId, clientId: after.client_id, contactId: id, eventType: 'stage_changed',
        actorKind: actor.kind, actorUserId: actor.userId, detail: { from: before.stage, to: after.stage },
      });
    }
    if (patch.assigned_to !== undefined && before.assigned_to !== after.assigned_to) {
      await recordCrmActivity(client, {
        tenantId, clientId: after.client_id, contactId: id, eventType: 'owner_changed',
        actorKind: actor.kind, actorUserId: actor.userId, detail: { from: before.assigned_to, to: after.assigned_to },
      });
    }
    return after;
  });
}

/**
 * Delete a contact, tenant + client scoped. Returns false when nothing matched (a
 * foreign id writes nothing rather than 500-ing).
 *
 * A HARD delete, deliberately, and the schema is what makes that safe rather than
 * lossy: contact_identities / contact_notes / contact_tags / crm_tasks all carry
 * ON DELETE CASCADE, while conversations.contact_id and appointments.contact_id are
 * ON DELETE SET NULL — so the person's record goes and the shop's operational history
 * (the chat, the appointments that were actually served) survives, unlinked. Freeing
 * the identities is the point: the number becomes claimable again, so a contact deleted
 * by mistake is re-created intact by the next inbound message through the C-2 spine.
 *
 * NOTE the asymmetry with MERGE, which snapshots into contact_merges before dropping a
 * row. Merge is automatic-ish and reversible-by-design; this one is an explicit human
 * action behind a typed confirmation, so the audit trail is the operator's intent, not
 * a JSON blob nobody will read. `stage = 'archived'` remains the reversible option and
 * is what the form suggests first.
 */
export async function deleteContact(tenantId: string, clientId: string, contactId: string): Promise<boolean> {
  const r = await query(`DELETE FROM contacts WHERE id=$1 AND tenant_id=$2 AND client_id=$3`, [contactId, tenantId, clientId]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * FIX-1 §2: does this contact carry money or pipeline history a HARD delete would destroy?
 * `opportunities.contact_id` is ON DELETE CASCADE (the sale + its stage events would be deleted) and
 * `payments.contact_id` is SET NULL (the payment would be orphaned from the person). The delete action
 * refuses when true — archive (stage='archived') or merge instead, both of which keep the history.
 */
export async function contactHasFinancialHistory(tenantId: string, clientId: string, contactId: string): Promise<boolean> {
  const r = await query<{ has: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM payments WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3
       UNION ALL
       SELECT 1 FROM opportunities WHERE tenant_id=$1 AND client_id=$2 AND contact_id=$3
     ) AS has`,
    [tenantId, clientId, contactId],
  );
  return r.rows[0]?.has ?? false;
}

/**
 * JP-3 — normalize an inbound WhatsApp username: strip a leading "@", trim, collapse the result to
 * nothing if it's empty / a sentinel ("undefined", an unrendered expression) / longer than 64 after
 * trimming. Returns null when there is nothing real to store (the caller then no-ops). DISPLAY ONLY —
 * never a match key.
 */
export function normalizeWhatsappUsername(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const stripped = raw.trim().replace(/^@+/, '').trim();
  if (!stripped || stripped.length > 64 || isSentinelIdentifier(stripped)) return null;
  return stripped;
}

/**
 * JP-3 — record the contact's current WhatsApp username (stored WITHOUT "@"). The username is a
 * DISPLAY/contact-point attribute, NEVER an identity: this only ever runs on an ALREADY-RESOLVED
 * contact (resolved by phone/BSUID), so it can never find, match or merge anyone.
 *
 *  - garbage/sentinel/too-long → no-op (nothing stored).
 *  - same as the stored one → just bump whatsapp_username_seen_at.
 *  - different from a PREVIOUS non-null one → update + bump seen_at + write a 'whatsapp_username_changed'
 *    timeline event ("Cambió su usuario de WhatsApp de @a a @b"), atomically.
 *  - first time (was null) → set it + seen_at, no event (it is not a "change").
 *
 * Returns what happened, for the caller's logging/tests. Tenant + client scoped (a foreign contact
 * id matches nothing → { changed:false }).
 */
export async function setContactWhatsappUsername(
  tenantId: string,
  clientId: string,
  contactId: string,
  rawUsername: string | null | undefined,
  actor: { kind: ActorKind; userId: string | null } = { kind: 'automation', userId: null },
): Promise<{ changed: boolean; from: string | null; to: string | null }> {
  const next = normalizeWhatsappUsername(rawUsername);
  if (next === null) return { changed: false, from: null, to: null };
  return withTransaction(async (client) => {
    const cur = await client.query<{ whatsapp_username: string | null }>(
      `SELECT whatsapp_username FROM contacts WHERE id = $1 AND tenant_id = $2 AND client_id = $3 FOR UPDATE`,
      [contactId, tenantId, clientId],
    );
    if (cur.rows.length === 0) return { changed: false, from: null, to: null };
    const from = cur.rows[0].whatsapp_username;
    if (from === next) {
      // Same handle — just note we saw it again (no timeline noise).
      await client.query(`UPDATE contacts SET whatsapp_username_seen_at = now() WHERE id = $1 AND tenant_id = $2`, [contactId, tenantId]);
      return { changed: false, from, to: next };
    }
    await client.query(
      `UPDATE contacts SET whatsapp_username = $3, whatsapp_username_seen_at = now() WHERE id = $1 AND tenant_id = $2`,
      [contactId, tenantId, next],
    );
    // Only a CHANGE (a previous different handle) is a timeline fact; the first-ever set is silent.
    if (from !== null) {
      await recordCrmActivity(client, {
        tenantId, clientId, contactId,
        eventType: 'whatsapp_username_changed',
        actorUserId: actor.userId,
        actorKind: actor.kind,
        detail: { from, to: next },
      });
    }
    return { changed: true, from, to: next };
  });
}

/** Record messaging consent (STORE-ONLY — never gates anything). Client-aware so the
 * machine booking flow can set it inside its transaction. */
export async function setContactConsent(
  tenantId: string,
  clientId: string,
  contactId: string,
  consent: MessagingConsent,
  source: string | null,
  client?: PoolClient,
): Promise<void> {
  const run = client ? (t: string, p: unknown[]) => client.query(t, p) : (t: string, p: unknown[]) => query(t, p);
  await run(
    `UPDATE contacts SET messaging_consent=$4, consent_updated_at=now(), consent_source=$5, updated_at=now()
      WHERE id=$1 AND tenant_id=$2 AND client_id=$3`,
    [contactId, tenantId, clientId, consent, source],
  );
}
