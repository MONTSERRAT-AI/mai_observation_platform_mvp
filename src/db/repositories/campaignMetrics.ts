import { query } from '../client.js';
import { NOT_TEST, RESOLVED_TOUCH, SIN_RESPUESTA_HOURS } from './pipeline.js';

/**
 * PHASE 4 §2 — CAMPAIGN PERFORMANCE reads. Money-agnostic (the caller decides who sees ventas and
 * spend). Every definition is the pipeline's, reused — not re-derived:
 *
 *  COHORT   = opportunities OPENED in [from, to) — opened = COALESCE(lead_at, created_at), exactly
 *             like getCohortFunnel — whose OWN origin (RESOLVED_TOUCH: the sale's origin touch, the
 *             contact's first touch only as a fallback) is an ad of the campaign. Test data excluded
 *             with the ONE shared NOT_TEST definition.
 *  REACHED  = a stage's timestamp OR any later one is set (monotonic: leads ≥ calificados ≥ … ≥ pagos,
 *             never above 100%), identical to the pipeline strip.
 *  VENTAS   = SUM(payments.total) of RECORDED payments on the appointments linked to those sales
 *             (cobrado, never the list price; a voided payment never counts). Same path the board's
 *             paid_total and the drawer use (appointments.opportunity_id).
 *  SIN RESPUESTA DEL NEGOCIO = cohort sales that never reached Reserva and whose conversation's LAST
 *             message is from the customer (nobody answered after it).
 *  DEJARON DE RESPONDER = cohort sales that never reached Reserva and whose conversation's last
 *             message is from the business (bot or person) at least SIN_RESPUESTA_HOURS ago.
 *  SPEND    = Σ amount × (the share of that Monday–Sunday business-tz week inside [from, to)), so a
 *             week straddling two months is split between them by days.
 */

export interface CohortWindow {
  /** ISO instants; either side omitted = unbounded. */
  fromIso?: string;
  toIso?: string;
}

export interface CampaignCohortRow {
  /** null = leads from ads that have no campaign assigned. */
  campaign_id: string | null;
  /** Monday of the local week ("YYYY-MM-DD") when grouped by week; else null. */
  week: string | null;
  leads: number;
  reached_qualified: number;
  reached_booked: number;
  reached_attended: number;
  reached_paid: number;
  /** Recorded payments of the cohort, as numeric text ("0" when none). */
  ventas: string;
  sin_respuesta: number;
  dejaron_de_responder: number;
}

const REACHED_Q = `(c.qualified_at IS NOT NULL OR c.booked_at IS NOT NULL OR c.attended_at IS NOT NULL OR c.paid_at IS NOT NULL)`;
const REACHED_B = `(c.booked_at IS NOT NULL OR c.attended_at IS NOT NULL OR c.paid_at IS NOT NULL)`;
const REACHED_A = `(c.attended_at IS NOT NULL OR c.paid_at IS NOT NULL)`;

/**
 * The campaign cohorts — one row per campaign (and per local week when `byWeekTz` is given). Only
 * sales whose resolved origin is an AD are included (organic/manual/unknown have no campaign).
 */
export async function campaignCohorts(
  tenantId: string,
  clientId: string,
  window: CohortWindow,
  opts: { campaignId?: string; byWeekTz?: string; includeTest?: boolean } = {},
): Promise<CampaignCohortRow[]> {
  const params: unknown[] = [tenantId, clientId, SIN_RESPUESTA_HOURS];
  const where: string[] = ['o.tenant_id = $1', 'o.client_id = $2', 'ad.id IS NOT NULL'];
  if (window.fromIso) {
    params.push(window.fromIso);
    where.push(`COALESCE(o.lead_at, o.created_at) >= $${params.length}::timestamptz`);
  }
  if (window.toIso) {
    params.push(window.toIso);
    where.push(`COALESCE(o.lead_at, o.created_at) < $${params.length}::timestamptz`);
  }
  if (opts.campaignId) {
    params.push(opts.campaignId);
    where.push(`ad.campaign_id = $${params.length}`);
  }
  if (!opts.includeTest) where.push(NOT_TEST);
  let weekExpr = 'NULL::text';
  if (opts.byWeekTz) {
    params.push(opts.byWeekTz);
    // date_trunc('week') on the LOCAL wall clock = the local Monday.
    weekExpr = `to_char(date_trunc('week', COALESCE(o.lead_at, o.created_at) AT TIME ZONE $${params.length}), 'YYYY-MM-DD')`;
  }
  const r = await query<CampaignCohortRow>(
    `WITH cohort AS (
       SELECT o.id, o.tenant_id, o.conversation_id, ad.campaign_id, ${weekExpr} AS week,
              o.qualified_at, o.booked_at, o.attended_at, o.paid_at
         FROM opportunities o
         JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
         LEFT JOIN attribution_touches ft ON ft.id = ${RESOLVED_TOUCH} AND ft.tenant_id = o.tenant_id
         LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = o.tenant_id
        WHERE ${where.join(' AND ')}
     )
     SELECT c.campaign_id, c.week,
            count(*)::int AS leads,
            count(*) FILTER (WHERE ${REACHED_Q})::int AS reached_qualified,
            count(*) FILTER (WHERE ${REACHED_B})::int AS reached_booked,
            count(*) FILTER (WHERE ${REACHED_A})::int AS reached_attended,
            count(*) FILTER (WHERE c.paid_at IS NOT NULL)::int AS reached_paid,
            COALESCE(SUM(pay.total), 0)::text AS ventas,
            count(*) FILTER (WHERE NOT ${REACHED_B} AND lm.sender = 'user')::int AS sin_respuesta,
            count(*) FILTER (WHERE NOT ${REACHED_B} AND lm.sender IN ('bot', 'human_agent')
                                   AND lm.created_at <= now() - make_interval(hours => $3::int))::int AS dejaron_de_responder
       FROM cohort c
       LEFT JOIN LATERAL (
         SELECT SUM(p.total) AS total
           FROM appointments ap
           JOIN payments p ON p.appointment_id = ap.id AND p.tenant_id = ap.tenant_id AND p.status = 'recorded'
          WHERE ap.tenant_id = c.tenant_id AND ap.opportunity_id = c.id
       ) pay ON true
       LEFT JOIN LATERAL (
         SELECT hm.sender, hm.created_at FROM handoff_messages hm
          WHERE hm.tenant_id = c.tenant_id AND hm.conversation_id = c.conversation_id
          ORDER BY hm.created_at DESC, hm.id DESC LIMIT 1
       ) lm ON c.conversation_id IS NOT NULL
      GROUP BY c.campaign_id, c.week
      ORDER BY c.week NULLS FIRST, c.campaign_id NULLS LAST`,
    params,
  );
  return r.rows;
}

