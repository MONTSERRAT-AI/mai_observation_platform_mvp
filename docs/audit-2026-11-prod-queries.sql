-- ============================================================================
-- Audit 2026-11 — Pipeline & Contacts: READ-ONLY production queries
-- Companion to docs/audit-2026-11-pipeline-contacts.md  (findings B-xx / G-xx).
--
-- SAFETY: every statement below is a SELECT. There are NO writes, NO DDL, NO
-- secrets, and results are counts / small groupings (row-returning probes are
-- LIMITed) so they fit in a paste. Run against the PRODUCTION Postgres.
--
-- HOW TO USE: each query starts with a one-row CTE `p` holding the tenant + client
-- ids. Replace REPLACE_TENANT_ID and REPLACE_CLIENT_ID ONCE per query with the
-- uuids from Q0. Conversation-level queries (Section D) are scoped by tenant only
-- (conversations have no client_id column); that is exact for a single-client
-- tenant — otherwise join through contacts to narrow.
--
-- Each query has a "HEALTHY:" note saying what a good result looks like.
-- ============================================================================


-- Q0  [SETUP] tenant + client ids to paste into the queries below.
--     HEALTHY: find your tenant (default name 'MAI') and the barbershop client row;
--     copy the two uuids into REPLACE_TENANT_ID / REPLACE_CLIENT_ID.
SELECT t.id AS tenant_id, t.name AS tenant_name, c.id AS client_id, c.name AS client_name, c.is_default
  FROM tenants t
  JOIN clients c ON c.tenant_id = t.id
 ORDER BY t.name, c.is_default DESC, c.name;


-- ============================================================================
-- Q-SUMMARY  [RUN THIS FIRST] One consolidated read-only query: one row per check
-- (every QA/QB/QC/QD/QE, plus the QB4 instrumentation dates and the QB2 Bogota
-- recount). Fill REPLACE_TENANT_ID / REPLACE_CLIENT_ID once in the `p` CTE below.
-- Columns: check_id · measures · value · expected · status (OK / REVIEW).
-- REVIEW rows float to the top. When a check is REVIEW, run its detailed query
-- (same id) in the sections further down for the breakdown.
-- ============================================================================
WITH
p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id),

qa1 AS (SELECT (count(*) FILTER (WHERE o.booked_at < o.lead_at)
             + count(*) FILTER (WHERE o.qualified_at < o.lead_at)
             + count(*) FILTER (WHERE o.attended_at < o.booked_at)
             + count(*) FILTER (WHERE o.paid_at < o.attended_at)) AS v
        FROM opportunities o CROSS JOIN p WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id),
qa2 AS (SELECT (count(*) FILTER (WHERE o.qualified_at IS NULL AND (o.booked_at IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL))
             + count(*) FILTER (WHERE o.booked_at IS NULL AND (o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL))
             + count(*) FILTER (WHERE o.attended_at IS NULL AND o.paid_at IS NOT NULL)) AS v
        FROM opportunities o CROSS JOIN p WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id),
qa3 AS (SELECT (count(*) FILTER (WHERE o.stage='paid' AND o.status<>'won')
             + count(*) FILTER (WHERE o.stage='attended' AND o.status NOT IN ('won','lost'))
             + count(*) FILTER (WHERE o.status='lost' AND o.lost_reason IS NULL)
             + count(*) FILTER (WHERE (o.status='open') <> (o.closed_at IS NULL))
             + count(*) FILTER (WHERE o.lost_reason='otro' AND (o.lost_note IS NULL OR btrim(o.lost_note)=''))) AS v
        FROM opportunities o CROSS JOIN p WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id),
qa4 AS (SELECT count(*) AS v FROM contacts ct CROSS JOIN p
        WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id
          AND EXISTS (SELECT 1 FROM appointments a WHERE a.contact_id=ct.id AND a.tenant_id=ct.tenant_id)
          AND NOT EXISTS (SELECT 1 FROM opportunities o WHERE o.contact_id=ct.id AND o.tenant_id=ct.tenant_id AND o.client_id=ct.client_id)),
qa5 AS (SELECT count(*) AS v FROM appointments a JOIN opportunities o ON o.id=a.opportunity_id AND o.tenant_id=a.tenant_id CROSS JOIN p
        WHERE a.tenant_id=p.tenant_id AND a.client_id=p.client_id AND a.status IN ('scheduled','confirmed') AND o.status='open' AND o.stage IN ('lead','qualified')),
qa6 AS (SELECT (count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM appointments a WHERE a.opportunity_id=o.id AND a.status='completed'))
             + count(*) FILTER (WHERE o.attended_at IS NULL)) AS v
        FROM opportunities o CROSS JOIN p WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id AND o.stage='attended'),
qa7 AS (SELECT
          count(*) FILTER (WHERE a.opportunity_id IS NOT NULL AND o.id IS NOT NULL AND o.stage IS DISTINCT FROM 'paid') AS not_paid,
          count(*) FILTER (WHERE a.opportunity_id IS NOT NULL AND o.id IS NULL) AS dangling,
          count(*) FILTER (WHERE a.contact_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM opportunities o2 WHERE o2.contact_id=a.contact_id AND o2.tenant_id=a.tenant_id)) AS paid_no_opp,
          count(*) FILTER (WHERE a.contact_id IS NULL) AS guest
        FROM payments pay JOIN appointments a ON a.id=pay.appointment_id AND a.tenant_id=pay.tenant_id
        LEFT JOIN opportunities o ON o.id=a.opportunity_id AND o.tenant_id=a.tenant_id CROSS JOIN p
        WHERE pay.tenant_id=p.tenant_id AND pay.client_id=p.client_id AND pay.status='recorded'),
qa8 AS (SELECT count(*) AS v FROM (SELECT o.contact_id FROM opportunities o CROSS JOIN p
          WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id AND o.status='open' GROUP BY o.contact_id HAVING count(*)>1) x),
qa9 AS (SELECT (count(*) FILTER (WHERE o.conversation_id IS NOT NULL AND (
            SELECT hm.sender FROM handoff_messages hm WHERE hm.conversation_id=o.conversation_id AND hm.occurred_at <= o.closed_at ORDER BY hm.occurred_at DESC LIMIT 1)='user')
             + count(*) FILTER (WHERE o.stage NOT IN ('lead','qualified'))) AS v
        FROM opportunities o CROSS JOIN p WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id AND o.status='lost' AND o.lost_reason='no_respondio'),
qa10 AS (SELECT
          count(*) FILTER (WHERE o.qualified_at IS NOT NULL OR o.booked_at IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL) AS reached,
          count(*) FILTER (WHERE o.qualified_implicitly) AS implicit,
          count(*) FILTER (WHERE o.qualified_by='bot') AS by_bot,
          count(*) FILTER (WHERE o.qualified_at IS NOT NULL AND o.qualification_service IS NULL AND o.qualification_timeframe IS NULL) AS no_evidence
         FROM opportunities o CROSS JOIN p WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id),
