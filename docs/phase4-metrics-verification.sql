-- PHASE 4 — production verification for Gallery, LAST CLOSED MONTH (business timezone).
-- READ-ONLY: one SELECT statement, no writes, no secrets. Run AFTER migration 1836 is deployed
-- (it reads campaign_spend_entries). Returns one row per metric: section, metric, value, check, status.
-- status: OK = the check holds; REVIEW = look at it (not necessarily wrong — see `check`); INFO = no check.
WITH
ids AS (
  SELECT 'af134ce1-67bb-484f-93ce-a1a017586bad'::uuid AS t, '6790e355-9048-47d0-99c2-7822419aa526'::uuid AS c
),
tz AS (
  SELECT COALESCE((SELECT s.timezone FROM sites s, ids WHERE s.tenant_id = ids.t AND s.client_id = ids.c ORDER BY s.created_at, s.id LIMIT 1), 'America/Bogota') AS tz
),
win AS (  -- [first day of last month 00:00 local, first day of this month 00:00 local)
  SELECT tz.tz,
         ((date_trunc('month', now() AT TIME ZONE tz.tz) - interval '1 month') AT TIME ZONE tz.tz) AS f,
         (date_trunc('month', now() AT TIME ZONE tz.tz) AT TIME ZONE tz.tz) AS u
    FROM tz
),
-- §2 cohort: opened in the window, OWN origin (origin touch, else first touch) is an ad; test data out.
cohort AS (
  SELECT o.id, o.tenant_id, o.conversation_id, ad.campaign_id, o.qualified_at, o.booked_at, o.attended_at, o.paid_at
    FROM opportunities o
    JOIN ids ON o.tenant_id = ids.t AND o.client_id = ids.c
    JOIN win ON true
    JOIN contacts ct ON ct.id = o.contact_id AND ct.tenant_id = o.tenant_id
    LEFT JOIN attribution_touches ft ON ft.id = COALESCE(o.origin_touch_id, ct.first_touch_id) AND ft.tenant_id = o.tenant_id
    LEFT JOIN ads ad ON ad.id = ft.ad_id AND ad.tenant_id = o.tenant_id
   WHERE ad.id IS NOT NULL
     AND COALESCE(o.lead_at, o.created_at) >= win.f AND COALESCE(o.lead_at, o.created_at) < win.u
     AND ad.is_test IS NOT TRUE AND upper(btrim(ct.name)) IS DISTINCT FROM 'TEST'
),
cohort_x AS (
  SELECT c.*,
         (c.qualified_at IS NOT NULL OR c.booked_at IS NOT NULL OR c.attended_at IS NOT NULL OR c.paid_at IS NOT NULL) AS r_q,
         (c.booked_at IS NOT NULL OR c.attended_at IS NOT NULL OR c.paid_at IS NOT NULL) AS r_b,
         (c.attended_at IS NOT NULL OR c.paid_at IS NOT NULL) AS r_a,
         (SELECT SUM(p.total) FROM appointments ap JOIN payments p ON p.appointment_id = ap.id AND p.tenant_id = ap.tenant_id AND p.status = 'recorded'
           WHERE ap.tenant_id = c.tenant_id AND ap.opportunity_id = c.id) AS ventas_appt,
         (SELECT SUM(p.total) FROM payments p WHERE p.tenant_id = c.tenant_id AND p.opportunity_id = c.id AND p.status = 'recorded') AS ventas_direct,
         (SELECT hm.sender FROM handoff_messages hm WHERE hm.tenant_id = c.tenant_id AND hm.conversation_id = c.conversation_id ORDER BY hm.created_at DESC, hm.id DESC LIMIT 1) AS last_sender,
         (SELECT hm.created_at FROM handoff_messages hm WHERE hm.tenant_id = c.tenant_id AND hm.conversation_id = c.conversation_id ORDER BY hm.created_at DESC, hm.id DESC LIMIT 1) AS last_at
    FROM cohort c
),
agg AS (
  SELECT count(*)::int AS leads,
         count(*) FILTER (WHERE r_q)::int AS calificados,
         count(*) FILTER (WHERE r_b)::int AS reservas,
         count(*) FILTER (WHERE r_a)::int AS asistencias,
         count(*) FILTER (WHERE paid_at IS NOT NULL)::int AS pagos,
         COALESCE(SUM(ventas_appt), 0) AS ventas,
         COALESCE(SUM(ventas_direct), 0) AS ventas_direct,
         count(*) FILTER (WHERE paid_at IS NOT NULL AND ventas_appt IS NULL)::int AS pagos_sin_cobro,
         count(*) FILTER (WHERE NOT r_b AND last_sender = 'user')::int AS sin_respuesta,
         count(*) FILTER (WHERE NOT r_b AND last_sender IN ('bot', 'human_agent') AND last_at <= now() - interval '24 hours')::int AS dejaron,
         count(DISTINCT campaign_id)::int AS campanas_con_leads,
         count(*) FILTER (WHERE campaign_id IS NULL)::int AS leads_sin_campana
    FROM cohort_x
),
-- §1/§2 spend: live entries prorated by the share of each Mon–Sun local week inside the window.
spend AS (
  SELECT COALESCE(ROUND(SUM(e.amount * EXTRACT(EPOCH FROM (LEAST(we, win.u) - GREATEST(ws, win.f))) / EXTRACT(EPOCH FROM (we - ws))), 2), 0) AS inversion,
         count(*)::int AS semanas
    FROM (SELECT e.*, (e.week_start::timestamp AT TIME ZONE w.tz) AS ws, ((e.week_start + 7)::timestamp AT TIME ZONE w.tz) AS we
            FROM campaign_spend_entries e, ids, win w
           WHERE e.tenant_id = ids.t AND e.client_id = ids.c AND e.deleted_at IS NULL) e, win
   WHERE e.we > win.f AND e.ws < win.u
),
spend_hist AS (
  SELECT count(*)::int AS live_sin_evento
    FROM campaign_spend_entries e, ids
   WHERE e.tenant_id = ids.t AND e.client_id = ids.c AND e.source = 'manual'
     AND NOT EXISTS (SELECT 1 FROM campaign_spend_events ev WHERE ev.entry_id = e.id AND ev.action = 'created')
),
-- §2 instrumentation dates (local day), derived exactly like the app.
instr AS (
  SELECT (SELECT (a.tracking_started_at AT TIME ZONE w.tz)::date FROM attribution_settings a WHERE a.tenant_id = ids.t AND a.client_id = ids.c) AS attribution,
         (SELECT (MIN(o.qualified_at) AT TIME ZONE w.tz)::date FROM opportunities o WHERE o.tenant_id = ids.t AND o.client_id = ids.c AND o.qualified_by = 'bot') AS bot,
         (SELECT (COALESCE(ps.payments_tracking_started_at, cl.created_at) AT TIME ZONE w.tz)::date
            FROM clients cl LEFT JOIN payment_settings ps ON ps.tenant_id = cl.tenant_id AND ps.client_id = cl.id
           WHERE cl.tenant_id = ids.t AND cl.id = ids.c) AS payments
    FROM ids, win w
),
-- §3 what sells: appointments starting in the window (test contact out).
appts AS (
  SELECT a.id, a.status,
         (SELECT SUM(l.line_total) FROM payments p JOIN payment_lines l ON l.payment_id = p.id AND l.kind = 'service'
           WHERE p.tenant_id = a.tenant_id AND p.appointment_id = a.id AND p.status = 'recorded') AS svc,
         (SELECT SUM(l.line_total) FROM payments p JOIN payment_lines l ON l.payment_id = p.id AND l.kind = 'product'
           WHERE p.tenant_id = a.tenant_id AND p.appointment_id = a.id AND p.status = 'recorded') AS prod,
         (SELECT SUM(l.quantity) FROM payments p JOIN payment_lines l ON l.payment_id = p.id AND l.kind = 'product'
           WHERE p.tenant_id = a.tenant_id AND p.appointment_id = a.id AND p.status = 'recorded') AS prod_qty,
         (SELECT SUM(p.total) FROM payments p WHERE p.tenant_id = a.tenant_id AND p.appointment_id = a.id AND p.status = 'recorded') AS total
    FROM appointments a
    JOIN ids ON a.tenant_id = ids.t AND a.client_id = ids.c
    JOIN win ON true
    LEFT JOIN contacts ct ON ct.id = a.contact_id AND ct.tenant_id = a.tenant_id
   WHERE a.start_at >= win.f AND a.start_at < win.u AND upper(btrim(ct.name)) IS DISTINCT FROM 'TEST'
),
sells AS (
  SELECT count(*) FILTER (WHERE status <> 'cancelled')::int AS reservas,
         count(*) FILTER (WHERE status = 'completed')::int AS asistidas,
         count(*) FILTER (WHERE status = 'no_show')::int AS no_shows,
         COALESCE(SUM(svc), 0) AS cobrado_servicios,
         count(svc)::int AS citas_cobradas,
         COALESCE(SUM(prod), 0) AS cobrado_productos,
         COALESCE(SUM(prod_qty), 0)::int AS unidades_productos,
         COALESCE(SUM(total), 0) AS cobros_totales,
         count(*) FILTER (WHERE status = 'completed' AND total IS NULL)::int AS completadas_sin_cobro
    FROM appts
),
-- §4 a Dueño override for this business (if any) must still hold the keys the spend screen needs.
override AS (
  SELECT count(*)::int AS n,
         bool_and(EXISTS (SELECT 1 FROM access_role_permissions p WHERE p.role_id = r.id AND p.permission_key = 'analytics.view')
              AND EXISTS (SELECT 1 FROM access_role_permissions p WHERE p.role_id = r.id AND p.permission_key = 'campaigns.manage')
              AND EXISTS (SELECT 1 FROM access_role_permissions p WHERE p.role_id = r.id AND p.permission_key = 'campaigns.view')) AS ok
    FROM access_roles r, ids
   WHERE r.tenant_id = ids.t AND r.client_id = ids.c AND r.system_key = 'owner'
),
rows AS (
  SELECT 0 AS ord, 'periodo' AS section, 'ventana (local)' AS metric,
         to_char(win.f AT TIME ZONE win.tz, 'YYYY-MM-DD') || ' → ' || to_char(win.u AT TIME ZONE win.tz, 'YYYY-MM-DD') || ' ' || win.tz AS value,
         'last closed month, business tz' AS "check", 'INFO' AS status FROM win
  UNION ALL SELECT 1, '§2 cohorte', 'leads', leads::text, 'leads ≥ calificados ≥ reservas ≥ asistencias ≥ pagos',
         CASE WHEN leads >= calificados AND calificados >= reservas AND reservas >= asistencias AND asistencias >= pagos THEN 'OK' ELSE 'REVIEW' END FROM agg
  UNION ALL SELECT 2, '§2 cohorte', 'calificados', calificados::text, '% of leads ≤ 100', CASE WHEN calificados <= leads THEN 'OK' ELSE 'REVIEW' END FROM agg
  UNION ALL SELECT 3, '§2 cohorte', 'reservas', reservas::text, '% of leads ≤ 100', CASE WHEN reservas <= leads THEN 'OK' ELSE 'REVIEW' END FROM agg
  UNION ALL SELECT 4, '§2 cohorte', 'asistencias', asistencias::text, '% of leads ≤ 100', CASE WHEN asistencias <= leads THEN 'OK' ELSE 'REVIEW' END FROM agg
  UNION ALL SELECT 5, '§2 cohorte', 'pagos', pagos::text, 'pagos without a recorded payment = ' || pagos_sin_cobro, CASE WHEN pagos_sin_cobro = 0 THEN 'OK' ELSE 'REVIEW' END FROM agg
  UNION ALL SELECT 6, '§2 cohorte', 'leads de anuncios sin campaña', leads_sin_campana::text, 'shown as their own row; assign the ads to a campaign', CASE WHEN leads_sin_campana = 0 THEN 'OK' ELSE 'REVIEW' END FROM agg
  UNION ALL SELECT 7, '§2 dinero', 'ventas (cobrado)', ventas::text, 'cross-check via payments.opportunity_id = ' || ventas_direct || ' (may lag when the sale was created after the payment)', CASE WHEN ventas = ventas_direct THEN 'OK' ELSE 'REVIEW' END FROM agg
  UNION ALL SELECT 8, '§2 dinero', 'inversión (prorrateada)', inversion::text, semanas || ' live week(s) overlap the month', CASE WHEN semanas > 0 THEN 'OK' ELSE 'REVIEW' END FROM spend
  UNION ALL SELECT 9, '§2 dinero', 'costo por lead', COALESCE(ROUND(inversion / NULLIF(leads, 0), 0)::text, '—'), 'inversión ÷ leads; — when 0 leads or no spend', 'INFO' FROM agg, spend
  UNION ALL SELECT 10, '§2 dinero', 'costo por cliente que pagó', COALESCE(ROUND(inversion / NULLIF(CASE WHEN inversion > 0 THEN pagos END, 0), 0)::text, '—'), 'inversión ÷ pagos', 'INFO' FROM agg, spend
  UNION ALL SELECT 11, '§2 dinero', 'retorno (ROAS)', COALESCE(ROUND(ventas / NULLIF(inversion, 0), 2)::text || '×', '—'), 'ventas ÷ inversión', 'INFO' FROM agg, spend
  UNION ALL SELECT 12, '§2 respuesta', '% sin respuesta del negocio', COALESCE(ROUND(100.0 * sin_respuesta / NULLIF(leads, 0))::text || '% (' || sin_respuesta || ')', '—'), 'not booked, customer spoke last', 'INFO' FROM agg
  UNION ALL SELECT 13, '§2 respuesta', '% dejaron de responder', COALESCE(ROUND(100.0 * dejaron / NULLIF(leads, 0))::text || '% (' || dejaron || ')', '—'), 'not booked, business spoke last ≥ 24 h', 'INFO' FROM agg
  UNION ALL SELECT 14, '§2 banner', 'atribución desde', COALESCE(attribution::text, 'nunca'), 'expected 2026-10-17', CASE WHEN attribution = DATE '2026-10-17' THEN 'OK' ELSE 'REVIEW' END FROM instr
  UNION ALL SELECT 15, '§2 banner', 'calificación del bot desde', COALESCE(bot::text, 'nunca'), 'expected 2026-10-20', CASE WHEN bot = DATE '2026-10-20' THEN 'OK' ELSE 'REVIEW' END FROM instr
  UNION ALL SELECT 16, '§2 banner', 'pagos desde', COALESCE(payments::text, 'nunca'), 'expected 2026-10-23', CASE WHEN payments = DATE '2026-10-23' THEN 'OK' ELSE 'REVIEW' END FROM instr
  UNION ALL SELECT 17, '§2 banner', '"Datos incompletos antes del"', GREATEST(attribution, bot, payments)::text, 'banner shows for last month when its first day is before this date', 'INFO' FROM instr
  UNION ALL SELECT 18, '§1 historial', 'entradas sin evento "created"', live_sin_evento::text, 'every hand-entered spend row has its audit event', CASE WHEN live_sin_evento = 0 THEN 'OK' ELSE 'REVIEW' END FROM spend_hist
  UNION ALL SELECT 19, '§3 qué se vende', 'reservas (no canceladas)', reservas::text, 'asistidas + no-shows ≤ reservas', CASE WHEN asistidas + no_shows <= reservas THEN 'OK' ELSE 'REVIEW' END FROM sells
  UNION ALL SELECT 20, '§3 qué se vende', 'asistidas', asistidas::text, 'completed without a recorded payment = ' || completadas_sin_cobro, 'INFO' FROM sells
  UNION ALL SELECT 21, '§3 qué se vende', 'no-shows', no_shows::text, '', 'INFO' FROM sells
  UNION ALL SELECT 22, '§3 qué se vende', 'cobrado servicios', cobrado_servicios::text, 'servicios + productos = total of recorded payments (' || cobros_totales || ')',
         CASE WHEN cobrado_servicios + cobrado_productos = cobros_totales THEN 'OK' ELSE 'REVIEW' END FROM sells
  UNION ALL SELECT 23, '§3 qué se vende', 'ticket promedio', COALESCE(ROUND(cobrado_servicios / NULLIF(citas_cobradas, 0), 0)::text, '—'), 'cobrado servicios ÷ ' || citas_cobradas || ' citas cobradas', 'INFO' FROM sells
  UNION ALL SELECT 24, '§3 qué se vende', 'productos: unidades / cobrado', unidades_productos || ' / ' || cobrado_productos, '', 'INFO' FROM sells
  UNION ALL SELECT 25, '§4 permisos', 'override del Dueño', CASE WHEN n = 0 THEN 'sin override (rol por defecto)' ELSE n || ' override(s)' END,
         'a Dueño override must hold campaigns.view + campaigns.manage + analytics.view', CASE WHEN n = 0 OR ok THEN 'OK' ELSE 'REVIEW' END FROM override
)
SELECT section, metric, value, "check", status FROM rows ORDER BY ord;
