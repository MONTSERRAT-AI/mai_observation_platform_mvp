-- ============================================================================
-- INV-1 operator triage — invitations and "stranded" accounts.
--
-- A STRANDED account = someone who signed up WITHOUT the invite link, so the signup hook
-- gave them an empty personal workspace, and who has an invitation into a real business.
-- Before INV-1 the accept page refused them ("Esta cuenta ya pertenece a otro espacio de
-- trabajo"). After INV-1 they just open the link (signed in with that email): the empty
-- workspace is discarded and the membership lands in the right business and role.
--
-- "Empty personal workspace" here mirrors the app's check (isDisposablePersonalTenant in
-- src/db/repositories/invitations.ts) on its main data tables: the user is its ONLY member,
-- as owner, with only the default client, and no n8n connection / workflow / execution /
-- contact / conversation / appointment / site. (The app also checks every other table, so
-- it can only be stricter than this query.)
--
-- READ-ONLY: plain SELECTs. Safe to run on production (Railway Postgres console / psql).
-- Query 1 returns COUNTS only. Query 2 lists emails — run it only when acting on a case.
-- ============================================================================

-- ── Query 1 — how many stranded accounts, by the state of their invitation ─────────
WITH personal AS (
  SELECT tm.user_id, tm.tenant_id
    FROM tenant_members tm
   WHERE tm.role = 'owner'
     AND (SELECT count(*) FROM tenant_members x WHERE x.tenant_id = tm.tenant_id) = 1
     AND NOT EXISTS (SELECT 1 FROM clients c        WHERE c.tenant_id = tm.tenant_id AND NOT c.is_default)
     AND NOT EXISTS (SELECT 1 FROM n8n_connections n WHERE n.tenant_id = tm.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM workflows w       WHERE w.tenant_id = tm.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM executions e      WHERE e.tenant_id = tm.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM contacts ct       WHERE ct.tenant_id = tm.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM conversations cv  WHERE cv.tenant_id = tm.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM appointments a    WHERE a.tenant_id = tm.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM sites s           WHERE s.tenant_id = tm.tenant_id)
),
stranded AS (
  SELECT p.user_id,
         bool_or(i.status = 'pending' AND i.expires_at > now())                       AS has_live_invite,
         bool_or(i.status = 'expired' OR (i.status = 'pending' AND i.expires_at <= now())) AS has_expired_invite
    FROM personal p
    JOIN "user" u      ON u.id = p.user_id
    JOIN invitations i ON i.email = lower(trim(u.email)) AND i.tenant_id <> p.tenant_id
   WHERE i.status <> 'accepted'
   GROUP BY p.user_id
)
SELECT count(*)                                                        AS stranded_accounts,
       count(*) FILTER (WHERE has_live_invite)                          AS can_accept_now,
       count(*) FILTER (WHERE NOT has_live_invite AND has_expired_invite) AS need_renew_first,
       count(*) FILTER (WHERE NOT has_live_invite AND NOT has_expired_invite) AS only_revoked_invites
  FROM stranded;

-- ── Query 2 — the cases, to act on them (lists emails) ───────────────────────────
-- What to do per row, from the business's «Usuarios y accesos» (or the agency team page):
--   invite_state = 'Pendiente' → «Copiar enlace» and send it by WhatsApp; the person opens
--                                it signed in with that email.
--   invite_state = 'Vencida'   → «Renovar», then «Copiar enlace».
--   invite_state = 'Revocada'  → invite again.
WITH personal AS (
  SELECT tm.user_id, tm.tenant_id
    FROM tenant_members tm
   WHERE tm.role = 'owner'
     AND (SELECT count(*) FROM tenant_members x WHERE x.tenant_id = tm.tenant_id) = 1
     AND NOT EXISTS (SELECT 1 FROM clients c        WHERE c.tenant_id = tm.tenant_id AND NOT c.is_default)
     AND NOT EXISTS (SELECT 1 FROM n8n_connections n WHERE n.tenant_id = tm.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM workflows w       WHERE w.tenant_id = tm.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM executions e      WHERE e.tenant_id = tm.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM contacts ct       WHERE ct.tenant_id = tm.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM conversations cv  WHERE cv.tenant_id = tm.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM appointments a    WHERE a.tenant_id = tm.tenant_id)
     AND NOT EXISTS (SELECT 1 FROM sites s           WHERE s.tenant_id = tm.tenant_id)
)
SELECT u.email,
       u."createdAt"                         AS signed_up_at,
       c.name                                AS invited_to_business,
       COALESCE(i.client_role, i.role)       AS invited_role,
       CASE WHEN i.status = 'pending' AND i.expires_at > now() THEN 'Pendiente'
            WHEN i.status IN ('pending', 'expired')            THEN 'Vencida'
            ELSE 'Revocada' END              AS invite_state,
       i.created_at                          AS invited_at,
       i.expires_at
  FROM personal p
  JOIN "user" u          ON u.id = p.user_id
  JOIN invitations i     ON i.email = lower(trim(u.email)) AND i.tenant_id <> p.tenant_id AND i.status <> 'accepted'
  LEFT JOIN clients c    ON c.id = i.member_client_id
 ORDER BY u.email, i.created_at DESC;

-- ── Query 3 — invitations that were blocking before INV-1 (counts) ───────────────
-- Pending rows already past expiry (they used to block a new invite for the same staff
-- profile); INV-1 flips them to 'expired' lazily, on the next invite/renew.
SELECT count(*) FILTER (WHERE status = 'pending' AND expires_at <= now())                                   AS lapsed_still_pending,
       count(*) FILTER (WHERE status = 'pending' AND expires_at <= now() AND scheduling_staff_id IS NOT NULL) AS lapsed_staff_invites,
       count(*) FILTER (WHERE status = 'pending' AND expires_at > now())                                    AS live_pending
  FROM invitations;
