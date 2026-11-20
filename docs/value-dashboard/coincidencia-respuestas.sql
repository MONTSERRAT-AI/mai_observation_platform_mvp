-- Ejecutar con diagnosticar-coincidencia.py. El lector inserta Q0/Q1/Q1b/Q9 del dashboard.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
\set tolerancia '2 minutes'
\set ventana '30 minutes'
\set umbral '0.95'
\set minimo '50'

-- Cada \gset debe devolver exactamente una fila. Un ámbito ausente o ambiguo aborta.
SELECT coalesce((SELECT timezone FROM sites WHERE tenant_id = c.tenant_id AND client_id = c.id
                 ORDER BY created_at, id LIMIT 1), 'America/Bogota') AS tz
FROM clients c WHERE c.tenant_id = :'tenant' AND c.id = :'client' \gset
SELECT DISTINCT w.n8n_workflow_id AS wf FROM workflows w
WHERE w.tenant_id = :'tenant' AND w.client_id = :'client' AND w.name = :'workflow'
  AND NOT EXISTS (SELECT 1 FROM workflows other WHERE other.tenant_id = w.tenant_id
                  AND other.n8n_workflow_id = w.n8n_workflow_id AND other.client_id IS DISTINCT FROM w.client_id) \gset
SELECT :'desde'::date::timestamp AT TIME ZONE :'tz' AS from,
       (:'hasta'::date + 1)::timestamp AT TIME ZONE :'tz' AS to
WHERE :'hasta'::date - :'desde'::date BETWEEN 0 AND 91 \gset
SELECT now() AS instante_de_lectura, :'tz' AS zona, :'from'::timestamptz AS desde_inclusivo,
       :'to'::timestamptz AS hasta_exclusivo, current_setting('transaction_read_only') AS solo_lectura;

\echo Q0 · Conversaciones del cliente, todo el historial
/* Q0 */;
\echo Q1 · Workflow seleccionado, conteos exactos del periodo
SELECT turnos_en_ejecuciones, con_conversacion_registrada, con_mensaje_cliente_registrado,
       con_respuesta_en_ejecucion AS denominador_bot, con_respuesta_bot_registrada AS numerador_bot,
       con_respuesta_en_ejecucion - con_respuesta_bot_registrada AS sin_pareja,
       round(100.0 * con_respuesta_bot_registrada / nullif(con_respuesta_en_ejecucion, 0), 4) AS porcentaje_bot
FROM (/* Q1 */) q WHERE n8n_workflow_id = :'wf';
\echo Q1b · Motivo si este workflow con ejecuciones carece de turnos
SELECT ejecuciones, motivo FROM (/* Q1b */) q WHERE n8n_workflow_id = :'wf';
\echo Q9 · Estado del workflow y puerta automática de todo el cliente
SELECT ejecuciones, mensajes_reportados, turnos, p_conversacion, p_mensaje_cliente, p_respuesta_bot,
       estado, habilitable AS habilitable_cliente FROM (/* Q9 */) q WHERE n8n_workflow_id = :'wf';
SELECT count(*) AS revisiones_del_cliente,
       (array_agg(status ORDER BY reviewed_at DESC, created_at DESC))[1] AS ultimo_estado,
       (array_agg(method_version ORDER BY reviewed_at DESC, created_at DESC))[1] AS ultima_version
FROM instrumentation_reviews WHERE tenant_id = :'tenant' AND client_id = :'client';

