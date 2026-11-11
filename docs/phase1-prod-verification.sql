-- PHASE 1 — production verification (READ-ONLY). Run AFTER deploy + the backfills.
-- Every statement is a SELECT: no writes, no secrets, results small enough to paste. Each query
-- names the fix it confirms and the value a HEALTHY result shows. Fill the two ids once (V0).

-- V0  [SETUP] tenant + client ids. Copy the two uuids into REPLACE_TENANT_ID / REPLACE_CLIENT_ID below.
SELECT t.id AS tenant_id, t.name AS tenant_name, c.id AS client_id, c.name AS client_name, c.is_default
  FROM tenants t JOIN clients c ON c.tenant_id = t.id
 ORDER BY t.name, c.is_default DESC, c.name;

-- One consolidated check (one row per fix). HEALTHY = every status OK.
WITH p AS (SELECT 'REPLACE_TENANT_ID'::uuid AS tenant_id, 'REPLACE_CLIENT_ID'::uuid AS client_id),

-- §1 (B-01): leads opened the evening of 31-Oct Bogotá (00:00–04:59 UTC on 1-Nov) now belong to
-- October. This counts the boundary rows the UTC window used to misfile — informational, > 0 means
-- the window fix actually moved rows (it is not an error).
v1 AS (SELECT count(*) AS v FROM opportunities o CROSS JOIN p
        WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id
          AND COALESCE(o.lead_at,o.created_at) >= '2026-10-31T19:00:00Z'
          AND COALESCE(o.lead_at,o.created_at) <  '2026-11-01T05:00:00Z'),

-- §2 (B-03): sales whose OWN origin touch differs from the contact's first touch — these are now
-- attributed to their own ad. Informational (the per-sale truth the board/strip now use).
v2 AS (SELECT count(*) AS v FROM opportunities o
         JOIN contacts ct ON ct.id=o.contact_id AND ct.tenant_id=o.tenant_id
         LEFT JOIN attribution_touches ot ON ot.id=o.origin_touch_id AND ot.tenant_id=o.tenant_id
         LEFT JOIN attribution_touches ft ON ft.id=ct.first_touch_id AND ft.tenant_id=o.tenant_id
         CROSS JOIN p
        WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id
          AND o.origin_touch_id IS NOT NULL AND ot.ad_id IS DISTINCT FROM ft.ad_id),

-- §3 (B-04): an active appointment on a sale still at lead/qualified. HEALTHY = 0 (the race branch
-- now advances the raced-in sale to booked).
v3 AS (SELECT count(*) AS v FROM appointments a JOIN opportunities o ON o.id=a.opportunity_id AND o.tenant_id=a.tenant_id CROSS JOIN p
        WHERE a.tenant_id=p.tenant_id AND a.client_id=p.client_id AND a.status IN ('scheduled','confirmed')
          AND o.status='open' AND o.stage IN ('lead','qualified')),

-- §4 (QE1): INFORMATIONAL. The §4 fix HIDES test data by default; it does not delete it, so a count
-- of test rows in the DB is never 0 and cannot be a pass/fail gate. This reports how many test
-- opportunities exist (a non-lost sale whose RESOLVED origin is a test ad, or a contact named
-- "TEST"). They do NOT appear on the board/strip/list unless you add ?test=1 to the URL — verify
-- that on screen (and the "test data hidden by default" integration test asserts the board query
-- excludes them). So: value = how many are hidden; expected = informational, status always OK.
v4 AS (SELECT count(*) AS v FROM opportunities o
         JOIN contacts ct ON ct.id=o.contact_id AND ct.tenant_id=o.tenant_id
         LEFT JOIN attribution_touches ft ON ft.id=COALESCE(o.origin_touch_id, ct.first_touch_id) AND ft.tenant_id=o.tenant_id
         LEFT JOIN ads ad ON ad.id=ft.ad_id AND ad.tenant_id=o.tenant_id CROSS JOIN p
        WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id AND o.status<>'lost'
          AND (ad.is_test IS TRUE OR upper(btrim(ct.name))='TEST')),

