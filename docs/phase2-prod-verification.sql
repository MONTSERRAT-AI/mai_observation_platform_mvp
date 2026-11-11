-- PHASE 2 (platform) — production verification (READ-ONLY). Run AFTER deploy + the §4 backfill.
-- Every statement is a SELECT: no writes, no secrets. Gallery's ids are embedded. One row per item;
-- HEALTHY = every status OK (the "informational" rows are counts, always OK).

-- One consolidated check.
WITH p AS (SELECT 'af134ce1-67bb-484f-93ce-a1a017586bad'::uuid AS tenant_id,
                  '6790e355-9048-47d0-99c2-7822419aa526'::uuid AS client_id),

-- §1 — the escalation auto-return is 24 h (1440 min) for the client. HEALTHY = 1440 (the migration
-- moved the default + every row to 1440; a missing row COALESCEs to 1440 in the worker).
v1 AS (SELECT COALESCE(max(s.auto_return_minutes), 1440) AS v
         FROM p LEFT JOIN inbox_settings s ON s.tenant_id = p.tenant_id AND s.client_id = p.client_id),

-- §1 — escalations recorded in the transition log (the Escalados view reads these). Informational:
-- bot→pending transitions for this client's conversations (≈ 44 in the audit).
v1b AS (SELECT count(*) AS v
          FROM conversation_mode_transitions t
          JOIN conversations c ON c.id = t.conversation_id AND c.tenant_id = t.tenant_id
          CROSS JOIN p
         WHERE t.tenant_id = p.tenant_id AND t.to_mode = 'pending'
           AND EXISTS (SELECT 1 FROM workflows w
                        WHERE w.tenant_id = c.tenant_id AND w.n8n_workflow_id = c.n8n_workflow_id
                          AND w.client_id = p.client_id)),

-- §2 — third-party ("booked-by") capture. Informational: appointments that record a booker
-- different from the attendee. 0 until the n8n bot sends third-party bookings; grows afterwards.
v2 AS (SELECT count(*) AS v FROM appointments a CROSS JOIN p
        WHERE a.tenant_id = p.tenant_id AND a.client_id = p.client_id AND a.booked_by_contact_id IS NOT NULL),

-- §3 — reachability. Informational: contacts with no phone, email OR @username — the ones the CSV/
-- record now show as "Solo WhatsApp (sin número visible)" (never a blank row). Nothing is broken by a
-- non-zero count; it quantifies how many rely on the last-resort label.
v3 AS (SELECT count(*) AS v FROM contacts c CROSS JOIN p
        WHERE c.tenant_id = p.tenant_id AND c.client_id = p.client_id
          AND c.phone_e164 IS NULL AND COALESCE(btrim(c.email), '') = '' AND COALESCE(btrim(c.whatsapp_username), '') = ''),

-- §4 — data authorization backfill complete. HEALTHY = 0: every booking-page contact (origin
-- booking_page OR a public appointment) now has a stored authorization (none left "No aplica" that
-- should read "Sí"). Before the backfill this equals the ~51 discarded ones.
v4 AS (SELECT count(*) AS v FROM contacts c CROSS JOIN p
        WHERE c.tenant_id = p.tenant_id AND c.client_id = p.client_id AND c.data_authorization_at IS NULL
          AND (c.origin_kind = 'booking_page'
               OR EXISTS (SELECT 1 FROM appointments a
                           WHERE a.tenant_id = c.tenant_id AND a.contact_id = c.id AND a.origin = 'public'))),

-- §4 — authorized contacts. Informational: how many now carry a data authorization (reconstructed +
-- live). After the backfill this should be ≥ the booking-page population.
v4b AS (SELECT count(*) AS v FROM contacts c CROSS JOIN p
         WHERE c.tenant_id = p.tenant_id AND c.client_id = p.client_id AND c.data_authorization_at IS NOT NULL)

SELECT check_id, measures, value, expected, status FROM (
  SELECT '§1 auto-return' AS check_id, 'escalation auto-return threshold (minutes) for the client' AS measures,
         v1.v::text AS value, '1440 (24 h)' AS expected, CASE WHEN v1.v = 1440 THEN 'OK' ELSE 'REVIEW' END AS status, 1 AS ord FROM v1
  UNION ALL SELECT '§1 escalados','escalations in the transition log (Escalados view)', v1b.v::text, '≥ 0 (informational)', 'OK', 2 FROM v1b
  UNION ALL SELECT '§2 booked-by','appointments recording a third-party booker', v2.v::text, '≥ 0 (grows once n8n sends third-party)', 'OK', 3 FROM v2
  UNION ALL SELECT '§3 reachability','contacts shown as "Solo WhatsApp (sin número visible)"', v3.v::text, '≥ 0 (informational — never a blank row)', 'OK', 4 FROM v3
  UNION ALL SELECT '§4 authorization backfill','booking-page contacts still without a data authorization', v4.v::text, '0 (after data-authorization:backfill --apply)', CASE WHEN v4.v = 0 THEN 'OK' ELSE 'REVIEW' END, 5 FROM v4
  UNION ALL SELECT '§4 authorized','contacts carrying a data authorization', v4b.v::text, '≥ 0 (informational)', 'OK', 6 FROM v4b
) z
ORDER BY (status <> 'REVIEW'), ord;