qb1 AS (SELECT count(*) AS leads,
          count(*) FILTER (WHERE o.qualified_at IS NOT NULL OR o.booked_at IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL) AS calif,
          count(*) FILTER (WHERE o.booked_at IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL) AS reservo,
          count(*) FILTER (WHERE o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL) AS asistio,
          count(*) FILTER (WHERE o.paid_at IS NOT NULL) AS pagos
        FROM opportunities o JOIN contacts ct ON ct.id=o.contact_id AND ct.tenant_id=o.tenant_id
          LEFT JOIN attribution_touches ft ON ft.id=ct.first_touch_id AND ft.tenant_id=o.tenant_id
          LEFT JOIN ads ad ON ad.id=ft.ad_id AND ad.tenant_id=o.tenant_id CROSS JOIN p
        WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id
          AND COALESCE(o.lead_at,o.created_at) >= '2026-10-01T00:00:00Z' AND COALESCE(o.lead_at,o.created_at) < '2026-11-01T00:00:00Z'
          AND ct.origin_kind = ANY('{meta_ad,meta_post}') AND (ad.is_test IS NOT TRUE) AND (upper(btrim(ct.name)) IS DISTINCT FROM 'TEST')),
qb2 AS (SELECT
          count(*) FILTER (WHERE o.op >= '2026-10-01T05:00:00Z' AND o.op < '2026-11-01T05:00:00Z') AS leads_bog,
          count(*) FILTER (WHERE o.op >= '2026-10-01T05:00:00Z' AND o.op < '2026-11-01T05:00:00Z' AND o.paid_at IS NOT NULL) AS pagos_bog,
          count(*) FILTER (WHERE o.op >= '2026-10-01T00:00:00Z' AND o.op < '2026-10-01T05:00:00Z') AS sep30_in,
          count(*) FILTER (WHERE o.op >= '2026-11-01T00:00:00Z' AND o.op < '2026-11-01T05:00:00Z') AS oct31_out
        FROM (SELECT o.paid_at, COALESCE(o.lead_at,o.created_at) AS op
          FROM opportunities o JOIN contacts ct ON ct.id=o.contact_id AND ct.tenant_id=o.tenant_id
            LEFT JOIN attribution_touches ft ON ft.id=ct.first_touch_id AND ft.tenant_id=o.tenant_id
            LEFT JOIN ads ad ON ad.id=ft.ad_id AND ad.tenant_id=o.tenant_id CROSS JOIN p
          WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id
            AND ct.origin_kind = ANY('{meta_ad,meta_post}') AND (ad.is_test IS NOT TRUE) AND (upper(btrim(ct.name)) IS DISTINCT FROM 'TEST')
            AND COALESCE(o.lead_at,o.created_at) >= '2026-10-01T00:00:00Z' AND COALESCE(o.lead_at,o.created_at) < '2026-11-01T05:00:00Z') o),
qb3 AS (SELECT count(*) AS total_leads, count(*) FILTER (WHERE ct.origin_kind = ANY('{meta_ad,meta_post}')) AS ad_leads
        FROM opportunities o JOIN contacts ct ON ct.id=o.contact_id AND ct.tenant_id=o.tenant_id
          LEFT JOIN attribution_touches ft ON ft.id=ct.first_touch_id AND ft.tenant_id=o.tenant_id
          LEFT JOIN ads ad ON ad.id=ft.ad_id AND ad.tenant_id=o.tenant_id CROSS JOIN p
        WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id
          AND COALESCE(o.lead_at,o.created_at) >= '2026-10-01T00:00:00Z' AND COALESCE(o.lead_at,o.created_at) < '2026-11-01T00:00:00Z'
          AND (ad.is_test IS NOT TRUE) AND (upper(btrim(ct.name)) IS DISTINCT FROM 'TEST')),
qb4 AS (SELECT
          (SELECT to_char(s.tracking_started_at,'YYYY-MM-DD') FROM attribution_settings s CROSS JOIN p WHERE s.tenant_id=p.tenant_id AND s.client_id=p.client_id) AS attr,
          (SELECT to_char(min(o.qualified_at),'YYYY-MM-DD') FROM opportunities o CROSS JOIN p WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id AND o.qualified_by='bot') AS botq,
          (SELECT to_char(min(pay.paid_at),'YYYY-MM-DD') FROM payments pay CROSS JOIN p WHERE pay.tenant_id=p.tenant_id AND pay.client_id=p.client_id AND pay.status='recorded') AS pay,
          (SELECT to_char(min(COALESCE(o.lead_at,o.created_at)),'YYYY-MM-DD') FROM opportunities o CROSS JOIN p WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id) AS earliest),
qb5 AS (SELECT
          count(*) FILTER (WHERE ot.ad_id IS DISTINCT FROM ft.ad_id AND o.origin_touch_id IS NOT NULL) AS differ,
          count(*) FILTER (WHERE o.origin_touch_id IS NOT NULL AND ct.first_touch_id IS NULL) AS origin_null
        FROM opportunities o JOIN contacts ct ON ct.id=o.contact_id AND ct.tenant_id=o.tenant_id
          LEFT JOIN attribution_touches ot ON ot.id=o.origin_touch_id AND ot.tenant_id=o.tenant_id
          LEFT JOIN attribution_touches ft ON ft.id=ct.first_touch_id AND ft.tenant_id=o.tenant_id CROSS JOIN p
        WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id),
qc1 AS (SELECT
          count(*) FILTER (WHERE ct.stage='new' AND EXISTS (SELECT 1 FROM appointments a WHERE a.contact_id=ct.id AND a.tenant_id=ct.tenant_id AND a.status='completed')) AS new_with_visits,
          count(*) FILTER (WHERE ct.stage='customer') AS stage_customer,
          count(*) FILTER (WHERE EXISTS (SELECT 1 FROM appointments a WHERE a.contact_id=ct.id AND a.tenant_id=ct.tenant_id AND a.status='completed')) AS has_visit
        FROM contacts ct CROSS JOIN p WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id),
qc2 AS (SELECT count(*) FILTER (WHERE ct.preferred_channel IS NOT NULL) AS non_null, count(*) AS total
        FROM contacts ct CROSS JOIN p WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id),
qc3 AS (SELECT
          count(*) FILTER (WHERE ct.messaging_consent='unknown') AS unk,
          count(*) FILTER (WHERE ct.messaging_consent='opted_in') AS cin,
          count(*) FILTER (WHERE ct.messaging_consent='opted_out') AS cout,
          count(*) FILTER (WHERE ct.messaging_consent='unknown' AND EXISTS (SELECT 1 FROM appointments a WHERE a.contact_id=ct.id AND a.tenant_id=ct.tenant_id AND a.origin='public')) AS booking_unknown
        FROM contacts ct CROSS JOIN p WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id),
qc3b AS (SELECT COALESCE(string_agg(DISTINCT COALESCE(ct.consent_source,'(null)'), ', '),'(none)') AS sources
         FROM contacts ct CROSS JOIN p WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id),
qc4 AS (SELECT count(*) FILTER (WHERE ct.assigned_to IS NOT NULL) AS with_owner,
          (SELECT count(*) FROM crm_activity_events e CROSS JOIN p WHERE e.tenant_id=p.tenant_id AND e.client_id=p.client_id AND e.event_type='owner_changed') AS changes
        FROM contacts ct CROSS JOIN p WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id),
