/**
 * VALUE DASHBOARD — the SQL, as ONE text so every query is reviewable in one place.
 *
 * The first part (Q0, Q3, Q2, Q4–Q8) comes from consultas.sql v3.1 of the spec delivery
 * (entrega-dashboard-valor/): the queries its synthetic scenarios and mutations validated. Do not
 * edit them here without re-running that suite — test/value-dashboard/run-spec.mjs runs it against
 * THIS text. data-2 changed: the ONE test-data rule (src/metrics/sql.ts) in Q6/Q7, and Q4b's comment
 * (money is cobrado now, BUG-1). data-4 (2026-12) REMOVED the evidence gate (the execution ↔ message
 * contrast Q1/Q1b/Q9 and the manual review): the conversation metrics (Q3, Q2/Q2d) are read straight
 * from the messages MAI stores and always shown; their conversations now follow the test-data rule
 * too (a contact named «TEST» or whose first touch is a test ad). The appointment figures of the
 * screen come from the metrics module; Q4a/Q4b remain as the reference the integration test
 * compares with.
 * The second part holds the implementation's extensions; each refines one validated query
 * without changing its rule, and test/integration/valueDashboard.test.ts checks their totals
 * against the original.
 *
 * Parameters are psql-style :'name' placeholders; runTagged() in valueDashboard.ts turns
 * them into $n bind parameters (never string interpolation).
 */
import { ownerJoin, ownedUnambiguouslyBy } from '../../conversations/owner.js';
import { appointmentNotTestWhere, contactNotTestWhere } from '../../metrics/sql.js';
import { botValueSql } from '../../scheduling/botValues.js';

// saas-2.1: a conversation's client comes from THE owner resolver (src/conversations/owner.ts).
// The dashboard keeps its own rule on top of it: only conversations owned WITHOUT AMBIGUITY count —
// through a workflow row synced under one client only (a workflow id under 2+ clients is excluded,
// never guessed) or, saas-C1, through the business's own native WhatsApp account.
const OWN = ownerJoin('c');
const MINE = ownedUnambiguouslyBy('own', ":'client'");

// saas-3.2: the bot is ONE origin/actor, whichever value a row carries (src/scheduling/botValues.ts).
const BOT_ORIGIN = botValueSql('a.origin');
const BOT_ACTOR = botValueSql('e.actor_type');

// data-2 / BUG-2: the ONE test-data rule (src/metrics/sql.ts) in every query the dashboard runs.
const APPT_REAL = appointmentNotTestWhere('a');
const CONTACT_REAL = contactNotTestWhere('c');
// data-4: the conversations of the client (owner resolver, unambiguous rule above), minus test
// conversations (their contact follows the same test rule; a conversation without a contact counts).
const CONV_OF_CLIENT = `SELECT c.id FROM conversations c ${OWN}
    LEFT JOIN contacts tc ON tc.id = c.contact_id AND tc.tenant_id = c.tenant_id
   WHERE c.tenant_id = :'tenant' AND ${MINE} AND ${contactNotTestWhere('tc')}`;

