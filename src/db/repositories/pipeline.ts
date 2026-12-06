import type { PoolClient } from 'pg';
import { NOT_TEST, OPENED_AT, RESOLVED_TOUCH, isUnclosedSql, recordedPaymentSql } from '../../metrics/sql.js';
import { query } from '../client.js';
import type { OriginKind } from './attribution.js';

/**
 * SALES PIPELINE repository (PL-1 §1) — the DATA layer for opportunities. Tenant_id + client_id
 * scoped like every domain repo; both predicates on every query. This module holds the row types,
 * the per-client settings (with safe defaults), and the read helpers. The automatic RULES that
 * compose these (open / reopen / qualify / mark-lost / booking + appointment transitions) live in
 * the engine (PL-1 §2, `src/pipeline/`), which writes each change + its stage event in one
 * transaction. Nothing here names a business, vertical or channel.
 */

/** A sale's lifecycle status. */
export type OpportunityStatus = 'open' | 'won' | 'lost';
/** A sale's funnel position. `paid` exists but is written only by a later payments phase. */
export type OpportunityStage = 'lead' | 'qualified' | 'booked' | 'attended' | 'paid';
/** Why a sale was lost. `lost_note` is required when `otro`. */
export type LostReason = 'precio' | 'horario' | 'no_respondio' | 'no_asistio' | 'otro';