qc5 AS (SELECT
          count(*) FILTER (WHERE t.status='open') AS open_t,
          count(*) FILTER (WHERE t.status='open' AND t.due_at<now()) AS overdue_t,
          count(*) FILTER (WHERE t.status='completed') AS done_t,
          count(*) FILTER (WHERE t.status='cancelled') AS cancelled_t
        FROM crm_tasks t CROSS JOIN p WHERE t.tenant_id=p.tenant_id AND t.client_id=p.client_id),
qc6 AS (SELECT count(*) FILTER (WHERE ct.do_not_contact) AS dnc, count(*) AS total
        FROM contacts ct CROSS JOIN p WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id),
qc7 AS (SELECT count(*) AS v FROM (
          SELECT a.contact_id, mode() WITHIN GROUP (ORDER BY CASE WHEN a.status='completed' THEN a.staff_id END) AS usual,
                 count(*) FILTER (WHERE a.status='completed') AS comp
          FROM appointments a CROSS JOIN p WHERE a.tenant_id=p.tenant_id AND a.client_id=p.client_id AND a.contact_id IS NOT NULL
          GROUP BY a.contact_id) v LEFT JOIN staff s ON s.id=v.usual
        WHERE v.comp>0 AND v.usual IS NOT NULL AND s.id IS NULL),
qc8 AS (SELECT count(*) AS v FROM (SELECT o.contact_id FROM opportunities o CROSS JOIN p
          WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id GROUP BY o.contact_id HAVING count(*)>1) m),
qd1 AS (SELECT count(*) FILTER (WHERE c.mode='bot') AS b, count(*) FILTER (WHERE c.mode='pending') AS pend, count(*) FILTER (WHERE c.mode='human') AS hum
        FROM conversations c CROSS JOIN p WHERE c.tenant_id=p.tenant_id),
qd2 AS (SELECT
          count(*) FILTER (WHERE t.to_mode='pending') AS esc,
          count(*) FILTER (WHERE t.to_mode='bot' AND t.source='platform_rule' AND t.reason_code='auto_return') AS autoret,
          count(*) FILTER (WHERE t.to_mode='bot' AND t.source='agent') AS manual,
          count(*) FILTER (WHERE t.to_mode='pending' AND t.source='platform_rule' AND t.reason_code='agent_removed') AS orphan
        FROM conversation_mode_transitions t CROSS JOIN p WHERE t.tenant_id=p.tenant_id),
qd3 AS (SELECT count(*) AS stuck, to_char(min(c.updated_at),'YYYY-MM-DD') AS oldest
        FROM conversations c CROSS JOIN p WHERE c.tenant_id=p.tenant_id AND c.mode='pending'),
qd4 AS (SELECT count(*) FILTER (WHERE s.auto_return_minutes=0) AS disabled, count(*) AS total
        FROM inbox_settings s CROSS JOIN p WHERE s.tenant_id=p.tenant_id),
qd5 AS (SELECT count(*) FILTER (WHERE ct.bot_human_mode='human') AS human, count(*) AS total
        FROM contacts ct CROSS JOIN p WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id),
qd6 AS (SELECT
          count(*) FILTER (WHERE ct.phone_e164 IS NULL) AS phoneless,
          count(*) FILTER (WHERE ct.phone_e164 IS NULL AND ct.whatsapp_username IS NULL) AS phoneless_no_user,
          count(*) FILTER (WHERE ct.email IS NOT NULL) AS with_email
        FROM contacts ct CROSS JOIN p WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id),
qd7 AS (SELECT
          count(*) FILTER (WHERE ct.origin_kind='booked_by_contact') AS booked_by,
          count(*) FILTER (WHERE ct.origin_kind='booked_by_contact' AND ct.origin_ref_contact_id IS NULL) AS ref_null
        FROM contacts ct CROSS JOIN p WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id),
qd8 AS (SELECT count(*) AS v FROM contacts ct CROSS JOIN p
        WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id AND ct.phone_e164 IS NULL AND ct.email IS NULL),
qe1 AS (SELECT count(*) AS v FROM opportunities o JOIN contacts ct ON ct.id=o.contact_id AND ct.tenant_id=o.tenant_id
          LEFT JOIN attribution_touches ft ON ft.id=ct.first_touch_id AND ft.tenant_id=o.tenant_id
          LEFT JOIN ads ad ON ad.id=ft.ad_id AND ad.tenant_id=o.tenant_id CROSS JOIN p
        WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id AND o.status<>'lost'
          AND (ad.is_test IS TRUE OR upper(btrim(ct.name))='TEST')),
qe2 AS (SELECT count(*) AS v FROM opportunities o JOIN contacts ct ON ct.id=o.contact_id AND ct.tenant_id=o.tenant_id CROSS JOIN p
        WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id AND o.status<>'lost' AND ct.origin_kind IS NULL),
qe3 AS (SELECT count(DISTINCT ct.id) AS v
        FROM contacts ct JOIN crm_activity_events e ON e.contact_id=ct.id AND e.tenant_id=ct.tenant_id AND e.client_id=ct.client_id CROSS JOIN p
        WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id AND ct.origin_kind='manual' AND ct.first_touch_id IS NULL
          AND e.event_type='origin_set' AND (e.detail ? 'ad_id' OR e.detail ? 'campaign_id')),
qe4 AS (SELECT count(*) AS v FROM contacts ct
          LEFT JOIN attribution_touches ft ON ft.id=ct.first_touch_id AND ft.tenant_id=ct.tenant_id
          LEFT JOIN ads ad ON ad.id=ft.ad_id AND ad.tenant_id=ct.tenant_id CROSS JOIN p
        WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id AND ct.origin_kind = ANY('{meta_ad,meta_post}') AND ad.is_test IS TRUE)

