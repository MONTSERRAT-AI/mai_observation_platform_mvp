-- ============================================================================
-- Phase 3 (Contacts & Pipeline that read at a glance) — POST-DEPLOY verification
-- READ-ONLY. Run against PRODUCTION Postgres AFTER migrations 1841 + 1842 apply.
--
-- SAFETY: one statement, all SELECT. No writes, no DDL, no secrets. It returns one
-- row per check with an OK / REVIEW verdict; REVIEW rows float to the top.
--
-- HOW TO USE: fill REPLACE_TENANT_ID / REPLACE_CLIENT_ID once in the `p` CTE with
-- the Gallery barbershop's uuids (Q0 in docs/audit-2026-11-prod-queries.sql prints
-- them). Baselines come from the audit snapshot: 517 contacts; "Canal preferido"
-- set on 0/517 (manual) before this change; "Dueño" on 2; tasks 0; "No contactar" 0.
-- ============================================================================
WITH
p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id),

checks AS (
  -- C1 — §5: the legacy contact columns are gone (owner + do-not-contact).
  SELECT 'C1' AS check_id,
         'contacts.assigned_to / do_not_contact still present (want gone)' AS measures,
         (SELECT count(*)::text FROM information_schema.columns
           WHERE table_name = 'contacts' AND column_name IN ('assigned_to', 'do_not_contact')) AS value,
         '0' AS expected
  UNION ALL
  -- C2 — §5: the crm_tasks table is dropped.
  SELECT 'C2', 'crm_tasks table still present (want dropped)',
         (SELECT count(*)::text FROM information_schema.tables WHERE table_name = 'crm_tasks'),
         '0'
  UNION ALL
  -- C3 — §3: the derived Canal preferido columns exist and the manual one is gone.
  SELECT 'C3', 'canal columns: new present / old absent',
         (SELECT concat(
                   count(*) FILTER (WHERE column_name IN ('preferred_booking_channel', 'preferred_booking_channel_is_first_contact')),
                   ' new / ', count(*) FILTER (WHERE column_name = 'preferred_channel'), ' old')
            FROM information_schema.columns WHERE table_name = 'contacts'),
         '2 new / 0 old'
  UNION ALL
  -- C4 — §3: every contact who has booked has a derived channel (backfill complete).
  SELECT 'C4', 'booking contacts left without a derived Canal preferido',
         (SELECT count(*)::text FROM contacts ct CROSS JOIN p
           WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id
             AND ct.preferred_booking_channel IS NULL
             AND EXISTS (SELECT 1 FROM appointments a
                          WHERE a.contact_id = ct.id AND a.tenant_id = ct.tenant_id AND a.status <> 'cancelled')),
         '0'
  UNION ALL
  -- C5 — §3: Canal preferido now has coverage (the audit found it set on 0/517 before).
  SELECT 'C5', 'contacts with a derived Canal preferido (was 0 of 517)',
         (SELECT count(*)::text FROM contacts ct CROSS JOIN p
           WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id
             AND ct.preferred_booking_channel IS NOT NULL),
         '> 0'
  UNION ALL
  -- C6 — §3: the "(primer contacto)" fallback flag is only ever set for a contact with NO bookings.
  SELECT 'C6', 'first-contact flag set despite having bookings',
         (SELECT count(*)::text FROM contacts ct CROSS JOIN p
           WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id
             AND ct.preferred_booking_channel_is_first_contact
             AND EXISTS (SELECT 1 FROM appointments a
                          WHERE a.contact_id = ct.id AND a.tenant_id = ct.tenant_id AND a.status <> 'cancelled')),
         '0'
  UNION ALL
  -- C7 — context: the client's contact total against the audit baseline (517).
  SELECT 'C7', 'contacts total for the client (audit baseline 517)',
         (SELECT count(*)::text FROM contacts ct CROSS JOIN p
           WHERE ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id),
         '>= 517'
),

scored AS (
  SELECT check_id, measures, value, expected,
         CASE
           WHEN check_id IN ('C1', 'C2', 'C4', 'C6') THEN CASE WHEN value = '0' THEN 'OK' ELSE 'REVIEW' END
           WHEN check_id = 'C3' THEN CASE WHEN value = '2 new / 0 old' THEN 'OK' ELSE 'REVIEW' END
           WHEN check_id = 'C5' THEN CASE WHEN value ~ '^[0-9]+$' AND value::int > 0 THEN 'OK' ELSE 'REVIEW' END
           WHEN check_id = 'C7' THEN CASE WHEN value ~ '^[0-9]+$' AND value::int >= 517 THEN 'OK' ELSE 'REVIEW' END
           ELSE 'REVIEW'
         END AS status
    FROM checks
)
SELECT check_id, measures, value, expected, status
  FROM scored
 ORDER BY (status = 'REVIEW') DESC, check_id;