export interface OpportunityRow {
  id: string;
  tenant_id: string;
  client_id: string;
  contact_id: string;
  conversation_id: string | null;
  status: OpportunityStatus;
  stage: OpportunityStage;
  lead_at: Date | null;
  qualified_at: Date | null;
  booked_at: Date | null;
  attended_at: Date | null;
  paid_at: Date | null;
  origin_touch_id: string | null;
  qualified_by: string | null;
  qualification_service: string | null;
  qualification_timeframe: string | null;
  qualification_message_id: string | null;
  qualified_implicitly: boolean;
  lost_reason: LostReason | null;
  lost_note: string | null;
  closed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface OpportunityStageEventRow {
  id: string;
  tenant_id: string;
  client_id: string;
  opportunity_id: string;
  from_stage: OpportunityStage | null;
  to_stage: OpportunityStage | null;
  from_status: OpportunityStatus | null;
  to_status: OpportunityStatus | null;
  actor: string;
  reason: string | null;
  occurred_at: Date;
  created_at: Date;
}

export interface PipelineSettings {
  auto_lost_after_hours: number;
  reopen_window_days: number;
}

/** Column defaults — mirror the migration's `pipeline_settings` DEFAULTs, used when a row is absent. */
export const PIPELINE_SETTINGS_DEFAULTS: PipelineSettings = {
  auto_lost_after_hours: 72,
  reopen_window_days: 30,
};

const OPP_COLUMNS = `
  id, tenant_id, client_id, contact_id, conversation_id, status, stage,
  lead_at, qualified_at, booked_at, attended_at, paid_at, origin_touch_id,
  qualified_by, qualification_service, qualification_timeframe, qualification_message_id,
  qualified_implicitly, lost_reason, lost_note, closed_at, created_at, updated_at`;

const runner = (client?: PoolClient) =>
  client ? <T extends import('pg').QueryResultRow>(sql: string, p: unknown[]) => client.query<T>(sql, p) : query;

/**
 * Per-client pipeline settings, falling back to the column defaults when no row exists. (The
 * migration seeds every existing client, so this COALESCE is belt-and-suspenders for a client
 * created outside that seed.)
 */
export async function getPipelineSettings(tenantId: string, clientId: string, client?: PoolClient): Promise<PipelineSettings> {
  const r = await runner(client)<PipelineSettings>(
    `SELECT auto_lost_after_hours, reopen_window_days FROM pipeline_settings WHERE tenant_id = $1 AND client_id = $2`,
    [tenantId, clientId],
  );
  return r.rows[0] ?? { ...PIPELINE_SETTINGS_DEFAULTS };
}

/** Upsert a client's pipeline settings (PL-2 agency UI). Bounds are enforced by the DB CHECKs. */
export async function setPipelineSettings(
  tenantId: string,
  clientId: string,
  patch: Partial<PipelineSettings>,
): Promise<PipelineSettings> {
  const r = await query<PipelineSettings>(
    `INSERT INTO pipeline_settings (tenant_id, client_id, auto_lost_after_hours, reopen_window_days)
       VALUES ($1, $2, COALESCE($3, ${PIPELINE_SETTINGS_DEFAULTS.auto_lost_after_hours}), COALESCE($4, ${PIPELINE_SETTINGS_DEFAULTS.reopen_window_days}))
     ON CONFLICT (tenant_id, client_id) DO UPDATE
       SET auto_lost_after_hours = COALESCE($3, pipeline_settings.auto_lost_after_hours),
           reopen_window_days = COALESCE($4, pipeline_settings.reopen_window_days),
           updated_at = now()
     RETURNING auto_lost_after_hours, reopen_window_days`,
    [tenantId, clientId, patch.auto_lost_after_hours ?? null, patch.reopen_window_days ?? null],
  );
  return r.rows[0]!;
}

export async function getOpportunityById(tenantId: string, clientId: string, id: string, client?: PoolClient): Promise<OpportunityRow | null> {
  const r = await runner(client)<OpportunityRow>(
    `SELECT ${OPP_COLUMNS} FROM opportunities WHERE id = $1 AND tenant_id = $2 AND client_id = $3`,
    [id, tenantId, clientId],
  );
  return r.rows[0] ?? null;
}

/** The contact's single OPEN opportunity (the partial unique index guarantees at most one), or null. */
export async function getOpenOpportunityForContact(tenantId: string, clientId: string, contactId: string, client?: PoolClient): Promise<OpportunityRow | null> {
  const r = await runner(client)<OpportunityRow>(
    `SELECT ${OPP_COLUMNS} FROM opportunities
      WHERE tenant_id = $1 AND client_id = $2 AND contact_id = $3 AND status = 'open'
      LIMIT 1`,
    [tenantId, clientId, contactId],
  );
  return r.rows[0] ?? null;
}

/** The contact's MOST RECENT opportunity regardless of status (for the reopen decision). */
export async function getLatestOpportunityForContact(tenantId: string, clientId: string, contactId: string, client?: PoolClient): Promise<OpportunityRow | null> {
  const r = await runner(client)<OpportunityRow>(
    `SELECT ${OPP_COLUMNS} FROM opportunities
      WHERE tenant_id = $1 AND client_id = $2 AND contact_id = $3
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [tenantId, clientId, contactId],
  );
  return r.rows[0] ?? null;
}

export async function listOpportunityStageEvents(tenantId: string, opportunityId: string): Promise<OpportunityStageEventRow[]> {
  const r = await query<OpportunityStageEventRow>(
    `SELECT id, tenant_id, client_id, opportunity_id, from_stage, to_stage, from_status, to_status, actor, reason, occurred_at, created_at
       FROM opportunity_stage_events
      WHERE tenant_id = $1 AND opportunity_id = $2
      ORDER BY occurred_at ASC, id ASC`,
    [tenantId, opportunityId],
  );
  return r.rows;
}

// ── PL-2 board / queue / contact reads ─────────────────────────────────────────────

/** A board card: the opportunity + the contact, its origin (via first touch), and the conversation's
 *  last message. All 1:1 joins + one LATERAL (no N+1). `stage_since` is the CURRENT stage's timestamp. */
export interface BoardOpportunityRow {
  id: string;
  contact_id: string;
  conversation_id: string | null;
  status: OpportunityStatus;
  stage: OpportunityStage;
  created_at: Date;
  stage_since: Date | null;
  lost_reason: LostReason | null;
  lost_note: string | null;
  closed_at: Date | null;
  contact_name: string | null;
  contact_channel_user_id: string | null;
  contact_phone_e164: string | null;
  /** The visible WhatsApp username (a display label, never a match key). */
  contact_whatsapp_username: string | null;
  origin_kind: OriginKind | null;
  ad_name: string | null;
  ad_headline: string | null;
  ad_is_test: boolean | null;
  campaign_name: string | null;
  last_sender: string | null;
  last_message_at: Date | null;
  /** JP-6: the recorded payment of this sale (via its appointments). Amount + method only — NEVER
   *  commission. `paid_method` is null when the sale has more than one recorded payment. */
  paid_total: string | null;
  paid_method: string | null;
  // ── JP-7: the next thing to know, per stage (one batched query — no N+1) ──
  /** Lead: a preview of the conversation's last message. */
  last_message_text: string | null;
  /** Calificado: the qualification evidence + who qualified it (raw actor + resolved user name). */
  qualification_service: string | null;
  qualification_timeframe: string | null;
  qualified_by: string | null;
  qualified_by_name: string | null;
  /** Reservó / Asistió: the sale's most recent non-cancelled appointment (time, status, list price). */
  appt_start_at: Date | null;
  appt_status: string | null;
  /** D3: that appointment is «sin cerrar» — still scheduled/confirmed after its service ended. The
   *  sale stays in Reservó, marked «Cita sin cerrar», and its price leaves «valor reservado». */
  appt_unclosed: boolean | null;
  /** The appointment's site timezone (so the card formats its time correctly). */
  appt_tz: string | null;
  /** The appointment's list price (price_snapshot) — only for a viewer with payments.view. */
  appt_list_price: string | null;
  /** JP-9: the appointment id (Confirmar / Cobrar target), its service name, and the artist's name
   *  (for the Reservó/Asistió card lines + the "Recordar" reminder text). */
  appt_id: string | null;
  appt_service: string | null;
  appt_staff_name: string | null;
  /** §5 follow-up: the attended appointment falls in the client's payment-tracking era. When false
   *  (a pre-tracking visit, e.g. a backfilled sale), the board must NOT prompt to collect. */
  appt_payment_tracked: boolean | null;
  /** pipeline-board-2 §4: for a LOST sale, the stage it was in when it was lost (the to_stage of
   *  its latest "→ lost" stage event); null while open/won or when no such event exists. */
  lost_stage: OpportunityStage | null;
}

export interface BoardFilters {
  /** Lead-origin groups expanded to kinds (matches the contacts Origen filter). */
  originKinds?: OriginKind[];
  /** The campaign of the contact's origin ad. */
  campaignId?: string;
  /** The contact's origin ad. */
  adId?: string;
  /** Initiated (COALESCE(lead_at, created_at)) business-time range, [from,to). */
  openedFrom?: string;
  openedTo?: string;
  /** Narrow to one status. Default excludes 'lost' (that is the Perdidos view). */
  status?: OpportunityStatus;
  /** Include opportunities whose origin ad is a TEST ad (excluded by default, like everywhere). */
  includeTest?: boolean;
  /** JP-7: free-text search over the contact's name / phone / @username / channel id. */
  search?: string;
  limit?: number;
}

/**
 * PHASE 1 §2 (B-03): attribute a sale by ITS OWN origin. The attribution touch is resolved
 * per-opportunity as COALESCE(o.origin_touch_id, ct.first_touch_id) — the sale's own origin first,
 * the contact's lifetime first touch only as a fallback (reported by QB5). Every ad/campaign join
 * below is ON this resolved touch, so a returning customer whose new sale came from ad B counts for
 * B even though their first touch was ad A.
 */
export { RESOLVED_TOUCH } from '../../metrics/sql.js';

/**
 * The sale's EFFECTIVE origin kind: when the resolved touch points to an ad, the kind is that ad's
 * (post → meta_post, else meta_ad); otherwise it is the contact's own origin_kind (organic / manual /
 * import / unknown — classifications that have no per-sale touch). Used for the coarse Origen filter
 * and the board card chip so both reflect the sale, not the person.
 */
const EFFECTIVE_ORIGIN_KIND = `CASE WHEN ad.id IS NOT NULL THEN (CASE ad.source_type WHEN 'post' THEN 'meta_post' ELSE 'meta_ad' END) ELSE ct.origin_kind END`;

/** The ONE definition of when an opportunity "entered" the pipeline (the "Entraron: …" period).
 *  lead_at is when the lead arrived; created_at is only when the ROW was written (a backfill or a
 *  late-created sale writes it later). Every period-scoped read — board, Perdidos, the queues, the
 *  cohort strip, campaign cohorts — MUST filter on this, or the strip and the board count a
 *  different set of people for the same month. */
export { OPENED_AT } from '../../metrics/sql.js';

/**
 * PHASE 1 §4: the ONE definition of "test data" on the pipeline, so the board, strip, tabs,
 * earliest-month, the contacts list and the CSV export all hide the same rows by default (toggle:
 * includeTest). A sale/contact is test when its RESOLVED origin is a test ad (ads.is_test — a
 * generated flag on a "TEST-" external_id) OR the contact is literally named "TEST" (a tester's
 * WhatsApp profile name). There is NO is_test flag on contacts, so the exact name is the only
 * contact-level signal — a test contact created organically under a different name cannot be
 * detected and will still show (reported in the §4 notes). IS DISTINCT FROM / IS NOT TRUE keep the
 * predicate null-safe (a null-named, non-ad contact is NOT test). Requires `ad` + `ct` in scope. */
export { NOT_TEST } from '../../metrics/sql.js';

/** Shared row projection for paginated reads, aggregates and authorized off-page details. */
const PIPELINE_BOARD_SELECT = `SELECT o.id, o.contact_id, o.conversation_id, o.status, o.stage, o.created_at, o.lead_at, o.qualified_at, o.booked_at, o.attended_at, o.paid_at, o.lost_reason, o.lost_note, o.closed_at,
            CASE o.stage WHEN 'lead' THEN o.lead_at WHEN 'qualified' THEN o.qualified_at WHEN 'booked' THEN o.booked_at
                         WHEN 'attended' THEN o.attended_at WHEN 'paid' THEN o.paid_at END AS stage_since,
            ct.name AS contact_name, ct.channel_user_id AS contact_channel_user_id, ct.phone_e164 AS contact_phone_e164, ct.whatsapp_username AS contact_whatsapp_username,
            ${EFFECTIVE_ORIGIN_KIND} AS origin_kind,
            ad.name AS ad_name, ad.headline AS ad_headline, ad.is_test AS ad_is_test, camp.name AS campaign_name,
            lm.sender AS last_sender, lm.created_at AS last_message_at, lm.text AS last_message_text,
            pay.paid_total, pay.paid_method,
            o.qualification_service, o.qualification_timeframe, o.qualified_by, qu.name AS qualified_by_name,
            appt.start_at AS appt_start_at, appt.status AS appt_status, appt.price_snapshot AS appt_list_price, appt.tz AS appt_tz,
            ${isUnclosedSql('appt', 'now()')} AS appt_unclosed,
            appt.id AS appt_id, appt.service_name_snapshot AS appt_service, appt.staff_name AS appt_staff_name,
            -- §5 follow-up: is the attended appointment in the client's payment-TRACKING era? A visit
            -- before payments_tracking_started_at (e.g. a pre-tracking backfilled sale) is NOT "pending
            -- collection" — there was no payment system then. Mirrors the agenda (payments.ts).
            (appt.start_at IS NOT NULL AND appt.start_at >= COALESCE(ps.payments_tracking_started_at, cl.created_at)) AS appt_payment_tracked,
            ls.lost_stage
       FROM opportunities o
       JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
       JOIN clients cl ON cl.id = o.client_id AND cl.tenant_id = o.tenant_id
       LEFT JOIN payment_settings ps ON ps.tenant_id = o.tenant_id AND ps.client_id = o.client_id
       LEFT JOIN attribution_touches ft ON ft.id = ${RESOLVED_TOUCH} AND ft.tenant_id = o.tenant_id
       LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = o.tenant_id
       LEFT JOIN campaigns camp ON camp.id = ad.campaign_id AND camp.tenant_id = o.tenant_id
       LEFT JOIN "user" qu ON qu.id = o.qualified_by
       LEFT JOIN LATERAL (
         SELECT hm.sender, hm.created_at, hm.text FROM handoff_messages hm
          WHERE hm.tenant_id = o.tenant_id AND hm.conversation_id = o.conversation_id
          ORDER BY hm.created_at DESC, hm.id DESC LIMIT 1
       ) lm ON true
       LEFT JOIN LATERAL (
         -- The sale's most recent non-cancelled appointment: the upcoming one for a booked sale,
         -- the completed one for an attended/paid sale. Drives the Reservó / Asistió card lines.
         SELECT ap.id, ap.start_at, ap.service_end_at, ap.status, ap.price_snapshot::text AS price_snapshot,
                ap.service_name_snapshot, si.timezone AS tz, st.name AS staff_name
           FROM appointments ap
           JOIN sites si ON si.id = ap.site_id AND si.tenant_id = ap.tenant_id
           LEFT JOIN staff st ON st.id = ap.staff_id AND st.tenant_id = ap.tenant_id
          WHERE ap.tenant_id = o.tenant_id AND ap.opportunity_id = o.id AND ap.status <> 'cancelled'
          ORDER BY ap.start_at DESC, ap.id DESC LIMIT 1
       ) appt ON true
       LEFT JOIN LATERAL (
         -- The recorded payment(s) of this sale, via its appointments. Amount + method only (never
         -- commission); method is null when more than one payment backs the sale.
         SELECT SUM(p.total)::text AS paid_total,
                CASE WHEN count(*) = 1 THEN max(pm.label) END AS paid_method
           FROM appointments ap
           JOIN payments p ON p.appointment_id = ap.id AND p.tenant_id = ap.tenant_id AND ${recordedPaymentSql('p')}
           LEFT JOIN payment_methods pm ON pm.tenant_id = p.tenant_id AND pm.client_id = p.client_id AND pm.key = p.method_key
          WHERE ap.tenant_id = o.tenant_id AND ap.opportunity_id = o.id
       ) pay ON true
       LEFT JOIN LATERAL (
         -- pipeline-board-2 §4: where a lost sale was WHEN it was lost — the stage on its latest
         -- "→ lost" event (every loss path writes one: auto-lost, no-show, manual). Only looked up
         -- for lost rows (index opportunity_stage_events_opportunity_idx).
         SELECT e.to_stage AS lost_stage FROM opportunity_stage_events e
          WHERE o.status = 'lost' AND e.tenant_id = o.tenant_id AND e.opportunity_id = o.id AND e.to_status = 'lost'
          ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1
       ) ls ON true
`;

/** Board opportunities (default: everything NOT lost — the Pipeline columns; pass status='lost' for
 *  the Perdidos view). Test-ad-originated opportunities are excluded unless includeTest. */
export async function listBoardOpportunities(tenantId: string, clientId: string, filters: BoardFilters = {}): Promise<BoardOpportunityRow[]> {
  const params: unknown[] = [tenantId, clientId];
  const where: string[] = ['o.tenant_id = $1', 'o.client_id = $2'];
  if (filters.status) {
    params.push(filters.status);
    where.push(`o.status = $${params.length}`);
  } else {
    where.push(`o.status <> 'lost'`);
  }
  if (filters.originKinds && filters.originKinds.length > 0) {
    params.push(filters.originKinds);
    where.push(`${EFFECTIVE_ORIGIN_KIND} = ANY($${params.length}::text[])`);
  }
  if (filters.campaignId) {
    params.push(filters.campaignId);
    where.push(`ad.campaign_id = $${params.length}`);
  }
  if (filters.adId) {
    params.push(filters.adId);
    where.push(`ft.ad_id = $${params.length}`);
  }
  if (filters.search && filters.search.trim()) {
    params.push(`%${filters.search.trim()}%`);
    const i = params.length;
    where.push(`(ct.name ILIKE $${i} OR ct.phone_e164 ILIKE $${i} OR ct.whatsapp_username ILIKE $${i} OR ct.channel_user_id ILIKE $${i})`);
  }
  if (filters.openedFrom) {
    params.push(filters.openedFrom);
    where.push(`${OPENED_AT} >= $${params.length}::timestamptz`);
  }
  if (filters.openedTo) {
    params.push(filters.openedTo);
    where.push(`${OPENED_AT} < $${params.length}::timestamptz`);
  }
  if (!filters.includeTest) {
    where.push(NOT_TEST); // §4: the one shared test-data definition (see NOT_TEST above)
  }
  params.push(Math.min(Math.max(filters.limit ?? 500, 1), 1000));
  const limitIdx = params.length;
  const r = await query<BoardOpportunityRow>(
    `${PIPELINE_BOARD_SELECT}      WHERE ${where.join(' AND ')}
      ORDER BY o.created_at DESC, o.id DESC
      LIMIT $${limitIdx}`,
    params,
  );
  return r.rows;
}

/** JP-7b §1 — the cohort-funnel filters: the SAME origin/campaign/ad facets as the board (NO
 *  search/status — the cohort is a time group), plus the opened-in window and the test exclusion. */
export interface CohortFilters {
  originKinds?: OriginKind[];
  campaignId?: string;
  adId?: string;
  includeTest?: boolean;
}

/** One cohort's reached-counts (monotonic) + how many were lost, by reason. */
export interface CohortFunnelRow {
  cohort: number;
  reached_qualified: number;
  /** §6 (G-02): the Calificado split. explicit = reached qualified via the qualify step (en
   *  conversación, qualified_implicitly=false); implicit = a direct booking proved intent
   *  (reservaron directo, qualified_implicitly=true). They partition reached_qualified exactly. */
  reached_qualified_explicit: number;
  reached_qualified_implicit: number;
  reached_booked: number;
  reached_attended: number;
  reached_paid: number;
  lost: number;
  lost_precio: number;
  lost_horario: number;
  lost_no_respondio: number;
  lost_no_asistio: number;
  lost_otro: number;
}

/**
 * JP-7b §1 — the COHORT funnel: take the opportunities OPENED in [fromIso, toIso) (opened =
 * COALESCE(lead_at, created_at)), then count how many of THAT SAME group reached each stage AT ANY
 * TIME up to now, from the stage timestamps. Reached is defined as "this stage's timestamp OR any
 * later one is set", so the counts are monotonic (Lead ≥ Calificado ≥ … ≥ Pagó) and every
 * conversion is ≤ 100% — unlike the old snapshot, which divided who is in each column NOW. Lost
 * opportunities stay in the cohort and are counted up to the stage they reached. Honors the same
 * origin/campaign/ad/owner filters + the test-data exclusion.
 */
export async function getCohortFunnel(
  tenantId: string,
  clientId: string,
  filters: CohortFilters,
  fromIso?: string,
  toIso?: string,
): Promise<CohortFunnelRow> {
  const params: unknown[] = [tenantId, clientId];
  const where: string[] = ['o.tenant_id = $1', 'o.client_id = $2'];
  // JP-9b: the opened-in window is OPTIONAL now — "Todo" (no window) counts every opportunity, a
  // rolling window has only a lower bound, a month/custom range has both. (opened = COALESCE(lead_at, created_at).)
  if (fromIso) {
    params.push(fromIso);
    where.push(`${OPENED_AT} >= $${params.length}::timestamptz`);
  }
  if (toIso) {
    params.push(toIso);
    where.push(`${OPENED_AT} < $${params.length}::timestamptz`);
  }
  if (filters.originKinds && filters.originKinds.length > 0) {
    params.push(filters.originKinds);
    where.push(`${EFFECTIVE_ORIGIN_KIND} = ANY($${params.length}::text[])`);
  }
  if (filters.campaignId) {
    params.push(filters.campaignId);
    where.push(`ad.campaign_id = $${params.length}`);
  }
  if (filters.adId) {
    params.push(filters.adId);
    where.push(`ft.ad_id = $${params.length}`);
  }
  if (!filters.includeTest) {
    where.push(NOT_TEST);
  }
  const r = await query<CohortFunnelRow>(
    `SELECT
        count(*)::int AS cohort,
        count(*) FILTER (WHERE o.qualified_at IS NOT NULL OR o.booked_at IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL)::int AS reached_qualified,
        count(*) FILTER (WHERE (o.qualified_at IS NOT NULL OR o.booked_at IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL) AND NOT o.qualified_implicitly)::int AS reached_qualified_explicit,
        count(*) FILTER (WHERE (o.qualified_at IS NOT NULL OR o.booked_at IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL) AND o.qualified_implicitly)::int AS reached_qualified_implicit,
        count(*) FILTER (WHERE o.booked_at IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL)::int AS reached_booked,
        count(*) FILTER (WHERE o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL)::int AS reached_attended,
        count(*) FILTER (WHERE o.paid_at IS NOT NULL)::int AS reached_paid,
        count(*) FILTER (WHERE o.status = 'lost')::int AS lost,
        count(*) FILTER (WHERE o.status = 'lost' AND o.lost_reason = 'precio')::int AS lost_precio,
        count(*) FILTER (WHERE o.status = 'lost' AND o.lost_reason = 'horario')::int AS lost_horario,
        count(*) FILTER (WHERE o.status = 'lost' AND o.lost_reason = 'no_respondio')::int AS lost_no_respondio,
        count(*) FILTER (WHERE o.status = 'lost' AND o.lost_reason = 'no_asistio')::int AS lost_no_asistio,
        count(*) FILTER (WHERE o.status = 'lost' AND o.lost_reason = 'otro')::int AS lost_otro
       FROM opportunities o
       JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
       LEFT JOIN attribution_touches ft ON ft.id = ${RESOLVED_TOUCH} AND ft.tenant_id = o.tenant_id
       LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = o.tenant_id
      WHERE ${where.join(' AND ')}`,
    params,
  );
  return r.rows[0];
}

/** PHASE 1 §1 (B-01): the client's primary-site timezone (the first site created), used to build the
 *  pipeline period boundaries in the business day — exactly as the value dashboard does. Falls back to
 *  America/Bogota when the client has no site yet. */
export async function getClientTimezone(tenantId: string, clientId: string): Promise<string> {
  const r = await query<{ timezone: string }>(
    `SELECT timezone FROM sites WHERE tenant_id = $1 AND client_id = $2 ORDER BY created_at, id LIMIT 1`,
    [tenantId, clientId],
  );
  return r.rows[0]?.timezone ?? 'America/Bogota';
}

/** JP-9: the earliest month that has opportunity data (opened = COALESCE(lead_at, created_at)),
 *  excluding test data — so the cohort month menu runs from here to the current month. Null = none. */
export async function getEarliestCohortMonth(tenantId: string, clientId: string): Promise<Date | null> {
  const r = await query<{ first: Date | null }>(
    `SELECT MIN(${OPENED_AT}) AS first
       FROM opportunities o
       JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
       LEFT JOIN attribution_touches ft ON ft.id = ${RESOLVED_TOUCH} AND ft.tenant_id = o.tenant_id
       LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = o.tenant_id
      WHERE o.tenant_id = $1 AND o.client_id = $2
        AND ${NOT_TEST}`,
    [tenantId, clientId],
  );
  return r.rows[0]?.first ?? null;
}

/**
 * JP-9b §1 — the SAME facets + opened-in window the board uses, so the "Te esperan" / "Sin respuesta"
 * tab counts reflect the current period and filters (they used to ignore every filter). No `status`
 * (these queues are open lead/qualified by definition).
 */
export type QueueFilters = Pick<BoardFilters, 'originKinds' | 'campaignId' | 'adId' | 'search' | 'openedFrom' | 'openedTo' | 'includeTest'>;

export type PipelineTab = 'all' | 'reply' | 'waiting' | 'lost';
export interface PipelinePageFilters extends BoardFilters {
  stage?: OpportunityStage;
  tab?: PipelineTab;
  page?: number;
  pageSize?: number;
  lossReason?: LostReason;
}
export interface PipelineSnapshot {
  total: number;
  open: number;
  won: number;
  lost: number;
  current: Record<OpportunityStage, number>;
  tabs: Record<PipelineTab, number>;
  losses: Record<LostReason, number>;
  /** Aggregate authorization is independent of the per-row payments.view gate. */
  /** booked = «Valor reservado» (upcoming appointments only); unclosed = the list price of the
   *  Reservó sales whose appointment is «sin cerrar» (D3), counted apart and never inside booked. */
  money: { booked: number; attended: number; paid: number; unclosed: number } | null;
  /** D3: Reservó sales whose appointment is «sin cerrar» (a count — no money gate). */
  unclosedBooked: number;
}

const REPLY_PREDICATE = `g.status = 'open' AND g.stage IN ('lead','qualified') AND g.conversation_id IS NOT NULL AND g.last_sender = 'user'`;
const WAITING_PREDICATE = `g.status = 'open' AND g.stage IN ('lead','qualified') AND g.conversation_id IS NOT NULL AND g.last_sender IN ('bot','human_agent') AND g.last_message_at <= now() - interval '24 hours'`;
const BOARD_STAGE_KEYS: OpportunityStage[] = ['lead', 'qualified', 'booked', 'attended', 'paid'];

/** The board column a row of `g` belongs to. pipeline-board-2 §4: a LOST sale sits in the stage it
 *  was in when it was lost (not its current stage field, if that ever drifted); a no-show is always
 *  Reservó (it missed a booked appointment). Open and won sales: their current stage. */
const BOARD_STAGE = `(CASE WHEN g.status = 'lost' THEN (CASE WHEN g.lost_reason = 'no_asistio' THEN 'booked' ELSE COALESCE(g.lost_stage, g.stage) END) ELSE g.stage END)`;

/** The shared scope of the page, the snapshot and every board column: the global facets build `g`,
 *  the tab/status/stage/reason/search narrow it. One builder, so a column can never count or list a
 *  different set than the header and the list view. */
function pipelineScope(tenantId: string, clientId: string, filters: PipelinePageFilters) {
  const params: unknown[] = [tenantId, clientId];
  const globalWhere = ['o.tenant_id = $1', 'o.client_id = $2', ...queueFacetWhere({ ...filters, search: undefined }, params)];
  const cte = `WITH g AS (${PIPELINE_BOARD_SELECT} WHERE ${globalWhere.join(' AND ')})`;
  const tab = filters.tab ?? 'all';
  const local = [tab === 'lost' ? `g.status = 'lost'` : tab === 'reply' ? REPLY_PREDICATE : tab === 'waiting' ? WAITING_PREDICATE : `g.status <> 'lost'`];
  const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
  if (filters.status) local.push(`g.status = ${bind(filters.status)}`);
  if (filters.stage) local.push(`${BOARD_STAGE} = ${bind(filters.stage)}`);
  if (filters.lossReason) local.push(`g.lost_reason = ${bind(filters.lossReason)}`);
  if (filters.search?.trim()) {
    const key = bind(`%${filters.search.trim()}%`);
    local.push(`(g.contact_name ILIKE ${key} OR g.contact_phone_e164 ILIKE ${key} OR g.contact_channel_user_id ILIKE ${key} OR g.contact_whatsapp_username ILIKE ${key})`);
  }
  return { params, cte, tab, bind, narrowed: local.join(' AND ') };
}

/** Complete global aggregates and a deterministic server page. No loaded-row limit contributes
 * to totals. Only global facets change the snapshot; local search/stage/tab/status narrow rows. */
export async function readPipelinePage(tenantId: string, clientId: string, filters: PipelinePageFilters = {}, showRevenue = false) {
  const { params, cte, tab, bind, narrowed } = pipelineScope(tenantId, clientId, filters);
  const money = showRevenue ? `jsonb_build_object(
    'booked',COALESCE(sum(appt_list_price::numeric) FILTER (WHERE status <> 'lost' AND stage = 'booked' AND appt_unclosed IS NOT TRUE),0),
    'unclosed',COALESCE(sum(appt_list_price::numeric) FILTER (WHERE status <> 'lost' AND stage = 'booked' AND appt_unclosed),0),

    'attended',COALESCE(sum(appt_list_price::numeric) FILTER (WHERE status <> 'lost' AND stage = 'attended' AND appt_payment_tracked AND paid_total IS NULL),0),
    'paid',COALESCE(sum(paid_total::numeric),0))` : 'NULL';
  // data-2: 'paid' is «Cobrado de las ventas que entraron» (docs/data/metrics.md, cobrado_cohorte) —
  // every recorded payment of the cohort's sales, any stage, any date, products included; the same
  // figure Campañas shows. Shown on the Pagó step because that is where paid sales sit.
  const count = (predicate: string) => `count(*) FILTER (WHERE ${predicate})::int`;
  const byStage = BOARD_STAGE_KEYS.map(k => `'${k}',${count(`status <> 'lost' AND stage = '${k}'`)}`).join(',');
  const columnCounts = BOARD_STAGE_KEYS.map(k => `'${k}',${count(`(${narrowed}) AND ${BOARD_STAGE} = '${k}'`)}`).join(',');
  const losses = ['precio','horario','no_respondio','no_asistio','otro'].map(k => `'${k}',${count(`status = 'lost' AND lost_reason = '${k}'`)}`).join(',');
  const snapshot = await query<PipelineSnapshot & { local_total: number; columns: Record<OpportunityStage, number> }>(`${cte} SELECT
    count(*)::int AS total, ${count("status = 'open'")} AS open, ${count("status = 'won'")} AS won,
    ${count("status = 'lost'")} AS lost, jsonb_build_object(${byStage}) AS current,
    jsonb_build_object('all',${count("status <> 'lost'")},'reply',${count(REPLY_PREDICATE)},'waiting',${count(WAITING_PREDICATE)},'lost',${count("status = 'lost'")}) AS tabs,
    jsonb_build_object(${losses}) AS losses, ${money} AS money, ${count("status <> 'lost' AND stage = 'booked' AND appt_unclosed")} AS "unclosedBooked", jsonb_build_object(${columnCounts}) AS columns,
    ${count(narrowed)} AS local_total FROM g`, params);
  // `columns` (pipeline-board-2 §1) = each board column's TOTAL under the period, facets, tab, search
  // and stage/status/reason — the header count. Kept OUT of `summary`: local filters never change it.
  const { local_total: total, columns, ...summary } = snapshot.rows[0];
  const pageSize = Math.min(100, Math.max(1, Math.trunc(filters.pageSize ?? 10)));
  const page = Math.max(1, Math.min(Math.max(1, Math.trunc(filters.page ?? 1)), Math.ceil(total / pageSize) || 1));
  const limit = bind(pageSize), offset = bind((page - 1) * pageSize);
  const order = tab === 'reply' || tab === 'waiting' ? 'g.last_message_at ASC, g.id ASC' : "CASE WHEN g.status = 'open' AND g.last_sender = 'user' AND g.stage IN ('lead','qualified') THEN 0 ELSE 1 END, COALESCE(g.lead_at,g.created_at) DESC, g.id DESC";
  const rows = await query<BoardOpportunityRow>(`${cte} SELECT g.* FROM g WHERE ${narrowed} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`, params);
  return { summary, columns, rows: rows.rows, total, page, pageSize };
}

/** pipeline-board-2 §1: a board column loads 20 sales at a time. */
export const PIPELINE_COLUMN_PAGE_SIZE = 20;

/** The keyset position after the last row a column has shown. `ts` is Postgres' own text form of
 *  the sort timestamp (microseconds intact — a JS Date would truncate them and skip/duplicate rows
 *  that share a millisecond). */
export interface PipelineColumnCursor { prio: number; ts: string; id: string }

const CURSOR_TS = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)?$/;
const CURSOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodePipelineColumnCursor(c: PipelineColumnCursor): string {
  return Buffer.from(JSON.stringify([c.prio, c.ts, c.id]), 'utf8').toString('base64url');
}

/** Opaque cursor → position; anything malformed is null (the caller treats it as "first page"). */
export function decodePipelineColumnCursor(raw: string | null | undefined): PipelineColumnCursor | null {
  if (!raw || raw.length > 200) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(v) || v.length !== 3) return null;
    const [prio, ts, id] = v;
    if ((prio !== 0 && prio !== 1) || typeof ts !== 'string' || !CURSOR_TS.test(ts) || typeof id !== 'string' || !CURSOR_ID.test(id)) return null;
    return { prio, ts, id };
  } catch {
    return null;
  }
}

/**
 * pipeline-board-2 §1: ONE board column, keyset-paginated on the column's existing order — the
 * same order the list uses (customer-waiting first, then newest initiated; the attention tabs:
 * longest wait first), with `id` as the tiebreaker so equal timestamps never skip or repeat a row.
 * Same scope as `readPipelinePage`, so the rows add up to `summary.columns[stage]`.
 */
export async function listPipelineColumn(
  tenantId: string,
  clientId: string,
  filters: PipelinePageFilters,
  stage: OpportunityStage,
  cursor: PipelineColumnCursor | null = null,
  limit = PIPELINE_COLUMN_PAGE_SIZE,
): Promise<{ rows: BoardOpportunityRow[]; nextCursor: string | null }> {
  const { cte, tab, bind, narrowed, params } = pipelineScope(tenantId, clientId, filters);
  const queue = tab === 'reply' || tab === 'waiting';
  const prio = queue ? '0' : `CASE WHEN g.status = 'open' AND g.last_sender = 'user' AND g.stage IN ('lead','qualified') THEN 0 ELSE 1 END`;
  const ts = queue ? 'g.last_message_at' : 'COALESCE(g.lead_at, g.created_at)';
  const cmp = queue ? '>' : '<';
  const dir = queue ? 'ASC' : 'DESC';
  const where = [`${narrowed}`, `${BOARD_STAGE} = ${bind(stage)}`];
  const outer: string[] = [];
  if (cursor) {
    const p = bind(cursor.prio), t = bind(cursor.ts), i = bind(cursor.id);
    outer.push(`(c.sort_prio > ${p}::int OR (c.sort_prio = ${p}::int AND (c.sort_ts, c.id) ${cmp} (${t}::timestamptz, ${i}::uuid)))`);
  }
  const size = Math.min(100, Math.max(1, Math.trunc(limit)));
  const r = await query<BoardOpportunityRow & { sort_prio: number; sort_ts: Date; sort_ts_text: string }>(
    `${cte}, c AS (SELECT g.*, ${prio} AS sort_prio, ${ts} AS sort_ts FROM g WHERE ${where.join(' AND ')})
     SELECT c.*, c.sort_ts::text AS sort_ts_text FROM c ${outer.length ? `WHERE ${outer.join(' AND ')}` : ''}
      ORDER BY c.sort_prio ASC, c.sort_ts ${dir}, c.id ${dir} LIMIT ${bind(size + 1)}`,
    params,
  );
  const more = r.rows.length > size;
  const page = more ? r.rows.slice(0, size) : r.rows;
  const last = page.at(-1);
  const nextCursor = more && last ? encodePipelineColumnCursor({ prio: last.sort_prio, ts: last.sort_ts_text, id: last.id }) : null;
  return { rows: page.map(({ sort_prio: _prio, sort_ts: _ts, sort_ts_text: _text, ...row }) => row), nextCursor };
}

/** A deep-linked sale need not be on the visible page or inside its global filters. Tenant and
 * client are still mandatory; the route enforces pipeline.view before making this call. */
export async function getPipelineBoardDetail(tenantId: string, clientId: string, id: string): Promise<BoardOpportunityRow | null> {
  const r = await query<BoardOpportunityRow>(`${PIPELINE_BOARD_SELECT} WHERE o.tenant_id = $1 AND o.client_id = $2 AND o.id = $3`, [tenantId, clientId, id]);
  return r.rows[0] ?? null;
}

/** The facet/window predicates shared by both queues — appends to `params` (which already holds
 *  tenant_id = $1, client_id = $2) and returns the SQL fragments. Mirrors `listBoardOpportunities`. */
function queueFacetWhere(filters: QueueFilters, params: unknown[]): string[] {
  const where: string[] = [];
  if (filters.originKinds && filters.originKinds.length > 0) {
    params.push(filters.originKinds);
    where.push(`${EFFECTIVE_ORIGIN_KIND} = ANY($${params.length}::text[])`);
  }
  if (filters.campaignId) {
    params.push(filters.campaignId);
    where.push(`ad.campaign_id = $${params.length}`);
  }
  if (filters.adId) {
    params.push(filters.adId);
    where.push(`ft.ad_id = $${params.length}`);
  }
  if (filters.search && filters.search.trim()) {
    params.push(`%${filters.search.trim()}%`);
    const i = params.length;
    where.push(`(ct.name ILIKE $${i} OR ct.phone_e164 ILIKE $${i} OR ct.whatsapp_username ILIKE $${i} OR ct.channel_user_id ILIKE $${i})`);
  }
  if (filters.openedFrom) {
    params.push(filters.openedFrom);
    where.push(`${OPENED_AT} >= $${params.length}::timestamptz`);
  }
  if (filters.openedTo) {
    params.push(filters.openedTo);
    where.push(`${OPENED_AT} < $${params.length}::timestamptz`);
  }
  if (!filters.includeTest) {
    where.push(NOT_TEST);
  }
  return where;
}

/** The ad-origin joins the facet filters need (origin ad / campaign / test flag). The touch is
 *  resolved per-sale (§2) so the queues attribute the same way as the board. */
const QUEUE_ORIGIN_JOINS = `
       LEFT JOIN attribution_touches ft ON ft.id = ${RESOLVED_TOUCH} AND ft.tenant_id = o.tenant_id
       LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = o.tenant_id`;

/** The "sin respuesta del negocio" queue: OPEN lead/qualified opportunities whose conversation's
 *  last message is from the CUSTOMER (PL-1 never auto-loses these). Longest wait first. */
export interface AwaitingReplyRow {
  id: string;
  contact_id: string;
  conversation_id: string | null;
  conversation_ref: string | null;
  stage: OpportunityStage;
  contact_name: string | null;
  contact_channel_user_id: string | null;
  contact_phone_e164: string | null;
  last_message_at: Date;
}
export async function listAwaitingBusinessReply(tenantId: string, clientId: string, filters: QueueFilters = {}, limit = 200): Promise<AwaitingReplyRow[]> {
  const params: unknown[] = [tenantId, clientId];
  const facet = queueFacetWhere(filters, params);
  params.push(Math.min(Math.max(limit, 1), 500));
  const limitIdx = params.length;
  const r = await query<AwaitingReplyRow>(
    `SELECT o.id, o.contact_id, o.conversation_id, cv.conversation_ref, o.stage,
            ct.name AS contact_name, ct.channel_user_id AS contact_channel_user_id, ct.phone_e164 AS contact_phone_e164,
            lm.created_at AS last_message_at
       FROM opportunities o
       JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
       LEFT JOIN conversations cv ON cv.id = o.conversation_id AND cv.tenant_id = o.tenant_id${QUEUE_ORIGIN_JOINS}
       JOIN LATERAL (
         SELECT hm.sender, hm.created_at FROM handoff_messages hm
          WHERE hm.tenant_id = o.tenant_id AND hm.conversation_id = o.conversation_id
          ORDER BY hm.created_at DESC, hm.id DESC LIMIT 1
       ) lm ON true
      WHERE o.tenant_id = $1 AND o.client_id = $2 AND o.status = 'open' AND o.stage IN ('lead','qualified')
        AND o.conversation_id IS NOT NULL AND lm.sender = 'user'${facet.length ? `\n        AND ${facet.join(' AND ')}` : ''}
      ORDER BY lm.created_at ASC, o.id ASC
      LIMIT $${limitIdx}`,
    params,
  );
  return r.rows;
}

/**
 * JP-9: the "Sin respuesta" follow-up queue — open Lead/Calificado sales where the BUSINESS spoke
 * last and the customer has not replied for ≥ SIN_RESPUESTA_HOURS. These are follow-up candidates
 * BEFORE the 72 h auto-lost sweep. Distinct from "Te esperan" (where the CUSTOMER spoke last and the
 * business owes the reply). Longest-waiting first.
 */
export const SIN_RESPUESTA_HOURS = 24;
export async function listNeedsFollowup(tenantId: string, clientId: string, filters: QueueFilters = {}, limit = 200): Promise<AwaitingReplyRow[]> {
  const params: unknown[] = [tenantId, clientId];
  const facet = queueFacetWhere(filters, params);
  params.push(SIN_RESPUESTA_HOURS);
  const hoursIdx = params.length;
  params.push(Math.min(Math.max(limit, 1), 500));
  const limitIdx = params.length;
  const r = await query<AwaitingReplyRow>(
    `SELECT o.id, o.contact_id, o.conversation_id, cv.conversation_ref, o.stage,
            ct.name AS contact_name, ct.channel_user_id AS contact_channel_user_id, ct.phone_e164 AS contact_phone_e164,
            lm.created_at AS last_message_at
       FROM opportunities o
       JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
       LEFT JOIN conversations cv ON cv.id = o.conversation_id AND cv.tenant_id = o.tenant_id${QUEUE_ORIGIN_JOINS}
       JOIN LATERAL (
         SELECT hm.sender, hm.created_at FROM handoff_messages hm
          WHERE hm.tenant_id = o.tenant_id AND hm.conversation_id = o.conversation_id
          ORDER BY hm.created_at DESC, hm.id DESC LIMIT 1
       ) lm ON true
      WHERE o.tenant_id = $1 AND o.client_id = $2 AND o.status = 'open' AND o.stage IN ('lead','qualified')
        AND o.conversation_id IS NOT NULL
        AND lm.sender IN ('bot','human_agent')
        AND lm.created_at <= now() - make_interval(hours => $${hoursIdx}::int)${facet.length ? `\n        AND ${facet.join(' AND ')}` : ''}
      ORDER BY lm.created_at ASC, o.id ASC
      LIMIT $${limitIdx}`,
    params,
  );
  return r.rows;
}

/** Every opportunity for a contact, newest first — the contact record's current + past sales. */
export async function listContactOpportunities(tenantId: string, clientId: string, contactId: string): Promise<OpportunityRow[]> {
  const r = await query<OpportunityRow>(
    `SELECT ${OPP_COLUMNS} FROM opportunities
      WHERE tenant_id = $1 AND client_id = $2 AND contact_id = $3
      ORDER BY created_at DESC, id DESC`,
    [tenantId, clientId, contactId],
  );
  return r.rows;
}

/** Compact origin + pipeline position for one contact — the Inbox conversation header (§6). */
export interface InboxContactPipeline {
  origin_kind: OriginKind | null;
  ad_name: string | null;
  ad_headline: string | null;
  ad_is_test: boolean | null;
  campaign_name: string | null;
  opp_stage: OpportunityStage | null;
  opp_status: OpportunityStatus | null;
}
export async function getInboxContactPipeline(tenantId: string, clientId: string, contactId: string): Promise<InboxContactPipeline | null> {
  const r = await query<InboxContactPipeline>(
    `SELECT ct.origin_kind, ad.name AS ad_name, ad.headline AS ad_headline, ad.is_test AS ad_is_test, camp.name AS campaign_name,
            opp.stage AS opp_stage, opp.status AS opp_status
       FROM contacts ct
       LEFT JOIN attribution_touches ft ON ft.id = ct.first_touch_id AND ft.tenant_id = ct.tenant_id
       LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = ct.tenant_id
       LEFT JOIN campaigns camp ON camp.id = ad.campaign_id AND camp.tenant_id = ct.tenant_id
       LEFT JOIN LATERAL (
         SELECT op.stage, op.status FROM opportunities op
          WHERE op.tenant_id = ct.tenant_id AND op.client_id = ct.client_id AND op.contact_id = ct.id
          ORDER BY (op.status = 'open') DESC, op.created_at DESC, op.id DESC LIMIT 1
       ) opp ON true
      WHERE ct.id = $3 AND ct.tenant_id = $1 AND ct.client_id = $2`,
    [tenantId, clientId, contactId],
  );
  return r.rows[0] ?? null;
}

/** Appointments linked to an opportunity (for the contact record card). */
export interface OpportunityAppointmentRow {
  id: string;
  start_at: Date;
  status: string;
  service_name_snapshot: string;
}
/** JP-7 drawer: the recorded payment(s) of a sale, via its appointments. Amount + method only —
 *  never commission. `method` is null when more than one payment backs it. null when none recorded. */
export async function getOpportunityPaymentSummary(tenantId: string, opportunityId: string): Promise<{ total: string; method: string | null } | null> {
  const r = await query<{ total: string | null; method: string | null }>(
    `SELECT SUM(p.total)::text AS total, CASE WHEN count(*) = 1 THEN max(pm.label) END AS method
       FROM appointments a
       JOIN payments p ON p.appointment_id = a.id AND p.tenant_id = a.tenant_id AND ${recordedPaymentSql('p')}
       LEFT JOIN payment_methods pm ON pm.tenant_id = p.tenant_id AND pm.client_id = p.client_id AND pm.key = p.method_key
      WHERE a.tenant_id = $1 AND a.opportunity_id = $2`,
    [tenantId, opportunityId],
  );
  return r.rows[0]?.total ? { total: r.rows[0].total, method: r.rows[0].method } : null;
}

export async function listOpportunityAppointments(tenantId: string, opportunityId: string): Promise<OpportunityAppointmentRow[]> {
  const r = await query<OpportunityAppointmentRow>(
    `SELECT id, start_at, status, service_name_snapshot FROM appointments
      WHERE tenant_id = $1 AND opportunity_id = $2 ORDER BY start_at DESC`,
    [tenantId, opportunityId],
  );
  return r.rows;
}
