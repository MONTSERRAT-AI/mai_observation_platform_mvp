-- saas-2.5 test-message cleanup — BEFORE / AFTER check. READ ONLY. Counts, timestamps and fixed ids only.
-- Targets: src/saas/testMessageCleanup.ts (DEC7_TEST_MESSAGE); test/unit/saasTestMessageCleanup.test.ts
-- fails if these ids drift from the module. Before the cleanup expect 2 / 1 / 1; after, 0 / 0 / 1.
BEGIN READ ONLY;

WITH conv AS (SELECT * FROM conversations WHERE id = '37994357-adb7-4154-80d4-013c42adaef7' AND tenant_id = 'af134ce1-67bb-484f-93ce-a1a017586bad')
SELECT
  (SELECT count(*) FROM handoff_messages m JOIN conv ON conv.id = m.conversation_id
    WHERE m.id IN ('ac347688-da27-4ef7-91e6-11fef777201a', '739f2a7d-0259-462a-bd79-0f70fdd2f9f3')) AS test_messages,
  (SELECT count(*) FROM contact_identities ci JOIN conv ON conv.contact_id = ci.contact_id
    WHERE ci.id = 'f6e1ac61-21cf-4c37-ac7b-c3e6dd990cc5') AS test_identity,
  (SELECT count(*) FROM conv) AS conversation,
  (SELECT count(*) FROM handoff_messages m JOIN conv ON conv.id = m.conversation_id
    WHERE m.id NOT IN ('ac347688-da27-4ef7-91e6-11fef777201a', '739f2a7d-0259-462a-bd79-0f70fdd2f9f3')) AS other_messages,
  (SELECT count(*) FROM contact_identities ci JOIN conv ON conv.contact_id = ci.contact_id) AS contact_identities,
  (SELECT to_char(last_message_at AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD HH24:MI:SS') FROM conv) AS last_message_bogota,
  (SELECT to_char(last_user_message_at AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD HH24:MI:SS') FROM conv) AS last_customer_message_bogota;

ROLLBACK;