\echo Muestra fija · Máximo 30 sin pareja y 5 controles con pareja
/* CTE de Q1 */,
ranked AS (
  SELECT t.id, t.turn_timestamp, t.conv_id, pb.turn_id IS NOT NULL AS control,
         row_number() OVER (PARTITION BY (pb.turn_id IS NOT NULL)
                            ORDER BY md5('contraste-respuestas-v1|' || t.id::text), t.id) AS n
  FROM t LEFT JOIN pair_bot pb ON pb.turn_id = t.id
  WHERE t.n8n_workflow_id = :'wf' AND t.ai_response IS NOT NULL
), sample AS MATERIALIZED (
  SELECT r.*, e.raw_data #> '{resultData,runData}' AS trace
  FROM ranked r
  JOIN conversation_turns ct ON ct.tenant_id = :'tenant' AND ct.id = r.id
  LEFT JOIN executions e ON e.tenant_id = ct.tenant_id AND e.id = ct.execution_id
    AND e.n8n_workflow_id = ct.n8n_workflow_id
    AND EXISTS (SELECT 1 FROM workflows w WHERE w.tenant_id = e.tenant_id AND w.client_id = :'client'
                AND w.n8n_connection_id = e.n8n_connection_id AND w.n8n_workflow_id = e.n8n_workflow_id)
  WHERE r.n <= CASE WHEN r.control THEN 5 ELSE 30 END
), acks AS (
  -- Solo IDs emitidos por la respuesta de éxito del nodo de envío confirmado por la agencia.
  SELECT DISTINCT s.id, v #>> '{}' AS provider_id
  FROM sample s CROSS JOIN LATERAL jsonb_path_query(s.trace -> nullif(:'send_node', ''),
       '$[*] ? (@.executionStatus == "success").data.main[*][*].json.messages[*].id') v
  WHERE jsonb_typeof(v) = 'string' AND v #>> '{}' LIKE 'wamid.%'
), logs AS (
  -- El identificador del proveedor nunca sale de la base. Revisar también otra clave
  -- del MISMO workflow del cliente. No cotejar nombres, teléfonos ni cuerpos de mensajes.
  SELECT a.id, m.id AS msg_id, m.conversation_id, m.occurred_at
  FROM acks a JOIN handoff_messages m ON m.tenant_id = :'tenant' AND m.sender = 'bot'
    AND m.external_message_id = a.provider_id
  JOIN conversations c ON c.id = m.conversation_id AND c.tenant_id = m.tenant_id AND c.n8n_workflow_id = :'wf'
), facts AS (
  SELECT s.*, (jsonb_typeof(trace) = 'object' AND trace <> '{}') IS TRUE AS tiene_traza,
    EXISTS (SELECT 1 FROM cand_bot cb WHERE cb.turn_id = s.id) AS candidato,
    (SELECT count(*) FROM acks a WHERE a.id = s.id) AS acuses,
    (SELECT count(*) FROM logs l WHERE l.id = s.id) AS registros_por_acuse,
    EXISTS (SELECT 1 FROM logs l WHERE l.id = s.id AND l.conversation_id IS DISTINCT FROM s.conv_id) AS otra_clave,
    EXISTS (SELECT 1 FROM logs l WHERE l.id = s.id AND l.conversation_id = s.conv_id
        AND l.occurred_at NOT BETWEEN s.turn_timestamp - :'tolerancia'::interval
                                  AND s.turn_timestamp + :'ventana'::interval) AS fuera_ventana_por_acuse,
    (s.trace -> nullif(:'human_stop', '')) @? '$[*] ? (@.executionStatus == "success")' AS parada_humana,
    (s.trace -> nullif(:'superseded_stop', '')) @? '$[*] ? (@.executionStatus == "success")' AS parada_posterior,
    (s.trace -> nullif(:'log_node', '')) @? '$[*] ? (@.executionStatus == "error" || @.error.type() == "object")' AS error_nodo_registro,
    EXISTS (SELECT 1 FROM handoff_messages m WHERE m.tenant_id = :'tenant' AND m.conversation_id = s.conv_id
       AND m.sender = 'human_agent' AND m.occurred_at BETWEEN s.turn_timestamp AND s.turn_timestamp + :'ventana'::interval) AS hubo_mensaje_humano,
    (coalesce((SELECT h.to_mode FROM conversation_mode_transitions h WHERE h.tenant_id = :'tenant'
       AND h.conversation_id = s.conv_id AND h.created_at <= s.turn_timestamp ORDER BY h.created_at DESC, h.id DESC LIMIT 1)
       IN ('pending', 'human'), false) OR EXISTS (SELECT 1 FROM conversation_mode_transitions h WHERE h.tenant_id = :'tenant'
       AND h.conversation_id = s.conv_id AND h.to_mode IN ('pending','human')
       AND h.created_at BETWEEN s.turn_timestamp AND s.turn_timestamp + :'ventana'::interval)) AS modo_humano_o_pendiente,
    EXISTS (SELECT 1 FROM t later JOIN pair_user pu ON pu.turn_id = later.id WHERE later.conv_id = s.conv_id
       AND later.turn_timestamp > s.turn_timestamp AND later.turn_timestamp <= s.turn_timestamp + :'ventana'::interval) AS otro_turno_usuario_posterior,
    EXISTS (SELECT 1 FROM handoff_messages m WHERE m.tenant_id = :'tenant' AND m.conversation_id = s.conv_id AND m.sender = 'bot'
       AND m.occurred_at BETWEEN s.turn_timestamp - interval '32 minutes' AND s.turn_timestamp + interval '60 minutes'
       AND m.occurred_at NOT BETWEEN s.turn_timestamp - :'tolerancia'::interval AND s.turn_timestamp + :'ventana'::interval) AS bot_cercano_fuera
  FROM sample s
), classified AS (
  SELECT *, CASE
    WHEN control THEN 'control_con_pareja_temporal'
    WHEN (parada_humana IS TRUE AND parada_posterior IS TRUE)
      OR (acuses > 0 AND (parada_humana IS TRUE OR parada_posterior IS TRUE)) THEN 'indeterminado_senales_contradictorias'
    WHEN parada_humana IS TRUE THEN 'traza_parada_por_humano'
    WHEN parada_posterior IS TRUE THEN 'traza_supresion_por_mensaje_posterior'
    WHEN acuses = 1 AND registros_por_acuse = 1 AND otra_clave THEN 'acuse_registrado_en_otra_clave'
    WHEN acuses = 1 AND registros_por_acuse = 1 AND fuera_ventana_por_acuse THEN 'acuse_registrado_fuera_de_ventana'
    WHEN acuses > 0 AND registros_por_acuse = 0 AND error_nodo_registro IS TRUE THEN 'acuse_e_intento_de_registro_fallido'
    WHEN conv_id IS NULL THEN 'q1_sin_conversacion_con_esa_clave'
    WHEN candidato THEN 'q1_candidato_compite_con_otro_turno'
    ELSE 'indeterminado' END AS hallazgo
  FROM facts
)
SELECT CASE WHEN control THEN 'control' ELSE 'sin_pareja' END AS grupo, n AS caso,
       hallazgo, count(*) OVER (PARTITION BY control, hallazgo) AS total_hallazgo,
       tiene_traza, candidato, acuses, registros_por_acuse, error_nodo_registro,
       hubo_mensaje_humano, modo_humano_o_pendiente, otro_turno_usuario_posterior, bot_cercano_fuera,
       CASE WHEN control AND acuses = 1 AND registros_por_acuse = 1 THEN
           (SELECT cb.msg_id FROM cand_bot cb WHERE cb.turn_id = f.id ORDER BY cb.d, cb.msg_id LIMIT 1)
           = (SELECT l.msg_id FROM logs l WHERE l.id = f.id)
         END AS acuse_corrobora_pareja
FROM classified f ORDER BY control, n;
ROLLBACK;