SELECT check_id, measures, value, expected, status FROM (
  SELECT 'QA1'  AS check_id, 'Stage timestamps out of order'                       AS measures, qa1.v::text AS value, '0' AS expected, CASE WHEN qa1.v=0 THEN 'OK' ELSE 'REVIEW' END AS status, 1 AS ord FROM qa1
  UNION ALL SELECT 'QA2','Stage reached but an earlier timestamp is NULL', qa2.v::text,'0 (known G-03/B-04)', CASE WHEN qa2.v=0 THEN 'OK' ELSE 'REVIEW' END, 2 FROM qa2
  UNION ALL SELECT 'QA3','Stage/status + CHECK integrity', qa3.v::text,'0', CASE WHEN qa3.v=0 THEN 'OK' ELSE 'REVIEW' END, 3 FROM qa3
  UNION ALL SELECT 'QA4','Contacts with appointments but no opportunity', qa4.v::text,'low (incl. intentional skips)', CASE WHEN qa4.v=0 THEN 'OK' ELSE 'REVIEW' END, 4 FROM qa4
  UNION ALL SELECT 'QA5','Active appointment on a lead/qualified sale (B-04 race)', qa5.v::text,'0', CASE WHEN qa5.v=0 THEN 'OK' ELSE 'REVIEW' END, 5 FROM qa5
  UNION ALL SELECT 'QA6','Attended with no completed appt / null attended_at', qa6.v::text,'0', CASE WHEN qa6.v=0 THEN 'OK' ELSE 'REVIEW' END, 6 FROM qa6
  UNION ALL SELECT 'QA7','Payment<->pipeline reconciliation',
     ('not_paid='||qa7.not_paid::text||' dangling='||qa7.dangling::text||' paid_no_opp='||qa7.paid_no_opp::text||' guest='||qa7.guest::text),
     '0 (guest informational)', CASE WHEN (qa7.not_paid+qa7.dangling+qa7.paid_no_opp)=0 THEN 'OK' ELSE 'REVIEW' END, 7 FROM qa7
  UNION ALL SELECT 'QA8','Contacts with >1 open opportunity', qa8.v::text,'0', CASE WHEN qa8.v=0 THEN 'OK' ELSE 'REVIEW' END, 8 FROM qa8
  UNION ALL SELECT 'QA9','Auto-lost: customer spoke last / wrong stage', qa9.v::text,'0', CASE WHEN qa9.v=0 THEN 'OK' ELSE 'REVIEW' END, 9 FROM qa9
  UNION ALL SELECT 'QA10','Implicit qualification share (G-02)',
     ('reached='||qa10.reached::text||' implicit='||qa10.implicit::text||' byBot='||qa10.by_bot::text||' noEvidence='||qa10.no_evidence::text),
     '(context)', CASE WHEN qa10.no_evidence=0 THEN 'OK' ELSE 'REVIEW' END, 10 FROM qa10
  UNION ALL SELECT 'QB1','October funnel, Origen=Anuncio (reproduce the board)',
     (qb1.leads::text||'/'||qb1.calif::text||'/'||qb1.reservo::text||'/'||qb1.asistio::text||'/'||qb1.pagos::text),
     'leads/calif/reservo/asistio/pagos ~ board 173/9/3', 'REVIEW', 11 FROM qb1
  UNION ALL SELECT 'QB2','Bogota-window recount + UTC boundary rows (B-01)',
     ('leadsBog='||qb2.leads_bog::text||' pagosBog='||qb2.pagos_bog::text||' +Sep30='||qb2.sep30_in::text||' -Oct31='||qb2.oct31_out::text),
     'boundary rows = 0', CASE WHEN (qb2.sep30_in+qb2.oct31_out)=0 THEN 'OK' ELSE 'REVIEW' END, 12 FROM qb2
  UNION ALL SELECT 'QB3','October ad-attributed vs total leads',
     ('adLeads='||qb3.ad_leads::text||' of '||qb3.total_leads::text), '(context)', 'OK', 13 FROM qb3
  UNION ALL SELECT 'QB4','Instrumentation start dates',
     ('attr='||COALESCE(qb4.attr,'—')||' botQ='||COALESCE(qb4.botq,'—')||' pay='||COALESCE(qb4.pay,'—')||' earliest='||COALESCE(qb4.earliest,'—')),
     'Oct sound only from the latest date', 'REVIEW', 14 FROM qb4
  UNION ALL SELECT 'QB5','Ad mis-attribution: opp origin vs contact first touch (B-03)',
     ('differ='||qb5.differ::text||' originButNull='||qb5.origin_null::text), '0', CASE WHEN (qb5.differ+qb5.origin_null)=0 THEN 'OK' ELSE 'REVIEW' END, 15 FROM qb5
  UNION ALL SELECT 'QC1','Stage=new with completed visits (G-01)',
     ('newWithVisits='||qc1.new_with_visits::text||' customer='||qc1.stage_customer::text||' hasVisit='||qc1.has_visit::text),
     'newWithVisits = 0', CASE WHEN qc1.new_with_visits=0 THEN 'OK' ELSE 'REVIEW' END, 16 FROM qc1
  UNION ALL SELECT 'QC2','Canal preferido fill-rate (G-05)',
     (qc2.non_null::text||' of '||qc2.total::text||' set'), '(context; low = G-05)', 'OK', 17 FROM qc2
  UNION ALL SELECT 'QC3','Consent distribution + discarded booking acceptances (B-02)',
     ('unknown='||qc3.unk::text||' in='||qc3.cin::text||' out='||qc3.cout::text||' bookingUnknown='||qc3.booking_unknown::text),
     'bookingUnknown = 0 if consent persisted', CASE WHEN qc3.booking_unknown=0 THEN 'OK' ELSE 'REVIEW' END, 18 FROM qc3
  UNION ALL SELECT 'QC3b','Consent sources present', ('sources: '||qc3b.sources), 'no booking/public source (confirms B-02)', 'OK', 19 FROM qc3b
  UNION ALL SELECT 'QC4','Dueño data volume (deletion sizing)',
     ('owners='||qc4.with_owner::text||' changes='||qc4.changes::text), '(sizing for deletion)', 'OK', 20 FROM qc4
  UNION ALL SELECT 'QC5','Tareas data volume (deletion sizing)',
     ('open='||qc5.open_t::text||' overdue='||qc5.overdue_t::text||' done='||qc5.done_t::text||' cancelled='||qc5.cancelled_t::text),
     '(sizing for deletion)', 'OK', 21 FROM qc5
  UNION ALL SELECT 'QC6','No contactar volume (inert; G-04)',
     (qc6.dnc::text||' of '||qc6.total::text), '(inert flag)', 'OK', 22 FROM qc6
  UNION ALL SELECT 'QC7','Barbero habitual blank despite visits', qc7.v::text,'0', CASE WHEN qc7.v=0 THEN 'OK' ELSE 'REVIEW' END, 23 FROM qc7
  UNION ALL SELECT 'QC8','Repeat visitors (>1 opportunity)', qc8.v::text,'(context)', 'OK', 24 FROM qc8
  UNION ALL SELECT 'QD1','Conversations by mode',
     ('bot='||qd1.b::text||' pending='||qd1.pend::text||' human='||qd1.hum::text), '(context)', 'OK', 25 FROM qd1
  UNION ALL SELECT 'QD2','Escalations + auto-returns',
     ('esc='||qd2.esc::text||' autoRet='||qd2.autoret::text||' manual='||qd2.manual::text||' orphan='||qd2.orphan::text),
     'autoRet>0 if JP-2 firing', CASE WHEN qd2.esc>0 AND qd2.autoret=0 THEN 'REVIEW' ELSE 'OK' END, 26 FROM qd2
  UNION ALL SELECT 'QD3','Conversations stuck in pending',
     ('stuck='||qd3.stuck::text||' oldest='||COALESCE(qd3.oldest,'—')), 'low / none old', CASE WHEN qd3.stuck=0 THEN 'OK' ELSE 'REVIEW' END, 27 FROM qd3
  UNION ALL SELECT 'QD4','Auto-return disabled clients',
     (qd4.disabled::text||' of '||qd4.total::text||' clients with a row DISABLED'), 'none disabled', CASE WHEN qd4.disabled=0 THEN 'OK' ELSE 'REVIEW' END, 28 FROM qd4
  UNION ALL SELECT 'QD5','Vestigial bot_human_mode=human (G-13)',
     (qd5.human::text||' of '||qd5.total::text), '(inert flag)', 'OK', 29 FROM qd5
  UNION ALL SELECT 'QD6','Phone-less contacts + email coverage',
     ('phoneless='||qd6.phoneless::text||' (noUsername='||qd6.phoneless_no_user::text||') email='||qd6.with_email::text),
     '(context)', CASE WHEN qd6.phoneless_no_user=0 THEN 'OK' ELSE 'REVIEW' END, 30 FROM qd6
  UNION ALL SELECT 'QD7','Third-party booked-by capture (G-12)',
     ('bookedBy='||qd7.booked_by::text||' refNull='||qd7.ref_null::text), 'refNull = 0', CASE WHEN qd7.ref_null=0 THEN 'OK' ELSE 'REVIEW' END, 31 FROM qd7
  UNION ALL SELECT 'QD8','Export-invisible contacts (no phone + no email, G-11)', qd8.v::text,'0', CASE WHEN qd8.v=0 THEN 'OK' ELSE 'REVIEW' END, 32 FROM qd8
  UNION ALL SELECT 'QE1','Test-ad leak onto the board', qe1.v::text,'0', CASE WHEN qe1.v=0 THEN 'OK' ELSE 'REVIEW' END, 33 FROM qe1
  UNION ALL SELECT 'QE2','NULL-origin opps dropped by Desconocido (G-10)', qe2.v::text,'(context)', CASE WHEN qe2.v=0 THEN 'OK' ELSE 'REVIEW' END, 34 FROM qe2
  UNION ALL SELECT 'QE3','Manual-origin invisible to ad/campaign filter (G-09)', qe3.v::text,'0', CASE WHEN qe3.v=0 THEN 'OK' ELSE 'REVIEW' END, 35 FROM qe3
  UNION ALL SELECT 'QE4','Board-vs-list population gap, Origen=Anuncio (G-10)', qe4.v::text,'0', CASE WHEN qe4.v=0 THEN 'OK' ELSE 'REVIEW' END, 36 FROM qe4
) z
ORDER BY (status <> 'REVIEW'), ord;


