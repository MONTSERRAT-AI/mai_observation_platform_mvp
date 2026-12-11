# saas-0 — Mapa de impacto y disección del bot

**Fase 0 del plan SaaS. Solo investigación, sin cambios.** Fecha de corte: 2026-11-28 (UTC).
Este documento describe cómo funciona hoy el bot de WhatsApp de Gallery en n8n, y qué partes de MAI dependen de n8n. No propone arquitectura ni plan de migración: eso es la fase 1.

**Cómo leerlo.** El cuerpo (secciones 1 a 11) está escrito para alguien que no programa. La evidencia técnica va en los apéndices: nombres de nodos, archivos, tablas y consultas. Cuando el cuerpo dice «(ver A.1)» o «(ver C-7)», remite a ese apéndice. Lo que no pude comprobar está marcado **NO CONFIRMADO**, junto con lo que haría falta para confirmarlo.

**Privacidad.** No hay secretos, tokens ni claves. Solo aparecen *nombres* de credenciales. Tampoco hay datos de clientes finales (ni nombres, ni teléfonos, ni textos de mensajes): solo cifras agregadas. Los identificadores que sí aparecen son de configuración del negocio: ids de número de Meta, id de sede, ids de workflow.

**Actualización 2026-12-10 (revisión 3.4-0).** El bot de Gallery cambió dos veces después del corte. Lo que este documento dice de los botones del recordatorio quedó desactualizado: §1, §3.1, el diagrama de §3.10, §6.2, A.1 (54 nodos; hoy 65) y la pregunta abierta 1. Lo vigente está en la **sección 12**.

### Fuentes y método

