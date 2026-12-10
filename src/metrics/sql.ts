/**
 * data-2 — THE SQL vocabulary of the metrics layer (docs/data/metrics.md). Every results query —
 * Ventas, Ocupación, Valor de la automatización, the Pipeline summary, Campañas — builds its
 * universe, its test-data exclusion, its status buckets and its money from THESE fragments, never
 * from its own copy. test/unit/metricsContract.test.ts fails if a metrics query outside this module
 * writes its own `'TEST'` rule or its own `status = 'recorded'` money filter.
 *
 * Fragments are plain SQL text with fixed aliases (documented per fragment). Values are ALWAYS bound
 * parameters; a fragment that needs one takes the placeholder text (e.g. "$3") from the caller.
 */

import { BOT_VALUE, BOT_VALUES, botValueSql } from '../scheduling/botValues.js';

/* ───────────────────────────────────────────────────────────────── test data ── */

/**
 * The ONE test-data rule (BUG-2). A record is test when its RESOLVED origin is a test ad
 * (ads.is_test — a generated flag on a "TEST-" external id) OR its contact is literally named
 * "TEST" (a tester's WhatsApp profile name). There is no is_test flag on contacts, so the exact
 * name is the only contact-level signal. Null-safe: a record with no ad and no contact is NOT test
 * (a walk-in without a contact counts).
 */
export function notTestSql(alias: { ad: string; contact: string }): string {
  return `((${alias.ad}.is_test IS NOT TRUE) AND (upper(btrim(${alias.contact}.name)) IS DISTINCT FROM 'TEST'))`;
}

/** The rule over the Pipeline's aliases (`ad` = the sale's resolved-touch ad, `ct` = its contact). */
export const NOT_TEST = notTestSql({ ad: 'ad', contact: 'ct' });

/**
 * The sale's resolved origin touch: its own origin touch, the contact's first touch only as a
 * fallback. Needs `o` (opportunities) and `ct` (contacts).
 */
export const RESOLVED_TOUCH = `COALESCE(o.origin_touch_id, ct.first_touch_id)`;

/**
 * The joins that put an APPOINTMENT in front of the test rule: its contact (`mct`), its sale
 * (`mopp`) and the ad of the resolved touch (`mad`) — the same touch the Pipeline resolves for that
 * sale, or the contact's first touch for an appointment without a sale. Pair with APPT_NOT_TEST.
 */
export function appointmentTestJoins(a: string): string {
  return `LEFT JOIN contacts mct ON mct.id = ${a}.contact_id AND mct.tenant_id = ${a}.tenant_id
       LEFT JOIN opportunities mopp ON mopp.id = ${a}.opportunity_id AND mopp.tenant_id = ${a}.tenant_id
       LEFT JOIN attribution_touches mtouch ON mtouch.id = COALESCE(mopp.origin_touch_id, mct.first_touch_id) AND mtouch.tenant_id = ${a}.tenant_id
       LEFT JOIN ads mad ON mad.id = mtouch.ad_id AND mad.tenant_id = ${a}.tenant_id`;
}
export const APPT_NOT_TEST = notTestSql({ ad: 'mad', contact: 'mct' });

/**
 * The rule for a CONTACT on its own (the contacts list, webhook snapshots): named «TEST», or its
 * first touch is a test ad. Self-contained (no joins in the caller). `ct` = a contacts alias.
 */
export function contactNotTestWhere(ct: string): string {
  return `(upper(btrim(${ct}.name)) IS DISTINCT FROM 'TEST'
        AND NOT EXISTS (SELECT 1 FROM attribution_touches ctt JOIN ads cad ON cad.id = ctt.ad_id
                         WHERE ctt.id = ${ct}.first_touch_id AND cad.is_test IS TRUE))`;
}

/**
 * The same rule as a self-contained WHERE predicate on an appointment alias (no joins needed in the
 * caller): for queries whose shape is fixed (the value dashboard's validated SQL, the occupancy
 * rollup). Semantics are identical to appointmentTestJoins + APPT_NOT_TEST (tested).
 */
export function appointmentNotTestWhere(a: string): string {
  return `NOT EXISTS (
         SELECT 1 FROM (VALUES (1)) AS tx(one)
           LEFT JOIN contacts tct ON tct.id = ${a}.contact_id AND tct.tenant_id = ${a}.tenant_id
           LEFT JOIN opportunities topp ON topp.id = ${a}.opportunity_id AND topp.tenant_id = ${a}.tenant_id
           LEFT JOIN attribution_touches ttch ON ttch.id = COALESCE(topp.origin_touch_id, tct.first_touch_id) AND ttch.tenant_id = ${a}.tenant_id
           LEFT JOIN ads tad ON tad.id = ttch.ad_id AND tad.tenant_id = ${a}.tenant_id
          WHERE NOT ${notTestSql({ ad: 'tad', contact: 'tct' })})`;
}

/* ──────────────────────────────────────────────────────────────── universes ── */

/** Which date puts an appointment in a period. */
export type AppointmentBasis = 'start' | 'created';
export const BASIS_COLUMN: Record<AppointmentBasis, string> = { start: 'start_at', created: 'created_at' };

/** Appointment sources. The automation = the WhatsApp bot (either bot value, saas-3.2:
 *  src/scheduling/botValues.ts) + the booking page (public). */
export const AUTOMATION_ORIGINS = [...BOT_VALUES, 'public'] as const;

export const TEAM_ORIGINS = ['internal', 'walk_in'] as const;