-- ============================================================================
-- SECTION A — PIPELINE INTEGRITY  (opportunities write-path soundness)
-- ============================================================================

-- QA1  Stage-timestamp ORDERING anomalies (a later stage dated before an earlier one).
--      HEALTHY: all four counts = 0.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE o.booked_at   < o.lead_at)      AS booked_before_lead,
  count(*) FILTER (WHERE o.qualified_at< o.lead_at)      AS qualified_before_lead,
  count(*) FILTER (WHERE o.attended_at < o.booked_at)    AS attended_before_booked,
  count(*) FILTER (WHERE o.paid_at     < o.attended_at)  AS paid_before_attended
FROM opportunities o CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id;

-- QA2  Monotonic-FILL violations: a stage reached while an earlier stage timestamp is NULL
--      (G-03 completion doesn't backfill; B-04 race). These sales still count in the funnel.
--      HEALTHY: ideally 0; small numbers are the known G-03/B-04 gaps, not corruption.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE o.qualified_at IS NULL AND (o.booked_at IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL)) AS qualified_gap,
  count(*) FILTER (WHERE o.booked_at    IS NULL AND (o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL))                            AS booked_gap,
  count(*) FILTER (WHERE o.attended_at  IS NULL AND  o.paid_at   IS NOT NULL)                                                        AS attended_gap
FROM opportunities o CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id;

-- QA3  Stage/status consistency + CHECK-constraint integrity probes.
--      HEALTHY: every count = 0 (the last three are enforced by CHECKs — any nonzero means a defect).
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE o.stage='paid'     AND o.status <> 'won')                     AS paid_not_won,
  count(*) FILTER (WHERE o.stage='attended' AND o.status NOT IN ('won','lost'))        AS attended_not_won_or_lost,
  count(*) FILTER (WHERE o.status='lost'    AND o.lost_reason IS NULL)                 AS lost_without_reason,
  count(*) FILTER (WHERE (o.status='open')  <> (o.closed_at IS NULL))                  AS open_closed_mismatch,
  count(*) FILTER (WHERE o.lost_reason='otro' AND (o.lost_note IS NULL OR btrim(o.lost_note)='')) AS otro_without_note
FROM opportunities o CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id;

-- QA4  Contacts with appointments but NO opportunity (booking-hook miss or returning-customer skip, D7).
--      HEALTHY: small. A large number means many booked contacts never entered the pipeline.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT count(*) AS contacts_with_appts_no_opp
FROM contacts ct CROSS JOIN p
WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id
  AND EXISTS (SELECT 1 FROM appointments a WHERE a.contact_id = ct.id AND a.tenant_id = ct.tenant_id)
  AND NOT EXISTS (SELECT 1 FROM opportunities o WHERE o.contact_id = ct.id AND o.tenant_id = ct.tenant_id AND o.client_id = ct.client_id);

-- QA5  The booking RACE (B-04): an ACTIVE appointment linked to an OPEN sale still at lead/qualified.
--      HEALTHY: 0. Any row is a sale that got the appointment but was never advanced to 'booked'.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT count(*) AS active_appt_on_non_booked_sale
FROM appointments a
JOIN opportunities o ON o.id = a.opportunity_id AND o.tenant_id = a.tenant_id
CROSS JOIN p
WHERE a.tenant_id = p.tenant_id AND a.client_id = p.client_id
  AND a.status IN ('scheduled','confirmed')
  AND o.status = 'open' AND o.stage IN ('lead','qualified');

-- QA6  stage='attended' with NO completed appointment, or attended with attended_at NULL (D9).
--      HEALTHY: both 0.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM appointments a WHERE a.opportunity_id=o.id AND a.status='completed')) AS attended_no_completed_appt,
  count(*) FILTER (WHERE o.attended_at IS NULL) AS attended_null_timestamp
FROM opportunities o CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id AND o.stage='attended';

-- QA7  Payment <-> pipeline reconciliation (D10/D11).
--      HEALTHY: recorded_payment_sale_not_paid = 0 and paid_contact_no_opp = 0.
--      paid_guest_no_contact is informational (intentional skip — a paid guest never enters the funnel).
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE a.opportunity_id IS NOT NULL AND o.stage IS DISTINCT FROM 'paid') AS recorded_payment_sale_not_paid,
  count(*) FILTER (WHERE a.opportunity_id IS NOT NULL AND o.id IS NULL)                     AS recorded_payment_dangling_opp,
  count(*) FILTER (WHERE a.contact_id IS NOT NULL AND NOT EXISTS (
                     SELECT 1 FROM opportunities o2 WHERE o2.contact_id=a.contact_id AND o2.tenant_id=a.tenant_id)) AS paid_contact_no_opp,
  count(*) FILTER (WHERE a.contact_id IS NULL)                                              AS paid_guest_no_contact
FROM payments pay
JOIN appointments a ON a.id = pay.appointment_id AND a.tenant_id = pay.tenant_id
LEFT JOIN opportunities o ON o.id = a.opportunity_id AND o.tenant_id = a.tenant_id
CROSS JOIN p
WHERE pay.tenant_id = p.tenant_id AND pay.client_id = p.client_id AND pay.status='recorded';

-- QA8  One-open-per-contact invariant (D12, enforced by a partial unique index — probe).
--      HEALTHY: 0 rows.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT o.contact_id, count(*) AS open_opps
FROM opportunities o CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id AND o.status='open'
GROUP BY o.contact_id HAVING count(*) > 1;