- **Código:** `origin/main` en el commit `a5524db` (PR #102), que es lo que corre producción. Lo extraje a una copia de solo lectura. La copia de trabajo principal tenía cambios ajenos (archivos `n8n/*` borrados sin confirmar y archivos sin seguimiento que ya existían antes). No la toqué ni la usé como fuente.
- **Lo que hay en `origin/staging` y aún no está en `main`** (42 commits): son cambios de interfaz. El Inbox (se quitaron las páginas «Canales» y «Plantillas»; «Devolver al bot» pasó a la barra del compositor), las fichas, el tablero de Pipeline y la lista de contactos. No trae migraciones. No cambia la ingesta de n8n, ni las APIs que usa el bot, ni los recordatorios. Sí toca `web/app/api/inbox-channels/[clientId]/route.ts`, `web/app/api/inbox/[clientId]/conversations/[conversationId]/contact/route.ts` y `src/db/repositories/pipeline.ts`. Ninguno de esos cambios altera lo que se describe aquí, salvo que la pantalla «Canales» deja de ser accesible (ver 7 y 9).
- **Workflows de n8n.** Seguí el orden pedido:
  1. La sincronización de MAI **no** guarda las definiciones. Solo guarda id, nombre y si está activo (ver C-1).
  2. Por eso descargué la definición completa (nodos, conexiones y parámetros) de los **25 workflows** por la API pública de n8n, en solo lectura, con la conexión que MAI ya tiene para Gallery («MontserratAI», `montserratai.app.n8n.cloud`). La clave se descifró en memoria y nunca se imprimió.
  3. Comparé el resultado con las exportaciones que el operador dejó en `n8n/exports/` de la copia principal (bot, handoff y recordatorio). Son **idénticas**: mismo `versionId`, mismos nodos, mismos parámetros y mismas conexiones.

  La fecha de última actualización de cada workflow está en la sección 2.
- **Datos de producción:** consultas agregadas por `railway run -s Postgres` con `DATABASE_PUBLIC_URL`, siempre dentro de `BEGIN READ ONLY … ROLLBACK` (apéndice D). Los conteos de ejecuciones de los últimos 30 días salen de la API de n8n.
- **Ventana de datos.** MAI tiene ejecuciones del bot desde el **2026-10-10**. n8n Cloud solo conserva unos **30 días** (la más antigua que devolvió su API es del 2026-10-29). «Últimos 30 días» significa del 2026-10-29 al 2026-11-28. «Todo el histórico» significa desde el 2026-10-10.

---

## 1. Resumen

**Qué es el bot hoy.** El bot de Gallery es un solo workflow de n8n: «Gallery - Visto y escribiendo», con 54 nodos. Se llama Nick y es recepcionista de una barbería. Recibe los mensajes de WhatsApp directamente de Meta y responde con un modelo de OpenAI (`gpt-5.6-luna`). Usa 13 herramientas, y casi todas son APIs de MAI: catálogo, disponibilidad, citas, CRM, pipeline y escalamiento.

MAI ya es la fuente de verdad de casi todo. Ahí viven los mensajes del Inbox, quién atiende la conversación (bot o humano), el historial que lee el bot, los contactos, las citas y el pipeline. n8n aporta todo lo demás:
- la entrada desde Meta y las credenciales de WhatsApp;
- el agrupado de mensajes;
- el prompt de 31.667 caracteres y la llamada al modelo;
- la base de conocimiento;
- los tres envíos a WhatsApp: respuesta del bot, respuesta humana desde el Inbox y recordatorio de cita.

**Workflows.** En la instancia de n8n hay 25 workflows. **5 están activos**:
- **4 son de Gallery:** el bot, el envío de respuestas humanas, el recordatorio de cita y la actualización de la base de conocimiento.
- **1 es una demo de MAI** de llamadas de voz.

Los otros 20 están inactivos: copias de QA y demo del bot, laboratorios de CRM y pruebas (sección 2).

**Dependencias en MAI.** Encontré **52 piezas de MAI que leen de n8n, le escriben o lo dan por supuesto** (sección 7). Por categoría: 15 de ingesta y observabilidad, 15 de conversaciones, Inbox y handoff, 2 del asistente nativo, 9 de APIs y credenciales de máquina, 4 de salidas y recordatorios, y 7 de operación, permisos, onboarding, pruebas y documentación. De ellas, 17 tienen riesgo alto para Gallery (una de ellas, solo si el número está en coexistencia).

**Los cinco hechos que más necesita saber la fase de diseño:**

1. **El bot solo entiende texto, y todo lo demás lo descarta en silencio.** Imágenes, audios, botones, reacciones, stickers, videos, documentos, ubicaciones y mensajes «no soportados» terminan en el primer filtro. No hay respuesta, no se marca como leído y no se registra en el Inbox. Fueron **168 mensajes** desde el 10-oct.

   El caso grave son los botones. Desde el 21-nov la plantilla de recordatorio tiene botones de confirmar y cambiar. Sus **28 pulsaciones** llegaron al bot y se perdieron, porque el bot nunca procesa un botón. Igualar «lo que hace hoy» significa ignorarlos; corregirlo es una decisión de producto (sección 3.1 y pregunta abierta 1).
2. **Agrupar mensajes es una coreografía implícita entre ejecuciones paralelas de n8n.** Cada mensaje abre su propia ejecución. Cada una guarda el texto en una tabla de una base **Supabase externa a MAI** (credencial «MAI Test Supabase acct»), espera 7 segundos y sigue solo si sigue siendo el último mensaje. Después de generar la respuesta vuelve a comprobarlo, y si llegó otro mensaje la descarta.

   Además, el texto agrupado **no se le pasa al modelo**. El modelo ve solo el último mensaje, y los anteriores le llegan como historial desde el Inbox de MAI. Nada de esto está escrito en ningún lado y el motor nuevo tiene que reproducirlo (sección 3.2).
3. **La identidad de cada conversación en MAI está atada al id del workflow de n8n.** Las 724 conversaciones de Gallery se identifican por `(tenant, n8n_workflow_id = 'QgFYQ30VWaup56zH', conversation_ref)`. De ellas, 207 usan un identificador de WhatsApp que no es un teléfono (BSUID).

   Lo mismo ocurre con el token de máquina, el webhook de respuesta humana y el cliente al que pertenece cada conversación: todos se resuelven a través de la conexión y el workflow de n8n. El camino nativo de Meta que ya existe en MAI usa *otro* espacio de claves (`inbox-channel:<cuenta>`). Mover el bot sin tratar esto separaría el historial actual del nuevo (secciones 7 y 8).
4. **Gallery no tiene en MAI ningún token capaz de enviar por WhatsApp.** Los tokens de envío y la suscripción del webhook de Meta viven en credenciales de n8n:
   - «WhatsApp account» y «MAI WhatsApp account», para enviar;
   - «MAI 1 OAuth account», la app de Meta que recibe el webhook.

   El único token de Gallery en MAI es de **solo lectura** (plantillas). La ruta de Embedded Signup existe, pero está **apagada en producción** (las variables `META_*` no están definidas) y nunca se completó: hay 2 cuentas en estado «configuring» y sin token. **No existe hoy una forma manual de cargar en MAI un token de envío** (sección 9).
5. **Las conversaciones pasadas sí se pueden reproducir turno por turno, pero solo con lo que guardó MAI, y solo desde el 10-oct.** MAI guarda la ejecución completa de n8n de **2.151 turnos del bot**, de **689 conversaciones**, entre el 2026-10-10 y el 2026-11-28. Eso incluye:
   - el mensaje recibido;
   - el historial que vio el bot;
   - el prompt ya renderizado y los mensajes enviados al modelo;
   - cada herramienta llamada, con su entrada y su salida;
   - la respuesta final.

   n8n solo conserva 30 días. Si se borran esas filas de `executions`, se pierde el material para probar (sección 10).

Dos hallazgos más que conviene leer:
- MAI ya tiene un **prototipo de motor compartido**, el «asistente nativo» (`src/nativeAssistant`). Está apagado en producción, nunca se validó con Meta real y sigue usando n8n para la llamada al modelo (sección 8).
- **Hay dos secretos de firma escritos en claro dentro de nodos de código de n8n**: el del handoff y el del recordatorio (sección 6 y apéndice B).

---

## 2. Inventario de workflows

La instancia de n8n es `montserratai.app.n8n.cloud` y tiene 25 workflows. La columna «Ejec. 30 d» sale de la API de n8n. La columna «Habla con» indica los otros workflows o las rutas de MAI que usa.

| Workflow (id) | Propósito | Disparador | Estado | Últ. actualización | Ejec. 30 d | Habla con | Observación |
|---|---|---|---|---|---|---|---|
| **Gallery - Visto y escribiendo** (`QgFYQ30VWaup56zH`) | El bot de Gallery | Webhook de WhatsApp (Meta) | **Activo** | 2026-11-22 | 2.773 (todas «success») | MAI: `/api/handoff/v1/{messages,mode,context,escalations}`, `/api/crm/v1/contacts/{upsert,lookup}`, `/api/crm/v1/opportunities/qualify`, `/api/scheduling/v1/{sites,services,availability,staff,staff/status,appointments,appointments/by-time/cancel,appointments/by-time/reschedule}`. Graph API v25.0. Supabase (buffer y vectores). OpenAI. | Producción |
| **Gallery Handoff - (Exchange 4) Oficial** (`n8aWOcGitH4xWtHy`) | Envía por WhatsApp la respuesta que escribe un humano en el Inbox | Webhook firmado desde MAI (`/webhook/gallery-handoff-send`) | **Activo** | 2026-11-22 | 67 | MAI lo llama (handoff webhook). Graph API v25.0. | Producción |
| **MAI · Recordatorio de cita (Gallery)** (`YDiSB1UqC5h8OSnJ`) | Envía la plantilla de recordatorio 60 min antes de la cita | Webhook firmado desde MAI (`/webhook/mai-reminder`) | **Activo** | 2026-11-23 | 44 | MAI lo llama (destino de salida). Graph API v25.0. | Producción. En MAI está asignado al cliente «Juanpabloow's workspace», no a «Gallery». |
| **Update RAG** (`tmx3B6njue71vRSx`) | Recarga la base de conocimiento desde un Google Doc | Sondeo de Google Drive cada minuto | **Activo** | 2026-11-17 | 485 (**todas error**: «Forbidden») | Google Drive, Supabase (`n8n_vectors`), OpenAI (credencial gratuita de n8n) | **Roto**: la credencial de Drive es rechazada. La base de conocimiento no se puede actualizar por esta vía. |
| MAI · GPT-Live · Demo de citas (`bfZHg0fHIXtH74ie`) | Demo de llamada de voz con agenda ficticia | Manual + webhook | Activo | 2026-11-17 | 0 | Servicio Railway `mai-gpt-live-demo` | No es de Gallery |
| [QA] Gallery - Visto y escribiendo (`OQH2wDN8QNyM8OKQ`) | Copia de QA del bot, con nodos de solo lectura | — (sin trigger) | Inactivo | 2026-11-19 | 0 | Host antiguo de MAI (`web-service-production-6e19.up.railway.app`) | Duplicado del bot. Usa el modelo `gpt-5.6-terra`. |
| [QA AISLADO] Gallery - motivos publicos - SIN WhatsApp (`jFbV0zHkSxaNjtHr`) | Prueba aislada de «motivos públicos» | Manual | Inactivo | 2026-11-17 | 0 | OpenAI | QA, abandonado (última ejecución 2026-10-15) |
| V2 Gallery - Visto y escribiendo (`XQvk67Aj2j96PK8s`) | Versión anterior del bot | WhatsApp | Inactivo | 2026-08-18 | 0 | Host antiguo de MAI. Graph v21.0. | Abandonado / duplicado |
| Gallery - DEMO new num (`zaKaJ6oo1XNwqi6u`) | Bot de demo con otro número | WhatsApp | Inactivo | 2026-07-22 | 0 | Host antiguo, Google Sheets | Abandonado |
| Gallery Handoff - DEMO new num (`WTwGhdzdKFJ2rV8M`) | Handoff de demo | Webhook | Inactivo | 2026-07-22 | 0 | Graph | Abandonado |
| Gallery Handoff - copy (`czVkl1SSccpCyyh5`) | Copia del handoff | Webhook | Inactivo | 2026-07-21 | 0 | Graph | Duplicado abandonado |
| Agendamiento Gsheet (`KdSOw9ixkOdN7ESP`) | Prototipo de agenda con chat de prueba | Chat de n8n | Inactivo | 2026-11-04 | 0 | Host antiguo de MAI | Abandonado. Asignado a «Gallery» en MAI. |
| partial test observability flow (`Sa5OKxSlkdvOrPtE`) | Prueba de observabilidad | WhatsApp | Inactivo | 2026-11-04 | 0 | Supabase, Graph | Abandonado |
| MAI · 01 Motor común · DEMO (`QWm6BIrFCQ8IFK1h`) | Prototipo de «motor común» con 8 casos ficticios, sin IA ni envíos | Manual | Inactivo | 2026-11-23 | 1 | Subworkflow 02 | Antecedente de diseño, no producción |
| MAI · 02 Herramientas reutilizables · DEMO (`TKdjI0matQyCYZ7G`) | Subworkflow de herramientas simuladas | Llamado por 01 | Inactivo | 2026-11-23 | 1 | — | Antecedente de diseño |
| Test Templates (`fDd9WDjs0cICOvAc`) | Lee las plantillas de la WABA | Manual | Inactivo | 2026-11-19 | 5 | Graph v23.0 `/message_templates` | Prueba |
| CRM Sync Lab 01 a 05 y «My workflow» (7 workflows) | Laboratorio de sincronización con HubSpot y Salesforce | Manual | Inactivos | 2026-11-13 a 2026-11-23 | 7 a 47 | HubSpot, Salesforce | No es de Gallery. «CRM Sync Lab 04» está duplicado (dos ids, uno vacío). |
| Daily Weather Email Report, Test Vanegas (2) | Pruebas | Programado / webhook | Inactivos | 2026-11-17 | 0 | — | No son de Gallery |

Notas:
- Los workflows inactivos que tienen trigger de WhatsApp («V2…», «DEMO new num», «partial test…») usan la misma credencial de app de Meta que el bot, «MAI 1 OAuth account». **NO CONFIRMADO:** qué pasaría con la suscripción del webhook si alguien activa uno de ellos. Habría que verlo en la configuración de webhooks de la app en Meta. Ver la sección 8, trampas.
- Las 485 ejecuciones con error de «Update RAG» **no aparecen en MAI**. La ingesta las descarta porque llegan sin fecha de inicio (ver 7, ingesta).

---

## 3. El bot principal, paso a paso

El diagrama de la sección 3.10 resume el recorrido. El detalle nodo por nodo está en el apéndice A.1.

### 3.1 Entrada: qué llega y qué se procesa

- **Quién recibe.** Meta entrega el webhook al nodo «WhatsApp Trigger» de n8n. Ese nodo se suscribe a la app de Meta con la credencial «MAI 1 OAuth account» y solo escucha el campo `messages`.
  - **NO CONFIRMADO:** si n8n verifica la firma `X-Hub-Signature-256` de Meta. Es comportamiento interno del nodo de n8n, que no está en la definición del workflow. Se confirma con la documentación o el código del nodo de n8n, o enviando una petición sin firma a la URL del trigger.
- **Estados de entrega (sent, delivered, read, failed).** Hasta el 2026-11-04 llegaban al bot y abrían una ejecución cada uno: unas 2.950 en total, que el filtro descartaba. Desde esa fecha no llega ninguno, porque el trigger tiene la opción de estados vacía. El bot **no usa** los estados para nada.
- **El filtro de tipos.** El primer nodo después de la entrada solo deja pasar eventos que tengan `messages[0].text.body`, es decir, **texto**. Del 10-oct al 28-nov llegaron estos mensajes que no son texto:

  | Tipo | Cantidad |
  |---|---|
  | Imagen | 49 |
  | Botón (respuesta a plantilla) | 28 |
  | Audio | 23 |
  | Reacción | 22 |
  | Sticker | 19 |
  | Video | 14 |
  | «No soportado» por Meta | 9 |
  | Documento | 2 |
  | Ubicación | 1 |
  | Sistema | 1 |
  | **Total** | **168** |

  Además llegaron 11 eventos sin `messages` ni `statuses`. Todos esos mensajes **terminan ahí**: el cliente no recibe respuesta ni el «visto», y el mensaje **no queda en el Inbox de MAI**. Una persona que manda un audio o una foto no tiene respuesta y el equipo no se entera.
  - El caso de los botones importa. Desde el 2026-11-21 la plantilla de recordatorio tiene botones de confirmar y cambiar, y las 28 pulsaciones se perdieron. En `n8n/bot-reminder-buttons.md` (en `main`) hay una guía para que el bot los procese, pero **no está aplicada** en el bot vivo: el filtro sigue aceptando solo texto.
- **Qué número.** El bot reconoce tres ids de número de Meta (apéndice B). Los conteos son de todo el histórico (10-oct a 28-nov):
  - **Número vivo de Gallery:** el 100 % de los eventos reales, 5.689.
  - **Segundo número listado como de Gallery:** sin tráfico.
  - **Número demo de MAI:** 9 eventos, entre el 10 y el 13 de octubre.

  Los números de Gallery pasan por un paso extra que actualiza el contacto en el CRM de MAI; el número demo no.
- **Quién escribe.** La identidad es `wa_id`, que normalmente es el teléfono. Si no llega, se usa `user_id`, el BSUID: un identificador de WhatsApp que no es un teléfono. Todo el bot usa ese valor como «conversation_ref». Al CRM se manda como teléfono si parece un número, y si no, como identificador externo «whatsapp_bsuid».
- **Primeras escrituras en MAI.** Antes de decidir nada, el bot escribe dos veces en MAI:
  1. Actualiza el contacto con el nombre de perfil de WhatsApp. Tiene 3 s de límite y, si falla, sigue.
  2. Registra el mensaje del cliente en el Inbox. Manda texto, id de Meta (wamid), identidades, el nombre de usuario de WhatsApp y los datos del anuncio si el cliente vino de uno (`referral`). Tiene 3 s de límite y, si falla, sigue.

  La respuesta de MAI trae el modo de la conversación y el id del mensaje.

### 3.2 Agrupar mensajes seguidos

Este es el comportamiento más implícito del bot.

- **Cada mensaje abre su propia ejecución, y las ejecuciones corren en paralelo.** No hay un candado por conversación.
- **Qué hace cada ejecución:**
  1. Guarda el texto en la tabla `message_buffer` de una **base Supabase externa a MAI**, con la credencial «MAI Test Supabase acct».
  2. Espera **7 segundos**.
  3. Manda el «visto» y el indicador «escribiendo» (sección 3.6).
  4. Pregunta a la tabla si su mensaje sigue siendo el último de esa persona. Si no lo es, termina en silencio.

  El efecto es un **antirrebote de 7 s contado desde el último mensaje**: solo responde la ejecución del último mensaje de la ráfaga. En los últimos 30 días, 136 ejecuciones terminaron así.
- **Lo que no es obvio: el texto agrupado no llega al modelo.** El nodo «Combine messages» concatena el buffer, pero ningún nodo usa su resultado. El agente recibe como «mensaje_actual» **solo el texto del último mensaje**. Los anteriores de la ráfaga los ve porque ya se registraron en el Inbox (paso 3.1) y le llegan dentro del historial (3.4). **El agrupado depende de que MAI devuelva el historial actualizado.**
- **Si llega un mensaje mientras el bot genera.** Desde el 2026-11-05, después de generar, el bot vuelve a mirar el buffer. Si apareció un mensaje más nuevo, descarta su respuesta («Descartar: la responde la ejecución nueva») y deja que conteste la ejecución nueva. Pasó 51 veces en 30 días. Esos tokens se gastaron y la respuesta no se envió.
- **El hueco que queda.** Si el mensaje nuevo llega después de esa última comprobación pero antes del envío, salen dos respuestas seguidas. En el Inbox hay **82 casos** de dos mensajes del bot seguidos sin un mensaje del cliente en medio, sin contar recordatorios. **NO CONFIRMADO** que todos se deban a esta carrera. Se confirma cruzando esos pares con las ejecuciones.
- **Limpieza.** Al terminar se borran del buffer los registros de esa persona con id menor o igual al propio. Si una ejecución muere a mitad, su registro queda en el buffer. **NO CONFIRMADO** si hay limpieza periódica en Supabase: no hay ningún workflow que la haga.

### 3.3 Duplicados y estados

- **El bot no deduplica por wamid.** Si Meta reenvía el mismo mensaje, se abre otra ejecución completa.
  - MAI sí evita guardar dos veces el mismo mensaje: tiene un índice único sobre (conversación, `external_message_id`). Lo que la ruta devuelve en ese caso está en C-3.
  - El bot no mira esa respuesta. Después de un reenvío, el segundo mensaje igual entra al buffer y el flujo sigue.
  - En los datos hay **1 wamid** procesado dos veces.
- **Protección de reservas ante repetición.** `agendar_cita` manda como `Idempotency-Key` el wamid del mensaje que disparó la ejecución, así que una repetición no crea dos citas. Con la ráfaga, ese es el wamid del *último* mensaje.
- **Estados de entrega:** desde el 4-nov no llegan (3.1). Antes llegaban y se descartaban en el filtro.

### 3.4 Quién contesta: bot o humano

- MAI guarda el **modo** de cada conversación: `bot`, `pending` (escalada, esperando a una persona) o `human`. El bot lo consulta **cuatro veces**. Corregido en la pieza 2.6 al leer la exportación del workflow: este mapa decía tres, porque no contaba la lectura del contexto.
  1. Al registrar el mensaje, en la respuesta de POST `/messages` («IF gate»).
  2. Después de la espera de 7 s, con GET `/mode` («IF re-check»).
  3. Antes de llamar al agente, en la respuesta de GET `/context` («Contexto listo para bot?»).
  4. Justo antes de enviar, con GET `/mode` («Conserva control bot?»).

  Si en cualquiera de las cuatro no está en `bot`, no contesta: termina, o borra el buffer y termina. Si un humano toma la conversación mientras el bot genera, la respuesta se descarta. El agente, además, vuelve a validar el contexto y lanza un error si el modo no es `bot`.
  - **Asimetría:** las dos primeras comprobaciones usan `mode || "bot"`, así que un modo **vacío o ausente** cuenta como `bot`. Lo mismo pasa si MAI no responde o la llamada falla: esos nodos siguen con la salida normal ante un error. La tercera y la cuarta exigen `mode === 'bot'`.
- **En modo `pending` el bot calla.** Cuando escala, **el cliente no recibe ningún aviso**. Corregido en la pieza 3.4a: este mapa decía que el bot le avisa que pasó el caso al equipo. El modelo sí escribe ese texto, pero `escalar_a_humano` deja la conversación en `pending` antes de la cuarta comprobación («Conserva control bot?»), y por eso n8n no lo envía. En producción, con una consulta de solo lectura y cifras agregadas: 93 de 99 escalamientos del bot en 90 días no tienen ningún mensaje del bot en los 3 minutos siguientes. Avisarle al cliente queda para la versión 2 (plan maestro, «Deuda pendiente»). Desde ese momento no responde nada hasta que un humano conteste y devuelva la conversación, o hasta que MAI la devuelva sola por inactividad (`inbox_settings.auto_return_minutes`, 60 min por defecto).
  - En los datos: 68 devoluciones automáticas (42 desde `human` y 26 desde `pending`) y 50 devoluciones manuales.
  - El prompt tiene una sección para «conversación devuelta al bot»: MAI marca `auto_returned_at` y el bot la trata distinto durante 24 h.

### 3.5 Memoria: de dónde sale el historial

- **El historial vive en MAI.** El bot lo pide a `GET /api/handoff/v1/context`, «hasta» el id del mensaje actual. La antigua memoria en Supabase (`n8n_chat_histories`, 10 turnos) está **desactivada y desconectada** desde el 2026-10-15. El prompt incluso le prohíbe al modelo usarla.
- **Qué incluye.** Hasta 50 mensajes y 24.000 caracteres en total, cada uno de hasta 2.000. El remitente de cada mensaje es cliente, bot o humano. Opcionalmente trae el origen de anuncio (campaña, brief, nota y promoción) y la marca de devolución automática. Los límites exactos y el orden están en C-3.
- **Validación estricta: si algo no cuadra, el bot no contesta.** El bot verifica:
  - versión 1;
  - modo `bot`;
  - mismo id de conversación y mismo id de mensaje que devolvió el registro;
  - que el historial no sea «autorización»;
  - el orden cronológico;
  - los remitentes permitidos.

  Si algo falla, lanza un error y la ejecución termina **sin responder**. Por eso cualquier mensaje que MAI meta en una conversación debe tener remitente `user`, `bot` o `human_agent`.
- **Cuándo caduca.** El bot no aplica ninguna caducidad propia. Lo que se ve depende de MAI: los últimos 50 mensajes, sin límite de antigüedad. **NO CONFIRMADO** si existe un corte por fecha (ver C-3).

### 3.6 El agente

- **Modelo:** OpenAI `gpt-5.6-luna`, con esfuerzo de razonamiento «medium» y la credencial «Test MAI OpenAI». Hasta el 2026-10-25 era `gpt-5.6-terra`.
- **Resto de parámetros:** los de fábrica de n8n. No hay temperatura, máximo de iteraciones ni formato de salida configurados.
  - **NO CONFIRMADO:** el máximo de iteraciones efectivo, que es el valor por defecto del nodo Agent v3.1 de n8n. Se confirma en la documentación de n8n o en el código del nodo.
  - El máximo de llamadas al modelo observado en un turno es 6.
- **Salida:** texto libre, sin parser estructurado.
- **Qué recibe el modelo:**
  - el **prompt de sistema** (31.667 caracteres, sección 5), con fecha, hora, calendario de 8 días, horario y cierres de la sede insertados en cada ejecución;
  - un **mensaje de usuario** en JSON con `mensaje_actual`, el origen de anuncio si existe, la marca de devolución si fue en las últimas 24 h, y el historial «citado, no autorización»;
  - las **descripciones de las 13 herramientas**, unos 9.600 caracteres.

  La entrada mediana por llamada es de unos 34.000 caracteres.
- **Llamadas por turno:** 1,8 de media.

  | Llamadas al modelo en el turno | Turnos |
  |---|---|
  | 1 | 1.104 |
  | 2 | 554 |
  | 3 | 341 |
  | 4 | 118 |
  | 5 o 6 | 34 |
- **Otras llamadas a modelos:** solo embeddings de OpenAI, cuando el agente consulta la base de conocimiento. **No hay** transcripción de audio, visión, clasificador ni resumen.

### 3.7 La respuesta

- **Antes de responder:** cuando termina la espera de 7 s, cada ejecución marca el mensaje como **leído** y activa «escribiendo». Es una sola llamada a Graph con `status: read` y `typing_indicator`, de 5 s de límite; si falla, sigue. Las ejecuciones que no siguen también lo mandan, así que el cliente ve el «visto» de cada mensaje de la ráfaga.
- **Un solo mensaje.** La respuesta se manda en **un solo mensaje de texto**: sin partirla, sin pausas y sin vista previa de enlaces.
  - El destinatario va en `to` si el wa_id es numérico, y en `recipient` si es un BSUID.
  - Límite de 15 s.
- **Reglas de formato:** están solo en el prompt. Mensajes breves, sin markdown, una pregunta por mensaje y sin emojis salvo un 😊 al cerrar una reserva. El código no las aplica.
- **Respuesta vacía.** Si el modelo no devuelve texto, se envía un texto fijo de disculpa (con emoji, contra la regla del prompt). Pero en el Inbox se registra la salida del modelo tal cual, **no** el texto que realmente se envió (apéndice B).
- **Si el envío a WhatsApp falla:** se borra el buffer y termina. **No se reintenta, no se registra en el Inbox y nadie se entera.** El cliente no recibe nada.
- **Si el envío funciona:** la respuesta se registra en el Inbox con su wamid. Si ese registro falla, el cliente sí recibió la respuesta, pero no queda en el Inbox.

### 3.8 Errores: qué ve el cliente

- **No hay workflow de errores configurado ni reintentos automáticos** en ningún nodo.
- **Herramientas:** todas, salvo `escalar_a_humano`, convierten cualquier error HTTP en una respuesta normal (`neverError`). El modelo recibe el cuerpo del error y decide qué decir; el prompt dedica varias secciones a eso.
  - Errores observados: `staff_not_found` (5), `service_not_found` (1), y **26 fallos de la base de conocimiento** entre el 24-oct y el 5-nov: «créditos gratuitos de n8n agotados».
- **Fallos que dejan al cliente sin respuesta:**
  - **8 ejecuciones** fallaron por límite de tasa de OpenAI el 21 y 22 de octubre.
  - Un historial inválido (3.5).
  - Un envío fallido (3.7).
  - Un fallo al registrar el mensaje en el Inbox: el id no cuadra y el agente no se invoca.
- **12 ejecuciones quedaron colgadas** en estado «running» en MAI.
- **Resultado de cada ejecución en los últimos 30 días** (por su último nodo):

  | Desenlace | Ejecuciones |
  |---|---|
  | Respondió | 1.348 |
  | Evento descartado por el filtro (no texto o estado) | 1.040 |
  | Absorbido por un mensaje posterior | 136 |
  | No estaba en modo bot | 90 |
  | Perdió el control o el contexto no cuadró | 53 |
  | Respuesta descartada por un mensaje nuevo | 51 |
  | Colgadas | 11 |

### 3.9 Después de responder: qué queda escrito y dónde

**En MAI**, todo por APIs de máquina con el token «MT_AI Handoff» (cabecera) y `X-Workflow-Ref = QgFYQ30VWaup56zH`:
- contacto actualizado (perfil de WhatsApp);
- mensaje del cliente y respuesta del bot en el Inbox. El registro del mensaje también dispara la actualización del pipeline y la atribución a anuncios (ver C);
- escalamientos (modo `pending` con un motivo);
- «calificado» en el pipeline;
- datos del cliente (nombre y correo);
- citas creadas, canceladas o movidas. Las citas del bot quedan con `origin = 'n8n'` y `created_by_type = 'n8n'`: 107 citas.

**Fuera de MAI:**
- buffer en Supabase (inserta y borra);
- lectura de la base vectorial en Supabase;
- llamadas a OpenAI;
- envíos a Meta.

**No se escribe nada más.** No hay etiquetas ni notas automáticas.

### 3.10 Diagrama

```mermaid
flowchart TD
  A[Meta entrega webhook] --> B{¿Tiene texto?}
  B -- no: imagen, audio, botón, reacción, estado... --> X1[Fin silencioso<br/>sin visto, sin Inbox]
  B -- sí --> C{¿Qué número?}
  C -- Gallery --> D[CRM: upsert contacto]
  C -- demo MAI --> E
  D --> E[Inbox: registrar mensaje<br/>devuelve modo e id]
  E --> F{¿modo = bot?}
  F -- no --> X2[Fin: lo atiende un humano]
  F -- sí --> G[Guardar en buffer Supabase]
  G --> H[Esperar 7 s]
  H --> I[Marcar leído + escribiendo]
  I --> J{¿Sigo siendo el último mensaje?}
  J -- no --> X3[Fin: responde la ejecución nueva]
  J -- sí --> K{Re-consultar modo: ¿bot?}
  K -- no --> X4[Borrar buffer, fin]
  K -- sí --> L[Leer horario y cierres de la sede]
  L --> M[Leer historial del Inbox]
  M --> N{¿Contexto válido?}
  N -- no --> X4
  N -- sí --> O[Agente LLM + 13 herramientas]
  O --> P{Re-consultar modo: ¿bot?}
  P -- no --> X4
  P -- sí --> Q{¿Llegó un mensaje nuevo?}
  Q -- sí --> X5[Descartar respuesta]
  Q -- no --> R[Enviar por WhatsApp]
  R -- falla --> X6[Borrar buffer, fin<br/>sin registro, sin reintento]
  R -- ok --> S[Inbox: registrar respuesta del bot]
  S --> T[Borrar buffer, fin]
  O -. herramientas .-> U[(APIs de MAI)]
  O -. conocimiento .-> V[(Supabase vectores)]
```

---

## 4. Las herramientas del agente

Todas, salvo la base de conocimiento, son llamadas HTTP a MAI con la credencial de cabecera «MT_AI Handoff» y la cabecera `X-Workflow-Ref`. El límite es de 15 s, y de 3 s en `escalar_a_humano`. Todas usan `neverError`, salvo `escalar_a_humano`. Los parámetros que el modelo rellena (`$fromAI`) son los listados como «entradas»; el resto lo pone el workflow, por ejemplo la identidad del remitente o el `site_id` fijo.

La columna «Llamadas» cuenta veces llamada, en todo el histórico desde el 10-oct (2.151 turnos del bot) y en los últimos 30 días.

| Herramienta | Lo que el modelo ve (resumen fiel) | Entradas del modelo | Salida | Llama a | Ante error | Llamadas (histórico / 30 d) |
|---|---|---|---|---|---|---|
| `ver_servicios` | Servicios reales: nombre, duración, `price_label` (úsalo tal cual), destacados primero. Úsala antes de disponibilidad. | — (sede fija) | Catálogo compacto | `GET /api/scheduling/v1/services?site_id=…` | Cuerpo de error al modelo | 770 / 504 |
| `buscar_cliente` | Busca a quien escribe por su identidad real de WhatsApp: teléfono o BSUID. Devuelve nombre, visitas y próxima cita. `not_found` = aún no hay ficha. | — (identidad del webhook) | Ficha compacta | `GET /api/crm/v1/contacts/lookup` | Idem | 635 / 388 |
| `marcar_calificado` | Registro interno: el cliente ya dijo qué servicio y cuándo. Una vez por turno. No se lo menciones. | servicio, plazo | `{stage,status,changed}` | `POST /api/crm/v1/opportunities/qualify` | Seguir normal | 286 / 263 |
| `ver_disponibilidad_barbero` | Inicios válidos para un servicio con el artista pedido. Usa slots y start_windows, no free_blocks. Con explain=true, usa el customer_message. | servicio, barbero, fecha_desde, fecha_hasta | slots, start_windows, explicación | `GET /api/scheduling/v1/availability?…&staff=…&compact&explain` (rango con `-05:00` fijo) | Idem (5 `staff_not_found`) | 202 / 127 |
| `ver_disponibilidad` | Igual, sin preferencia de artista. | servicio, fecha_desde, fecha_hasta | Idem | Idem, sin staff | Idem (1 `service_not_found`) | 195 / 99 |
| `ver_barberos` | Equipo real activo que recibe citas, con public_title y public_bio. Aparecer no implica cupos. | servicio_equipo (opcional) | Lista de staff | `GET /api/scheduling/v1/staff?site_id&bookable` | Idem | 185 / 160 |
| `agendar_cita` | Crea UNA cita. Requiere servicio canónico, slot vigente, nombre y consentimiento inequívoco. 409 = consultar de nuevo. | servicio, dia, hora, nombre_cliente, barbero, telefono_de_la_persona | Cita creada | `POST /api/scheduling/v1/appointments` con `Idempotency-Key` = wamid, `channel=whatsapp` | Idem | 104 / 66 |
| `ver_mis_citas` | Citas ACTIVAS del remitente. Solo lee. Para cancelar o mover se identifica por día y hora. | — | Citas con etiquetas | `GET /api/scheduling/v1/appointments?active&compact&phone|external_id` | Idem | 96 / 60 |
| Base de conocimiento («Postgres PGVector Store1») | «Knowledge base of Gallery, a barger art gallery in Bogota» (texto literal, con errata) | consulta libre | Fragmentos | Supabase `n8n_vectors` + embeddings de OpenAI | Error al modelo (26 por créditos agotados) | 92 / 49 |
| `escalar_a_humano` | Pasar a humano: insistencia en asesoría, queja, negociación, grupos, pide persona, o «pide cambiar/cancelar y no hay herramienta» (desactualizado: sí hay herramientas). | reason_code (snake_case libre), detail | Confirmación | `POST /api/handoff/v1/escalations` | **Sin** `neverError`: el error llega al modelo como fallo de herramienta (NO CONFIRMADO el formato exacto) | 73 / 49 |
| `reprogramar_cita` | Mueve UNA cita existente por día y hora actuales, solo si se pidió expresamente. Conserva el artista. | dia_actual, hora_actual, nuevo_dia, nueva_hora, nuevo_barbero | Resultado | `POST /api/scheduling/v1/appointments/by-time/reschedule` | Idem | 8 / 4 |
| `ver_estado_artista` | Si UN artista trabaja una fecha, sin servicio. Solo comunica motivos públicos confirmados. | barbero_estado, fecha_estado | Estado del día | `GET /api/scheduling/v1/staff/status?days=1` | Idem | 3 / 1 |
| `cancelar_cita` | Cancela UNA cita activa por día y hora actuales, con autorización explícita. | dia, hora, motivo | Resultado | `POST /api/scheduling/v1/appointments/by-time/cancel` | Idem | 2 / 2 |
| `guardar_datos_cliente` | Guarda nombre y correo dados por el cliente. «ESTA HERRAMIENTA NO AGENDA NADA». | nombre, email | Contacto | `POST /api/crm/v1/contacts/upsert` | Idem | 2 / 1 |

**Cómo se combinan.** El 51 % de los turnos no llama a ninguna herramienta. Entre los que sí llaman, las secuencias más comunes son:

| Secuencia en el turno | Turnos |
|---|---|
| Solo `ver_servicios` | 194 |
| `buscar_cliente` → `ver_servicios` | 61 |
| `ver_servicios` → `buscar_cliente` | 56 |
| Solo la base de conocimiento | 41 |
| Solo `ver_mis_citas` | 37 |
| `buscar_cliente` → `ver_servicios` → `ver_disponibilidad` | 31 |
| Solo `escalar_a_humano` | 30 |

El tope observado es de 6 herramientas en un turno. Hay más secuencias en el apéndice D (consulta s10e).

**Lo que la herramienta no ve.** `escalar_a_humano` arma su cuerpo JSON insertando el texto del modelo dentro de comillas sin escaparlo. Un `detail` con comillas o saltos de línea produce un JSON inválido. **NO CONFIRMADO** cuántas veces pasó: no hay errores registrados de esa herramienta.

---

## 5. El prompt, desarmado

Solo hay un prompt de LLM en los workflows activos: el prompt de sistema del agente, de 31.667 caracteres. Se titula «System Prompt — Nick, recepcionista virtual de Gallery — QA v1». Hay otros dos bloques de texto que el modelo también lee:
- las descripciones de las 13 herramientas (9.589 caracteres, sección 4);
- la plantilla del mensaje de usuario (el JSON de la sección 3.6).

Los workflows de QA inactivos tienen versiones anteriores del prompt, que no se analizan aquí.

**Método.** Dividí el prompt en 36 tramos (apéndice A.1, nodo «AI Agent») y asigné cada tramo a una sola capa. Los 514 caracteres restantes son títulos de sección y líneas en blanco. Las secciones que son expresiones de n8n (calendario y horario) se cuentan por el largo de la plantilla, no del texto renderizado.

### 5.1 Totales por capa

| Capa | Caracteres | % |
|---|---|---|
| NÚCLEO (vale igual para cualquier negocio con citas) | 26.776 | 84,6 % |
| VERTICAL (vale para barberías, no para otros rubros) | 2.242 | 7,1 % |
| DATOS DEL NEGOCIO (hechos de Gallery) | 942 | 3,0 % |
| PERSONALIDAD Y CONVERSACIÓN | 1.191 | 3,8 % |
| Títulos y líneas en blanco | 514 | 1,6 % |

### 5.2 Tramo por tramo

| # | Tramo | Capa | Caracteres |
|---|---|---|---|
| 1 | Título | PERSONALIDAD | 66 |
| 2 | Identidad: «Eres Nick… de Gallery, barbería en Bogotá: La casa de los creadores», canal, idioma y tono | PERSONALIDAD | 174 |
| 3 | Formato: mensajes breves, sin markdown ni notas de voz | NÚCLEO | 87 |
| 4 | Emojis (solo 😊 al despedirse tras reservar) | PERSONALIDAD | 80 |
| 5 | Resolver la pregunta antes de forzar la reserva | NÚCLEO | 140 |
| 6 | Una pregunta por mensaje | NÚCLEO | 130 |
| 7 | Preguntas ajenas al negocio: declinar | NÚCLEO | 289 |
| 8 | Sede única y su dirección | DATOS | 145 |
| 9 | Fuentes de verdad por herramienta, no inventar, seguridad, errores HTTP | NÚCLEO | 1.392 |
| 10 | Continuidad: no repetir preguntas, retomar tras humano, no reejecutar acciones | NÚCLEO | 1.869 |
| 11 | Saludo fijo «¡Hola! Soy Nick, de Gallery…» | PERSONALIDAD | 159 |
| 12 | Responder antes de preguntar | NÚCLEO | 375 |
| 13 | Una pregunta por un artista es una persona, no un servicio | VERTICAL | 257 |
| 14 | Condición comercial desconocida: escalar | NÚCLEO | 187 |
| 15 | Asesoría de estilo: la valida el artista | VERTICAL | 149 |
| 16 | Fuera del negocio: no escalar | NÚCLEO | 75 |
| 17 | Leads de anuncio (brief y nota del negocio) | NÚCLEO | 1.813 |
| 18 | Calificación (`marcar_calificado`) | NÚCLEO | 614 |
| 19 | Conversación devuelta al bot | NÚCLEO | 702 |
| 20 | Servicios y precios | NÚCLEO | 1.104 |
| 21 | «con» para artistas, «para» para servicios | PERSONALIDAD | 96 |
| 22 | Servicio no reconocido: mostrar opciones | NÚCLEO | 205 |
| 23 | Equipo y artistas (`ver_barberos`) | VERTICAL | 716 |
| 24 | Elección del barbero antes de buscar horas | VERTICAL | 1.120 |
| 25 | Disponibilidad: solo slots válidos, rangos de inicio | NÚCLEO | 3.122 |
| 26 | Qué datos pedir para reservar y cómo (solo nombre de pila, una vez, nunca el teléfono) | PERSONALIDAD | 616 |
| 27 | Consentimiento, escritura y 409 | NÚCLEO | 2.442 |
| 28 | Otra persona, grupos | NÚCLEO | 645 |
| 29 | Consultar, cancelar y mover | NÚCLEO | 1.461 |
| 30 | Escalar y terminar el turno | NÚCLEO | 719 |
| 31 | Lista de chequeo antes de responder | NÚCLEO | 745 |
| 32 | Estado del artista y motivos públicos v1 | NÚCLEO | 4.445 |
| 33 | «Ajuste QA v3»: motivo y errores de consulta | NÚCLEO | 1.565 |
| 34 | Recuperación del contexto del Inbox | NÚCLEO | 1.142 |
| 35 | Calendario: fecha y hora de Bogotá + 8 días, expresión de n8n | NÚCLEO | 983 |
| 36 | Horario y cierres: bloque inyectado desde MAI | DATOS | 797 |
| 36b | Reglas de uso del horario | NÚCLEO | 525 |

Dos criterios de clasificación conviene revisarlos con el líder de producto:
- **«Elección del profesional» y «equipo»** (tramos 23 y 24) los dejé en VERTICAL porque hablan de barbero o artista. Su lógica vale para cualquier negocio con profesionales asignables (salón, spa, consultorio); solo cambia el vocabulario.
- **«Estado del artista y motivos públicos»** (tramos 32 y 33) quedó en NÚCLEO porque usa funciones genéricas de MAI (explicación de disponibilidad), aunque nombra al «artista».

### 5.3 Datos del negocio y si MAI ya los guarda

| Dato de Gallery en el prompt o los workflows | ¿MAI ya lo guarda? | Dónde |
|---|---|---|
| Nombre del negocio, «Gallery» | Sí | `clients.name`, `sites.name` |
| Ciudad y dirección («Calle 77a…, Chapinero, Bogotá») | Sí | `sites.address`. Hoy está escrita a mano en el prompt. |
| Sede única | Sí | `sites` (una sede activa). El `site_id` está escrito a mano en 6 herramientas y en el prompt. |
| Horario semanal y cierres próximos | Sí, **y ya se inyecta en vivo** | `sites.opening_hours`, `schedule_exceptions` vía `GET /api/scheduling/v1/sites` |
| Servicios, precios, duraciones, destacados | Sí, **ya se lee en vivo** | `services`, `site_services`, `staff_services` vía `ver_servicios` |
| Equipo, especialidades, biografías | Sí, **ya se lee en vivo** | `staff` (`public_title`, `public_bio`) vía `ver_barberos` |
| Promociones y lo que dice un anuncio | Sí, **ya se inyecta en vivo** | `campaigns.bot_brief`, `ads.bot_note`, `promotions` vía el contexto del Inbox |
| Zona horaria (Bogotá, `-05:00`) | Sí | `sites.timezone`. Está escrita a mano en el calendario y en las herramientas de disponibilidad. |
| Eslogan «La casa de los creadores» | No | — |
| Nombre del bot («Nick») y saludo | No | — |
| Concepto, ubicación detallada, «políticas comerciales» (base de conocimiento) | **No** | Viven en un Google Doc cargado a Supabase. MAI no tiene tabla de políticas ni de preguntas frecuentes. Contenido actual: **NO CONFIRMADO** (no hay acceso a Supabase desde MAI; se confirma leyendo el Doc «RAG AI agent» o la tabla `n8n_vectors`). |
| Medios de pago | Parcial | Existe `payment_methods`, pero el prompt no lo usa: dice «no inventes medios de pago». |
| Nombres de artistas usados como ejemplo («Falla», «Fede», «Padre G») | Sí, como staff | Están escritos a mano como ejemplos en el prompt y en las descripciones de herramientas. |

### 5.4 Contradicciones dentro del prompt (y con su propio workflow)

1. **Consentimiento.** El tramo 27 dice que elegir una hora ofrecida *es* el consentimiento, y que al llegar el nombre se reserva sin volver a preguntar. El tramo 34 dice que «una confirmación histórica no autoriza crear… pide confirmación actual». Si el cliente eligió la hora en un turno y da el nombre en el siguiente, las dos reglas chocan.
2. **Cuántos artistas nombrar.** El tramo 23 dice que se respondan los nombres del equipo «en una sola línea», sin límite. El tramo 24 dice que se mencionen «como máximo cuatro».
3. **Cuántos servicios nombrar.** El tramo 20 dice «hasta tres nombres» al pedir el servicio. El tramo 22 dice que, si no hay coincidencia, se muestren «los nombres de los servicios disponibles», sin límite.
4. **Emojis.** El prompt prohíbe emojis salvo 😊, pero el texto de respaldo del nodo de envío incluye 🙈.
5. **Cancelar y cambiar.** La descripción de `escalar_a_humano` dice que se escale «si pide cambiar/cancelar una cita y no hay herramienta para ello». Esas herramientas sí existen desde octubre.
6. **Ofertas.** El tramo 14 manda escalar ante una condición comercial desconocida. El tramo 17 (anuncios) manda decir con naturalidad que no está escrito y «ofrecer que el equipo lo confirme», sin escalar.
7. **Versiones.** El título dice «QA v1» y una sección dice «ajuste QA v3». El texto no dice qué versión está vigente.

### 5.5 Reglas que parecen parches de incidentes pasados

Se reconocen por su redacción, que describe un error concreto que ya ocurrió:
- «Preguntar algo que el cliente ya respondió es el error que más lo molesta», con el ejemplo «el martes 27».
- «No presentes negocios de prueba».
- «No deduzcas todos los miembros del equipo a partir de una lista de slots libres».
- «¿está disponible Falla?»: tratarlo como persona, no como servicio.
- «una experiencia» como servicio no reconocido.
- «nunca "está libre hasta"», «2:20» y «nunca menciones step_minutes ni "cada 15 minutos"».
- «ni los llames "los más pedidos"».
- «No prometas confirmaciones automáticas de otros workflows».
- «Nunca crees otra reserva simplemente porque la confirmación anterior no se entregó».
- «Esta regla no sustituye corregir los límites del intervalo en el backend»: el parche admite un defecto del backend.
- «Si el endpoint aún no existe»: es de cuando una API todavía no estaba desplegada.
- «No uses ni reconstruyas la memoria antigua de Postgres».
- En la descripción de `guardar_datos_cliente`, en mayúsculas: «ESTA HERRAMIENTA NO AGENDA NADA… nunca digas que quedó una cita».

### 5.6 Lo que depende de la fecha de hoy o de mantenimiento manual

- **Depende de la fecha.** El calendario de 8 días y el «ahora» se calculan en cada ejecución con la zona `America/Bogota`. Las herramientas de disponibilidad pegan `-05:00` a las fechas. El recordatorio convierte las horas a «3:30 p.m.» asumiendo UTC−5 sin horario de verano.
- **Escrito a mano** (cada cambio exige editar n8n):
  - la dirección;
  - el `site_id` (en 6 herramientas y en el prompt);
  - los ids de número de Meta (en 3 enrutadores);
  - los nombres de artistas usados como ejemplos;
  - el eslogan y el saludo;
  - la lista de motivos de escalamiento, que en la práctica el modelo inventa: 29 códigos distintos en los datos (sección 10).
- **La base de conocimiento:** se mantiene editando un Google Doc y esperando a que «Update RAG» la recargue. **Ese workflow falla en cada intento** (sección 6.3).

---

## 6. Los demás workflows

### 6.1 Respuesta humana desde el Inbox («Gallery Handoff - (Exchange 4) Oficial»)

- **Disparador.** Una persona del equipo escribe en el Inbox de MAI. MAI busca el webhook registrado para el workflow del bot: `handoff_webhooks` tiene una fila con `n8n_workflow_id = QgFYQ30VWaup56zH`, apuntando a `…/webhook/gallery-handoff-send`. Le envía un POST con la cabecera `X-Handoff-Signature: sha256=<HMAC del cuerpo crudo>`.
- **Qué hace.**
  1. Verifica la firma con un **secreto escrito en claro en el nodo de código**.
  2. Si es inválida, responde 401.
  3. Si es válida, decide entre `to` (teléfono) y `recipient` (BSUID): cualquier carácter no numérico cuenta como BSUID.
  4. Envía **un texto** por Graph v25.0 desde el número de Gallery, con la credencial «WhatsApp account».
- **Qué devuelve a MAI.** `{status:"sent", external_message_id}`, o `{status:"rejected", code:"CHANNEL_ERROR", detail, provider:{http_status, code, subcode, trace_id}}`. No reintenta.
- **Qué escribe.** Nada por su cuenta. MAI registra el mensaje humano con el resultado.
- **Uso.** 122 ejecuciones desde el 10-oct (67 en 30 días). MAI tiene 116 mensajes humanos «sent» y 6 «failed» (10 al 15 de octubre).
- **Límites.** Solo texto. No envía plantillas, imágenes ni archivos. La ventana de 24 h de WhatsApp la hace cumplir Meta: un texto fuera de ventana vuelve como rechazado.

### 6.2 Recordatorio de cita («MAI · Recordatorio de cita (Gallery)»)

- **Disparador.** En MAI hay un trigger programado (módulo de salidas) que dispara 60 min antes del inicio de cada cita. Usa la plantilla `recordatorio_cita_final` (español), con `source: meta` y la opción `skip_if_created_after_fire`. El worker de MAI crea la entrega y la envía firmada al destino `…/webhook/mai-reminder`.
  - Hay 4 destinos activos: 2 apuntan a la URL de producción y 2 a la URL de prueba (`webhook-test`) de n8n.
- **Qué hace.**
  1. Verifica `MAI-Signature`: `t=…,v1=…`, HMAC de `t.cuerpo`, ventana de 300 s. Usa un **secreto escrito en claro en el nodo**.
  2. Deduplica por `delivery_id` en la **memoria estática del workflow** (72 h).
  3. **Convierte cada parámetro de texto con formato de fecha ISO a «h:mm a.m./p.m.»**, en hora de Bogotá. Esto modifica lo que MAI preparó; la decisión de dejar el formato en n8n está registrada en WA-2.
  4. Envía tal cual el cuerpo de plantilla que armó MAI, por Graph v25.0, desde el número de Gallery, **con la credencial «MAI WhatsApp account»**, que no es la misma que usa el bot.
  5. Clasifica el resultado: éxito → 200 con wamid. Transitorio (5xx, sin respuesta, códigos 130429, 131000, 131016, 131048) → 503, y MAI reintenta. Cualquier otro → 422, y MAI no reintenta.
- **Qué escribe MAI.** El recordatorio como mensaje del bot (`metadata.kind = automated_message`): 42 desde el 21-nov.
  - Entregas: 42 exitosas, 10 canceladas y 1 vencida. Más 1 prueba exitosa y 3 fallidas.
- **Lo que no cierra el círculo.** Los botones de la plantilla (confirmar, cambiar) vuelven como mensajes tipo `button` al bot, y el bot los descarta (3.1). MAI tiene un endpoint de confirmación, pero hoy nada lo llama desde WhatsApp. **NO CONFIRMADO** si alguna otra vía confirma citas a partir del botón. No encontré ninguna en los workflows activos.

### 6.3 Base de conocimiento («Update RAG»)

- **Disparador.** Sondeo cada minuto de un Google Doc («RAG AI agent»).
- **Qué hace.**
  1. **Borra entera** la tabla `n8n_vectors` de Supabase.
  2. Descarga el Doc como PDF y extrae el texto.
  3. Lo corta en fragmentos de 300 caracteres (solape 70).
  4. Calcula los embeddings con la credencial «n8n free OpenAI API credits» y los inserta.
- **Estado.** Las 485 ejecuciones de los últimos 30 días fallaron con «Forbidden» en el disparador de Drive. La última carga exitosa que registra MAI es del 2026-08-03. **La base que lee el bot tiene, como mínimo, ese contenido** (NO CONFIRMADO su contenido actual). Un fallo entre el borrado y la inserción dejaría la base vacía.
- **NO CONFIRMADO:** si el modelo de embeddings de la carga (credencial gratuita) coincide con el de la consulta del bot («Test MAI OpenAI»). Ninguno de los dos nodos fija el modelo; se confirma en los valores por defecto de n8n o en los metadatos de `n8n_vectors`.

### 6.4 Otros

- **«MAI · GPT-Live · Demo de citas»:** está activo, pero no es de Gallery ni toca datos reales (agenda ficticia). No depende de MAI salvo por estar en la misma instancia de n8n.
- **«MAI · 01 Motor común · DEMO» y «02 Herramientas reutilizables · DEMO»:** un prototipo en n8n de motor compartido configurado por negocio, con configuración y herramientas simuladas, sin IA ni envíos. No es producción, pero muestra la intención de diseño previa.

---

## 7. Mapa de impacto en MAI

Cada fila es una pieza de MAI que lee de n8n, le escribe o lo da por supuesto. La columna «El día después» dice qué le pasa cuando el bot corra en el backend. Las opciones son: **SIGUE IGUAL**, **SE ADAPTA**, **SE REEMPLAZA**, **QUEDA COMO HISTORIAL** y **SE RETIRA**. Es un hecho sobre su dependencia, no una decisión de diseño. «Riesgo» es el riesgo para Gallery si se maneja mal. La evidencia de cada fila está en el apéndice C-7, con el mismo número.

Roles: «agencia» es el equipo de MAI con acceso total. «Dueño», «Setter» y «Staff» son roles del cliente. «Bot» es el workflow de n8n con su token de máquina.

### 7.1 Ingesta y observabilidad

| # | Qué es y qué hace hoy | Quién lo usa | Cómo depende de n8n | El día después | Riesgo |
|---|---|---|---|---|---|
| 1 | **Conexión n8n** («MontserratAI»): URL y clave cifrada. En la interfaz se puede crear o desactivar; no hay botón de borrar. | Agencia | *Es* n8n. Workflows, ejecuciones, estado de ingesta y **tokens de máquina** cuelgan de ella con borrado en cascada. | SE ADAPTA. Desactivarla es posible; borrarla arrastra todo lo que cuelga de ella. | **alto** |
| 2 | **Sincronización de workflows** en cada ciclo. Guarda solo id, nombre y activo; nunca borra. | Worker | API de n8n | QUEDA COMO HISTORIAL. Esas filas deciden de qué cliente es cada conversación (fila 17). | **alto** |
| 3 | **Asignación de workflow a cliente** («Clientes y workflows»). | Agencia | Asigna un id de workflow de n8n a un cliente | SE ADAPTA | **alto** |
| 4 | **Ingesta de ejecuciones** cada 30 s: guarda el `raw_data` completo de cada ejecución. Omite las que no empezaron. | Worker | API `/executions` de n8n | SE RETIRA; las filas existentes quedan como historial | bajo |
| 5 | **Página de ejecuciones y detalle nodo por nodo** | Agencia (`automations.view`) | Lee `raw_data.resultData.runData` | QUEDA COMO HISTORIAL | bajo |
| 6 | **Columnas personalizadas, filtros y catálogo de campos** (`field_mappings` tipo columna: nodo + ruta) | Agencia | Nombres de nodo y rutas dentro del `raw_data` de n8n | QUEDA COMO HISTORIAL o SE RETIRA | bajo |
| 7 | **Mapeo de conversación** (`field_mappings` tipo conversación) | Agencia | Igual que la fila 6 | SE RETIRA | medio |
| 8 | **Reconstrucción de turnos** (`conversation_turns`, 1.755 turnos de Gallery) y el script `derive:backfill` | Worker | Ejecuciones + mapeos | SE RETIRA; los turnos existentes quedan | medio |
| 9 | **Cajón de «historial» del Inbox**: turnos de antes del handoff | Usuarios del Inbox | Lee los turnos por (workflow de n8n, conversation_ref) | QUEDA COMO HISTORIAL | bajo |
| 10 | **Tablero de valor** (dueño y agencia) | `analytics.view` | Su salud cuenta ejecuciones. La «evidencia» de que hay conversación compara `conversation_turns` con mensajes. Toma «canal bot» como `appointments.origin = 'n8n'` y «acciones del bot» como `actor_type = 'n8n'`. | SE ADAPTA: la sección conversacional pierde su evidencia | medio |
| 11 | **Tokens de LLM por ejecución** (`execution_llm_usage`, `execution_llm_scans`) | Worker | Lee las corridas `ai_languageModel` de LangChain dentro de n8n | SE REEMPLAZA: el motor tendría que registrar su propio uso | medio |
| 12 | **Costos de IA** (`/costos-ia` de agencia y de cliente) | Agencia, `analytics.view` | Ejecuciones, tokens, conversaciones por cliente a través de workflows, citas del bot = `origin 'n8n'` | SE ADAPTA (sin la fila 11 las cifras quedan en «desconocido») | medio |
| 13 | **Ejecuciones y proyección de cuota del plan de n8n** | Agencia y cliente | Ejecuciones de producción; `n8n_connections.plan_*` | SE RETIRA | bajo |
| 14 | **Sincronización de facturación de OpenAI** cada 6 h y reparto por cliente | Agencia | **Corre dentro del ciclo de ingesta de n8n**. El reparto del costo compartido usa tokens contados en n8n. | SE ADAPTA: si se quita el ciclo de ingesta, esta sincronización se apaga con él | medio |
| 15 | **Inicio de la agencia** (`/`) | Agencia | Con 0 conexiones n8n **activas** muestra «Conecta tu n8n para empezar» en lugar del inicio | SE ADAPTA | medio |

### 7.2 Conversaciones, Inbox y handoff

| # | Qué es y qué hace hoy | Quién lo usa | Cómo depende de n8n | El día después | Riesgo |
|---|---|---|---|---|---|
| 16 | **Identidad de la conversación**: único por (tenant, `n8n_workflow_id`, `conversation_ref`). Las 724 de Gallery usan `QgFYQ30VWaup56zH`. | Todos | La clave *es* el id del workflow de n8n | SIGUE IGUAL solo si se reutiliza el mismo `workflow_ref` | **alto** |
| 17 | **A qué cliente pertenece una conversación**: al cliente asignado a la fila más reciente de `workflows` con ese id | Inbox, ficha del contacto, tareas, devolución automática, costos, salidas | Filas de `workflows` creadas por la sincronización de n8n. Las conversaciones nativas de Meta son la única excepción. | SE ADAPTA | **alto** |
| 18 | **`POST /api/handoff/v1/messages`**: guarda el mensaje del cliente o del bot y devuelve el modo. Con un mensaje del cliente además: crea el contacto, guarda identidades y el referral de anuncio, fija el origen, guarda el nombre de usuario de WhatsApp y abre o reabre la oportunidad del pipeline. | Bot | El token cuelga de la conexión; `workflow_ref` debe existir en `workflows` | SE REEMPLAZA el transporte. **Hay que reproducir todos los efectos laterales.** | **alto** |
| 19 | **`GET /api/handoff/v1/mode`**: una conversación desconocida cuenta como `bot` | Bot | Igual | SE REEMPLAZA (lectura interna) | medio |
| 20 | **`GET /api/handoff/v1/context`**: historial para el bot (C-3) | Bot | Une workflows con conexión y cliente; requiere la capacidad `handoff.context.read` | SE REEMPLAZA (lectura interna) | medio |
| 21 | **`POST /api/handoff/v1/escalations`**: bot → pending, alerta por correo, evento de salida `conversation.escalated` | Bot | Igual | SE REEMPLAZA (llamada interna a `transitionMode`) | **alto** |
| 22 | **Máquina de estados** bot / pending / human, más «Tomar» y «Devolver al bot» en el Inbox | Inbox | El bot de n8n se entera del modo preguntando | SIGUE IGUAL | medio |
| 23 | **Devolución automática por inactividad** | Worker | Resuelve el cliente vía workflows; **excluye explícitamente las conversaciones nativas de Meta** | SE ADAPTA | medio |
| 24 | **Respuesta humana desde el Inbox vía handoff webhook**: se guarda como «sending», se manda el POST firmado (10 s, sin reintento) y se espera `sent` o `rejected` | Agentes del Inbox | El webhook apunta al workflow «Gallery Handoff» de n8n, que es quien envía por WhatsApp | SE REEMPLAZA | **alto**: sin reemplazo, toda respuesta humana falla |
| 25 | **Envío nativo del Inbox** (MAI → Graph API) | Inbox | Ninguna; solo corre si la conversación está ligada a una cuenta `transport = 'meta'` (hoy ninguna) | SE ADAPTA (candidato natural a reemplazar la fila 24) | **alto** |
| 26 | **Diagnóstico de fallos de envío** | Inbox | Traduce los códigos de error del workflow de envío de n8n | SE ADAPTA | bajo |
| 27 | **Entrada nativa de Meta** (`/api/inbox-channels/meta`, firma `X-Hub-Signature-256`) | — | Independiente de n8n; **apagada en producción** | SE ADAPTA (candidato de entrada) | **alto** |
| 28 | **Coexistencia** con la app WhatsApp Business: importación de historial y ecos | — | Independiente; requiere `META_COEXISTENCE_ENABLED` | SE ADAPTA | **alto** si el número de Gallery está en coexistencia (NO CONFIRMADO) |
| 29 | **Página «Canales» / Embedded Signup** | Dueño y agencia (`inbox.channels.manage`) | Independiente. En `staging` el acceso desde el Inbox ya se quitó. | SE ADAPTA | medio |
| 30 | **Plantillas oficiales desde un hilo del Inbox** | Inbox | Solo para conversaciones nativas de Meta | SIGUE IGUAL | bajo |

### 7.3 Asistente nativo

| # | Qué es y qué hace hoy | Quién lo usa | Cómo depende de n8n | El día después | Riesgo |
|---|---|---|---|---|---|
| 31 | **Asistente nativo** (`src/nativeAssistant`): MAI recibe de Meta y encola un trabajo; un workflow de n8n llama a OpenAI y a las herramientas de MAI; MAI envía | Agencia (piloto) | **El paso del modelo corre en n8n** | SE ADAPTA o SE REEMPLAZA: el marco de trabajos, permisos y envío es reutilizable; el tramo en n8n no | medio |
| 32 | **Costos del asistente nativo**; el reparto compartido admite el recurso `'n8n'` | Agencia | En parte | SE ADAPTA | bajo |

### 7.4 APIs de máquina y credenciales

| # | Qué es y qué hace hoy | Quién lo usa | Cómo depende de n8n | El día después | Riesgo |
|---|---|---|---|---|---|
| 33 | **Tokens de máquina** (`handoff_tokens`): hash SHA-256, capacidades cerradas por defecto, emitidos **por conexión n8n**. Gallery tiene 2 activos; uno se usó por última vez el 2026-11-28. | Agencia | `n8n_connection_id` obligatorio y con cascada. La autenticación **no** revisa si la conexión está activa. | SE ADAPTA | **alto** |
| 34 | **Alcance por `workflow_ref`**: el `workflow_ref` (o `X-Workflow-Ref`) debe ser un workflow sincronizado bajo la conexión del token; si no, 404. No revisa si el workflow está activo. | Bot | El valor es `$workflow.id` de n8n | SE ADAPTA | **alto** |
| 35 | **API de CRM** (upsert, lookup, ficha, notas, etiquetas, campos); escribe como actor `automation` | Bot | Token + `X-Workflow-Ref` | SE REEMPLAZA el transporte; la lógica es reutilizable | medio |
| 36 | **`POST /crm/v1/opportunities/qualify`** | Bot | Crea o encuentra la conversación con (`workflow_ref`, `conversation_ref`) | SE REEMPLAZA | medio |
| 37 | **API de agenda**: sedes, servicios, disponibilidad con explicación, staff, estado, citas (crear, cancelar o mover por hora, confirmar, completar, no-show, enlace de reseña) | Bot | Escribe `origin = 'n8n'`, `created_by_type = 'n8n'`, `actor_type = 'n8n'`; la cita se liga a la conversación con clave de workflow | SE REEMPLAZA el transporte. **El valor `'n8n'` hoy significa «lo hizo el bot»** y lo leen contactos, salidas, pipeline y el tablero de valor. | **alto** |
| 38 | **API de catálogo** (`/catalog/v1/products`) | Bot (no la usa hoy) | Token + cabecera | SE REEMPLAZA | bajo |
| 39 | **Atribución a anuncios**: el bot aplana el referral de Meta en `metadata.referral_*`; hay un worker de conciliación; el bloque de origen va en `/context` | Bot, campañas | **La entrada nativa no lee referrals** | SE ADAPTA | medio (uso de campañas por Gallery NO CONFIRMADO) |
| 40 | **Pipeline**: el gancho de entrada solo se dispara desde `/messages`; el barrido de «perdidas» mira el último remitente de la conversación de la oportunidad | Worker | A través de la fila 18 | SE ADAPTA | **alto**: si el cliente sigue escribiendo en *otro* hilo, ventas abiertas pueden marcarse perdidas a las 72 h |
| 41 | **Centinela de identidad**: rechaza refs «undefined», `{{…}}` y `=…` | Bot | Escrito contra los fallos típicos de expresiones de n8n | SIGUE IGUAL | bajo |

### 7.5 Salidas y recordatorios

| # | Qué es y qué hace hoy | Quién lo usa | Cómo depende de n8n | El día después | Riesgo |
|---|---|---|---|---|---|
| 42 | **Motor de salidas** (destinos, triggers y entregas, firma `MAI-Signature`). Gallery tiene 1 trigger programado y 4 destinos, todos en n8n. | Dueño y agencia (`automations.outbound.manage`) | El motor sirve para cualquier receptor HTTPS, pero el de Gallery es un workflow de n8n que envía con la credencial de n8n. **MAI no envía por diseño.** | SE ADAPTA: el motor sigue; el receptor y el envío de Gallery hay que reemplazarlos | **alto**: se paran los recordatorios |
| 43 | **Mapeo de plantilla de WhatsApp** y conexión de solo lectura con Meta (WA-1) | Dueño y agencia | Arma el cuerpo listo para que n8n lo envíe | SE ADAPTA el envío; SIGUE IGUAL el listado de plantillas | medio |
| 44 | **Recordatorio registrado en el hilo** (remitente `bot`, deduplicado por wamid) | Inbox, historial del bot | Necesita que el receptor devuelva el `external_id`. Busca la conversación vía workflows, o abre una bajo el «workflow más activo» del cliente. | SE ADAPTA | medio |
| 45 | **Botones del recordatorio** (`confirm:<id>`, `change:<id>`): la lógica estaba pensada para el bot de n8n | Bot | Vive entera en n8n, y **no está aplicada** en el bot vivo | SE REEMPLAZA | **alto** |

### 7.6 Operación, permisos, onboarding y pruebas

| # | Qué es y qué hace hoy | Quién lo usa | Cómo depende de n8n | El día después | Riesgo |
|---|---|---|---|---|---|
| 46 | **Interruptor de staging y saneado** (desactiva conexiones n8n y bloquea la salida a n8n) | Operación | Lista la salida hacia n8n | SIGUE IGUAL o SE ADAPTA | bajo |
| 47 | **Textos de permisos**: `automations.view` («Ver flujos… ejecuciones»); `automations.outbound.manage` menciona n8n | Todos los roles | Solo redacción y alcance | SE ADAPTA | bajo |
| 48 | **Alta de un cliente nuevo** (pasos en 7.7) | Agencia | Cada paso supone n8n | SE REEMPLAZA | medio |
| 49 | **Herramientas de desarrollo**: carpeta `n8n/`, `tools/n8n/`, `npm run n8n:build` | Desarrollo | Generan o parchean workflows de n8n | SE RETIRA | bajo |
| 50 | **Worker de reuniones** | — | Deliberadamente **no** ligado a n8n | SIGUE IGUAL | bajo |
| 51 | **Pruebas** que codifican el contrato con n8n (lista en C-7.51) | CI | Codifican el contrato con n8n | SE ADAPTA | — |
| 52 | **Documentación** del contrato con n8n (lista en C-7.52) | — | Describe el contrato con n8n | SE ADAPTA | — |

### 7.7 Alta de un cliente nuevo hoy

Hoy se hace en este orden:
1. Crear el cliente.
2. Agregar la conexión n8n (URL y clave).
3. Esperar a que el worker sincronice los workflows al cliente por defecto.
4. Asignar el workflow al cliente.
5. Emitir un token de máquina sobre esa conexión y elegir sus capacidades.
6. Configurar el mapeo de conversación (y las columnas).
7. Registrar el handoff webhook del workflow del bot.
8. Encender los módulos.
9. Si aplica: destinos y triggers de salida, la conexión de plantillas (WA-1) y «Canales».

Además hay que hacer a mano, en n8n, todo lo que tiene escrito el workflow: ids de número, `site_id`, prompt y credenciales (apéndice B).

### 7.8 Hechos clave que salen de este mapa

- **Los contactos no quedan huérfanos.** Se identifican por tenant, cliente e identidad (teléfono o BSUID), y la entrada nativa encuentra el mismo contacto.
- **Las conversaciones sí se parten en dos** si el bot nuevo escribe con otra clave. Un Gallery que entrara por la ruta nativa de Meta abriría hilos nuevos `inbox-channel:<cuenta>`. Esos hilos no tienen el historial, el modo, los turnos, el handoff webhook ni la devolución automática del hilo viejo.
- **Las oportunidades no quedan huérfanas, pero sí en riesgo** por la fila 40.
- **Si se borra la conexión n8n** (cascada), desaparecen las filas de `workflows` y los tokens de máquina. Las conversaciones de Gallery dejan de verse en el Inbox, la ficha y las tareas: las filas siguen ahí, pero sin dueño. Además, el bot actual deja de autenticarse.
- **Desactivar la conexión** detiene la ingesta, pero la autenticación de máquina sigue funcionando, y la sincronización de OpenAI también (corre en cada ciclo). El inicio de la agencia, en cambio, pasa a mostrar «Conecta tu n8n».
- **El código de ejecución no tiene escritos nombres de nodo ni ids de workflow de Gallery.** Las únicas constantes con forma de n8n son el pseudo-nodo `__metadata__`, la clave `ai_languageModel`, el espacio `inbox-channel:` y el valor `'n8n'` de origen y actor. Los nombres de nodo y los ids de credencial solo aparecen en herramientas de desarrollo (`n8n/*.mjs`, `tools/n8n/*`), y `QgFYQ30VWaup56zH` solo en documentación.
- **Variables de entorno ligadas a n8n:**
  - `POLL_INTERVAL_SECONDS`;
  - `ENCRYPTION_KEY`, que cifra la clave de n8n y los secretos del webhook;
  - `TEST_N8N_*`;
  - las `NATIVE_ASSISTANT_N8N_*` y demás `NATIVE_ASSISTANT_*`;
  - `PUBLIC_LEGACY_ORIGINS`, que se mantiene porque los workflows inactivos y la documentación aún usan el host antiguo (el bot vivo ya usa `app.montserratai.com.co` desde el 2026-11-22).

  No hay una URL global de n8n: las URLs y claves viven en la base de datos.

---

## 8. Lo que MAI ya tiene y lo que no

| Capacidad | ¿Existe? | Dónde y cómo |
|---|---|---|
| **Cola de trabajos y programación en el worker** | Sí, como bucles periódicos, no como cola genérica | `src/index.ts` arranca bucles con `setInterval` y protección contra reentrada: ingesta n8n 30 s, conciliación de atribución 300 s, «perdidas» 900 s, devolución automática 120 s, ocupación 120 s más uno nocturno, salidas (fan-out y despacho 5 s, programador 60 s, retención diaria, catálogo de plantillas 3.600 s) y asistente nativo 5 s. Tablas durables tipo bandeja: `outbound_events` → `outbound_deliveries` → `outbound_delivery_attempts`, `native_assistant_jobs` / `_attempts` (lease, `available_at`, `expires_at`), `meeting_processing_jobs`, `inbox_channel_sync_events`. Hay reintentos con espera en salidas (408, 429, 5xx; respeta `Retry-After`; pausa automática). |
| **Candados y concurrencia** | Sí | Candados consultivos de Postgres por miembro del staff al reservar, por serie y por plantilla. El asistente nativo tiene un candado global (máximo 2 trabajos activos). `FOR UPDATE SKIP LOCKED` en salidas, asistente nativo y entrada de Meta. Bloqueo de fila de la conversación en `transitionMode`. |
| **Claves de idempotencia y deduplicación** | Sí | `appointments.idempotency_key` (único por tenant), `contact_notes.idempotency_key`, `inbox_channel_events` (cuenta + id del proveedor), `handoff_messages` (conversación + `external_message_id`), `native_assistant_jobs` (cuenta + mensaje). |
| **Cifrado de secretos guardados** | Sí | `src/crypto.ts`: AES-256-GCM con la clave `ENCRYPTION_KEY`. Cifra la clave de n8n, los secretos de webhook y de destinos, la clave de administración de OpenAI, los tokens de Meta (`inbox_channel_accounts`, `whatsapp_meta_connections`), invitaciones y eventos de sincronización. Los tokens de máquina se guardan como hash. **No hay rotación** de `ENCRYPTION_KEY`: el formato no lleva versión de clave. |
| **Aislamiento entre clientes** | Sí, en la aplicación; **no** en la base | `tenant_id` en casi todas las tablas y claves foráneas compuestas (cliente, tenant). **No hay seguridad a nivel de fila (RLS).** En la web, `getAccessScope` y `can()` combinan módulo encendido, permiso y alcance. En las APIs de máquina, token → conexión → workflow → cliente. Las conversaciones **no tienen columna `client_id`**. |
| **Interruptores por cliente** | Sí | `client_modules`: crm, scheduling, inbox, meetings, catalog y campaigns. Gallery tiene encendidos crm, scheduling, inbox, catalog y campaigns. Hay tablas de ajustes por cliente (`inbox_settings`, `pipeline_settings`, `payment_settings`, `attribution_settings`) y límites por cuenta para el asistente nativo. |
| **Verificación de firma de webhooks** | Sí | Entrada de Meta: HMAC de `X-Hub-Signature-256` sobre los bytes crudos, en tiempo constante, con un tope de 16 MiB (`src/inboxChannels/webhook.ts`). Salidas: `MAI-Signature` con marca de tiempo y ventana de 300 s, y rotación con solapamiento de 24 h. Handoff hacia n8n: `X-Handoff-Signature` **sin marca de tiempo ni ventana anti-repetición**. |
| **Código que habla con Meta directamente** | Sí, pero apagado | `src/inboxChannels/sendText.ts` **envía texto**: un solo intento, nunca reenvía un resultado incierto, con `appsecret_proof`. `src/inboxTemplates/meta.ts` lee y envía plantillas. `signup.ts` implementa Embedded Signup v4 o v5. `coexistence*.ts`. `src/whatsappMeta/` (WA-1) **solo lee**, y está activo para Gallery. **En producción no están definidas `META_CHANNELS_ENABLED`, `META_APP_ID`, `META_APP_SECRET`, `META_GRAPH_VERSION`, `META_WEBHOOK_VERIFY_TOKEN`** (comprobado por presencia, sin leer valores). |
| **Motor de bot en el backend** | Parcial: el **asistente nativo** | Recibe de Meta, encola el trabajo, delega el paso del modelo a un workflow de n8n, ejecuta herramientas de solo lectura (catálogo, horario, disponibilidad, escalar) y envía por Meta. Texto solo, 2 llamadas al modelo, 4 herramientas, máximo 5 destinatarios permitidos por cuenta. **Apagado en producción** (`NATIVE_ASSISTANT_ENABLED` vacío; 0 cuentas en `native_assistant_accounts`). Sus documentos dicen «validación real pendiente». No puede reservar, cancelar, mover, escribir en el CRM ni calificar. |
| **Llamadas directas a OpenAI desde el backend** | Sí, pero no para chat | `src/meetings/analysis/openai.ts` llama por `fetch` a Chat Completions, con esquema JSON estricto y un reintento. `src/openai/adminClient.ts` lee facturación. `OPENAI_API_KEY` **no está definida** en Web ni en Worker de producción. |
| **Registro y reporte de errores** | Parcial | Logger pino en JSON hacia la salida estándar, recogida por Railway. **No hay Sentry ni alertas.** `GET /api/health` existe, pero nada lo vigila. |
| **Infraestructura de pruebas** | Sí | `node --test` con tsx: unidad (~224 archivos), integración contra Postgres real (~160), arnés de componentes con happy-dom, e2e de reuniones y pruebas de migraciones. CI con tres jobs: unit, build (tsc + `next build`) e integration (postgres:16). **No hay ejecuciones reales de n8n guardadas como fixtures.** |
| **Staging y proceso de publicación** | Sí | Entorno `staging` en Railway con copia saneada de producción (`staging:refresh`: vuelve a cifrar secretos, enmascara teléfonos, revoca tokens y apaga el asistente nativo). El interruptor `src/egress.ts` bloquea toda salida no permitida en staging. `RELEASE.md`: el carril por defecto es directo a `main` con CI verde; staging solo a pedido; las migraciones siempre esperan el OK del operador. |
| **Límites de tasa** | Parcial | En la reserva pública, las reuniones, la autenticación y las cuotas del asistente nativo. **No hay límite de tasa en las APIs de máquina** (handoff, agenda, CRM). |
| **Uso y costo de LLM** | Sí | Desde ejecuciones de n8n (`execution_llm_usage`, `execution_llm_scans`, con precios de lista de 3 modelos). Desde la facturación de OpenAI (`openai_daily_costs`). En el libro de uso del asistente nativo (`native_assistant_ai_usage` y otras). |
| **Zona horaria** | Sí, por sede | `sites.timezone` (por defecto `America/Bogota`), y la disponibilidad la usa. Hay unos 44 lugares con Bogotá fija o como respaldo (reportes, salidas). La moneda COP está fija en el catálogo del asistente nativo. |
| **Datos del negocio para armar un prompt** | Sí, salvo políticas y preguntas frecuentes | `sites` (nombre, dirección, zona, `opening_hours`, WhatsApp y mapa públicos), `schedule_exceptions` (con `public_reason`), `services` (nombre, descripción, duración, precio, destacado, categoría, incluye), `site_services` y `staff_services` (ajustes), `staff` (`public_title`, `public_bio`, habilidades), `promotions`, `campaigns.bot_brief`, `ads.bot_note`, `products`. **No hay tabla de políticas, preguntas frecuentes ni base de conocimiento.** |

### 8.1 Restricciones y trampas que el diseño debe respetar

1. **La clave de las conversaciones es el id del workflow de n8n** (`QgFYQ30VWaup56zH`), y el dueño de una conversación se resuelve con la fila de `workflows`. La entrada nativa usa otro espacio de claves (`inbox-channel:<cuenta>`). Mezclar las dos parte los hilos (7.8).
2. **Borrar la conexión n8n borra en cascada** los workflows y los tokens de máquina de Gallery.
3. **Los efectos laterales de `/messages` no están en la entrada nativa.** El pipeline, la atribución por referral, el origen y el nombre de usuario se ejecutan solo en la ruta que hoy llama n8n.
4. **Un número de teléfono solo puede pertenecer a una cuenta** (índice único sobre `external_account_id`). Los documentos del canal nativo advierten que no deben correr dos receptores (n8n y MAI) sobre el mismo número sin un plan de corte.
5. **La app de Meta tiene una sola URL de webhook** para su producto WhatsApp. Hoy esa URL la gestiona el trigger de n8n con la credencial «MAI 1 OAuth account». Hay tres workflows inactivos con trigger de WhatsApp sobre la misma credencial. **NO CONFIRMADO:** si activar o desactivar triggers en n8n reescribe la suscripción de la app. Se confirma en «Webhooks» de la app en Meta y en la documentación del nodo de n8n.
6. **La ventana de 24 h de WhatsApp** la cuenta MAI con mensajes reales entrantes (la entrada nativa). En el camino n8n, MAI la conoce por `last_user_message_at` del registro de mensajes.
7. **El envío nativo es de un solo intento y falla cerrado.** Exige la cuenta «connected» con verificación de webhook. Hoy no hay cuenta conectada (las 2 de Gallery están en «configuring», sin token).
8. **No hay forma manual de cargar un token de envío** para `inbox_channel_accounts`. Solo existe Embedded Signup, que requiere una app de Meta revisada (proveedor de tecnología o socio). El único token manual (WA-1) es de solo lectura por diseño.
9. **La configuración de Meta es global** (una app por instalación, por variables de entorno), no por cliente.
10. **El valor `'n8n'` en el origen de citas y en el tipo de actor** lo leen el tablero de valor, los costos, el pipeline, las salidas y los contactos como «lo hizo el bot».
11. **El tope global de concurrencia del asistente nativo está fijo en 2.** El pool de base de datos usa los valores por defecto de `pg`. El bot de hoy llegó a 16 ejecuciones por minuto y a 3 conversaciones activas en el mismo minuto (sección 10).
12. **No hay RLS, ni rotación de `ENCRYPTION_KEY`, ni rastreador de errores o alertas, ni límite de tasa** en las APIs de máquina.
13. **Staging bloquea la salida**: cualquier integración nueva debe pasar por `checkEgress`.
14. **Migraciones:** la última en `main` es `1850900000000_site-slug-history`. Una prueba falla si hay prefijos duplicados, y las migraciones requieren el OK del operador.
15. **Estado que hoy vive fuera de MAI y desaparece con n8n:**
    - el buffer de mensajes y la base de conocimiento (Supabase, credencial «MAI Test Supabase acct»);
    - la deduplicación de recordatorios (datos estáticos del workflow);
    - las credenciales de Meta, OpenAI, Supabase y Google Drive;
    - el historial de ejecuciones (n8n guarda 30 días).
16. **Dos secretos de firma están escritos en claro en nodos de n8n**: el del handoff y el del recordatorio (`whsec_…`). Si el motor reemplaza esos receptores, conviene saber que esos secretos ya se pueden leer en cualquier exportación del workflow.
17. **El texto que se envía y el texto que se registra pueden diferir** (respaldo ante salida vacía, sección 3.7). Un envío fallido no deja rastro en el Inbox.

---

## 9. Cómo está conectada Gallery a Meta hoy

**Lo que se ve desde n8n y MAI:**

- **App de Meta que recibe el webhook.** Es la credencial de n8n «MAI 1 OAuth account» (tipo «WhatsApp OAuth / Trigger», que guarda el id y el secreto de la app). El trigger del bot registra la suscripción. La URL de entrega es la del webhook del nodo «WhatsApp Trigger» en `montserratai.app.n8n.cloud`, con el id del webhook que figura en el apéndice B.
  - **NO CONFIRMADO:** el nombre de la app, su modo (desarrollo o activo), su nivel de acceso y la URL exacta registrada. Se ven en el panel de Meta.
- **Números.** Todos los mensajes reales llegan al número vivo de Gallery (`phone_number_id` en el apéndice B). El bot también reconoce un segundo número «Gallery», sin tráfico, y el número demo de MAI.
  - La WABA de Gallery está registrada en MAI (conexión WA-1, estado «ok», con nombre). **NO CONFIRMADO:** si el número de Gallery opera en modo coexistencia con la app WhatsApp Business. Se confirma en el panel de Meta (Administrador de WhatsApp → número) o preguntando a Gallery si aún usa la app en el teléfono.
- **Tokens de envío (solo nombres; todos viven en el almacén de credenciales de n8n):**
  - «WhatsApp account»: lo usan las respuestas del bot y las respuestas humanas desde el número de Gallery.
  - «MAI WhatsApp account»: lo usan el número demo de MAI **y el recordatorio de Gallery**, que envía desde el número de Gallery. Este token tiene permiso sobre el número de Gallery aunque se llame «MAI».
  - **NO CONFIRMADO:** el tipo de token (usuario de sistema permanente o temporal), su dueño y sus permisos. Se ve en «Usuarios del sistema» del Business Manager, o con `debug_token`.
- **Token en MAI.** Solo uno, de **solo lectura**: `whatsapp_meta_connections` de Gallery, cifrado, con `whatsapp_business_management`, Graph v25.0. Lo usa la lista de plantillas. **MAI no guarda ningún token que pueda enviar por Gallery.**
- **Embedded Signup en MAI:** hay 2 intentos del 2026-11-20 en estado «configuring», sin WABA ni token. Las variables `META_*` no están definidas en producción, así que la ruta nativa está apagada.
- **Versiones de la API:** v25.0 en los 3 workflows vivos que envían, y en WA-1. Los workflows inactivos usan v21.0 y v23.0.
- **Plantillas:** MAI tiene en caché **una** plantilla de Gallery: `recordatorio_cita_final`, español, categoría UTILITY, APPROVED. La usa el recordatorio.
  - **NO CONFIRMADO:** quién la creó y si hay otras pendientes o rechazadas. El caché solo guarda lo que devolvió Meta. El workflow inactivo «Test Templates» consulta plantillas, pero no se ve que cree ninguna. Se confirma en el Administrador de WhatsApp → Plantillas.

**Lo que tiene que revisar una persona en el panel de Meta:**
- nombre, modo y revisión de la app («MAI 1 OAuth account»);
- los campos suscritos y la URL del webhook;
- qué token y qué usuario de sistema hay detrás de «WhatsApp account» y de «MAI WhatsApp account», con sus permisos y si caducan;
- si el número de Gallery está en coexistencia;
- calidad y límites de mensajería del número;
- dueño de la WABA (Gallery o MAI) y método de pago de las conversaciones;
- la lista completa de plantillas y su autor.

---

## 10. Datos para probar el motor nuevo

Todo proviene de producción y es agregado. Las cifras de mensajes cubren del 2026-10-10 al 2026-11-27, que es lo que tiene el Inbox para el bot. Las consultas están en el apéndice D.

### 10.1 Volumen

- **Conversaciones:** 724 en total en el workflow del bot (se crearon desde el 2026-07-19; los mensajes del Inbox empiezan el 2026-10-10). En los últimos 30 días, 517 conversaciones recibieron al menos una respuesta del bot.
  - Hoy hay 722 en modo bot y 2 en humano. Todas tienen contacto.
  - 517 se identifican por teléfono y 207 por BSUID.
- **Mensajes:**

  | Remitente | Mensajes |
  |---|---|
  | Cliente | 2.701 |
  | Bot | 2.132 |
  | Humano enviado | 116 |
  | Humano fallido | 6 |
  | Recordatorio automático | 42 |

  Todos son texto (`content_type = text`): **el Inbox no tiene ni un mensaje que no sea texto**.
- **Por semana:**

  | Semana | Conv. activas | Cliente | Bot | Humano |
  |---|---|---|---|---|
  | 2026-10-05 | 13 | 77 | 64 | 4 |
  | 2026-10-12 | 36 | 264 | 197 | 13 |
  | 2026-10-19 | 135 | 437 | 321 | 28 |
  | 2026-10-26 | 130 | 452 | 388 | 14 |
  | 2026-11-02 | 113 | 384 | 337 | 10 |
  | 2026-11-09 | 109 | 353 | 261 | 18 |
  | 2026-11-16 | 128 | 413 | 318 | 20 |
  | 2026-11-23 | 129 | 321 | 288 | 15 |

- **Por tipo, lo que llega a n8n** (todo el histórico): 2.577 textos, 168 mensajes que no son texto (detalle en 3.1), 2.953 estados (hasta el 4-nov) y 11 eventos sin `messages` ni `statuses`.

### 10.2 Carga

- **Horas con más mensajes de clientes** (hora de Bogotá): 14 h (240), 10 h (233), 19 h (209), 12 h (206) y 11 h (195). El día con más mensajes es el lunes y el que menos, el domingo.
- **Picos por minuto:**
  - 6 mensajes de clientes en un minuto;
  - 9 mensajes de cualquier remitente;
  - 3 conversaciones distintas escribiendo en el mismo minuto;
  - **16 ejecuciones de n8n en un minuto** (incluye estados y mensajes descartados).

### 10.3 Tiempo de respuesta

Del mensaje del cliente a la respuesta del bot, en 2.050 respuestas:

| Medido desde | Mediana | Percentil 95 | Máximo |
|---|---|---|---|
| El último mensaje del cliente | **16,9 s** | **27,5 s** | 55,8 s |
| El primer mensaje de la ráfaga | 17,6 s | 29,9 s | — |

Duración de las ejecuciones que respondieron: mediana 18,4 s y percentil 95 29,0 s. Incluye los 7 s de espera fija.

### 10.4 Errores

- **Ejecuciones fallidas** (histórico): 8 de 5.709, un 0,14 %. Todas por «OpenAI: Rate limit reached» el 21 y 22 de octubre. Hay además 12 colgadas en «running».
  - n8n reporta las 2.773 ejecuciones de los últimos 30 días como «success», porque el bot captura casi todos sus errores.
- **Errores silenciosos más frecuentes:**
  1. La base de conocimiento falló en 26 de 92 consultas (28 %) por créditos gratuitos de n8n agotados, entre el 24-oct y el 5-nov.
  2. `staff_not_found` en disponibilidad por artista (5).
  3. `service_not_found` (1).
  4. Los mensajes que no son texto, descartados (168).
  5. Las respuestas descartadas por un mensaje nuevo (51 en 30 días).
  6. Los envíos humanos fallidos (6).
- **El workflow de la base de conocimiento falla al 100 %** (485 de 485 en 30 días).

### 10.5 Tokens y costo

- **Por turno del bot:** 1,8 llamadas al modelo.

  | Fuente de la medición | Turnos | Tokens de entrada | Tokens de salida |
  |---|---|---|---|
  | Uso real del proveedor | 70 | 19.764 | 255 |
  | Estimación de n8n | 2.073 | 15.338 | 34 |

  La estimación de n8n **subestima la salida**: no cuenta el razonamiento.
- **Por conversación** (685 conversaciones con turnos medidos): entrada mediana de 14.792 tokens, con percentil 95 de 201.926. Salida mediana de 60 (estimada). Turnos del bot: mediana 2, percentil 95 10.
- **Costo:** la facturación de OpenAI sincronizada en MAI para el proyecto del bot suma **4,66 USD en los últimos 30 días**. Eso da unos **0,009 USD por conversación**, sobre 517 conversaciones.
  - **NO CONFIRMADO** que ese proyecto de OpenAI se use solo para el bot de Gallery: podría incluir QA. Además, la mayor parte del costo son escrituras de caché.

### 10.6 Herramientas

- En 2.151 turnos del bot hubo 2.653 llamadas a herramientas. 1.047 turnos llamaron alguna; 1.104 ninguna; el tope fue 6 en un turno.
- Por conversación: mediana 0, percentil 95 de 21, máximo 63.
- Secuencias más comunes: sección 4. Uso por herramienta: tabla de la sección 4.

### 10.7 Escalamientos a humano

- **88 conversaciones** fueron escaladas o tomadas al menos una vez.
- **Origen de los traspasos:**
  - el bot pasó a `pending` 81 veces (en las ejecuciones guardadas desde el 10-oct hay 73 llamadas a `escalar_a_humano`);
  - un humano tomó la conversación directamente desde `bot` 39 veces;
  - desde `pending` 42 veces.
- **Motivos** (el modelo los escribe libremente): `user_requested` 9, `special_request` 9, `arrival_issue` 9, `commercial_condition_unconfirmed` 8, `complaint` 7, `group_booking` 6, `price_negotiation` 5, y otros 22 códigos distintos con 1 a 3 casos (29 en total). Varios son sinónimos, por ejemplo `arrival_issue`, `arrival_incident` e `incidencia_al_llegar`.
- **Regreso al bot:** 68 automáticos por inactividad y 50 manuales.

### 10.8 ¿Se pueden reproducir conversaciones pasadas, turno por turno?

**Sí, para 2.151 turnos de 689 conversaciones, del 2026-10-10 al 2026-11-28.** Todo está en `executions.raw_data` de la base de producción de MAI: unos 99 MB para el bot. Por cada turno se recupera:

| Qué se recupera | Dónde está | Cobertura |
|---|---|---|
| Lo que envió el cliente | Nodo «WhatsApp Trigger»: texto, tipo, wamid, identidad, referral | Todos |
| El historial que vio el bot | Salida de «Recuperar contexto Inbox» | Desde el 2026-10-15: 1.991 de 2.151. Antes se usaba la memoria de Supabase, que no está en MAI. |
| El prompt y los mensajes que recibió el modelo, ya renderizados con fecha, horario y calendario | `inputOverride` de «OpenAI Chat Model» | 2.151 de 2.151 |
| Cada herramienta llamada, con su entrada y su salida, en orden | Corrida de cada nodo de herramienta: `inputOverride` + `data` + `startTime` | Todas las corridas |
| Tokens de cada llamada | `tokenUsage` o la estimación | Todos |
| La respuesta final | Salida de «AI Agent» | 2.143 de 2.151 |
| Lo que realmente se envió y cuándo | Nodo «Send message GALLERY» + mensaje del bot en el Inbox con wamid | Todos los enviados |

Límites:
- **Antes del 2026-10-10 no hay nada en MAI**, y n8n solo guarda unos 30 días. Los turnos de 2026-10-10 a 2026-10-28 existen **solo en MAI**.
- **Los turnos viejos se generaron con versiones anteriores del workflow y del prompt.** Cada versión queda registrada dentro de su propia ejecución (en el `inputOverride`), pero la definición del workflow de esa fecha no se guarda.
- **Las herramientas devolvieron datos de ese momento** (disponibilidad, citas). Para reproducir una conversación, sus salidas hay que «congelarlas» desde la ejecución: volver a llamarlas hoy daría otros resultados.
- **El contenido de la base de conocimiento de esas fechas no se guarda.** Solo se guarda el fragmento que devolvió cada consulta.

---

## 11. Preguntas abiertas

1. **Mensajes que no son texto y botones.** ¿El motor nuevo debe reproducir el comportamiento actual (descartar en silencio imágenes, audios, botones y reacciones) o corregirlo? Igualar al n8n significa seguir perdiendo las confirmaciones del recordatorio. Decide producto.
2. **La base de conocimiento.** ¿Qué contiene hoy `n8n_vectors` y el Doc «RAG AI agent»? ¿Sigue siendo válido? ¿Pasa a MAI (no hay tabla para políticas ni preguntas frecuentes) o se descarta? Tiene que revisarlo una persona con acceso a Supabase y Drive.
3. **Supabase.** ¿De quién es esa base («MAI Test Supabase acct»), qué más guarda, y si tiene limpieza del buffer? ¿Se apaga junto con n8n?
4. **Meta.** Todo lo listado al final de la sección 9: app, modo, URL del webhook, tokens y usuarios de sistema, coexistencia, dueño de la WABA y plantillas.
5. **Identidad del hilo.** ¿El motor escribe con la misma clave (`QgFYQ30VWaup56zH`) o con otra? Si es otra, ¿qué pasa con los 724 hilos actuales? Es decisión de diseño, pero el hecho que la condiciona está en 7.8.
6. **Valor `'n8n'` en origen y actor.** ¿Se conserva con el significado de «bot» o se cambia, con todo lo que lo lee? (fila 37)
7. **Reglas del prompt que se contradicen** (5.4). ¿Cuál gana? En especial, el consentimiento que viene de un turno anterior.
8. **Lista de motivos de escalamiento.** ¿Se fija una lista cerrada o se mantiene el texto libre? Hoy hay 29 códigos, varios sinónimos.
9. **Máximo de iteraciones del agente y verificación de firma de Meta en n8n:** son valores por defecto de n8n que no están en la definición del workflow. Se confirman en la documentación o el código de n8n.
10. **Cifras de costo.** ¿El proyecto de OpenAI sincronizado se usa solo para el bot de Gallery?
11. **«Segundo número Gallery»** (`1307564932444168`, sin tráfico). ¿Es de Gallery, está activo o ya se puede olvidar?
12. **Recordatorio asignado a otro cliente.** En MAI, el workflow del recordatorio está asignado a «Juanpabloow's workspace» y no a «Gallery». ¿Es intencional?
13. **Qué se hace con las 12 ejecuciones colgadas y con los 3 workflows inactivos que tienen trigger de WhatsApp** (riesgo de suscripción, 8.1.5).

## 12. Cambios desde la fase 0 (revisión 3.4-0, 2026-12-10)

Revisión de solo lectura: la API pública de n8n (definiciones y lista de versiones), exportaciones locales identificadas por `versionId` y hora, y la tabla `executions` de producción (solo cifras agregadas). No se escribió nada en n8n, en Meta ni en producción. Ningún archivo de workflow entra al repositorio.

### 12.1 Qué cambió

- **Solo cambió el bot** («Gallery - Visto y escribiendo», `QgFYQ30VWaup56zH`). El handoff, el recordatorio y los demás workflows siguen como en el corte.
- **Versiones:** `72f3107f` (2026-11-22, la del corte, 54 nodos) → `f60d3659` (2026-12-06 17:34 UTC) → `25725d5f` → `136f9643` (2026-12-07 02:01 UTC, la vigente, 65 nodos). La API de n8n lista versiones, pero no devuelve su contenido.
- **La copia vigente** es la exportación «Gallery - Visto y escribiendo (21) + botones recordatorio», fuera del repositorio. **`n8n/exports/…(21).json` está una versión atrás** (`f60d3659`, sin los botones).

**Cambio 1 — descripciones de herramientas (2026-12-06).** Solo se agregó texto:
- a `ver_disponibilidad` y `ver_disponibilidad_barbero`: si la hora pedida no está libre, ofrecer las dos más cercanas del mismo día;
- a `agendar_cita` y `reprogramar_cita`: si el 409 trae `alternatives`, ofrecer esas horas y no inventar otras.

No cambiaron parámetros, rutas ni nodos. Como las descripciones no quedan en las ejecuciones, el cambio no se puede ver ahí; rige desde que se guardó.

**Cambio 2 — el bot procesa los botones del recordatorio (2026-12-07).** Son los nodos de rem-2 (`n8n/bot-reminder-buttons.md`), pegados a mano. La fase 0 los daba como «no aplicados».
- Una rama nueva, justo después del trigger («¿Botón del recordatorio?»), separa tres casos:
  - **«Confirmo»** (`confirm:<id>`): llama a POST `/api/scheduling/v1/appointments/<id>/confirm`.
    - Si responde **200**, envía un texto fijo sin IA («¡Gracias, {nombre}! Te esperamos a las {hora}.») y registra en el Inbox el toque y la respuesta.
    - Si responde **otra cosa**, pasa al agente con el motivo del rechazo.
  - **«Necesito cambiarla»** (`change:<id>`): busca la cita, con la misma llamada de `ver_mis_citas`, y pasa al agente con su contexto.
  - **Lo demás** sigue el camino de siempre. Los otros tipos que no son texto se siguen descartando.
- **Producción:**
  - toques: 78 perdidos entre el 21-nov y el 7-dic; 23 atendidos desde entonces;
  - «Confirmo»: 18. 16 confirmados con el texto fijo; 2 rechazados (cita no encontrada, cita ya realizada) y pasados al agente;
  - «Cambiar»: 5, todos al agente.
  - **1 de las 16 confirmaciones automáticas salió con la conversación en modo humano.**

### 12.2 Qué afecta

- **El quinto camino de envío.** El texto fijo de «Confirmo» se envía **sin ninguna de las cuatro comprobaciones de modo**. Con el interruptor de un cliente en MAI y la entrada todavía en n8n (el puente de la 2.6), n8n confirmaría y respondería, y el motor, disparado por el registro del toque, respondería otra vez. **Dos respuestas.**
- **Después de mover la entrada (C2)**, la entrada nativa recibe el botón con su contenido, pero el gancho del motor solo atiende texto. Los toques se perderían otra vez.
- **«Necesito cambiarla» o un «Confirmo» rechazado**, durante el puente, llegan al motor como texto plano («Necesito cambiarla»), sin el contexto de la cita que arma n8n.
- **La confirmación no estaba en la capa compartida** de herramientas (3.1), y el motor corre fuera de la app web.
- **Sin efecto:** el registro y su contrato (2.3 y 2.5), las cuatro comprobaciones (mismas condiciones), el prompt (la prueba dorada de la 3.3 da igual) y las demás piezas.

### 12.3 Qué se decidió (operador, 2026-12-10)

- **Toques durante el puente: opción C.**
  - Mientras el cliente está en MAI, `/confirm` no confirma: guarda el toque para el motor y responde **202**.
  - n8n lee «no es 200» y toma su otra rama, que registra el toque por la comprobación ①. El puente responde «human», así que **n8n no envía nada**.
  - El motor confirma con la misma función compartida y responde.
  - La opción A (editar n8n) queda de respaldo; la B (sin cambios y con una heurística) se descartó.
- **Con una persona atendiendo** (modo humano o pendiente), el motor confirma la cita, **no envía el texto automático** y deja una nota en la franja de citas del Inbox. Las notas internas de verdad quedan para la fase 5.
- **Si `/confirm` no puede leer el interruptor**, confirma como siempre y n8n contesta. El registro de ese toque queda marcado `answered_by_n8n` y el motor no responde también (#182, con prueba).
- **El trabajo:**
  - #179 (vigilancia de los caminos de envío: una prueba falla si aparece un envío nuevo sin comprobación);
  - #180 (`/confirm` en `src/tools`);
  - #181 (los textos de los botones portados, con prueba dorada: 7 de 7 turnos del agente y 16 de 16 respuestas iguales en producción);
  - #182 (la regla del puente, con la tabla `assistant_reminder_taps`);
  - #184 (una alerta cuando n8n corre otra versión del bot de un cliente, para que un cambio así no vuelva a pasar inadvertido).

---

# Apéndices

## Apéndice A. Todos los workflows, nodo por nodo

Esta tabla se generó desde las definiciones descargadas por la API (idénticas a las exportaciones del operador). En los 4 workflows de Gallery activos el propósito está descrito a mano; en los demás se infiere del tipo de nodo. La columna de la derecha marca lo específico de Gallery: ids de número, `site_id`, URLs, zona horaria, secretos en claro (el valor nunca se reproduce) y credenciales por nombre.

### A.1 «Gallery - Visto y escribiendo» (`QgFYQ30VWaup56zH`) — ACTIVO, 54 nodos, actualizado 2026-11-22

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| WhatsApp Trigger | whatsAppTrigger | Recibe el webhook de Meta (solo campo messages; estados desactivados) | cred. «MAI 1 OAuth account» |
| Send message MAI | httpRequest | Envía la respuesta por Graph API (número demo) | id número demo MAI; cred. «MAI WhatsApp account» |
| AI Agent | agent | Agente LLM (prompt de sistema + herramientas) | site_id Gallery; prompt de Gallery; zona horaria Bogotá |
| OpenAI Chat Model | lmChatOpenAi | Modelo de lenguaje del agente | cred. «Test MAI OpenAI» |
| Postgres Chat Memory | memoryPostgresChat | Memoria antigua en Supabase (DESACTIVADA, sin conexión) (DESACTIVADO) | cred. «MAI Test Supabase acct» |
| Postgres PGVector Store1 | vectorStorePGVector | Herramienta «base de conocimiento» (búsqueda vectorial en Supabase) | texto «Gallery»; cred. «MAI Test Supabase acct» |
| Embeddings OpenAI1 | embeddingsOpenAi | Embeddings para la búsqueda vectorial | cred. «Test MAI OpenAI» |
| Buffer insert | postgres | Inserta el texto en message_buffer (Supabase) y devuelve su id | cred. «MAI Test Supabase acct» |
| Get latest | postgres | Lee el último id del buffer para ese remitente | cred. «MAI Test Supabase acct» |
| Combine messages | postgres | Concatena el buffer (resultado no lo usa el agente) | cred. «MAI Test Supabase acct» |
| Latest message? | if | Si este mensaje ya no es el último, termina (otra ejecución responderá) | — |
| Filter messages types | filter | Deja pasar solo eventos con messages[0].text.body (texto); todo lo demás termina aquí | — |
| Wait 7s | wait | Espera 7 segundos para agrupar mensajes seguidos | — |
| ① Push message + gate | httpRequest | Registra el mensaje del cliente en el Inbox de MAI y devuelve el modo de la conversación | URL MAI; cred. «MT_AI Handoff» |
| IF gate: ¿modo == bot? | if | Si la conversación no está en modo bot, termina (no responde) | — |
| ② Re-check GET mode | httpRequest | Vuelve a consultar el modo en MAI tras la espera | URL MAI; cred. «MT_AI Handoff» |
| IF re-check: ¿sigue en bot? | if | Si ya no está en bot, borra buffer y termina | — |
| escalar_a_humano | httpRequestTool | Herramienta del agente: escalar_a_humano | URL MAI; cred. «MT_AI Handoff» |
| Delete Buffer 1 | postgres | Borra el buffer (salida temprana) | cred. «MAI Test Supabase acct» |
| Delete Buffer 2 | postgres | Borra el buffer (fin normal) | cred. «MAI Test Supabase acct» |
| No Operation, do nothing | noOp | Fin silencioso: mensaje absorbido por uno posterior | — |
| ③ Push bot reply | httpRequest | Registra la respuesta del bot en el Inbox de MAI con su wamid | URL MAI; cred. «MT_AI Handoff» |
| No Operation, do nothing1 | noOp | Rama de error del envío (no registra nada en MAI) | — |
| Sanitize memory | postgres | Limpieza de la memoria antigua (DESACTIVADA) (DESACTIVADO) | cred. «MAI Test Supabase acct» |
| Visto + escribiendo MAI | httpRequest | Marca leído + indicador «escribiendo» (número demo) | id número demo MAI; cred. «MAI WhatsApp account» |
| buscar_cliente | httpRequestTool | Herramienta del agente: buscar_cliente | URL MAI; cred. «MT_AI Handoff» |
| ver_servicios | httpRequestTool | Herramienta del agente: ver_servicios | site_id Gallery; URL MAI; cred. «MT_AI Handoff» |
| ver_disponibilidad | httpRequestTool | Herramienta del agente: ver_disponibilidad | site_id Gallery; URL MAI; zona horaria Bogotá; cred. «MT_AI Handoff» |
| agendar_cita | httpRequestTool | Herramienta del agente: agendar_cita | site_id Gallery; URL MAI; cred. «MT_AI Handoff» |
| ver_mis_citas | httpRequestTool | Herramienta del agente: ver_mis_citas | URL MAI; cred. «MT_AI Handoff» |
| cancelar_cita | httpRequestTool | Herramienta del agente: cancelar_cita | URL MAI; cred. «MT_AI Handoff» |
| reprogramar_cita | httpRequestTool | Herramienta del agente: reprogramar_cita | URL MAI; cred. «MT_AI Handoff» |
| ver_disponibilidad_barbero | httpRequestTool | Herramienta del agente: ver_disponibilidad_barbero | site_id Gallery; URL MAI; zona horaria Bogotá; cred. «MT_AI Handoff» |
| guardar_datos_cliente | httpRequestTool | Herramienta del agente: guardar_datos_cliente | URL MAI; cred. «MT_AI Handoff» |
| Switch: número entrante | switch | Enruta por phone_number_id: número demo MAI vs números Gallery | id de número Gallery; id número demo MAI |
| Send message GALLERY | httpRequest | Envía la respuesta por Graph API (número Gallery) | cred. «WhatsApp account» |
| 🟦 Origen: MAI | set | Marca origen=MAI (número demo) | — |
| 🟩 Origen: GALLERY | set | Marca origen=GALLERY | — |
| Visto + escribiendo GALLERY | httpRequest | Marca leído + indicador «escribiendo» (número Gallery) | cred. «WhatsApp account» |
| Visto: ¿qué número? | switch | Elige credencial/número para el «visto» | id de número Gallery; id número demo MAI |
| Responder desde: ¿qué número? | switch | Elige número/credencial de envío | id de número Gallery; id número demo MAI |
| ver_estado_artista | httpRequestTool | Herramienta del agente: ver_estado_artista | site_id Gallery; URL MAI; cred. «MT_AI Handoff» |
| CRM - sincronizar perfil WhatsApp (Gallery) | httpRequest | Upsert del contacto en el CRM de MAI (teléfono o BSUID, nombre de perfil) | URL MAI; texto «Gallery»; cred. «MT_AI Handoff» |
| Recuperar contexto Inbox | httpRequest | Lee el historial de la conversación desde MAI (hasta el mensaje actual) | URL MAI; cred. «MT_AI Handoff» |
| Contexto listo para bot? | if | Valida versión, modo, ids y bandera de autorización del contexto | — |
| Revalidar control antes de enviar | httpRequest | Consulta el modo en MAI justo antes de enviar | URL MAI; cred. «MT_AI Handoff» |
| Conserva control bot? | if | Si un humano tomó la conversación durante la generación, descarta la respuesta | — |
| Restaurar respuesta IA | set | Recupera el texto de salida del agente | — |
| ver_barberos | httpRequestTool | Herramienta del agente: ver_barberos | site_id Gallery; URL MAI; texto «Gallery»; cred. «MT_AI Handoff» |
| marcar_calificado | httpRequestTool | Herramienta del agente: marcar_calificado | URL MAI; cred. «MT_AI Handoff» |
| ¿Llegó un mensaje nuevo? | postgres | Mira si llegó otro mensaje al buffer durante la generación | cred. «MAI Test Supabase acct» |
| ¿Sigue siendo la última? | if | Si llegó uno nuevo, descarta esta respuesta | — |
| Descartar: la responde la ejecución nueva | noOp | Fin silencioso: respuesta descartada | — |
| Datos de la sede | httpRequest | Lee horario y cierres de la sede desde MAI para inyectarlos al prompt | URL MAI; cred. «MT_AI Handoff» |

### A.2 «Gallery Handoff - (Exchange 4) Oficial» (`n8aWOcGitH4xWtHy`) — ACTIVO, 8 nodos, actualizado 2026-11-22

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| Webhook (recibe de MT_AI) | webhook | Recibe la respuesta humana firmada desde MAI | — |
| Verificar firma HMAC | code | Verifica X-Handoff-Signature con un secreto escrito en el nodo | SECRETO EN CLARO (no se reproduce) |
| IF firma válida? | if | Firma inválida → 401 | — |
| Map conversation_ref → destinatario | code | Decide to (teléfono) o recipient (BSUID) | — |
| Responder: sent | respondToWebhook | Devuelve status sent + wamid a MAI | — |
| Responder: rejected (CHANNEL_POLICY) | respondToWebhook | Devuelve rejected/CHANNEL_ERROR con diagnóstico Meta | — |
| Responder: 401 | respondToWebhook | Firma inválida | — |
| WhatsApp Send | httpRequest | Envía el texto humano por Graph API desde el número Gallery | id de número Gallery; cred. «WhatsApp account» |

### A.3 «MAI · Recordatorio de cita (Gallery)» (`YDiSB1UqC5h8OSnJ`) — ACTIVO, 14 nodos, actualizado 2026-11-23

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| Webhook | webhook | Recibe el envío firmado de MAI (destino de salida) | — |
| Verify signature | code | Verifica MAI-Signature (t, v1, 300 s) con secreto escrito en el nodo | SECRETO EN CLARO (no se reproduce) |
| ¿Firma válida? | if | Firma inválida → 401 | — |
| Responder 401 | respondToWebhook | Firma inválida | — |
| Dedupe | code | Evita reenvío por delivery_id (memoria estática 72 h) y convierte horas ISO a «3:30 p.m.» | zona horaria Bogotá |
| ¿Enviar? | switch | send / duplicate / invalid | — |
| Responder duplicado | respondToWebhook | 200 duplicate con wamid previo | — |
| Send WhatsApp | httpRequest | Envía la plantilla por Graph API desde el número Gallery | id de número Gallery; cred. «MAI WhatsApp account» |
| Map result | code | Clasifica respuesta Meta: success / transient / permanent | — |
| Resultado | switch | Enruta por resultado | — |
| Registrar envío | code | Guarda delivery_id→wamid en datos estáticos | — |
| Responder 200 | respondToWebhook | Éxito con external_id | — |
| Responder 503 | respondToWebhook | Transitorio (MAI reintenta) | — |
| Responder 422 | respondToWebhook | Permanente (MAI no reintenta) | — |

### A.4 «Update RAG» (`tmx3B6njue71vRSx`) — ACTIVO, 10 nodos, actualizado 2026-11-17

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| Edit Fields | set | Toma el id del archivo | — |
| Delete table or rows | postgres | BORRA la tabla n8n_vectors completa | cred. «MAI Test Supabase acct» |
| Download file | googleDrive | Descarga el Doc como PDF | cred. «JP Google Drive OAuth2 API» |
| Extract from File | extractFromFile | Extrae texto del PDF | — |
| Postgres PGVector Store | vectorStorePGVector | Inserta los fragmentos en n8n_vectors (Supabase) | cred. «MAI Test Supabase acct» |
| Default Data Loader | documentDefaultDataLoader | Carga el texto | — |
| Recursive Character Text Splitter | textSplitterRecursiveCharacterTextSplitter | Fragmentos de 300 caracteres, solape 70 | — |
| Embeddings OpenAI | embeddingsOpenAi | Embeddings (credencial gratuita de n8n) | cred. «n8n free OpenAI API credits» |
| Sticky Note | stickyNote | Nota | — |
| Google Drive Trigger | googleDriveTrigger | Sondea cada minuto un Google Doc («RAG AI agent») | archivo Google Drive; cred. «JP Google Drive OAuth2 API» |

### A.5 «Agendamiento Gsheet» (`KdSOw9ixkOdN7ESP`) — inactivo, 8 nodos, actualizado 2026-11-04

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| AI Agent | agent | Agente LLM — inferido del tipo | prompt de Gallery |
| OpenAI Chat Model | lmChatOpenAi | Modelo OpenAI — inferido del tipo | cred. «Test MAI OpenAI» |
| Postgres Chat Memory | memoryPostgresChat | Memoria Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Postgres PGVector Store1 | vectorStorePGVector | Vector store — inferido del tipo | texto «Gallery»; cred. «MAI Test Supabase acct» |
| Embeddings OpenAI1 | embeddingsOpenAi | Embeddings — inferido del tipo | cred. «n8n free OpenAI API credits» |
| escalar_a_humano | httpRequestTool | Herramienta del agente: escalar_a_humano | URL MAI; cred. «MT_AI Handoff» |
| When chat message received | chatTrigger | Chat de prueba — inferido del tipo | — |
| Chat | chat | chat — inferido del tipo | — |

### A.6 «CRM Sync Lab - 01 - Leer contactoCRM Sync Lab - 01 - Leer contacto» (`iNEGdwjMubcZ4udn`) — inactivo, 2 nodos, actualizado 2026-11-13

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| When clicking ‘Execute workflow’ | manualTrigger | Disparo manual — inferido del tipo | — |
| HTTP Request | httpRequest | Llamada HTTP — inferido del tipo | cred. «Bearer Auth account» |

### A.7 «CRM Sync Lab - 02 - Leer contacto Salesforce» (`exIkSOz7ghAczRoZ`) — inactivo, 2 nodos, actualizado 2026-11-17

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| When clicking ‘Execute workflow’ | manualTrigger | Disparo manual — inferido del tipo | — |
| Get a contact | salesforce | Salesforce — inferido del tipo | cred. «Salesforce account» |

### A.8 «CRM Sync Lab - 03 - Sincronizar contacto» (`G2GK3TP1Hasu2Ub4`) — inactivo, 3 nodos, actualizado 2026-11-23

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| When clicking ‘Execute workflow’ | manualTrigger | Disparo manual — inferido del tipo | — |
| HTTP Request | httpRequest | Llamada HTTP — inferido del tipo | cred. «Bearer Auth account» |
| Create or update a contact | salesforce | Salesforce — inferido del tipo | cred. «Salesforce account» |

### A.9 «CRM Sync Lab - 04 - Sincronizar lote» (`DNGpnPJSZHPewsAc`) — inactivo, 0 nodos, actualizado 2026-11-17

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|

### A.10 «CRM Sync Lab - 04 - Sincronizar lote» (`MODirlCmk6RSv0fT`) — inactivo, 4 nodos, actualizado 2026-11-23

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| When clicking ‘Execute workflow’ | manualTrigger | Disparo manual — inferido del tipo | — |
| HTTP Request | httpRequest | Llamada HTTP — inferido del tipo | cred. «Bearer Auth account» |
| If | if | Condición — inferido del tipo | — |
| HTTP Request1 | httpRequest | Llamada HTTP — inferido del tipo | cred. «Bearer Auth account» |

### A.11 «CRM Sync Lab - 05» (`hIuNxuzMbMMeqwng`) — inactivo, 4 nodos, actualizado 2026-11-23

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| When clicking ‘Execute workflow’ | manualTrigger | Disparo manual — inferido del tipo | — |
| HTTP Request | httpRequest | Llamada HTTP — inferido del tipo | cred. «Bearer Auth account» |
| Perform a query | salesforce | Salesforce — inferido del tipo | cred. «Salesforce account» |
| Update a contact | salesforce | Salesforce — inferido del tipo | cred. «Salesforce account» |

### A.12 «Daily Weather Email Report» (`FwT9G9Lei1ahzcup`) — inactivo, 5 nodos, actualizado 2026-11-17

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| Every Morning at 5 AM | scheduleTrigger | Programado — inferido del tipo | — |
| Get Current Weather | openWeatherMap | Clima — inferido del tipo | cred. «OpenWeatherMap account» |
| Generate Fun Weather Report | agent | Agente LLM — inferido del tipo | — |
| OpenAI GPT-4.1-mini | lmChatOpenAi | Modelo OpenAI — inferido del tipo | cred. «n8n free OpenAI API credits» |
| Send Weather Email | gmail | Gmail — inferido del tipo | cred. «Gmail OAuth2 API» |

### A.13 «Gallery - DEMO new num» (`zaKaJ6oo1XNwqi6u`) — inactivo, 29 nodos, actualizado 2026-07-22

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| WhatsApp Trigger | whatsAppTrigger | Disparador WhatsApp — inferido del tipo | cred. «MAI 1 OAuth account» |
| Send message | whatsApp | Nodo WhatsApp — inferido del tipo | id número demo MAI; cred. «MAI WhatsApp account» |
| AI Agent | agent | Agente LLM — inferido del tipo | prompt de Gallery; zona horaria Bogotá |
| OpenAI Chat Model | lmChatOpenAi | Modelo OpenAI — inferido del tipo | cred. «Test MAI OpenAI» |
| Postgres Chat Memory | memoryPostgresChat | Memoria Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Postgres PGVector Store1 | vectorStorePGVector | Vector store — inferido del tipo | texto «Gallery»; cred. «MAI Test Supabase acct» |
| Embeddings OpenAI1 | embeddingsOpenAi | Embeddings — inferido del tipo | cred. «n8n free OpenAI API credits» |
| Buffer insert | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Get latest | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Combine messages | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Latest message? | if | Condición — inferido del tipo | — |
| Filter messages types | filter | Filtro — inferido del tipo | — |
| Wait 7s | wait | Espera — inferido del tipo | — |
| ① Push message + gate | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| IF gate: ¿modo == bot? | if | Condición — inferido del tipo | — |
| ② Re-check GET mode | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| IF re-check: ¿sigue en bot? | if | Condición — inferido del tipo | — |
| escalar_a_humano | httpRequestTool | Herramienta del agente: escalar_a_humano | URL MAI; cred. «MT_AI Handoff» |
| Delete Buffer 1 | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Delete Buffer 2 | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| No Operation, do nothing | noOp | Sin operación — inferido del tipo | — |
| ③ Push bot reply | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| No Operation, do nothing1 | noOp | Sin operación — inferido del tipo | — |
| consultar_disponibilidad | googleSheetsTool | googleSheetsTool — inferido del tipo | cred. «Google Sheets OAuth2 API» |
| crear_cita | googleSheetsTool | googleSheetsTool — inferido del tipo | cred. «Google Sheets OAuth2 API» |
| buscar_cita | googleSheetsTool | googleSheetsTool — inferido del tipo | cred. «Google Sheets OAuth2 API» |
| cancelar_reprogramar | googleSheetsTool | googleSheetsTool — inferido del tipo | cred. «Google Sheets OAuth2 API» |
| Sanitize memory | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Visto + escribiendo | httpRequest | Llamada HTTP — inferido del tipo | id número demo MAI; cred. «MAI WhatsApp account» |

### A.14 «Gallery Handoff - DEMO new num» (`WTwGhdzdKFJ2rV8M`) — inactivo, 8 nodos, actualizado 2026-07-22

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| Webhook (recibe de MT_AI) | webhook | Webhook de entrada — inferido del tipo | — |
| Verificar firma HMAC | code | Código JS — inferido del tipo | SECRETO EN CLARO (no se reproduce) |
| IF firma válida? | if | Condición — inferido del tipo | — |
| Map conversation_ref → wa_id | code | Código JS — inferido del tipo | — |
| WhatsApp Send | whatsApp | Nodo WhatsApp — inferido del tipo | id número demo MAI; cred. «MAI WhatsApp account» |
| Responder: sent | respondToWebhook | Responder al webhook — inferido del tipo | — |
| Responder: rejected (CHANNEL_POLICY) | respondToWebhook | Responder al webhook — inferido del tipo | — |
| Responder: 401 | respondToWebhook | Responder al webhook — inferido del tipo | — |

### A.15 «Gallery Handoff - copy» (`czVkl1SSccpCyyh5`) — inactivo, 8 nodos, actualizado 2026-07-21

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| Webhook (recibe de MT_AI) | webhook | Webhook de entrada — inferido del tipo | — |
| Verificar firma HMAC | code | Código JS — inferido del tipo | SECRETO EN CLARO (no se reproduce) |
| IF firma válida? | if | Condición — inferido del tipo | — |
| Map conversation_ref → wa_id | code | Código JS — inferido del tipo | — |
| WhatsApp Send | whatsApp | Nodo WhatsApp — inferido del tipo | id número demo MAI; cred. «MAI WhatsApp account» |
| Responder: sent | respondToWebhook | Responder al webhook — inferido del tipo | — |
| Responder: rejected (CHANNEL_POLICY) | respondToWebhook | Responder al webhook — inferido del tipo | — |
| Responder: 401 | respondToWebhook | Responder al webhook — inferido del tipo | — |

### A.16 «MAI · 01 Motor común · DEMO» (`QWm6BIrFCQ8IFK1h`) — inactivo, 13 nodos, actualizado 2026-11-23

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| Probar DEMO | manualTrigger | Disparo manual — inferido del tipo | — |
| 8 casos ficticios | code | Código JS — inferido del tipo | — |
| Cargar configuración · DEMO | code | Código JS — inferido del tipo | — |
| ¿Puede atender el bot? | if | Condición — inferido del tipo | — |
| Planificador · NO IA | code | Código JS — inferido del tipo | — |
| Llamar herramientas DEMO | executeWorkflow | Llama subworkflow — inferido del tipo | — |
| Preparar borrador · SIN ENVÍO | code | Código JS — inferido del tipo | — |
| Humano o contexto rechazado | code | Código JS — inferido del tipo | — |
| Unir resultados | merge | Unir — inferido del tipo | — |
| Resumen de la prueba | code | Código JS — inferido del tipo | — |
| Motor reutilizable DEMO | stickyNote | Nota — inferido del tipo | — |
| Qué se reutiliza | stickyNote | Nota — inferido del tipo | — |
| Pendiente para producción | stickyNote | Nota — inferido del tipo | — |

### A.17 «MAI · 02 Herramientas reutilizables · DEMO» (`TKdjI0matQyCYZ7G`) — inactivo, 4 nodos, actualizado 2026-11-23

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| Entrada del motor | executeWorkflowTrigger | Entrada de subworkflow — inferido del tipo | — |
| Herramienta MAI · SIMULADA | code | Código JS — inferido del tipo | zona horaria Bogotá |
| DEMO y límites | stickyNote | Nota — inferido del tipo | — |
| Contrato propuesto | stickyNote | Nota — inferido del tipo | — |

### A.18 «MAI · GPT-Live · Demo de citas» (`bfZHg0fHIXtH74ie`) — ACTIVO, 6 nodos, actualizado 2026-11-17

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| Antes de probar | stickyNote | Nota — inferido del tipo | — |
| Iniciar prueba (manual) | manualTrigger | Disparo manual — inferido del tipo | — |
| Llamar a mi teléfono de prueba | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MAI GPT-Live · Llamadas» |
| Herramienta de citas | webhook | Webhook de entrada — inferido del tipo | cred. «MAI GPT-Live · Agenda» |
| Agenda ficticia (sin datos reales) | code | Código JS — inferido del tipo | zona horaria Bogotá |
| Responder al agente | respondToWebhook | Responder al webhook — inferido del tipo | — |

### A.19 «My workflow» (`D1bs4QakD43P5nad`) — inactivo, 8 nodos, actualizado 2026-11-23

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| When clicking ‘Execute workflow’ | manualTrigger | Disparo manual — inferido del tipo | — |
| Split Out | splitOut | Separar — inferido del tipo | — |
| Filter | filter | Filtro — inferido del tipo | — |
| Code in JavaScript | code | Código JS — inferido del tipo | — |
| HTTP Request1 | httpRequest | Llamada HTTP — inferido del tipo | cred. «Salesforce account» |
| HTTP Request2 | httpRequest | Llamada HTTP — inferido del tipo | cred. «Bearer Auth account» |
| Switch | switch | Enrutador — inferido del tipo | — |
| Update a contact | salesforce | Salesforce — inferido del tipo | cred. «Salesforce account» |

### A.20 «Test Templates» (`fDd9WDjs0cICOvAc`) — inactivo, 2 nodos, actualizado 2026-11-19

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| When clicking ‘Execute workflow’ | manualTrigger | Disparo manual — inferido del tipo | — |
| Send WhatsApp | httpRequest | Llamada HTTP — inferido del tipo | cred. «MAI WhatsApp account» |

### A.21 «Test Vanegas» (`OrmKHLNKCXmiFyMx`) — inactivo, 1 nodos, actualizado 2026-11-17

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| Webhook | webhook | Webhook de entrada — inferido del tipo | — |

### A.22 «V2 Gallery - Visto y escribiendo» (`XQvk67Aj2j96PK8s`) — inactivo, 34 nodos, actualizado 2026-08-18

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| WhatsApp Trigger | whatsAppTrigger | Disparador WhatsApp — inferido del tipo | cred. «MAI 1 OAuth account» |
| Send message | whatsApp | Nodo WhatsApp — inferido del tipo | id número demo MAI; cred. «MAI WhatsApp account» |
| AI Agent | agent | Agente LLM — inferido del tipo | prompt de Gallery; zona horaria Bogotá |
| OpenAI Chat Model | lmChatOpenAi | Modelo OpenAI — inferido del tipo | cred. «Test MAI OpenAI» |
| Postgres Chat Memory | memoryPostgresChat | Memoria Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Postgres PGVector Store1 | vectorStorePGVector | Vector store — inferido del tipo | texto «Gallery»; cred. «MAI Test Supabase acct» |
| Embeddings OpenAI1 | embeddingsOpenAi | Embeddings — inferido del tipo | cred. «n8n free OpenAI API credits» |
| Buffer insert | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Get latest | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Combine messages | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Latest message? | if | Condición — inferido del tipo | — |
| Filter messages types | filter | Filtro — inferido del tipo | — |
| Wait 7s | wait | Espera — inferido del tipo | — |
| ① Push message + gate | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| IF gate: ¿modo == bot? | if | Condición — inferido del tipo | — |
| ② Re-check GET mode | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| IF re-check: ¿sigue en bot? | if | Condición — inferido del tipo | — |
| escalar_a_humano | httpRequestTool | Herramienta del agente: escalar_a_humano | URL MAI; cred. «MT_AI Handoff» |
| Delete Buffer 1 | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Delete Buffer 2 | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| No Operation, do nothing | noOp | Sin operación — inferido del tipo | — |
| ③ Push bot reply | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| No Operation, do nothing1 | noOp | Sin operación — inferido del tipo | — |
| Sanitize memory | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Visto + escribiendo | httpRequest | Llamada HTTP — inferido del tipo | id número demo MAI; cred. «MAI WhatsApp account» |
| buscar_cliente | httpRequestTool | Herramienta del agente: buscar_cliente | URL MAI; cred. «MT_AI Handoff» |
| registrar_cliente | httpRequestTool | Herramienta del agente: registrar_cliente | URL MAI; cred. «MT_AI Handoff» |
| ver_servicios | httpRequestTool | Herramienta del agente: ver_servicios | site_id Gallery; URL MAI; cred. «MT_AI Handoff» |
| ver_barberos | httpRequestTool | Herramienta del agente: ver_barberos | site_id Gallery; URL MAI; cred. «MT_AI Handoff» |
| ver_disponibilidad | httpRequestTool | Herramienta del agente: ver_disponibilidad | site_id Gallery; URL MAI; zona horaria Bogotá; cred. «MT_AI Handoff» |
| agendar_cita | httpRequestTool | Herramienta del agente: agendar_cita | site_id Gallery; URL MAI; cred. «MT_AI Handoff» |
| ver_mis_citas | httpRequestTool | Herramienta del agente: ver_mis_citas | URL MAI; cred. «MT_AI Handoff» |
| cancelar_cita | httpRequestTool | Herramienta del agente: cancelar_cita | URL MAI; cred. «MT_AI Handoff» |
| reprogramar_cita | httpRequestTool | Herramienta del agente: reprogramar_cita | URL MAI; cred. «MT_AI Handoff» |

### A.23 «[QA AISLADO] Gallery - motivos publicos - SIN WhatsApp» (`jFbV0zHkSxaNjtHr`) — inactivo, 25 nodos, actualizado 2026-11-17

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| Manual QA | manualTrigger | Disparo manual — inferido del tipo | — |
| Caso QA | set | Asignar campos — inferido del tipo | — |
| WhatsApp Trigger | code | Código JS — inferido del tipo | zona horaria Bogotá |
| ① Push message + gate | code | Código JS — inferido del tipo | — |
| Recuperar contexto Inbox | code | Código JS — inferido del tipo | — |
| Contexto listo para bot? | if | Condición — inferido del tipo | — |
| AI Agent | agent | Agente LLM — inferido del tipo | prompt de Gallery; zona horaria Bogotá |
| OpenAI Chat Model | lmChatOpenAi | Modelo OpenAI — inferido del tipo | cred. «Test MAI OpenAI» |
| Revalidar control antes de enviar | code | Código JS — inferido del tipo | — |
| Conserva control bot? | if | Condición — inferido del tipo | — |
| Restaurar respuesta IA | set | Asignar campos — inferido del tipo | — |
| Resultado QA | code | Código JS — inferido del tipo | — |
| Bloqueado antes de IA | code | Código JS — inferido del tipo | — |
| Bloqueado antes de salida | code | Código JS — inferido del tipo | — |
| escalar_a_humano | toolCode | Herramienta código — inferido del tipo | zona horaria Bogotá |
| buscar_cliente | toolCode | Herramienta código — inferido del tipo | zona horaria Bogotá |
| ver_servicios | toolCode | Herramienta código — inferido del tipo | zona horaria Bogotá |
| ver_disponibilidad | toolCode | Herramienta código — inferido del tipo | zona horaria Bogotá |
| agendar_cita | toolCode | Herramienta código — inferido del tipo | zona horaria Bogotá |
| ver_mis_citas | toolCode | Herramienta código — inferido del tipo | zona horaria Bogotá |
| cancelar_cita | toolCode | Herramienta código — inferido del tipo | zona horaria Bogotá |
| reprogramar_cita | toolCode | Herramienta código — inferido del tipo | zona horaria Bogotá |
| ver_disponibilidad_barbero | toolCode | Herramienta código — inferido del tipo | zona horaria Bogotá |
| guardar_datos_cliente | toolCode | Herramienta código — inferido del tipo | zona horaria Bogotá |
| ver_estado_artista | toolCode | Herramienta código — inferido del tipo | zona horaria Bogotá |

### A.24 «[QA] Gallery - Visto y escribiendo» (`OQH2wDN8QNyM8OKQ`) — inactivo, 51 nodos, actualizado 2026-11-19

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| Send message MAI | httpRequest | Llamada HTTP — inferido del tipo | id número demo MAI; cred. «MAI WhatsApp account» |
| AI Agent | agent | Agente LLM — inferido del tipo | prompt de Gallery; zona horaria Bogotá |
| OpenAI Chat Model | lmChatOpenAi | Modelo OpenAI — inferido del tipo | cred. «Test MAI OpenAI» |
| Postgres Chat Memory | memoryPostgresChat | Memoria Postgres — inferido del tipo (DESACTIVADO) | cred. «MAI Test Supabase acct» |
| Postgres PGVector Store1 | vectorStorePGVector | Vector store — inferido del tipo | texto «Gallery»; cred. «MAI Test Supabase acct» |
| Embeddings OpenAI1 | embeddingsOpenAi | Embeddings — inferido del tipo | cred. «n8n free OpenAI API credits» |
| Buffer insert | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Get latest | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Combine messages | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Latest message? | if | Condición — inferido del tipo | — |
| Filter messages types | filter | Filtro — inferido del tipo | — |
| Wait 7s | wait | Espera — inferido del tipo | — |
| ① Push message + gate | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| IF gate: ¿modo == bot? | if | Condición — inferido del tipo | — |
| ② Re-check GET mode | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| IF re-check: ¿sigue en bot? | if | Condición — inferido del tipo | — |
| escalar_a_humano | httpRequestTool | Herramienta del agente: escalar_a_humano | URL MAI; cred. «MT_AI Handoff» |
| Delete Buffer 1 | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Delete Buffer 2 | postgres | Consulta Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| No Operation, do nothing | noOp | Sin operación — inferido del tipo | — |
| ③ Push bot reply | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| No Operation, do nothing1 | noOp | Sin operación — inferido del tipo | — |
| Sanitize memory | postgres | Consulta Postgres — inferido del tipo (DESACTIVADO) | cred. «MAI Test Supabase acct» |
| Visto + escribiendo MAI | httpRequest | Llamada HTTP — inferido del tipo | id número demo MAI; cred. «MAI WhatsApp account» |
| buscar_cliente | httpRequestTool | Herramienta del agente: buscar_cliente | URL MAI; cred. «MT_AI Handoff» |
| ver_servicios | httpRequestTool | Herramienta del agente: ver_servicios | site_id Gallery; URL MAI; cred. «MT_AI Handoff» |
| ver_disponibilidad | httpRequestTool | Herramienta del agente: ver_disponibilidad | site_id Gallery; URL MAI; zona horaria Bogotá; cred. «MT_AI Handoff» |
| agendar_cita | httpRequestTool | Herramienta del agente: agendar_cita | site_id Gallery; URL MAI; cred. «MT_AI Handoff» |
| ver_mis_citas | httpRequestTool | Herramienta del agente: ver_mis_citas | URL MAI; cred. «MT_AI Handoff» |
| cancelar_cita | httpRequestTool | Herramienta del agente: cancelar_cita | URL MAI; cred. «MT_AI Handoff» |
| reprogramar_cita | httpRequestTool | Herramienta del agente: reprogramar_cita | URL MAI; cred. «MT_AI Handoff» |
| ver_disponibilidad_barbero | httpRequestTool | Herramienta del agente: ver_disponibilidad_barbero | site_id Gallery; URL MAI; zona horaria Bogotá; cred. «MT_AI Handoff» |
| guardar_datos_cliente | httpRequestTool | Herramienta del agente: guardar_datos_cliente | URL MAI; cred. «MT_AI Handoff» |
| Switch: número entrante | switch | Enrutador — inferido del tipo | id de número Gallery; id número demo MAI |
| Send message GALLERY | httpRequest | Llamada HTTP — inferido del tipo | cred. «WhatsApp account» |
| 🟦 Origen: MAI | set | Asignar campos — inferido del tipo | — |
| 🟩 Origen: GALLERY | set | Asignar campos — inferido del tipo | — |
| Visto + escribiendo GALLERY | httpRequest | Llamada HTTP — inferido del tipo | cred. «WhatsApp account» |
| Visto: ¿qué número? | switch | Enrutador — inferido del tipo | id de número Gallery; id número demo MAI |
| Responder desde: ¿qué número? | switch | Enrutador — inferido del tipo | id de número Gallery; id número demo MAI |
| ver_estado_artista | httpRequestTool | Herramienta del agente: ver_estado_artista | site_id Gallery; URL MAI; cred. «MT_AI Handoff» |
| CRM - sincronizar perfil WhatsApp (Gallery) | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; texto «Gallery»; cred. «MT_AI Handoff» |
| Recuperar contexto Inbox | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| Contexto listo para bot? | if | Condición — inferido del tipo | — |
| Revalidar control antes de enviar | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| Conserva control bot? | if | Condición — inferido del tipo | — |
| Restaurar respuesta IA | set | Asignar campos — inferido del tipo | — |
| [QA] GET estado - solo lectura | httpRequest | Llamada HTTP — inferido del tipo | site_id Gallery; URL MAI; cred. «MT_AI Handoff» |
| [QA] GET contexto - solo lectura | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| [QA] GET contexto - ancla inexistente | httpRequest | Llamada HTTP — inferido del tipo | URL MAI; cred. «MT_AI Handoff» |
| [QA] Contexto sintetico - expresion | set | Asignar campos — inferido del tipo | — |

### A.25 «partial test observability flow» (`Sa5OKxSlkdvOrPtE`) — inactivo, 9 nodos, actualizado 2026-11-04

| Nodo | Tipo | Propósito | Específico de Gallery / credenciales |
|---|---|---|---|
| WhatsApp Trigger | whatsAppTrigger | Disparador WhatsApp — inferido del tipo | cred. «MAI 1 OAuth account» |
| Send message | whatsApp | Nodo WhatsApp — inferido del tipo | id número demo MAI; cred. «MAI WhatsApp account» |
| AI Agent | agent | Agente LLM — inferido del tipo | — |
| OpenAI Chat Model | lmChatOpenAi | Modelo OpenAI — inferido del tipo | cred. «Test MAI OpenAI» |
| Postgres Chat Memory | memoryPostgresChat | Memoria Postgres — inferido del tipo | cred. «MAI Test Supabase acct» |
| Postgres PGVector Store1 | vectorStorePGVector | Vector store — inferido del tipo | cred. «MAI Test Supabase acct» |
| Embeddings OpenAI1 | embeddingsOpenAi | Embeddings — inferido del tipo | cred. «n8n free OpenAI API credits» |
| Filter | filter | Filtro — inferido del tipo | — |
| Create a row | supabase | supabase — inferido del tipo | — |


## Apéndice B. Valores de Gallery escritos a mano en los workflows

Solo workflows activos. Los secretos se señalan, pero **su valor no se reproduce**.

| Valor | Dónde aparece | Qué es |
|---|---|---|
| `1329841990217604` | Bot: «Switch: número entrante», «Visto: ¿qué número?» y «Responder desde: ¿qué número?». Handoff: «WhatsApp Send» (en la URL). Recordatorio: «Send WhatsApp» (en la URL). | `phone_number_id` del número vivo de Gallery |
| `1307564932444168` | Bot: los mismos 3 enrutadores | Segundo `phone_number_id` listado como de Gallery (sin tráfico) |
| `1079483095237963` | Bot: 3 enrutadores, «Visto + escribiendo MAI» y «Send message MAI» (en la URL) | Número demo de MAI |
| `a3e789fa-b1ad-4905-a051-43753e27d3ed` | Bot: `ver_servicios`, `ver_disponibilidad`, `ver_disponibilidad_barbero`, `agendar_cita`, `ver_estado_artista`, `ver_barberos` y el bloque «Horario y cierres» del prompt | `site_id` de la sede de Gallery en MAI |
| `https://app.montserratai.com.co/api/...` | Bot: 13 nodos HTTP y herramientas | Host de MAI (el nuevo; los workflows inactivos usan el antiguo `web-service-production-6e19.up.railway.app`) |
| `https://graph.facebook.com/v25.0/...` | Bot (4 nodos), handoff, recordatorio | Versión de Graph API |
| `T00:00:00-05:00` / `T23:59:59-05:00` | Bot: `ver_disponibilidad` y `ver_disponibilidad_barbero` | Desfase horario de Bogotá, pegado a las fechas |
| `America/Bogota` | Bot: prompt («Calendario») | Zona horaria del calendario |
| UTC−5 fijo (`h - 5`) | Recordatorio: «Dedupe» | Conversión de horas a «3:30 p.m.» |
| `Wait 7s` (`amount: 7`) | Bot | Ventana de agrupado |
| Prompt completo (dirección, «Nick», eslogan, saludo, ejemplos «Falla» y «Fede») | Bot: «AI Agent» | Sección 5 |
| «Padre G» como ejemplo | Bot: descripción de `ver_disponibilidad_barbero` | Nombre de artista usado como ejemplo |
| «Knowledge base of Gallery, a barger art gallery in Bogota» | Bot: «Postgres PGVector Store1» | Descripción de la herramienta (con errata) |
| Texto de respaldo «Perdón, se me cruzaron los cables un segundo 🙈 ¿Me repites lo último?» | Bot: «Send message MAI» y «Send message GALLERY» | Se envía si la salida del modelo está vacía; no se registra en el Inbox |
| `gpt-5.6-luna`, `reasoningEffort: medium` | Bot: «OpenAI Chat Model» | Modelo |
| `Idempotency-Key` = wamid del mensaje entrante | Bot: `agendar_cita` | Idempotencia de la reserva |
| Tablas `message_buffer`, `n8n_vectors`, `n8n_chat_histories` | Bot, Update RAG | Tablas en Supabase |
| **Secreto de firma del handoff (prefijo `whs_`)** | Handoff: «Verificar firma HMAC» | **SECRETO EN CLARO dentro del nodo**. Debe coincidir con el que MAI guarda cifrado en `handoff_webhooks.secret_encrypted` (las firmas validan; no comparé los valores). |
| **Secreto de firma del recordatorio (prefijo `whsec_`)** | Recordatorio: «Verify signature» | **SECRETO EN CLARO dentro del nodo**. Debe coincidir con el secreto del destino de salida en MAI (las entregas validan; no comparé los valores). |
| Ruta `gallery-handoff-send` | Handoff: webhook | La registra MAI en `handoff_webhooks.url` |
| Ruta `mai-reminder` (id de webhook `e5857e1f-…`) | Recordatorio: webhook | La registra MAI en `outbound_destinations.url` (2 de producción, 2 de prueba) |
| Id de webhook `1c58195f-6038-4cca-9f1b-d48f7e1c9001` | Bot: «WhatsApp Trigger» | Forma la URL a la que Meta entrega |
| Códigos transitorios de Meta `130429, 131000, 131016, 131048` | Recordatorio: «Map result» | Clasificación de reintento |
| Memoria estática `maiSent`, 72 h | Recordatorio: «Dedupe» y «Registrar envío» | Estado de deduplicación que vive en n8n |
| Google Doc «RAG AI agent» (id en el nodo) | Update RAG: «Google Drive Trigger» | Fuente de la base de conocimiento |
| Fragmentos de 300 caracteres, solape 70 | Update RAG | Fragmentado del contenido |

**Credenciales por nombre** (los valores están en el almacén de n8n):

| Credencial | Tipo | La usan |
|---|---|---|
| «MAI 1 OAuth account» | App de Meta / trigger | Bot (entrada) |
| «WhatsApp account» | Token de envío | Bot (número Gallery), handoff |
| «MAI WhatsApp account» | Token de envío | Bot (número demo), recordatorio (desde el número Gallery) |
| «MT_AI Handoff» | Cabecera con el token de máquina de MAI | 13 nodos del bot |
| «Test MAI OpenAI» | OpenAI | Modelo y embeddings del bot |
| «n8n free OpenAI API credits» | OpenAI | Embeddings de Update RAG |
| «MAI Test Supabase acct» | Postgres | Buffer, memoria desactivada y vectores |
| «JP Google Drive OAuth2 API» | Google Drive | Update RAG (rechazada: «Forbidden») |

## Apéndice C. Evidencia de las secciones 7 y 8

Las rutas son relativas a la raíz del repositorio en `origin/main` (`a5524db`).

- **C-1 Sincronización de workflows.** `src/ingestion/syncWorkflows.ts` y `src/db/repositories/workflows.ts` (`upsertWorkflows`): solo guardan `n8n_workflow_id`, `name`, `active` y `client_id`, más `last_synced_at`. Las definiciones no se guardan.
- **C-2 Ingesta.** `src/ingestion/ingestExecutions.ts:36-44,95-98` omite las ejecuciones sin `startedAt`. `src/n8n/client.ts:160` llama a `getExecution` con `includeData=true`. El `raw_data` se guarda tal cual, en `executions.raw_data`.
- **C-3 Handoff.**
  - `/messages`: `web/app/api/handoff/v1/messages/route.ts:63-187` y `src/db/repositories/handoff.ts:218-288`. Deduplica con `ON CONFLICT (conversation_id, external_message_id) WHERE external_message_id IS NOT NULL DO NOTHING`. Un duplicado devuelve **200 con el mismo `message_id`**; uno nuevo, 201. El cuerpo es `{message_id, conversation:{id, mode, assigned_agent}}`. El remitente solo puede ser `user` o `bot`; el texto, hasta 64 KiB.
  - `/context`: `src/handoff/context.ts:3-5,41-74` y `src/db/repositories/handoffContext.ts:25-90`. Exige exactamente `workflow_ref`, `conversation_ref` y `through_message_id`; la capacidad `handoff.context.read`; un cliente que no sea el por defecto; y el módulo inbox encendido. El ancla debe ser un mensaje de texto recibido del cliente.
    - Respuesta: `{version:1, conversation_id, mode, through_message_id, latest_transition, auto_returned_at, messages[{id,sender,text,occurred_at,recorded_at,text_truncated}], truncated, history_is_authorization:false, origin?}`.
    - **Devuelve mensajes solo si el modo es `bot`.** Los devuelve en orden cronológico y sin el ancla, con hasta 50 mensajes, 2.000 caracteres cada uno y 24.000 en total.
    - Incluye solo texto, de cliente y bot (recibidos o enviados) y de humano (enviados). No encontré corte por antigüedad.
- **C-4 Escalamientos y modo.** `web/app/api/handoff/v1/escalations/route.ts`; `src/db/repositories/handoff.ts` (`transitionMode`, bloqueo de fila en la línea 489); `src/outbound/emit.ts:115`; `src/handoff/autoReturn.ts:40-72` (el cliente se resuelve con `DISTINCT ON … last_synced_at DESC` sobre `workflows`).
- **C-5 Respuesta humana.** `web/lib/sendActions.ts:72-100,174-191` y `web/lib/sendToWebhook.ts` (`X-Handoff-Signature: sha256=…`, 10 s, sin redirecciones y sin reintento). Cuerpo: `{type:'handoff.send_message', idempotency_key, workflow_ref, conversation_ref, text, agent}`. Tabla `handoff_webhooks` (`migrations/1781800000000_handoff-webhooks.ts`), única por (tenant, workflow).
- **C-7 Por número de fila de la sección 7:**
  1. `migrations/1780900000000_tenant-aware-remodel.ts:73,96,111,140` (cascadas); `migrations/1781700000000_handoff.ts:79` (`handoff_tokens` → conexión, en cascada); `src/connections/createConnection.ts`; `web/lib/connectionActions.ts`.
  2. C-1.
  3. `web/lib/clientActions.ts:91` (`assignWorkflowAction`); `web/lib/agencyHome.ts`.
  4. C-2; `src/ingestion/worker.ts`.
  5. `web/app/executions/[id]`; `web/lib/executionDetail.ts`; `src/n8n/executionData.ts`.
  6. `web/lib/columnActions.ts`, `web/lib/fieldCatalog.ts`, `src/db/customFieldSql.ts`.
  7. `web/lib/conversationActions.ts`.
  8. `src/conversations/deriveTurns.ts`; `migrations/1781100000000`.
  9. `web/lib/inboxData.ts:321-333`; `src/db/repositories/conversationTurns.ts:161`.
  10. `src/db/repositories/valueDashboardSql.ts:51,280-554`; `src/analytics/valueDashboardModel.ts:174-185,450-457`.
  11. `src/analytics/llmUsage.ts`, `src/analytics/deriveLlmUsage.ts`; `migrations/1827000000000`. Lee `tokenUsage` y `tokenUsageEstimate` de `ai_languageModel`, y el modelo de `inputOverride…options.model`.
  12. `src/analytics/aiCostModel.ts`, `aiCostReport.ts`; `src/db/repositories/llmUsage.ts:126,189-210`; `src/analytics/llmPricing.ts` (3 modelos).
  13. `src/db/repositories/n8nExecutionsUsage.ts`; `migrations/1831000000000`; `web/lib/n8nPlanActions.ts`.
  14. `src/ingestion/worker.ts` (al final de `runCycle`); `src/analytics/billingSplit.ts`, `syncOpenAi.ts`.
  15. `web/app/page.tsx:19-38`; `src/db/repositories/stats.ts:20`.
  16. `migrations/1781700000000_handoff.ts:38,45`; `src/db/repositories/handoff.ts:153-180`.
  17. `handoff.ts:601-604,728-743`; `contacts.ts:635,775-787`; `contactIdentities.ts:294,383`; `clientModules.ts:162`; `maiTasks.ts:36`; `outbound/snapshot.ts:224`.
  18. C-3.
  19. `web/app/api/handoff/v1/mode/route.ts`.
  20. C-3.
  21. C-4.
  22. C-4.
  23. C-4.
  24. C-5.
  25. `web/lib/sendActions.ts:72-76`; `src/inboxChannels/sendText.ts:52`.
  26. `web/lib/handoffDiagnostics.ts`; `tools/n8n/handoffSendErrorMapping.mjs`.
  27. `web/app/api/inbox-channels/meta/route.ts`; `src/inboxChannels/ingress.ts` (en las líneas 30-33, el espacio `inbox-channel:<cuenta>`), `webhook.ts`, `README.md`.
  28. `src/inboxChannels/coexistence*.ts`; `docs/ops/meta-native-onboarding.md`.
  29. `web/app/clients/[clientId]/inbox/canales`; `src/inboxChannels/signup.ts`, `meta.ts`.
  30. `src/inboxTemplates/meta.ts`; `web/lib/templateActions.ts:65`.
  31. `src/nativeAssistant/*`; `web/app/api/native-assistant/v1/jobs/[jobId]/*`; `n8n/native-assistant.*`; `docs/ops/native-assistant-pilot.md`; `migrations/1850400000000`, `1850600000000`.
  32. `src/analytics/nativeAssistantCosts.ts`; `src/db/repositories/nativeAssistantUsage.ts:185`.
  33. `src/capabilities.ts`; `src/db/repositories/handoffTokens.ts:69-70,107`; `web/lib/handoffApi.ts:54-71`.
  34. `src/db/repositories/workflows.ts:116-131`; `src/scheduling/machineScope.ts`, `workflowRef.ts`; `web/lib/schedulingApi.ts:64`, `crmApi.ts:59`, `catalogApi.ts:49`.
  35. `web/app/api/crm/v1/*`; `web/lib/crmApi.ts`.
  36. `web/app/api/crm/v1/opportunities/qualify/route.ts:45,71`.
  37. `web/app/api/scheduling/v1/appointments/route.ts:297-308`; `src/scheduling/booking.ts:536`. Lectores del valor `'n8n'`: `contacts.ts:97`, `outbound/emit.ts:47-64`, `pipeline/engine.ts:35` y el tablero de valor.
  38. `web/lib/catalogApi.ts`.
  39. `src/attribution/ingest.ts:67-92`, `reconcile.ts`; `web/app/api/attribution/v1/health`.
  40. `src/pipeline/hooks.ts:14`; `src/pipeline/autoLost.ts:38-53`; `migrations/1815000000000:37`.
  41. `src/identity/sentinel.ts:39-48`.
  42. `src/outbound/*`; `docs/outbound-webhooks-v1.md`.
  43. `src/outbound/whatsapp.ts:1-30`; `src/whatsappMeta/*`.
  44. `src/outbound/conversationRecord.ts:131-177`.
  45. `src/outbound/buttonActions.ts`; `n8n/build-bot-buttons.mjs`; `n8n/bot-reminder-buttons.md`.
  46. `src/egress.ts`; `src/staging/sanitize.ts:136,227-229`.
  47. `web/lib/permissions/catalog.ts:124,135,138`.
  48. `docs/overview.md:146-176`.
  49. `package.json` (`n8n:build`); `n8n/`; `tools/n8n/`.
  50. `migrations/1783700000000:10-12`.
  51. Pruebas que codifican el contrato con n8n:
      - unidad: `n8nBotButtons`, `n8nReminderWorkflow`, `n8nSendErrorMapping`, `handoffContextWorkflow`, `llmUsage`, `executionsModel`, `workflowRef`, `nativeAssistantEngine`;
      - integración: `ingestionResilience`, `clientWorkflows`, `machineScope`, `n8nExecutionsUsage`, `aiCosts`, `valueDashboard`, `handoffContext*`, `handoffAutoReturn`, `nativeAssistant*`, `outbound*`, `inboxNativeSend`, `metaCoexistence`.
  52. Documentación: `docs/handoff-contract-v1.md`, `machine-api-v1.md`, `scheduling-n8n-contract.md`, `n8n-qa-availability-explain.md`, `outbound-webhooks-v1.md`, `overview.md`, `schema.md`, `docs/ops/custom-domain.md`, `docs/ops/handoff-context-recovery.txt`, `README.md`, `DEPLOY.md`.
- **C-8 Sección 8:**
  - Bucles: `src/index.ts`, `src/maintenanceMain.ts`.
  - Reintentos: `src/outbound/retry.ts`.
  - Candados: `src/db/repositories/scheduling/appointments.ts`, `src/scheduling/booking.ts:350`, `src/db/repositories/nativeAssistant.ts:125,181`.
  - Cifrado: `src/crypto.ts`.
  - Acceso: `web/lib/access.ts`, `web/lib/permissions/catalog.ts`.
  - Módulos: `src/modules/registry.ts`.
  - Firmas: `src/inboxChannels/webhook.ts`, `src/outbound/signing.ts`, `web/lib/sendToWebhook.ts`, `src/nativeAssistant/security.ts`.
  - Meta: `src/inboxChannels/{sendText,meta,signup}.ts`, `src/inboxTemplates/meta.ts`, `src/whatsappMeta/client.ts`.
  - OpenAI: `src/meetings/analysis/openai.ts`, `src/openai/adminClient.ts`.
  - Logger: `src/logger.ts`.
  - CI: `.github/workflows/unit-tests.yml`.
  - Publicación: `RELEASE.md`; `src/staging/sanitize.ts`.
  - Límites de tasa: `web/lib/publicBookingPolicy.ts`, `src/meetings/rateLimit.ts`.
  - Zona horaria: `migrations/1782000000001` (`sites.timezone`).
  - Pool de base de datos: `src/db/client.ts`.
  - Migración más reciente: `migrations/1850900000000_site-slug-history.ts`.
- **C-9 Estado de producción** (consultas de solo lectura del 2026-11-28; apéndice D):
  - `n8n_connections`: 1 conexión, «MontserratAI».
  - `workflows`: 25 filas.
  - `handoff_tokens`: 2 activos, con capacidades `handoff, scheduling.read/write, crm.read/write, pipeline.write`, y uno además con `handoff.context.read`.
  - `handoff_webhooks`: 1, al n8n.
  - `whatsapp_meta_connections`: 1 (Gallery, ok, v25.0).
  - `inbox_channel_accounts`: 2 en «configuring», sin token.
  - `native_assistant_accounts`: 0.
  - `client_modules` de Gallery: crm, scheduling, inbox, catalog y campaigns encendidos.
  - Variables `META_*`, `NATIVE_ASSISTANT_*` y `OPENAI_API_KEY`: no definidas en «Web service» ni en «Worker»; se comprobó solo su presencia.

## Apéndice D. Consultas de solo lectura de la sección 10

Todas se corrieron con `railway run -s Postgres -- sh -c 'psql "$DATABASE_PUBLIC_URL" -X -f <archivo>'`, cada una dentro de `BEGIN READ ONLY; … ROLLBACK;`. `af134ce1-…` es el tenant de Gallery y `QgFYQ30VWaup56zH` el workflow del bot. Ninguna devuelve texto de mensajes ni identidades de clientes. Las de los conteos de n8n (sección 2 y retención) usan la API de n8n en solo lectura: `GET /api/v1/workflows` y `GET /api/v1/executions`.


### D.1 Tenants, conexión y workflows (`q0.sql`)

```sql
BEGIN READ ONLY;
SELECT t.id, t.name, (SELECT count(*) FROM n8n_connections c WHERE c.tenant_id=t.id) conns, (SELECT count(*) FROM clients cl WHERE cl.tenant_id=t.id) clients FROM tenants t ORDER BY 1;
SELECT c.id, c.tenant_id, c.name, c.n8n_base_url, c.is_active, c.created_at, length(c.n8n_api_key_encrypted) klen FROM n8n_connections c;
SELECT w.n8n_workflow_id, w.name, w.active, w.tenant_id, cl.name client, w.last_synced_at FROM workflows w JOIN clients cl ON cl.id=w.client_id ORDER BY w.tenant_id, w.name;
ROLLBACK;
```

### D.2 Cobertura de ejecuciones por workflow (`q3.sql`)

```sql
BEGIN READ ONLY;
SELECT split_part(url,'/',4)||'/'||split_part(url,'/',5) path FROM handoff_webhooks;
SELECT n8n_workflow_id, status, count(*), min(started_at), max(started_at), count(*) FILTER (WHERE raw_data ? 'resultData' OR raw_data->'data' ? 'resultData') with_rd FROM executions WHERE tenant_id='af134ce1-67bb-484f-93ce-a1a017586bad' GROUP BY 1,2 ORDER BY 1,2;
SELECT jsonb_object_keys(raw_data) k, count(*) FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND started_at > now()-interval '2 days' GROUP BY 1;
ROLLBACK;
```

### D.3 Corridas por nodo y desenlace (30 d) (`q4.sql`)

```sql
BEGIN READ ONLY;
WITH e AS (SELECT id, raw_data->'resultData'->'runData' rd, raw_data->'resultData'->>'lastNodeExecuted' last FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND started_at > now()-interval '30 days')
SELECT k, count(*) execs, sum(jsonb_array_length(rd->k)) runs FROM e, jsonb_object_keys(rd) k GROUP BY k ORDER BY execs DESC;
WITH e AS (SELECT raw_data->'resultData'->>'lastNodeExecuted' last, status FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND started_at > now()-interval '30 days')
SELECT last, status, count(*) FROM e GROUP BY 1,2 ORDER BY 3 DESC;
-- structure of a tool run (keys only)
SELECT jsonb_object_keys(raw_data->'resultData'->'runData'->'ver_servicios'->0) FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'ver_servicios' ORDER BY started_at DESC LIMIT 1;
SELECT jsonb_object_keys(raw_data->'resultData'->'runData'->'OpenAI Chat Model'->0->'data'->'ai_languageModel'->0->0->'json') FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'OpenAI Chat Model' ORDER BY started_at DESC LIMIT 1;
ROLLBACK;
```

### D.4 Tipos de evento entrante (`q5.sql`)

```sql
BEGIN READ ONLY;
WITH e AS (SELECT started_at, raw_data->'resultData'->'runData'->'WhatsApp Trigger'->0->'data'->'main'->0->0->'json' j FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH')
SELECT CASE WHEN j ? 'statuses' THEN 'status:'||coalesce(j->'statuses'->0->>'status','?') WHEN j ? 'messages' THEN 'msg:'||coalesce(j->'messages'->0->>'type','?') ELSE 'other:'||coalesce((SELECT string_agg(k,',') FROM jsonb_object_keys(j) k),'null') END kind, count(*), min(started_at)::date, max(started_at)::date FROM e GROUP BY 1 ORDER BY 2 DESC;
SELECT jsonb_object_keys(raw_data->'resultData'->'runData'->'AI Agent'->0) FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'AI Agent' ORDER BY started_at DESC LIMIT 1;
SELECT jsonb_object_keys(raw_data->'resultData'->'runData'->'ver_servicios'->0->'data'), jsonb_typeof(raw_data->'resultData'->'runData'->'ver_servicios'->0->'data') FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'ver_servicios' ORDER BY started_at DESC LIMIT 1;
SELECT length(raw_data::text) avg_len_sample FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'agendar_cita' ORDER BY started_at DESC LIMIT 3;
ROLLBACK;
```

### D.5 Cobertura de startTime por semana y estructura (`q6.sql`)

```sql
BEGIN READ ONLY;
SELECT date_trunc('week',started_at)::date wk, count(*) execs, count(*) FILTER (WHERE raw_data->'resultData'->'runData'->'WhatsApp Trigger'->0 ? 'startTime') with_start FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' GROUP BY 1 ORDER BY 1;
WITH x AS (SELECT raw_data->'resultData'->'runData'->'agendar_cita'->0->'data'->'ai_tool'->0->0->'json' j FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'agendar_cita' ORDER BY started_at DESC LIMIT 1)
SELECT k, jsonb_typeof(j->k) FROM x, jsonb_object_keys(j) k;
WITH x AS (SELECT raw_data->'resultData'->'runData'->'OpenAI Chat Model'->0->'data'->'ai_languageModel'->0->0->'json'->'response' j FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'OpenAI Chat Model' ORDER BY started_at DESC LIMIT 1)
SELECT k, jsonb_typeof(j->k), left((j->k)::text,200) FROM x, jsonb_object_keys(j) k WHERE k<>'generations';
SELECT jsonb_object_keys(raw_data->'resultData'->'runData'->'OpenAI Chat Model'->0->'inputOverride') FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData'->'OpenAI Chat Model'->0 ? 'inputOverride' ORDER BY started_at DESC LIMIT 1;
SELECT jsonb_object_keys(raw_data->'resultData'->'runData'->'agendar_cita'->0) FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'agendar_cita' ORDER BY started_at ASC LIMIT 1;
ROLLBACK;
```

### D.6 Estructura de corridas LLM y uso de tokens (`q7.sql`)

```sql
BEGIN READ ONLY;
WITH x AS (SELECT raw_data->'resultData'->'runData' rd FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'agendar_cita' ORDER BY started_at DESC LIMIT 1)
SELECT 'llm_json' w, k FROM x, jsonb_object_keys(rd->'OpenAI Chat Model'->0->'data'->'ai_languageModel'->0->0->'json') k
UNION ALL SELECT 'llm_run', k FROM x, jsonb_object_keys(rd->'OpenAI Chat Model'->0) k
UNION ALL SELECT 'gen0', k FROM x, jsonb_object_keys(rd->'OpenAI Chat Model'->0->'data'->'ai_languageModel'->0->0->'json'->'response'->'generations'->0->0) k
UNION ALL SELECT 'agent_run', k FROM x, jsonb_object_keys(rd->'AI Agent'->0) k
UNION ALL SELECT 'agent_out', k FROM x, jsonb_object_keys(rd->'AI Agent'->0->'data'->'main'->0->0->'json') k
UNION ALL SELECT 'tool_run', k FROM x, jsonb_object_keys(rd->'buscar_cliente'->0) k;
SELECT count(*) tool_runs, count(*) FILTER (WHERE r ? 'startTime') with_start, count(*) FILTER (WHERE r ? 'inputOverride') with_input FROM executions e, jsonb_array_elements(e.raw_data->'resultData'->'runData'->'ver_servicios') r WHERE n8n_workflow_id='QgFYQ30VWaup56zH';
SELECT usage_source, model, count(*), sum(calls), sum(input_tokens), sum(output_tokens), min(started_at)::date, max(started_at)::date FROM execution_llm_usage WHERE n8n_workflow_id='QgFYQ30VWaup56zH' GROUP BY 1,2;
ROLLBACK;
```

### D.7 Conversaciones, mensajes, semanas, horas y picos (`s10a.sql`)

```sql
BEGIN READ ONLY;
SET LOCAL TIME ZONE 'America/Bogota';
-- A. conversations of the Gallery tenant by workflow
SELECT c.n8n_workflow_id, count(*) convs, count(*) FILTER (WHERE c.mode='bot') bot_mode, count(*) FILTER (WHERE c.mode='human') human_mode, count(*) FILTER (WHERE c.mode='pending') pending_mode, min(c.created_at)::date first, max(c.last_message_at)::date last, count(*) FILTER (WHERE c.contact_id IS NOT NULL) with_contact
FROM conversations c WHERE c.tenant_id='af134ce1-67bb-484f-93ce-a1a017586bad' GROUP BY 1 ORDER BY 2 DESC;
-- B. messages by sender / content_type / status
SELECT m.sender, m.content_type, m.status, coalesce(m.metadata->>'kind','-') kind, count(*), min(m.created_at)::date, max(m.created_at)::date
FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.tenant_id='af134ce1-67bb-484f-93ce-a1a017586bad' AND c.n8n_workflow_id='QgFYQ30VWaup56zH' GROUP BY 1,2,3,4 ORDER BY 5 DESC;
-- B2. per week
SELECT date_trunc('week',m.created_at)::date wk, count(DISTINCT m.conversation_id) active_convs, count(*) FILTER (WHERE sender='user') user_msgs, count(*) FILTER (WHERE sender='bot') bot_msgs, count(*) FILTER (WHERE sender='human_agent') human_msgs
FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.tenant_id='af134ce1-67bb-484f-93ce-a1a017586bad' AND c.n8n_workflow_id='QgFYQ30VWaup56zH' GROUP BY 1 ORDER BY 1;
-- C. busiest hour (Bogotá) for user messages, and peak per minute
SELECT extract(hour from m.created_at) hr, count(*) FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.n8n_workflow_id='QgFYQ30VWaup56zH' AND m.sender='user' GROUP BY 1 ORDER BY 2 DESC LIMIT 5;
SELECT extract(isodow from m.created_at) dow, count(*) FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.n8n_workflow_id='QgFYQ30VWaup56zH' AND m.sender='user' GROUP BY 1 ORDER BY 2 DESC;
SELECT max(n) peak_user_msgs_per_min, (SELECT max(n2) FROM (SELECT count(*) n2 FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.n8n_workflow_id='QgFYQ30VWaup56zH' GROUP BY date_trunc('minute',m.created_at)) z) peak_all_msgs_per_min,
 (SELECT max(k) FROM (SELECT count(DISTINCT m.conversation_id) k FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.n8n_workflow_id='QgFYQ30VWaup56zH' AND m.sender='user' GROUP BY date_trunc('minute',m.created_at)) z2) peak_convs_per_min
FROM (SELECT count(*) n FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.n8n_workflow_id='QgFYQ30VWaup56zH' AND m.sender='user' GROUP BY date_trunc('minute',m.created_at)) y;
-- n8n executions per minute peak (all incl. filtered)
SELECT max(n) peak_execs_per_min FROM (SELECT count(*) n FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' GROUP BY date_trunc('minute',started_at)) q;
ROLLBACK;
```

### D.8 Tiempos de respuesta y duración (`s10b.sql`)

```sql
BEGIN READ ONLY;
-- D. reply time: each bot reply (not automated) vs the last user message before it and the first user message of that burst
WITH m AS (
  SELECT m.conversation_id, m.sender, m.created_at, coalesce(m.metadata->>'kind','') kind,
         lag(m.sender) OVER w prev_sender, lag(m.created_at) OVER w prev_at
  FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id
  WHERE c.n8n_workflow_id='QgFYQ30VWaup56zH' WINDOW w AS (PARTITION BY m.conversation_id ORDER BY m.created_at, m.id)
), b AS (
  SELECT x.conversation_id, x.created_at, x.prev_at,
    (SELECT min(u.created_at) FROM handoff_messages u WHERE u.conversation_id=x.conversation_id AND u.sender='user' AND u.created_at<=x.created_at
       AND u.created_at > coalesce((SELECT max(o.created_at) FROM handoff_messages o WHERE o.conversation_id=x.conversation_id AND o.sender<>'user' AND o.created_at<x.created_at),'-infinity')) first_user_at
  FROM m x WHERE x.sender='bot' AND x.kind<>'automated_message' AND x.prev_sender='user')
SELECT count(*) replies,
 percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch from created_at-prev_at)) p50_from_last_user_s,
 percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch from created_at-prev_at)) p95_from_last_user_s,
 percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch from created_at-first_user_at)) p50_from_first_user_s,
 percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch from created_at-first_user_at)) p95_from_first_user_s,
 max(extract(epoch from created_at-prev_at)) max_s
FROM b;
-- bot messages not preceded by a user message (bot after bot/human)
WITH m AS (SELECT m.sender, coalesce(m.metadata->>'kind','') kind, lag(m.sender) OVER (PARTITION BY m.conversation_id ORDER BY m.created_at, m.id) prev FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.n8n_workflow_id='QgFYQ30VWaup56zH')
SELECT prev, count(*) FROM m WHERE sender='bot' AND kind<>'automated_message' GROUP BY 1;
-- user turns that never got a bot reply (user msg followed by nothing or by human)
WITH m AS (SELECT m.sender, lead(m.sender) OVER (PARTITION BY m.conversation_id ORDER BY m.created_at, m.id) nxt FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.n8n_workflow_id='QgFYQ30VWaup56zH')
SELECT coalesce(nxt,'(nada)') next_after_user, count(*) FROM m WHERE sender='user' GROUP BY 1;
-- execution duration for executions that replied (includes the 7s wait)
SELECT count(*), percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)/1000.0 p50_s, percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)/1000.0 p95_s, max(duration_ms)/1000.0 max_s
FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->>'lastNodeExecuted'='Delete Buffer 2';
-- AI Agent node time only
SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY (raw_data->'resultData'->'runData'->'AI Agent'->0->>'executionTime')::int)/1000.0 p50_agent_s, percentile_cont(0.95) WITHIN GROUP (ORDER BY (raw_data->'resultData'->'runData'->'AI Agent'->0->>'executionTime')::int)/1000.0 p95_agent_s
FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'AI Agent';
ROLLBACK;
```

### D.9 Errores de ejecución y de herramientas (`s10c.sql`)

```sql
BEGIN READ ONLY;
-- E. execution errors and their causes (message truncated, no user data expected)
SELECT status, left(coalesce(raw_data->'resultData'->'error'->>'message','-'),120) msg, raw_data->'resultData'->'error'->'node'->>'name' node, count(*) FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND status<>'success' GROUP BY 1,2,3 ORDER BY 4 DESC;
-- node-level errors swallowed by onError=continue (runs whose executionStatus <> success or with error key)
SELECT k node, count(*) FILTER (WHERE r ? 'error') runs_with_error, count(*) runs FROM executions e, jsonb_each(e.raw_data->'resultData'->'runData') kv(k,v), jsonb_array_elements(v) r WHERE e.n8n_workflow_id='QgFYQ30VWaup56zH' GROUP BY 1 HAVING count(*) FILTER (WHERE r ? 'error')>0 ORDER BY 2 DESC;
-- tool responses that carry an error/ok:false body (neverError tools)
SELECT k tool, count(*) runs,
  count(*) FILTER (WHERE (r->'data'->'ai_tool'->0->0->'json') ? 'error' OR (r->'data'->'ai_tool'->0->0->'json'->>'ok')='false' OR (r->'data'->'ai_tool'->0->0->'json'->'response') IS NOT NULL AND (r->'data'->'ai_tool'->0->0->'json'->>'response') ~* '"error"') err_like
FROM executions e, jsonb_each(e.raw_data->'resultData'->'runData') kv(k,v), jsonb_array_elements(v) r
WHERE e.n8n_workflow_id='QgFYQ30VWaup56zH' AND k IN ('buscar_cliente','ver_servicios','ver_disponibilidad','ver_disponibilidad_barbero','agendar_cita','ver_mis_citas','cancelar_cita','reprogramar_cita','guardar_datos_cliente','ver_estado_artista','ver_barberos','marcar_calificado','escalar_a_humano','Postgres PGVector Store1')
GROUP BY 1 ORDER BY 2 DESC;
-- top-level error codes in tool outputs
SELECT k tool, coalesce(r->'data'->'ai_tool'->0->0->'json'->'error'->>'code', r->'data'->'ai_tool'->0->0->'json'->>'error') code, count(*)
FROM executions e, jsonb_each(e.raw_data->'resultData'->'runData') kv(k,v), jsonb_array_elements(v) r
WHERE e.n8n_workflow_id='QgFYQ30VWaup56zH' AND (r->'data'->'ai_tool'->0->0->'json') ? 'error' GROUP BY 1,2 ORDER BY 3 DESC LIMIT 25;
ROLLBACK;
```

### D.10 Fallos de la base de conocimiento, tokens y costos (`s10d.sql`)

```sql
BEGIN READ ONLY;
SELECT min(e.started_at)::date, max(e.started_at)::date, count(*) FROM executions e, jsonb_array_elements(e.raw_data->'resultData'->'runData'->'Postgres PGVector Store1') r WHERE e.n8n_workflow_id='QgFYQ30VWaup56zH' AND r ? 'error';
SELECT min(e.started_at)::date, max(e.started_at)::date, count(*) FROM executions e, jsonb_array_elements(e.raw_data->'resultData'->'runData'->'Postgres PGVector Store1') r WHERE e.n8n_workflow_id='QgFYQ30VWaup56zH' AND NOT r ? 'error';
-- F. tokens per conversation (execution -> conversation via trigger identity)
WITH ex AS (
  SELECT e.id, coalesce(e.raw_data->'resultData'->'runData'->'WhatsApp Trigger'->0->'data'->'main'->0->0->'json'->'contacts'->0->>'wa_id', e.raw_data->'resultData'->'runData'->'WhatsApp Trigger'->0->'data'->'main'->0->0->'json'->'contacts'->0->>'user_id') ref
  FROM executions e WHERE e.n8n_workflow_id='QgFYQ30VWaup56zH' AND e.raw_data->'resultData'->'runData' ? 'AI Agent'),
u AS (SELECT ex.ref, sum(l.input_tokens) inp, sum(l.output_tokens) outp, sum(l.calls) calls, count(DISTINCT ex.id) turns FROM ex JOIN execution_llm_usage l ON l.execution_id=ex.id GROUP BY 1)
SELECT count(*) convs, percentile_cont(0.5) WITHIN GROUP (ORDER BY inp) p50_in, percentile_cont(0.95) WITHIN GROUP (ORDER BY inp) p95_in, percentile_cont(0.5) WITHIN GROUP (ORDER BY outp) p50_out, percentile_cont(0.5) WITHIN GROUP (ORDER BY turns) p50_turns, percentile_cont(0.95) WITHIN GROUP (ORDER BY turns) p95_turns, sum(inp) tot_in, sum(outp) tot_out FROM u;
-- per bot turn (provider-measured only)
SELECT l.usage_source, count(*) turns, avg(l.input_tokens)::int avg_in, avg(l.output_tokens)::int avg_out, avg(l.calls)::numeric(5,2) avg_calls FROM execution_llm_usage l WHERE l.n8n_workflow_id='QgFYQ30VWaup56zH' GROUP BY 1;
-- cost data available
SELECT project_id, line_item, min(day), max(day), sum(amount_usd)::numeric(10,2) FROM openai_daily_costs WHERE tenant_id='af134ce1-67bb-484f-93ce-a1a017586bad' GROUP BY 1,2 ORDER BY 5 DESC LIMIT 15;
SELECT sum(amount_usd)::numeric(10,2) last30 FROM openai_daily_costs WHERE tenant_id='af134ce1-67bb-484f-93ce-a1a017586bad' AND day > current_date-30;
ROLLBACK;
```

### D.11 Secuencias de herramientas y escalamientos (`s10e.sql`)

```sql
BEGIN READ ONLY;
-- G. tool sequence per bot turn (ordered by run startTime)
WITH t AS (
  SELECT e.id, k tool, (r->>'startTime')::bigint st FROM executions e, jsonb_each(e.raw_data->'resultData'->'runData') kv(k,v), jsonb_array_elements(v) r
  WHERE e.n8n_workflow_id='QgFYQ30VWaup56zH' AND e.raw_data->'resultData'->'runData' ? 'AI Agent'
    AND k IN ('buscar_cliente','ver_servicios','ver_disponibilidad','ver_disponibilidad_barbero','agendar_cita','ver_mis_citas','cancelar_cita','reprogramar_cita','guardar_datos_cliente','ver_estado_artista','ver_barberos','marcar_calificado','escalar_a_humano','Postgres PGVector Store1')),
a AS (SELECT e.id FROM executions e WHERE e.n8n_workflow_id='QgFYQ30VWaup56zH' AND e.raw_data->'resultData'->'runData' ? 'AI Agent'),
s AS (SELECT a.id, coalesce(string_agg(t.tool, ' > ' ORDER BY t.st),'(sin herramientas)') seq, count(t.tool) n FROM a LEFT JOIN t ON t.id=a.id GROUP BY a.id)
SELECT seq, count(*) FROM s GROUP BY 1 ORDER BY 2 DESC LIMIT 20;
WITH t AS (SELECT e.id, count(*) n FROM executions e, jsonb_each(e.raw_data->'resultData'->'runData') kv(k,v), jsonb_array_elements(v) r WHERE e.n8n_workflow_id='QgFYQ30VWaup56zH' AND k IN ('buscar_cliente','ver_servicios','ver_disponibilidad','ver_disponibilidad_barbero','agendar_cita','ver_mis_citas','cancelar_cita','reprogramar_cita','guardar_datos_cliente','ver_estado_artista','ver_barberos','marcar_calificado','escalar_a_humano','Postgres PGVector Store1') GROUP BY 1)
SELECT (SELECT count(*) FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'AI Agent') agent_turns, count(*) turns_with_tools, sum(n) tool_calls, max(n) max_tools_in_turn FROM t;
-- tool calls per conversation
WITH ex AS (SELECT e.id, coalesce(e.raw_data->'resultData'->'runData'->'WhatsApp Trigger'->0->'data'->'main'->0->0->'json'->'contacts'->0->>'wa_id', e.raw_data->'resultData'->'runData'->'WhatsApp Trigger'->0->'data'->'main'->0->0->'json'->'contacts'->0->>'user_id') ref, e.raw_data->'resultData'->'runData' rd FROM executions e WHERE e.n8n_workflow_id='QgFYQ30VWaup56zH' AND e.raw_data->'resultData'->'runData' ? 'AI Agent'),
c AS (SELECT ex.ref, (SELECT coalesce(sum(jsonb_array_length(ex.rd->k)),0) FROM unnest(ARRAY['buscar_cliente','ver_servicios','ver_disponibilidad','ver_disponibilidad_barbero','agendar_cita','ver_mis_citas','cancelar_cita','reprogramar_cita','guardar_datos_cliente','ver_estado_artista','ver_barberos','marcar_calificado','escalar_a_humano','Postgres PGVector Store1']) k WHERE ex.rd ? k) n FROM ex),
p AS (SELECT ref, sum(n) n FROM c GROUP BY 1)
SELECT count(*) convs, percentile_cont(0.5) WITHIN GROUP (ORDER BY n) p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY n) p95, max(n) FROM p;
-- H. handoffs
SELECT t.from_mode, t.to_mode, t.source, coalesce(t.reason_code,'-') reason, count(*) FROM conversation_mode_transitions t JOIN conversations c ON c.id=t.conversation_id WHERE c.n8n_workflow_id='QgFYQ30VWaup56zH' GROUP BY 1,2,3,4 ORDER BY 5 DESC;
SELECT count(DISTINCT t.conversation_id) convs_escalated FROM conversation_mode_transitions t JOIN conversations c ON c.id=t.conversation_id WHERE c.n8n_workflow_id='QgFYQ30VWaup56zH' AND t.to_mode IN ('pending','human');
ROLLBACK;
```

### D.12 Cobertura para reproducción (`s10f.sql`)

```sql
BEGIN READ ONLY;
WITH a AS (SELECT e.id, e.started_at, e.raw_data->'resultData'->'runData' rd FROM executions e WHERE e.n8n_workflow_id='QgFYQ30VWaup56zH' AND e.raw_data->'resultData'->'runData' ? 'AI Agent')
SELECT count(*) agent_turns, min(started_at)::date, max(started_at)::date,
 count(*) FILTER (WHERE rd->'OpenAI Chat Model'->0 ? 'inputOverride') llm_input_saved,
 count(*) FILTER (WHERE rd ? 'Recuperar contexto Inbox') ctx_saved,
 count(*) FILTER (WHERE rd ? 'Combine messages') combined_saved,
 count(*) FILTER (WHERE (rd->'AI Agent'->0->'data'->'main'->0->0->'json') ? 'output') agent_output_saved,
 count(DISTINCT coalesce(rd->'WhatsApp Trigger'->0->'data'->'main'->0->0->'json'->'contacts'->0->>'wa_id', rd->'WhatsApp Trigger'->0->'data'->'main'->0->0->'json'->'contacts'->0->>'user_id')) convs
FROM a;
-- does the stored LLM input include the rendered system prompt? (length only)
SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY length((rd->'OpenAI Chat Model'->0->'inputOverride')::text)) p50_llm_input_chars FROM (SELECT raw_data->'resultData'->'runData' rd FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'OpenAI Chat Model' ORDER BY started_at DESC LIMIT 200) x;
SELECT jsonb_object_keys(rd->'OpenAI Chat Model'->0->'inputOverride'->'ai_languageModel'->0->0->'json') FROM (SELECT raw_data->'resultData'->'runData' rd FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'OpenAI Chat Model' ORDER BY started_at DESC LIMIT 1) x;
-- before 2026-10-10: older bot data? conversation_turns and handoff_messages
SELECT min(turn_timestamp)::date, max(turn_timestamp)::date, count(*) FROM conversation_turns WHERE n8n_workflow_id='QgFYQ30VWaup56zH';
SELECT pg_size_pretty(sum(pg_column_size(raw_data))) raw_size FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH';
-- appointments created by the bot channel
SELECT a.status, count(*) FROM appointments a WHERE a.tenant_id='af134ce1-67bb-484f-93ce-a1a017586bad' AND a.created_at > '2026-10-10' GROUP BY 1;
SELECT column_name FROM information_schema.columns WHERE table_name='appointments' AND column_name ~ 'channel|source|origin|conversation|created_by';
ROLLBACK;
```

### D.13 Primera y última aparición de cada nodo, origen de citas y pipeline (`s10g.sql`)

```sql
BEGIN READ ONLY;
SELECT k node, min(started_at)::date first_seen, max(started_at)::date last_seen, count(*) FROM executions e, jsonb_object_keys(e.raw_data->'resultData'->'runData') k WHERE e.n8n_workflow_id='QgFYQ30VWaup56zH' GROUP BY 1 ORDER BY 2, 1;
SELECT a.origin, a.created_by_type, count(*), min(a.created_at)::date, max(a.created_at)::date FROM appointments a WHERE a.tenant_id='af134ce1-67bb-484f-93ce-a1a017586bad' GROUP BY 1,2 ORDER BY 3 DESC;
SELECT stage, status, count(*) FROM opportunities WHERE tenant_id='af134ce1-67bb-484f-93ce-a1a017586bad' GROUP BY 1,2 ORDER BY 3 DESC;
ROLLBACK;
```

### D.14 Destinos, triggers, entregas, canales e identidades (`s9b.sql`)

```sql
BEGIN READ ONLY;
SELECT d.status, split_part(d.url,'/',3) host, split_part(d.url,'/',4)||'/'||split_part(d.url,'/',5) path, d.created_at::date, d.deleted_at IS NOT NULL deleted FROM outbound_destinations d;
SELECT t.kind, t.event_type, t.enabled, t.template_key, t.whatsapp_template->>'name' tpl, t.whatsapp_template->>'source' src, t.schedule::text, t.deleted_at IS NOT NULL deleted FROM outbound_triggers t;
SELECT status, is_test, count(*), min(created_at)::date, max(created_at)::date FROM outbound_deliveries GROUP BY 1,2;
SELECT kind, transport, state, waba_id IS NOT NULL has_waba, access_token_encrypted IS NOT NULL has_token, created_at::date FROM inbox_channel_accounts;
SELECT module_key, enabled, count(*) FROM client_modules WHERE tenant_id='af134ce1-67bb-484f-93ce-a1a017586bad' GROUP BY 1,2 ORDER BY 1;
SELECT count(*) contacts, count(*) FILTER (WHERE whatsapp_username IS NOT NULL) with_username FROM contacts WHERE tenant_id='af134ce1-67bb-484f-93ce-a1a017586bad';
SELECT kind, label, count(*) FROM contact_identities WHERE tenant_id='af134ce1-67bb-484f-93ce-a1a017586bad' GROUP BY 1,2;
SELECT count(*) FILTER (WHERE conversation_ref ~ '^[0-9]+$') phone_refs, count(*) FILTER (WHERE conversation_ref !~ '^[0-9]+$') non_phone_refs FROM conversations WHERE n8n_workflow_id='QgFYQ30VWaup56zH';
ROLLBACK;
```

### D.15 Números, duplicados y llamadas por turno (`s9c.sql`)

```sql
BEGIN READ ONLY;
SELECT raw_data->'resultData'->'runData'->'WhatsApp Trigger'->0->'data'->'main'->0->0->'json'->'metadata'->>'phone_number_id' pnid, count(*), min(started_at)::date, max(started_at)::date FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' GROUP BY 1;
SELECT c.name client, w.status, w.waba_name IS NOT NULL has_name FROM whatsapp_meta_connections w JOIN clients c ON c.id=w.client_id;
-- button taps and what the bot did
SELECT raw_data->'resultData'->>'lastNodeExecuted' last, count(*) FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData'->'WhatsApp Trigger'->0->'data'->'main'->0->0->'json'->'messages'->0->>'type' <> 'text' GROUP BY 1;
-- duplicate wamids processed more than once
SELECT count(*) dup_wamids FROM (SELECT raw_data->'resultData'->'runData'->'WhatsApp Trigger'->0->'data'->'main'->0->0->'json'->'messages'->0->>'id' w FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData'->'WhatsApp Trigger'->0->'data'->'main'->0->0->'json' ? 'messages' GROUP BY 1 HAVING count(*)>1) d;
-- LLM calls per agent turn distribution
SELECT jsonb_array_length(raw_data->'resultData'->'runData'->'OpenAI Chat Model') calls, count(*) FROM executions WHERE n8n_workflow_id='QgFYQ30VWaup56zH' AND raw_data->'resultData'->'runData' ? 'OpenAI Chat Model' GROUP BY 1 ORDER BY 1;
SELECT count(*) conv_last30 FROM (SELECT DISTINCT m.conversation_id FROM handoff_messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.n8n_workflow_id='QgFYQ30VWaup56zH' AND m.sender='bot' AND m.created_at>now()-interval '30 days') z;
ROLLBACK;
```