/** saas-3.2: the origin as ONE key for grouping — both bot values become 'bot'. */
export function originGroupSql(col: string): string {
  return `CASE WHEN ${botValueSql(col)} THEN '${BOT_VALUE}' ELSE ${col} END`;
}

/**
 * The ONE definition of when a sale "entered" (the cohort of the Pipeline and Campañas): lead_at is
 * when the lead arrived; created_at only when the ROW was written (a backfill writes it later).
 */
export const OPENED_AT = `COALESCE(o.lead_at, o.created_at)`;

/** `col >= $from AND col < $to` for the bounds that exist; pushes the bound values onto `params`. */
export function windowWhere(w: { fromIso?: string | null; toIso?: string | null }, params: unknown[], col: string): string[] {
  const out: string[] = [];
  if (w.fromIso) {
    params.push(w.fromIso);
    out.push(`${col} >= $${params.length}::timestamptz`);
  }
  if (w.toIso) {
    params.push(w.toIso);
    out.push(`${col} < $${params.length}::timestamptz`);
  }
  return out;
}

/* ────────────────────────────────────────────────────────── status (D3) ── */

/**
 * The state of an appointment for every count (decision D3). `now` is a bound timestamptz
 * placeholder. Scheduled/confirmed appointments whose service already ENDED are «sin cerrar»
 * (nobody closed them): they are neither attended nor upcoming, and they never count as booked
 * value. Never auto-closed — this is a reading, the row is untouched.
 *   attended · no_show · unclosed · upcoming · cancelled
 */
export function appointmentStateSql(a: string, now: string): string {
  return `(CASE WHEN ${a}.status = 'completed' THEN 'attended'
                WHEN ${a}.status = 'no_show' THEN 'no_show'
                WHEN ${a}.status = 'cancelled' THEN 'cancelled'
                WHEN ${a}.service_end_at <= ${now}::timestamptz THEN 'unclosed'
                ELSE 'upcoming' END)`;
}
export type AppointmentState = 'attended' | 'no_show' | 'unclosed' | 'upcoming' | 'cancelled';
export const APPOINTMENT_STATES: AppointmentState[] = ['attended', 'no_show', 'unclosed', 'upcoming', 'cancelled'];

/** «Sin cerrar» as a predicate (Agenda reminder, Pipeline marker). */
export function isUnclosedSql(a: string, now: string): string {
  return `(${a}.status IN ('scheduled','confirmed') AND ${a}.service_end_at <= ${now}::timestamptz)`;
}

/* ─────────────────────────────────────────────────────────────────── money ── */

/** «Cobrado» = a RECORDED payment. A voided payment never counts, on any screen. */
export function recordedPaymentSql(p: string): string {
  return `${p}.status = 'recorded'`;
}

/**
 * The money of ONE appointment (`a`), as a LATERAL subquery yielding
 *   collected_total     Σ payments.total of its recorded payment (services + products)
 *   collected_services  Σ line_total of the service lines
 *   collected_products  Σ line_total of the product lines
 *   has_service_line    the appointment was charged for a service (Ventas' ticket denominator)
 * An appointment has at most one recorded payment (unique index), so nothing double-counts.
 */
export function appointmentMoneyLateral(a: string): string {
  return `LEFT JOIN LATERAL (
         SELECT SUM(p.total) AS collected_total,
                SUM((SELECT SUM(l.line_total) FROM payment_lines l WHERE l.payment_id = p.id AND l.tenant_id = p.tenant_id AND l.kind = 'service')) AS collected_services,
                SUM((SELECT SUM(l.line_total) FROM payment_lines l WHERE l.payment_id = p.id AND l.tenant_id = p.tenant_id AND l.kind = 'product')) AS collected_products,
                bool_or(EXISTS (SELECT 1 FROM payment_lines l WHERE l.payment_id = p.id AND l.tenant_id = p.tenant_id AND l.kind = 'service')) AS has_service_line
           FROM payments p
          WHERE p.tenant_id = ${a}.tenant_id AND p.appointment_id = ${a}.id AND ${recordedPaymentSql('p')}
       ) money ON true`;
}

/**
 * The money of ONE sale (`o`): Σ payments.total of the recorded payments on ANY of its appointments,
 * whatever their date — the cohort's «cobrado de las ventas que entraron en {mes}» (includes products).
 */
export function opportunityCollectedLateral(o: string, as = 'pay'): string {
  return `LEFT JOIN LATERAL (
         SELECT SUM(p.total) AS total
           FROM appointments ap
           JOIN payments p ON p.appointment_id = ap.id AND p.tenant_id = ap.tenant_id AND ${recordedPaymentSql('p')}
          WHERE ap.tenant_id = ${o}.tenant_id AND ap.opportunity_id = ${o}.id
       ) ${as} ON true`;
}

/**
 * Is the appointment inside the client's payment-tracking era? Before payments_tracking_started_at
 * (else the client's created_at) there was no way to record a charge, so a completed visit there has
 * no «cobrado» to show: the screens that need a figure use its list price, labelled «estimado».
 * Needs `ps` (payment_settings) and `cl` (clients) joined for the appointment's client.
 */
export function paymentTrackedSql(a: string): string {
  return `(${a}.start_at >= COALESCE(ps.payments_tracking_started_at, cl.created_at))`;
}
export function paymentTrackingJoins(a: string): string {
  return `JOIN clients cl ON cl.id = ${a}.client_id AND cl.tenant_id = ${a}.tenant_id
       LEFT JOIN payment_settings ps ON ps.tenant_id = ${a}.tenant_id AND ps.client_id = ${a}.client_id`;
}