-- QA9  Auto-lost correctness (D13/D14): no_respondio where the CUSTOMER spoke last AS OF the loss time,
--      and no_respondio on a sale that was never lead/qualified.
--      HEALTHY: both 0. (The time guard <= closed_at avoids false positives from later customer replies.)
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE o.conversation_id IS NOT NULL AND (
     SELECT hm.sender FROM handoff_messages hm
      WHERE hm.conversation_id = o.conversation_id AND hm.occurred_at <= o.closed_at
      ORDER BY hm.occurred_at DESC LIMIT 1) = 'user')            AS no_respondio_customer_spoke_last,
  count(*) FILTER (WHERE o.stage NOT IN ('lead','qualified'))    AS no_respondio_wrong_stage
FROM opportunities o CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id
  AND o.status='lost' AND o.lost_reason='no_respondio';

-- QA10 Implicit qualification (G-02): sales counted as "calificado" that were qualified implicitly,
--      with no explicit service/timeframe evidence.
--      HEALTHY: context metric — a high share of implicit means "9 calificados" is mostly auto-derived,
--      not real bot/human qualifications.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE o.qualified_at IS NOT NULL OR o.booked_at IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL) AS reached_qualified_total,
  count(*) FILTER (WHERE o.qualified_implicitly) AS implicitly_qualified,
  count(*) FILTER (WHERE o.qualified_by='bot')   AS qualified_by_bot,
  count(*) FILTER (WHERE o.qualified_at IS NOT NULL AND o.qualification_service IS NULL AND o.qualification_timeframe IS NULL) AS qualified_no_evidence
FROM opportunities o CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id;


-- ============================================================================
-- SECTION B — THE OCTOBER NUMBERS  (reproduce 173 / 9 / 3, independently)
-- ============================================================================

-- QB1  Reproduce the board's October funnel EXACTLY as getCohortFunnel does:
--      opened = COALESCE(lead_at, created_at) in the UTC October window, Origen = "Anuncio"
--      (origin_kind in meta_ad/meta_post via the CONTACT's first touch), test excluded.
--      HEALTHY: leads/calificados/pagos should match the board's 173 / 9 / 3.
--      If the client's "ad filter" was a SPECIFIC ad/campaign, uncomment the extra predicate.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*)                                                                                      AS leads_cohort,
  count(*) FILTER (WHERE o.qualified_at IS NOT NULL OR o.booked_at IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL) AS calificados,
  count(*) FILTER (WHERE o.booked_at   IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL) AS reservo,
  count(*) FILTER (WHERE o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL)                     AS asistio,
  count(*) FILTER (WHERE o.paid_at     IS NOT NULL)                                              AS pagos
FROM opportunities o
JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
LEFT JOIN attribution_touches ft ON ft.id = ct.first_touch_id AND ft.tenant_id = o.tenant_id
LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = o.tenant_id
CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id
  AND COALESCE(o.lead_at, o.created_at) >= '2026-10-01T00:00:00Z'
  AND COALESCE(o.lead_at, o.created_at) <  '2026-11-01T00:00:00Z'
  AND ct.origin_kind = ANY('{meta_ad,meta_post}')
  AND (ad.is_test IS NOT TRUE)
  AND (upper(btrim(ct.name)) IS DISTINCT FROM 'TEST')
  -- AND ft.ad_id       = 'REPLACE_AD_ID'::uuid        -- specific Anuncio
  -- AND ad.campaign_id = 'REPLACE_CAMPAIGN_ID'::uuid  -- specific Campaña
;

-- QB2  Same cohort, but with the America/Bogota window (UTC-5) the business actually lives in,
--      plus the count of cohort rows sitting in the 5-hour boundary zones the UTC window mis-files (B-01).
--      HEALTHY: the leads/pagos here are the "true" local-month figures; boundary_* > 0 quantifies the bias.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*)                                                       AS leads_bogota_window,
  count(*) FILTER (WHERE o.paid_at IS NOT NULL)                  AS pagos_bogota_window,
  count(*) FILTER (WHERE COALESCE(o.lead_at,o.created_at) >= '2026-10-01T00:00:00Z'
                     AND COALESCE(o.lead_at,o.created_at) <  '2026-10-01T05:00:00Z') AS boundary_sep30_pulled_in_by_utc,
  count(*) FILTER (WHERE COALESCE(o.lead_at,o.created_at) >= '2026-11-01T00:00:00Z'
                     AND COALESCE(o.lead_at,o.created_at) <  '2026-11-01T05:00:00Z') AS boundary_oct31_dropped_by_utc
FROM opportunities o
JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
LEFT JOIN attribution_touches ft ON ft.id = ct.first_touch_id AND ft.tenant_id = o.tenant_id
LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = o.tenant_id
CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id
  AND COALESCE(o.lead_at, o.created_at) >= '2026-10-01T05:00:00Z'   -- 2026-10-01 00:00 Bogota
  AND COALESCE(o.lead_at, o.created_at) <  '2026-11-01T05:00:00Z'   -- 2026-11-01 00:00 Bogota
  AND ct.origin_kind = ANY('{meta_ad,meta_post}')
  AND (ad.is_test IS NOT TRUE) AND (upper(btrim(ct.name)) IS DISTINCT FROM 'TEST');

-- QB3  October WITHOUT the ad filter, broken down by origin group (explains every step of the cohort math:
--      how many leads are ad-attributed vs organic/manual/unknown, and the funnel per origin). UTC window.
--      HEALTHY: the 'meta_ad'/'meta_post' rows' leads should sum to QB1's 173; the rest are non-ad leads.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  COALESCE(ct.origin_kind,'(null)') AS origin_kind,
  count(*)                                       AS leads,
  count(*) FILTER (WHERE o.qualified_at IS NOT NULL OR o.booked_at IS NOT NULL OR o.attended_at IS NOT NULL OR o.paid_at IS NOT NULL) AS calificados,
  count(*) FILTER (WHERE o.paid_at IS NOT NULL)  AS pagos
FROM opportunities o
JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
LEFT JOIN attribution_touches ft ON ft.id = ct.first_touch_id AND ft.tenant_id = o.tenant_id
LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = o.tenant_id
CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id
  AND COALESCE(o.lead_at, o.created_at) >= '2026-10-01T00:00:00Z'
  AND COALESCE(o.lead_at, o.created_at) <  '2026-11-01T00:00:00Z'
  AND (ad.is_test IS NOT TRUE) AND (upper(btrim(ct.name)) IS DISTINCT FROM 'TEST')
GROUP BY ROLLUP (ct.origin_kind)
ORDER BY leads DESC;

-- QB4  INSTRUMENTATION TIMELINE: when each signal actually started recording in production.
--      HEALTHY: use these dates to state from when October is trustworthy. Expect attribution ~2026-10-17,
--      first live bot qualification ~2026-10-21, first payment ~2026-10-23. Conversion is only sound from
--      the LATEST of these (and only in a Bogota-correct window).
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  (SELECT tracking_started_at FROM attribution_settings s CROSS JOIN p WHERE s.tenant_id=p.tenant_id AND s.client_id=p.client_id) AS attribution_tracking_started_at,
  (SELECT min(o.qualified_at) FROM opportunities o CROSS JOIN p WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id AND o.qualified_by='bot') AS first_bot_qualification,
  (SELECT min(pay.paid_at) FROM payments pay CROSS JOIN p WHERE pay.tenant_id=p.tenant_id AND pay.client_id=p.client_id AND pay.status='recorded') AS first_recorded_payment,
  (SELECT min(COALESCE(o.lead_at,o.created_at)) FROM opportunities o CROSS JOIN p WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id) AS earliest_opportunity_opened,
  (SELECT count(*) FROM opportunities o CROSS JOIN p WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id
      AND (SELECT count(*) FROM opportunity_stage_events e WHERE e.opportunity_id=o.id) = 1) AS opps_with_single_stage_event_backfill_proxy;