-- §5 (QA4): contacts with at least one appointment OF THEIR OWN but no sale. HEALTHY = 0 after
-- `pipeline:backfill --apply` (before it, this equals the own-appointment contacts the backfill will
-- open sales for — the pre-tracking bookings). A third-party ATTENDEE — whose only appointment was
-- booked for them from someone else's conversation — is excluded, because that sale is the sender's.
v5 AS (SELECT count(*) AS v FROM contacts ct CROSS JOIN p
        WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id
          AND NOT EXISTS (SELECT 1 FROM opportunities o WHERE o.contact_id=ct.id AND o.tenant_id=ct.tenant_id)
          AND EXISTS (
            SELECT 1 FROM appointments a
             WHERE a.contact_id=ct.id AND a.tenant_id=ct.tenant_id
               AND (a.source_conversation_id IS NULL
                    OR (SELECT cv.contact_id FROM conversations cv WHERE cv.id=a.source_conversation_id AND cv.tenant_id=a.tenant_id) = ct.id))),

-- §6 (G-02): a sale flagged implicit AND carrying a qualifier at once (the QA10 overlap). HEALTHY = 0
-- (migration 1833 clears qualified_by on every implicitly-qualified sale; the engine never sets both).
v6 AS (SELECT count(*) AS v FROM opportunities o CROSS JOIN p
        WHERE o.tenant_id=p.tenant_id AND o.client_id=p.client_id
          AND o.qualified_implicitly = true AND o.qualified_by IS NOT NULL),

-- §7 (G-01): a contact with a completed visit still typed "sin_visitas", or with none typed as a
-- customer — i.e. the derived type disagrees with the facts. HEALTHY = 0 (maintained + backfilled).
v7 AS (SELECT count(*) AS v FROM contacts ct CROSS JOIN p
        WHERE ct.tenant_id=p.tenant_id AND ct.client_id=p.client_id
          AND ((ct.customer_type='sin_visitas' AND EXISTS (SELECT 1 FROM appointments a WHERE a.contact_id=ct.id AND a.tenant_id=ct.tenant_id AND a.status='completed'))
            OR (ct.customer_type IN ('cliente','recurrente','inactivo') AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.contact_id=ct.id AND a.tenant_id=ct.tenant_id AND a.status='completed'))))

SELECT check_id, measures, value, expected, status FROM (
  SELECT '§1 B-01' AS check_id, 'leads on the 31-Oct Bogotá boundary now in October' AS measures, v1.v::text AS value, '≥ 0 (informational)' AS expected, 'OK' AS status, 1 AS ord FROM v1
  UNION ALL SELECT '§2 B-03','sales attributed to their OWN ad, not the contact first touch', v2.v::text, '≥ 0 (informational)', 'OK', 2 FROM v2
  UNION ALL SELECT '§3 B-04','active appointment on a lead/qualified sale', v3.v::text, '0', CASE WHEN v3.v=0 THEN 'OK' ELSE 'REVIEW' END, 3 FROM v3
  UNION ALL SELECT '§4 QE1','test opportunities hidden from the board by default (verify on screen with ?test=1)', v4.v::text, '(informational — hidden, not deleted)', 'OK', 4 FROM v4
  UNION ALL SELECT '§5 QA4','own-appointment contacts with no sale (0 after pipeline:backfill --apply)', v5.v::text, '0', CASE WHEN v5.v=0 THEN 'OK' ELSE 'REVIEW' END, 5 FROM v5
  UNION ALL SELECT '§6 G-02','sales both implicit AND carrying a qualifier (QA10 overlap)', v6.v::text, '0', CASE WHEN v6.v=0 THEN 'OK' ELSE 'REVIEW' END, 6 FROM v6
  UNION ALL SELECT '§7 G-01','derived Tipo de cliente disagreeing with the visits', v7.v::text, '0', CASE WHEN v7.v=0 THEN 'OK' ELSE 'REVIEW' END, 7 FROM v7
) z
ORDER BY (status <> 'REVIEW'), ord;