export interface CampaignSpendRow {
  campaign_id: string;
  /** Monday "YYYY-MM-DD" when grouped by week; else null. */
  week: string | null;
  /** The full amount of the week(s) (numeric text). */
  amount: string;
  /** The part of it inside the window (prorated by time), rounded to cents (numeric text). */
  in_window: string;
}

/**
 * Live spend per campaign (and per week when `byWeek`) overlapping [from, to), with the in-window
 * share prorated by time over each Monday–Sunday week in `tz`.
 */
export async function campaignSpendInWindow(
  tenantId: string,
  clientId: string,
  tz: string,
  window: CohortWindow,
  opts: { campaignId?: string; byWeek?: boolean } = {},
): Promise<CampaignSpendRow[]> {
  const params: unknown[] = [tenantId, clientId, tz, window.fromIso ?? null, window.toIso ?? null];
  const where = ['e.tenant_id = $1', 'e.client_id = $2', 'e.deleted_at IS NULL'];
  if (opts.campaignId) {
    params.push(opts.campaignId);
    where.push(`e.campaign_id = $${params.length}`);
  }
  const weekCol = opts.byWeek ? `to_char(x.week_start, 'YYYY-MM-DD')` : 'NULL::text';
  const r = await query<CampaignSpendRow>(
    `WITH x AS (
       SELECT e.campaign_id, e.week_start, e.amount,
              (e.week_start::timestamp AT TIME ZONE $3) AS ws,
              ((e.week_start + 7)::timestamp AT TIME ZONE $3) AS we
         FROM campaign_spend_entries e
        WHERE ${where.join(' AND ')}
     )
     SELECT x.campaign_id, ${weekCol} AS week,
            SUM(x.amount)::text AS amount,
            ROUND(SUM(x.amount * EXTRACT(EPOCH FROM (LEAST(x.we, COALESCE($5::timestamptz, 'infinity')) - GREATEST(x.ws, COALESCE($4::timestamptz, '-infinity'))))
                                / EXTRACT(EPOCH FROM (x.we - x.ws))), 2)::text AS in_window
       FROM x
      WHERE x.we > COALESCE($4::timestamptz, '-infinity') AND x.ws < COALESCE($5::timestamptz, 'infinity')
      GROUP BY x.campaign_id, ${weekCol}
      ORDER BY 2 NULLS FIRST, 1`,
    params,
  );
  return r.rows;
}

/** The earliest live spend week of the client (for an unbounded period's weekly table). */
export async function earliestSpendWeek(tenantId: string, clientId: string, campaignId?: string): Promise<string | null> {
  const r = await query<{ w: string | null }>(
    `SELECT to_char(MIN(week_start), 'YYYY-MM-DD') AS w FROM campaign_spend_entries
      WHERE tenant_id = $1 AND client_id = $2 AND deleted_at IS NULL ${campaignId ? 'AND campaign_id = $3' : ''}`,
    campaignId ? [tenantId, clientId, campaignId] : [tenantId, clientId],
  );
  return r.rows[0]?.w ?? null;
}

/**
 * The three instants after which the metrics are fully instrumented for this client, DERIVED from
 * its own data (nothing hardcoded per business):
 *  - attribution: attribution_settings.tracking_started_at (null = tracking never started);
 *  - bot qualification: the first sale the bot qualified (null = the bot never qualified one);
 *  - payments: payment_settings.payments_tracking_started_at, else the client's created_at.
 */
export interface InstrumentationDates {
  attribution: Date | null;
  bot_qualification: Date | null;
  payments: Date | null;
}
export async function getInstrumentationDates(tenantId: string, clientId: string): Promise<InstrumentationDates> {
  const r = await query<InstrumentationDates>(
    `SELECT (SELECT a.tracking_started_at FROM attribution_settings a WHERE a.tenant_id = c.tenant_id AND a.client_id = c.id) AS attribution,
            (SELECT MIN(o.qualified_at) FROM opportunities o
              WHERE o.tenant_id = c.tenant_id AND o.client_id = c.id AND o.qualified_by = 'bot') AS bot_qualification,
            COALESCE((SELECT ps.payments_tracking_started_at FROM payment_settings ps WHERE ps.tenant_id = c.tenant_id AND ps.client_id = c.id), c.created_at) AS payments
       FROM clients c
      WHERE c.tenant_id = $1 AND c.id = $2`,
    [tenantId, clientId],
  );
  return r.rows[0] ?? { attribution: null, bot_qualification: null, payments: null };
}