-- QB5  Ad-filter MIS-ATTRIBUTION (B-03): how often the sale's own recorded origin ad differs from the
--      contact first-touch ad the funnel actually filters on, and sales with an origin the funnel can't see.
--      HEALTHY: 0 means the funnel's ad filter agrees with per-sale attribution; >0 quantifies the mis-attribution.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE ot.ad_id IS DISTINCT FROM ft.ad_id AND o.origin_touch_id IS NOT NULL) AS opp_ad_differs_from_contact_first_touch,
  count(*) FILTER (WHERE o.origin_touch_id IS NOT NULL AND ct.first_touch_id IS NULL)           AS opp_has_origin_but_contact_first_touch_null
FROM opportunities o
JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
LEFT JOIN attribution_touches ot ON ot.id = o.origin_touch_id AND ot.tenant_id = o.tenant_id
LEFT JOIN attribution_touches ft ON ft.id = ct.first_touch_id AND ft.tenant_id = o.tenant_id
CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id;


-- ============================================================================
-- SECTION C — CONTACTS FIELDS & CONSENT
-- ============================================================================

-- QC1  Stage reality: distribution, "has visits but still Nuevo" (G-01), and stored 'customer' vs derived.
--      HEALTHY: context. new_with_completed_visits > 0 confirms the "Nuevo pese a visitas" complaint;
--      stage_customer vs has_completed_visit divergence shows the stage column is unmaintained.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE ct.stage='new')       AS stage_new,
  count(*) FILTER (WHERE ct.stage='active')    AS stage_active,
  count(*) FILTER (WHERE ct.stage='customer')  AS stage_customer,
  count(*) FILTER (WHERE ct.stage='archived')  AS stage_archived,
  count(*) FILTER (WHERE ct.stage='new' AND EXISTS (
     SELECT 1 FROM appointments a WHERE a.contact_id=ct.id AND a.tenant_id=ct.tenant_id AND a.status='completed')) AS new_with_completed_visits,
  count(*) FILTER (WHERE EXISTS (
     SELECT 1 FROM appointments a WHERE a.contact_id=ct.id AND a.tenant_id=ct.tenant_id AND a.status='completed')) AS has_completed_visit
FROM contacts ct CROSS JOIN p
WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id;

-- QC2  Canal preferido fill-rate (G-05).
--      HEALTHY: expect a tiny non-null share — the CSV "Canal preferido" is blank for everyone else.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT COALESCE(ct.preferred_channel,'(null)') AS preferred_channel, count(*)
FROM contacts ct CROSS JOIN p
WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id
GROUP BY ct.preferred_channel ORDER BY 2 DESC;

-- QC3  CONSENT (B-02): distribution, sources, and booking-page acceptances that were discarded.
--      HEALTHY: the ABSENCE of any 'booking_page'/'public' consent_source, plus a large
--      booking_page_contacts_unknown_consent, confirms the checkbox never persisted. Most rows = 'unknown'.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE ct.messaging_consent='unknown')   AS consent_unknown,
  count(*) FILTER (WHERE ct.messaging_consent='opted_in')  AS consent_opted_in,
  count(*) FILTER (WHERE ct.messaging_consent='opted_out') AS consent_opted_out,
  count(*) FILTER (WHERE ct.consent_source IS NULL)        AS consent_source_null,
  count(*) FILTER (WHERE ct.messaging_consent='unknown' AND EXISTS (
     SELECT 1 FROM appointments a WHERE a.contact_id=ct.id AND a.tenant_id=ct.tenant_id AND a.origin='public')) AS booking_page_contacts_unknown_consent
FROM contacts ct CROSS JOIN p
WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id;

-- QC3b Distinct consent_source values actually present (proves which paths ever wrote consent).
--      HEALTHY: expect only NULL / 'manual' / 'api' / 'merge' — NEVER a booking-page source.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT COALESCE(ct.consent_source,'(null)') AS consent_source, count(*)
FROM contacts ct CROSS JOIN p
WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id
GROUP BY ct.consent_source ORDER BY 2 DESC;

-- QC4  Dueño (assigned_to) data volume — deletion-impact sizing.
--      HEALTHY: context for the planned removal. owner_change_events = how much history is in crm_activity_events.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  (SELECT count(*) FROM contacts ct CROSS JOIN p WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id AND ct.assigned_to IS NOT NULL) AS contacts_with_owner,
  (SELECT count(DISTINCT ct.assigned_to) FROM contacts ct CROSS JOIN p WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id AND ct.assigned_to IS NOT NULL) AS distinct_owners,
  (SELECT count(*) FROM crm_activity_events e CROSS JOIN p WHERE e.tenant_id=p.tenant_id AND e.client_id=p.client_id AND e.event_type='owner_changed') AS owner_change_events;

-- QC5  Tareas (crm_tasks) data volume — deletion-impact sizing.
--      HEALTHY: context. Note nothing outside the CRM UI consumes tasks.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE status='open')                              AS tasks_open,
  count(*) FILTER (WHERE status='open' AND due_at < now())           AS tasks_overdue,
  count(*) FILTER (WHERE status='completed')                         AS tasks_completed,
  count(*) FILTER (WHERE status='cancelled')                         AS tasks_cancelled,
  count(DISTINCT contact_id) FILTER (WHERE status='open')            AS contacts_with_open_task,
  count(*) FILTER (WHERE assigned_to_user_id IS NOT NULL)            AS tasks_with_assignee
FROM crm_tasks t CROSS JOIN p
WHERE t.tenant_id = p.tenant_id AND t.client_id = p.client_id;

-- QC6  No contactar (do_not_contact) — inert flag volume (G-04).
--      HEALTHY: whatever it is, nothing consumes it today; safe to drop.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT count(*) FILTER (WHERE ct.do_not_contact) AS do_not_contact_true, count(*) AS total_contacts
FROM contacts ct CROSS JOIN p
WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id;

-- QC7  "Barbero habitual" blank despite visits (the usual staff row was deleted).
--      HEALTHY: ideally 0 — nonzero means a visited contact shows a blank barber in the CSV.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT count(*) AS visited_contacts_with_deleted_usual_staff
FROM (
  SELECT a.contact_id,
         mode() WITHIN GROUP (ORDER BY CASE WHEN a.status='completed' THEN a.staff_id END) AS usual_staff_id,
         count(*) FILTER (WHERE a.status='completed') AS completed
  FROM appointments a CROSS JOIN p
  WHERE a.tenant_id = p.tenant_id AND a.client_id = p.client_id AND a.contact_id IS NOT NULL
  GROUP BY a.contact_id
) v
LEFT JOIN staff s ON s.id = v.usual_staff_id
WHERE v.completed > 0 AND v.usual_staff_id IS NOT NULL AND s.id IS NULL;