export const VALUE_DASHBOARD_SQL = `-- Dashboard de valor — consultas de referencia v3 (PostgreSQL, solo lectura).
-- Parámetros (psql -v):
--   :'tenant' :'client'      ids
--   :'from'   :'to'          periodo [from, to) (timestamptz)
--   :'now'                   instante de corte para ventanas abiertas (normalmente now())
--   :'ventana'               ventana de respuesta de un turno (p. ej. '30 minutes')
-- Convención: un dato DESCONOCIDO es NULL, nunca 0. Un 0 significa "medido y ninguno".
-- Cada consulta tiene escenarios propios en pruebas/consultas.test.mjs.

-- ── Q0. Conversaciones del cliente (base de lo conversacional) ──────────────────────
-- conversations no tiene client_id: se llega por workflows.client_id. workflows es único
-- por (n8n_connection_id, n8n_workflow_id), no por tenant: un id que apunta a más de un
-- cliente del tenant hace la conversación AMBIGUA — se excluye y se informa.
-- (data-4: ya no la usa la pantalla; queda como referencia del dueño de una conversación.)
-- Q0
SELECT count(*) FILTER (WHERE ${MINE}) AS conversaciones_del_cliente,
       count(*) FILTER (WHERE own.ambiguous AND :'client' = ANY(own.workflow_client_ids)) AS conversaciones_ambiguas_excluidas
  FROM conversations c ${OWN}
 WHERE c.tenant_id = :'tenant';

-- ── Q3. Turnos del cliente y su respuesta ───────────────────────────────────────────
-- Desde los mensajes que guarda MAI (handoff_messages), siempre visible. Un TURNO
-- empieza en un mensaje del cliente cuyo mensaje anterior (en TODA la historia) no es del
-- cliente; termina donde empieza el siguiente. Su RESPUESTA es el primer mensaje del bot o
-- del equipo dentro del turno. Estados: bot / persona (dentro de la ventana), tardia,
-- sin_respuesta_observable (ventana vencida), en_curso (ventana abierta a :'now').
-- Mediana/p90 solo de los respondidos por el bot; NULL si no hay ninguno.
-- Q3
WITH wfc AS (
  SELECT n8n_workflow_id FROM workflows WHERE tenant_id = :'tenant'
   GROUP BY n8n_workflow_id HAVING count(DISTINCT client_id) = 1 AND bool_or(client_id = :'client')
), conv AS (
  ${CONV_OF_CLIENT}
), msgs AS (
  SELECT m.id, m.conversation_id, m.sender, m.occurred_at,
         lag(m.sender) OVER (PARTITION BY m.conversation_id ORDER BY m.occurred_at, m.id) AS prev_sender
    FROM handoff_messages m JOIN conv ON conv.id = m.conversation_id
   WHERE m.tenant_id = :'tenant' AND m.occurred_at < :'now'
), starts AS (
  SELECT id, conversation_id, occurred_at AS start_at,
         lead(occurred_at) OVER (PARTITION BY conversation_id ORDER BY occurred_at, id) AS next_start
    FROM msgs WHERE sender = 'user' AND prev_sender IS DISTINCT FROM 'user'
), turns AS (
  SELECT s.conversation_id, s.start_at, r.sender AS first_responder, r.occurred_at AS first_reply_at
    FROM starts s
    LEFT JOIN LATERAL (
      SELECT m.sender, m.occurred_at FROM msgs m
       WHERE m.conversation_id = s.conversation_id AND m.sender <> 'user'
         AND (m.occurred_at, m.id) > (s.start_at, s.id)
         AND (s.next_start IS NULL OR m.occurred_at < s.next_start)
       ORDER BY m.occurred_at, m.id LIMIT 1
    ) r ON true
   WHERE s.start_at >= :'from' AND s.start_at < :'to'
), classified AS (
  SELECT *, CASE
      WHEN first_reply_at IS NOT NULL AND first_reply_at < start_at + :'ventana'::interval
        THEN CASE WHEN first_responder = 'bot' THEN 'bot' ELSE 'persona' END
      WHEN first_reply_at IS NOT NULL THEN 'tardia'
      WHEN start_at + :'ventana'::interval <= :'now'::timestamptz THEN 'sin_respuesta_observable'
      ELSE 'en_curso' END AS estado
    FROM turns
)
SELECT count(*)                                              AS turnos,
       count(*) FILTER (WHERE estado = 'bot')                AS respondidos_por_bot,
       count(*) FILTER (WHERE estado = 'persona')            AS respondidos_por_persona,
       count(*) FILTER (WHERE estado = 'tardia')             AS respuesta_tardia,
       count(*) FILTER (WHERE estado = 'sin_respuesta_observable') AS sin_respuesta_observable,
       count(*) FILTER (WHERE estado = 'en_curso')           AS en_curso,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM first_reply_at - start_at)) FILTER (WHERE estado = 'bot') AS mediana_bot_s,
       percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM first_reply_at - start_at)) FILTER (WHERE estado = 'bot') AS p90_bot_s
  FROM classified;

-- ── Q2. Una clase por conversación y la UNIDAD contabilizable ───────────────────────
-- Desde los mensajes que guarda MAI, siempre visible. Población: conversaciones con algún
-- turno que empieza en el periodo, o con una cita del BOT (origen del bot: n8n o bot, saas-3.2) creada en el
-- periodo y ligada a ella. Dos dimensiones separadas:
--   resultado            cita del bot ligada a la conversación
--   intervención humana  mensaje del equipo en el periodo, transición a pending/human en el
--                        periodo, o la conversación ya estaba fuera del bot al empezar
-- Clase excluyente (solo U2 y U1 suman tiempo): con_intervencion_humana → u2_cita_bot →
-- en_curso → u1_respondida_por_bot → con_turnos_sin_respuesta.
-- U3 (página de reservas) sale de Q4a con origin = 'public': nunca coincide con U2.
-- Q2
WITH wfc AS (
  SELECT n8n_workflow_id FROM workflows WHERE tenant_id = :'tenant'
   GROUP BY n8n_workflow_id HAVING count(DISTINCT client_id) = 1 AND bool_or(client_id = :'client')
), conv AS (
  ${CONV_OF_CLIENT}
), msgs AS (
  SELECT m.id, m.conversation_id, m.sender, m.occurred_at,
         lag(m.sender) OVER (PARTITION BY m.conversation_id ORDER BY m.occurred_at, m.id) AS prev_sender
    FROM handoff_messages m JOIN conv ON conv.id = m.conversation_id
   WHERE m.tenant_id = :'tenant' AND m.occurred_at < :'now'
), starts AS (
  SELECT id, conversation_id, occurred_at AS start_at,
         lead(occurred_at) OVER (PARTITION BY conversation_id ORDER BY occurred_at, id) AS next_start
    FROM msgs WHERE sender = 'user' AND prev_sender IS DISTINCT FROM 'user'
), turns AS (
  SELECT s.conversation_id, s.start_at, r.sender AS first_responder, r.occurred_at AS first_reply_at
    FROM starts s
    LEFT JOIN LATERAL (
      SELECT m.sender, m.occurred_at FROM msgs m
       WHERE m.conversation_id = s.conversation_id AND m.sender <> 'user'
         AND (m.occurred_at, m.id) > (s.start_at, s.id)
         AND (s.next_start IS NULL OR m.occurred_at < s.next_start)
       ORDER BY m.occurred_at, m.id LIMIT 1
    ) r ON true
   WHERE s.start_at >= :'from' AND s.start_at < :'to'
), classified AS (
  SELECT conversation_id, CASE
      WHEN first_reply_at IS NOT NULL AND first_reply_at < start_at + :'ventana'::interval
        THEN CASE WHEN first_responder = 'bot' THEN 'bot' ELSE 'persona' END
      WHEN first_reply_at IS NOT NULL THEN 'tardia'
      WHEN start_at + :'ventana'::interval <= :'now'::timestamptz THEN 'sin_respuesta_observable'
      ELSE 'en_curso' END AS estado
    FROM turns
), bot_appt AS (
  SELECT DISTINCT a.source_conversation_id AS conversation_id
    FROM appointments a JOIN conv ON conv.id = a.source_conversation_id
   WHERE a.tenant_id = :'tenant' AND a.client_id = :'client' AND ${BOT_ORIGIN}
     AND a.created_at >= :'from' AND a.created_at < :'to'
), population AS (
  SELECT conversation_id FROM classified UNION SELECT conversation_id FROM bot_appt
), facts AS (
  SELECT p.conversation_id,
         EXISTS (SELECT 1 FROM bot_appt b WHERE b.conversation_id = p.conversation_id) AS cita_bot,
         ( EXISTS (SELECT 1 FROM handoff_messages m WHERE m.tenant_id = :'tenant' AND m.conversation_id = p.conversation_id AND m.sender = 'human_agent'
                    AND m.occurred_at >= :'from' AND m.occurred_at < :'to')
        OR EXISTS (SELECT 1 FROM conversation_mode_transitions t WHERE t.tenant_id = :'tenant' AND t.conversation_id = p.conversation_id AND t.to_mode IN ('pending','human')
                    AND t.created_at >= :'from' AND t.created_at < :'to')
        OR coalesce((SELECT t.to_mode FROM conversation_mode_transitions t WHERE t.tenant_id = :'tenant' AND t.conversation_id = p.conversation_id AND t.created_at < :'from'
                      ORDER BY t.created_at DESC, t.id DESC LIMIT 1), 'bot') <> 'bot'
         ) AS intervencion_humana,
         count(cl.*)                                            AS turnos,
         count(cl.*) FILTER (WHERE cl.estado = 'bot')           AS turnos_bot,
         count(cl.*) FILTER (WHERE cl.estado = 'en_curso')      AS turnos_en_curso
    FROM population p LEFT JOIN classified cl ON cl.conversation_id = p.conversation_id
   GROUP BY p.conversation_id
), labelled AS (
  SELECT *, CASE
      WHEN intervencion_humana THEN 'con_intervencion_humana'
      WHEN cita_bot THEN 'u2_cita_bot'
      WHEN turnos_en_curso > 0 THEN 'en_curso'
      WHEN turnos > 0 AND turnos_bot = turnos THEN 'u1_respondida_por_bot'
      ELSE 'con_turnos_sin_respuesta' END AS clase
    FROM facts
)
SELECT count(*) FILTER (WHERE clase = 'con_intervencion_humana')                AS con_intervencion_humana,
       count(*) FILTER (WHERE clase = 'con_intervencion_humana' AND cita_bot)   AS con_intervencion_humana_y_cita_bot,
       count(*) FILTER (WHERE clase = 'u2_cita_bot')                            AS u2_cita_bot,
       count(*) FILTER (WHERE clase = 'en_curso')                               AS en_curso,
       count(*) FILTER (WHERE clase = 'u1_respondida_por_bot')                  AS u1_respondida_por_bot,
       count(*) FILTER (WHERE clase = 'con_turnos_sin_respuesta')               AS con_turnos_sin_respuesta
  FROM labelled;

-- ── Q4a. Reservas CREADAS en el periodo, por canal y estado ACTUAL ──────────────────
-- Una fila por (canal, estado). Actividad de reserva del periodo, no servicios realizados
-- en él. \`valor\` es NULL cuando ninguna cita de la fila tiene precio (desconocido); si
-- solo algunas lo tienen, \`valor\` es PARCIAL y \`sin_precio\` dice cuántas faltan. Que no
-- exista la fila significa 0 citas (medido). U3 = filas con canal 'public'.
-- Q4a
SELECT origin AS canal, status AS estado,
       count(*)                AS reservas_creadas,
       count(price_snapshot)   AS con_precio,
       count(*) - count(price_snapshot) AS sin_precio,
       sum(price_snapshot)     AS valor
  FROM appointments
 WHERE tenant_id = :'tenant' AND client_id = :'client' AND created_at >= :'from' AND created_at < :'to'
 GROUP BY origin, status;

-- ── Q4b. Servicios CON FECHA en el periodo, por canal y estado ──────────────────────
-- La cita es del periodo por su fecha (start_at). Precio de lista, no dinero cobrado: lo
-- cobrado sale de los pagos registrados (módulo de métricas, data-2). Mismas reglas de NULL que Q4a.
-- Q4b
SELECT origin AS canal, status AS estado,
       count(*)                AS citas_del_periodo,
       count(price_snapshot)   AS con_precio,
       count(*) - count(price_snapshot) AS sin_precio,
       sum(price_snapshot)     AS valor
  FROM appointments
 WHERE tenant_id = :'tenant' AND client_id = :'client' AND start_at >= :'from' AND start_at < :'to'
 GROUP BY origin, status;

-- ── Q5. Reservas del bot hechas FUERA DEL HORARIO SEMANAL CONFIGURADO ───────────────
-- No considera cierres puntuales (exceptions) ni festivos. \`valor\`: 0 si no hay ninguna
-- reserva, NULL si las hay pero ninguna tiene precio, parcial si faltan algunos.
-- Q5
SELECT count(*) AS reservas_bot_fuera_horario_semanal,
       count(a.price_snapshot) AS con_precio,
       count(*) - count(a.price_snapshot) AS sin_precio,
       CASE WHEN count(*) = 0 THEN 0 ELSE sum(a.price_snapshot) END AS valor
  FROM appointments a JOIN sites s ON s.id = a.site_id AND s.tenant_id = a.tenant_id
 WHERE a.tenant_id = :'tenant' AND a.client_id = :'client' AND ${BOT_ORIGIN}
   AND a.created_at >= :'from' AND a.created_at < :'to'
   AND NOT EXISTS (
     SELECT 1 FROM jsonb_array_elements(coalesce(s.opening_hours -> (ARRAY['sun','mon','tue','wed','thu','fri','sat'])[extract(dow FROM a.created_at AT TIME ZONE s.timezone)::int + 1], '[]'::jsonb)) r
      WHERE (a.created_at AT TIME ZONE s.timezone)::time >= (r ->> 'start')::time
        AND (a.created_at AT TIME ZONE s.timezone)::time <  (r ->> 'end')::time);

-- ── Q6. Gestiones del bot sobre citas existentes (conteo, sin minutos) ──────────────
-- Q6
SELECT e.event_type, count(*) AS gestiones
  FROM appointment_events e JOIN appointments a ON a.id = e.appointment_id AND a.tenant_id = e.tenant_id
 WHERE e.tenant_id = :'tenant' AND a.client_id = :'client' AND ${BOT_ACTOR}
   AND e.event_type IN ('appointment_rescheduled','appointment_cancelled','appointment_confirmed')
   AND e.created_at >= :'from' AND e.created_at < :'to'
   AND ${APPT_REAL}
 GROUP BY e.event_type;

-- ── Q7. Cohorte de clientes nuevos y valor de sus servicios EN EL PERIODO ───────────
-- Periodo efectivo [greatest(from, tracking_started_at), to). Sin seguimiento → ninguna
-- fila (Q7s lo explica). Valor = servicios COMPLETADOS con fecha dentro del periodo
-- efectivo, de los contactos creados en ese mismo periodo: 0 si no completaron ninguno,
-- NULL si completaron pero ninguno tiene precio, parcial si faltan algunos.
-- Q7
WITH win AS (
  SELECT greatest(:'from'::timestamptz, s.tracking_started_at) AS start_at
    FROM attribution_settings s
   WHERE s.tenant_id = :'tenant' AND s.client_id = :'client'
     AND s.tracking_started_at IS NOT NULL AND s.tracking_started_at < :'to'
)
SELECT coalesce(c.origin_kind, 'sin_origen') AS origen,
       count(DISTINCT c.id) AS clientes_nuevos,
       count(a.id) FILTER (WHERE a.status = 'completed') AS completadas,
       count(a.id) FILTER (WHERE a.status = 'completed' AND a.price_snapshot IS NULL) AS completadas_sin_precio,
       CASE WHEN count(a.id) FILTER (WHERE a.status = 'completed') = 0 THEN 0
            ELSE sum(a.price_snapshot) FILTER (WHERE a.status = 'completed') END AS valor_servicios_completados_en_periodo
  FROM win
  JOIN contacts c ON c.tenant_id = :'tenant' AND c.client_id = :'client' AND c.created_at >= win.start_at AND c.created_at < :'to'
                  AND ${CONTACT_REAL}
  LEFT JOIN appointments a ON a.contact_id = c.id AND a.tenant_id = c.tenant_id AND a.client_id = c.client_id
                          AND a.start_at >= win.start_at AND a.start_at < :'to'
 GROUP BY 1;

-- Q7s: ¿desde cuándo hay seguimiento? ("seguimiento desde el 11 oct" o "sin seguimiento")
-- Q7s
SELECT tracking_started_at,
       greatest(:'from'::timestamptz, tracking_started_at) AS inicio_efectivo,
       tracking_started_at > :'from'::timestamptz AS periodo_parcial
  FROM attribution_settings WHERE tenant_id = :'tenant' AND client_id = :'client';

-- ── Q8. Salud de las automatizaciones (NO es trabajo útil) ──────────────────────────
-- Q8
SELECT count(*) AS ejecuciones,
       count(*) FILTER (WHERE e.status IN ('error','crashed')) AS con_error
  FROM executions e
  JOIN workflows w ON w.tenant_id = e.tenant_id AND w.n8n_connection_id = e.n8n_connection_id AND w.n8n_workflow_id = e.n8n_workflow_id
 WHERE e.tenant_id = :'tenant' AND w.tenant_id = :'tenant' AND w.client_id = :'client'
   AND e.started_at >= :'from' AND e.started_at < :'to';

-- ═══ Extensiones de la implementación (no forman parte de consultas.sql v3.1) ═══════
-- Cada una refina una consulta validada SIN cambiar su regla; sus totales coinciden con
-- la consulta de origen (test/integration/valueDashboard.test.ts lo comprueba).
-- Parámetro extra: :'tz' zona IANA de la sede principal, para agrupar por día local.

-- ── Q5h. Q5 desglosada por franja, más las reservas del bot DENTRO del horario ───────
-- La regla «fuera del horario» es la de Q5 (ningún tramo del día la contiene). Se añade:
--   sin_horario   la sede no tiene NINGÚN tramo configurado en la semana (opening_hours
--                 por defecto es '{}'): no se puede clasificar, y Q5 la contaría como
--                 «fuera de horario» sin serlo. Se informa aparte y no suma a «fuera».
--   dia_sin_atencion · antes_de_abrir · despues_de_cerrar · en_pausa (entre dos tramos)
--   dentro        base para el porcentaje sobre las reservas del bot.
-- Q5h
WITH bot AS (
  SELECT a.price_snapshot, s.opening_hours, (a.created_at AT TIME ZONE s.timezone) AS local_at
    FROM appointments a JOIN sites s ON s.id = a.site_id AND s.tenant_id = a.tenant_id
   WHERE a.tenant_id = :'tenant' AND a.client_id = :'client' AND ${BOT_ORIGIN}
     AND a.created_at >= :'from' AND a.created_at < :'to'
     AND ${APPT_REAL}
), dayr AS (
  SELECT b.price_snapshot, b.local_at,
         coalesce(b.opening_hours -> (ARRAY['sun','mon','tue','wed','thu','fri','sat'])[extract(dow FROM b.local_at)::int + 1], '[]'::jsonb) AS ranges,
         EXISTS (SELECT 1 FROM jsonb_each(b.opening_hours) d WHERE jsonb_typeof(d.value) = 'array' AND jsonb_array_length(d.value) > 0) AS configurado
    FROM bot b
), cls AS (
  SELECT price_snapshot, CASE
      WHEN NOT configurado THEN 'sin_horario'
      WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(ranges) r
                    WHERE local_at::time >= (r ->> 'start')::time AND local_at::time < (r ->> 'end')::time) THEN 'dentro'
      WHEN jsonb_array_length(ranges) = 0 THEN 'dia_sin_atencion'
      WHEN local_at::time < (SELECT min((r ->> 'start')::time) FROM jsonb_array_elements(ranges) r) THEN 'antes_de_abrir'
      WHEN local_at::time >= (SELECT max((r ->> 'end')::time) FROM jsonb_array_elements(ranges) r) THEN 'despues_de_cerrar'
      ELSE 'en_pausa' END AS franja
    FROM dayr
)
SELECT franja, count(*) AS reservas, count(price_snapshot) AS con_precio, count(*) - count(price_snapshot) AS sin_precio,
       sum(price_snapshot) AS valor
  FROM cls GROUP BY franja;

-- ── Q2d. Q2 por DÍA local (para aplicar a cada día el supuesto vigente ese día) ──────
-- Misma población, mismas dimensiones y misma clase que Q2. El día de una conversación es
-- el de su primer turno en el periodo o, si no tiene, el de su primera cita del bot.
-- Q2d
WITH wfc AS (
  SELECT n8n_workflow_id FROM workflows WHERE tenant_id = :'tenant'
   GROUP BY n8n_workflow_id HAVING count(DISTINCT client_id) = 1 AND bool_or(client_id = :'client')
), conv AS (
  ${CONV_OF_CLIENT}
), msgs AS (
  SELECT m.id, m.conversation_id, m.sender, m.occurred_at,
         lag(m.sender) OVER (PARTITION BY m.conversation_id ORDER BY m.occurred_at, m.id) AS prev_sender
    FROM handoff_messages m JOIN conv ON conv.id = m.conversation_id
   WHERE m.tenant_id = :'tenant' AND m.occurred_at < :'now'
), starts AS (
  SELECT id, conversation_id, occurred_at AS start_at,
         lead(occurred_at) OVER (PARTITION BY conversation_id ORDER BY occurred_at, id) AS next_start
    FROM msgs WHERE sender = 'user' AND prev_sender IS DISTINCT FROM 'user'
), turns AS (
  SELECT s.conversation_id, s.start_at, r.sender AS first_responder, r.occurred_at AS first_reply_at
    FROM starts s
    LEFT JOIN LATERAL (
      SELECT m.sender, m.occurred_at FROM msgs m
       WHERE m.conversation_id = s.conversation_id AND m.sender <> 'user'
         AND (m.occurred_at, m.id) > (s.start_at, s.id)
         AND (s.next_start IS NULL OR m.occurred_at < s.next_start)
       ORDER BY m.occurred_at, m.id LIMIT 1
    ) r ON true
   WHERE s.start_at >= :'from' AND s.start_at < :'to'
), classified AS (
  SELECT conversation_id, start_at, CASE
      WHEN first_reply_at IS NOT NULL AND first_reply_at < start_at + :'ventana'::interval
        THEN CASE WHEN first_responder = 'bot' THEN 'bot' ELSE 'persona' END
      WHEN first_reply_at IS NOT NULL THEN 'tardia'
      WHEN start_at + :'ventana'::interval <= :'now'::timestamptz THEN 'sin_respuesta_observable'
      ELSE 'en_curso' END AS estado
    FROM turns
), bot_appt AS (
  SELECT a.source_conversation_id AS conversation_id, min(a.created_at) AS first_at
    FROM appointments a JOIN conv ON conv.id = a.source_conversation_id
   WHERE a.tenant_id = :'tenant' AND a.client_id = :'client' AND ${BOT_ORIGIN}
     AND a.created_at >= :'from' AND a.created_at < :'to'
     AND ${APPT_REAL}
   GROUP BY a.source_conversation_id
), population AS (
  SELECT conversation_id FROM classified UNION SELECT conversation_id FROM bot_appt
), facts AS (
  SELECT p.conversation_id,
         EXISTS (SELECT 1 FROM bot_appt b WHERE b.conversation_id = p.conversation_id) AS cita_bot,
         ( EXISTS (SELECT 1 FROM handoff_messages m WHERE m.tenant_id = :'tenant' AND m.conversation_id = p.conversation_id AND m.sender = 'human_agent'
                    AND m.occurred_at >= :'from' AND m.occurred_at < :'to')
        OR EXISTS (SELECT 1 FROM conversation_mode_transitions t WHERE t.tenant_id = :'tenant' AND t.conversation_id = p.conversation_id AND t.to_mode IN ('pending','human')
                    AND t.created_at >= :'from' AND t.created_at < :'to')
        OR coalesce((SELECT t.to_mode FROM conversation_mode_transitions t WHERE t.tenant_id = :'tenant' AND t.conversation_id = p.conversation_id AND t.created_at < :'from'
                      ORDER BY t.created_at DESC, t.id DESC LIMIT 1), 'bot') <> 'bot'
         ) AS intervencion_humana,
         count(cl.*)                                            AS turnos,
         count(cl.*) FILTER (WHERE cl.estado = 'bot')           AS turnos_bot,
         count(cl.*) FILTER (WHERE cl.estado = 'en_curso')      AS turnos_en_curso,
         coalesce(min(cl.start_at), (SELECT b.first_at FROM bot_appt b WHERE b.conversation_id = p.conversation_id)) AS first_at
    FROM population p LEFT JOIN classified cl ON cl.conversation_id = p.conversation_id
   GROUP BY p.conversation_id
), labelled AS (
  SELECT *, CASE
      WHEN intervencion_humana THEN 'con_intervencion_humana'
      WHEN cita_bot THEN 'u2_cita_bot'
      WHEN turnos_en_curso > 0 THEN 'en_curso'
      WHEN turnos > 0 AND turnos_bot = turnos THEN 'u1_respondida_por_bot'
      ELSE 'con_turnos_sin_respuesta' END AS clase
    FROM facts
)
SELECT to_char(first_at AT TIME ZONE :'tz', 'YYYY-MM-DD') AS dia,
       count(*) FILTER (WHERE clase = 'con_intervencion_humana')                AS con_intervencion_humana,
       count(*) FILTER (WHERE clase = 'con_intervencion_humana' AND cita_bot)   AS con_intervencion_humana_y_cita_bot,
       count(*) FILTER (WHERE clase = 'u2_cita_bot')                            AS u2_cita_bot,
       count(*) FILTER (WHERE clase = 'en_curso')                               AS en_curso,
       count(*) FILTER (WHERE clase = 'u1_respondida_por_bot')                  AS u1_respondida_por_bot,
       count(*) FILTER (WHERE clase = 'con_turnos_sin_respuesta')               AS con_turnos_sin_respuesta
  FROM labelled
 GROUP BY 1;

-- ── Q8w. Q8 por workflow (para «Necesitan atención») ────────────────────────────────
-- Q8w
SELECT w.n8n_workflow_id, w.name,
       count(*) AS ejecuciones,
       count(*) FILTER (WHERE e.status IN ('error','crashed')) AS con_error
  FROM executions e
  JOIN workflows w ON w.tenant_id = e.tenant_id AND w.n8n_connection_id = e.n8n_connection_id AND w.n8n_workflow_id = e.n8n_workflow_id
 WHERE e.tenant_id = :'tenant' AND w.tenant_id = :'tenant' AND w.client_id = :'client'
   AND e.started_at >= :'from' AND e.started_at < :'to'
 GROUP BY w.n8n_workflow_id, w.name;
`;