-- QC8  Repeat visitors accruing multiple opportunities while contacts.stage stays put.
--      HEALTHY: context for the "second booking" question — these are returning customers.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT count(*) AS contacts_with_multiple_opps
FROM (
  SELECT o.contact_id FROM opportunities o CROSS JOIN p
  WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id
  GROUP BY o.contact_id HAVING count(*) > 1
) m;


-- ============================================================================
-- SECTION D — ESCALATION & BOT CAPTURE
-- (conversation-level probes scoped by tenant only — see header note)
-- ============================================================================

-- QD1  Conversations by handoff mode (currently escalated vs bot-run).
--      HEALTHY: context. 'pending' = waiting for a person; 'human' = a person is handling.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id)
SELECT c.mode, count(*)
FROM conversations c CROSS JOIN p
WHERE c.tenant_id = p.tenant_id
GROUP BY c.mode ORDER BY 2 DESC;

-- QD2  Escalation history + auto-return activity (from the mode-transition audit).
--      HEALTHY: auto_returns > 0 confirms JP-2 is firing; compare escalations_total vs returns.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id)
SELECT
  count(*) FILTER (WHERE to_mode='pending')                                              AS escalations_total,
  count(*) FILTER (WHERE to_mode='bot' AND source='platform_rule' AND reason_code='auto_return') AS auto_returns,
  count(*) FILTER (WHERE to_mode='bot' AND source='agent')                                AS manual_returns_or_dismissals,
  count(*) FILTER (WHERE to_mode='pending' AND source='platform_rule' AND reason_code='agent_removed') AS orphan_requeues
FROM conversation_mode_transitions t CROSS JOIN p
WHERE t.tenant_id = p.tenant_id;

-- QD3  Conversations STUCK in pending (escalated, never resolved/returned).
--      HEALTHY: small; a large or old number means escalations are not being picked up.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id)
SELECT count(*) AS stuck_pending,
       min(c.updated_at) AS oldest_pending_updated_at
FROM conversations c CROSS JOIN p
WHERE c.tenant_id = p.tenant_id AND c.mode='pending';

-- QD4  Auto-return setting per client (0 = disabled; missing row = implicit default 60).
--      HEALTHY: confirm the intended threshold; 0 anywhere means JP-2 is off for that client.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id)
SELECT s.client_id, s.auto_return_minutes
FROM inbox_settings s CROSS JOIN p
WHERE s.tenant_id = p.tenant_id
ORDER BY s.auto_return_minutes;

-- QD5  Vestigial per-contact flag (G-13) — set but never read.
--      HEALTHY: informational; any value here gates nothing.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT ct.bot_human_mode, count(*)
FROM contacts ct CROSS JOIN p
WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id
GROUP BY ct.bot_human_mode;

-- QD6  Bot capture: phone-less contacts and email coverage.
--      HEALTHY: context. phoneless_no_username contacts render as "Sin nombre"/masked-id in the UI.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE ct.phone_e164 IS NULL)                                          AS phoneless_contacts,
  count(*) FILTER (WHERE ct.phone_e164 IS NULL AND ct.whatsapp_username IS NOT NULL)      AS phoneless_with_username,
  count(*) FILTER (WHERE ct.phone_e164 IS NULL AND ct.whatsapp_username IS NULL)          AS phoneless_no_username,
  count(*) FILTER (WHERE ct.email IS NOT NULL)                                            AS with_email,
  (SELECT count(*) FROM contact_identities ci CROSS JOIN p
     WHERE ci.tenant_id=p.tenant_id AND ci.client_id=p.client_id AND ci.kind='external') AS external_identities
FROM contacts ct CROSS JOIN p
WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id;

-- QD7  Third-party ("booked-by") capture (G-12).
--      HEALTHY: of booked_by_contact rows, ref_null = the booker's contact was not recorded.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*) FILTER (WHERE ct.origin_kind='booked_by_contact')                                  AS booked_by_contact,
  count(*) FILTER (WHERE ct.origin_kind='booked_by_contact' AND ct.origin_ref_contact_id IS NULL) AS booked_by_contact_ref_null
FROM contacts ct CROSS JOIN p
WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id;

-- QD8  Export-invisible contacts (G-11): no phone AND no email → CSV row with no contact point,
--      even though a whatsapp_username / channel_user_id may exist.
--      HEALTHY: ideally 0; nonzero are contacts whose only handle the CSV drops.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT
  count(*)                                                        AS export_invisible,
  count(*) FILTER (WHERE ct.whatsapp_username IS NOT NULL)        AS of_which_have_username
FROM contacts ct CROSS JOIN p
WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id
  AND ct.phone_e164 IS NULL AND ct.email IS NULL;


-- ============================================================================
-- SECTION E — FILTERS (Origen / Campaña / Anuncio)
-- ============================================================================

-- QE1  Test-ad leak onto the board (should be impossible given the exclusion — E/G-10 probe).
--      HEALTHY: 0. Nonzero means a test-ad-origin or 'TEST'-named sale is counted on the board.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT count(*) AS test_origin_nonlost_opps
FROM opportunities o
JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
LEFT JOIN attribution_touches ft ON ft.id = ct.first_touch_id AND ft.tenant_id = o.tenant_id
LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = o.tenant_id
CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id
  AND o.status <> 'lost'
  AND (ad.is_test IS TRUE OR upper(btrim(ct.name)) = 'TEST');

-- QE2  NULL-origin opportunities the board's "Desconocido" filter silently drops (G-10).
--      HEALTHY: context — these are invisible to the board when filtering Origen=Desconocido,
--      but the contacts list includes them. A large count means the two screens disagree.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT count(*) AS null_origin_nonlost_opps
FROM opportunities o
JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
CROSS JOIN p
WHERE o.tenant_id = p.tenant_id AND o.client_id = p.client_id
  AND o.status <> 'lost' AND ct.origin_kind IS NULL;

-- QE3  Manually-attributed contacts invisible to the Campaña/Anuncio filters (G-09):
--      origin_kind='manual' with a NULL first_touch but an ad/campaign recorded in the activity-event detail.
--      HEALTHY: 0 means no manual attributions are lost; >0 are contacts the ad/campaign filters can never return.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT count(DISTINCT ct.id) AS manual_origin_invisible_to_ad_filter
FROM contacts ct
JOIN crm_activity_events e ON e.contact_id = ct.id AND e.tenant_id = ct.tenant_id AND e.client_id = ct.client_id
CROSS JOIN p
WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id
  AND ct.origin_kind = 'manual' AND ct.first_touch_id IS NULL
  AND e.event_type = 'origin_set'
  AND (e.detail ? 'ad_id' OR e.detail ? 'campaign_id');

-- QE4  Board-vs-contacts-list population gap for Origen=Anuncio (G-10): ad-origin contacts whose
--      first-touch ad is a test ad — shown on the contacts list, hidden from the board.
--      HEALTHY: explains any count difference between the two screens for the same Anuncio selection.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id)
SELECT count(*) AS ad_origin_contacts_on_test_ad
FROM contacts ct
LEFT JOIN attribution_touches ft ON ft.id = ct.first_touch_id AND ft.tenant_id = ct.tenant_id
LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = ct.tenant_id
CROSS JOIN p
WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id
  AND ct.origin_kind = ANY('{meta_ad,meta_post}') AND ad.is_test IS TRUE;

-- ============================================================================
-- End of read-only audit queries.
-- ============================================================================
