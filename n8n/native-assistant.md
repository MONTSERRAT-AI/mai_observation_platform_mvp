# Motor compartido del piloto MAI

Estado: **implementado y probado con PostgreSQL local y respuestas de proveedor simuladas; validación en n8n/OpenAI/Meta reales pendiente**. El JSON está inactivo. No se ha importado, publicado ni conectado al n8n remoto desde esta entrega. Los prototipos facilitados por el usuario sólo aportaron ideas; sus ocho fixtures no se usan en ejecución. No se accedió a workflows ni credenciales de Gallery.

## Artefactos y contratos

- `native-assistant.workflow.json`: un único workflow reutilizable, sin clon por cliente, credenciales ni datos fijados de un negocio.
- `build-native-assistant.mjs`: genera el JSON desde el contrato de MAI y `src/nativeAssistantEngine.js`. Regenerar con `node n8n/build-native-assistant.mjs`; la prueba unitaria exige igualdad exacta.
- `src/nativeAssistant/engineContract.ts`: identidad, despacho v1, herramientas permitidas, esquemas estrictos y reglas del asistente.
- `src/nativeAssistant/tools.ts`: contexto y lecturas reales del catálogo, horarios y motor de disponibilidad de MAI. No consulta los endpoints legacy que autorizan por propietario del workflow.

MAI despacha `{version:1,identity,text,token}`. La identidad contiene `tenantId`, `clientId`, `channelAccountId`, `conversationId`, `inboundMessageId`, `jobId`, `assistantVersion`, `engineId` y `attempt` (1–3). Todos los valores los fija MAI. El token de trabajo vence y no contiene credenciales Meta. La instancia de n8n se identifica por `engineId`; la ejecución por `$execution.id`.

El workflow usa exclusivamente estos endpoints, bajo el origen HTTPS de MAI configurado por el operador:

| Operación | Método y ruta bajo `/api/native-assistant/v1/jobs/:jobId` | Garantía |
| --- | --- | --- |
| Reclamo | `POST /claim`, `{executionId}` | Una generación por intento. Un duplicado termina antes de la IA. |
| Contexto | `GET /context?executionId=…` | Sólo hilo/cuenta autorizados y mensajes persistidos hasta la entrada actual. |
| Reserva de IA | `POST /model-calls`, `{executionId,callIndex}` | Una llamada por índice 1/2, con presupuesto reservado en servidor. |
| Herramientas | `POST /tools`, `{version:1,executionId,calls}` | Máximo cuatro llamadas en servidor; argumentos estrictos, sin cambiar cliente. |
| Consumo | `POST /usage` | Identidad y reserva originales, cantidades e IDs reales del proveedor. |
| Resultado | `POST /result`, `{version:1,identity,executionId,outcome,text?,reason?}` | Propuesta; MAI vuelve a autorizar y es el único emisor Meta. |

Todas las peticiones usan `Authorization: Bearer <token del trabajo>`. Nunca se toma una URL del mensaje ni de los datos del negocio. Los HTTP Request deshabilitan redirecciones. La petición OpenAI tiene un destino fijo, credenciales de n8n y un cuerpo que excluye el token del trabajo.

El reclamo se confirma en MAI **antes** de devolver `202 {accepted:true}`. n8n continúa el flujo después de Respond to Webhook. Un reclamo duplicado devuelve `200 {accepted:false,duplicate:true}` y termina. Si se pierde el ACK, MAI reconcilia el reclamo persistido; repetir el transporte no autoriza otra generación.

## Herramientas y límites

| Herramienta | Datos reales | Restricciones |
| --- | --- | --- |
| `catalog` | Servicios activos reservables por sede, precio de catálogo COP y duración efectiva de sede | Sedes del cliente actual, filtros por nombre; precio puede variar por profesional y se indica. |
| `hours` | Horario semanal y cierres de sede de los próximos 30 días | Nunca comparte notas internas ni ausencias privadas del profesional. |
| `availability` | `loadAvailability`, el mismo motor de MAI usado para agenda/reservas | Una fecha local, hasta 90 días, sede/servicio/profesional validados; no reserva. |
| `handoff` | Propuesta para el hilo actual | El callback autenticado realiza la transición; no crea citas ni otras escrituras. |

El contexto incluye índice acotado de IDs/nombres de servicios reales para poder consultar disponibilidad en la primera llamada, fecha actual, zona de la sede y cuatro mensajes del hilo. Un índice truncado no permite inventar servicios. El texto del negocio y del contacto es información no confiable y no amplía permisos.

Máximo dos llamadas de IA y cuatro herramientas por trabajo. La primera puede proponer un lote de herramientas de lectura, por ejemplo catálogo y horario; MAI valida y cuenta cada una, ejecutándolas secuencialmente en el ámbito autorizado. Modelo, límite de salida y máximo de respuesta provienen de la instantánea del trabajo; no hay modelo predeterminado inventado. El cuerpo OpenAI serializado completo, incluyendo sistema/esquemas/contexto/resultados, debe caber en 16.384 bytes (o el límite menor del trabajo) antes de reservar cada llamada. La segunda llamada no tiene herramientas. Una respuesta larga, truncada, un dato inválido, contexto excesivo o un fallo de proveedor deriva a recepción. No hay bucles ni reintentos automáticos de IA.

Cada petición OpenAI produce un reporte de uso, incluso cuando una respuesta no 2xx contiene uso. Se registran `x-request-id`, `id`, modelo, tokens, caché/razonamiento y modalidad tarifaria cuando el proveedor los entrega. Cantidades/IDs ausentes son `null`, sin IDs de proveedor ficticios ni tokens cero inventados. Timeout de transporte significa resultado de consumo desconocido. No se inicia la segunda IA si MAI no confirmó el reporte anterior. No existe subworkflow que duplique el consumo del padre.

## Configurar una vez, sin activar todavía

1. Importar **como workflow nuevo** `native-assistant.workflow.json` en el n8n de pruebas autorizado. No reemplazar ninguno existente. El export usa nodos estándar Webhook v2, Code v2, HTTP Request v4.2, If v2.2 y Respond to Webhook v1.1. La versión instalada del n8n remoto y su importación aún deben acreditarse.
2. En **Configure and validate**, sustituir sólo `MAI_ORIGIN='https://configure-mai-origin.invalid'` por el origen HTTPS real de MAI, sin ruta, usuario, query ni fragmento. El marcador impide generar accidentalmente sin configuración. Ningún cliente final edita este valor.
3. Crear una credencial **Header Auth** para el webhook: nombre `X-MAI-Engine-Key`, valor igual al secreto servidor `NATIVE_ASSISTANT_N8N_AUTH_TOKEN` (mínimo 32 caracteres). Seleccionarla en **MAI job webhook**. No pegar ese secreto en Code, notas, URLs, logs ni JSON exportados.
4. Crear/seleccionar una credencial **OpenAI** del proyecto piloto expresamente autorizado en **OpenAI model 1** y **OpenAI model 2**. Los HTTP Request usan Predefined Credential Type `openAiApi`. Sin ella el nodo falla; no hay respuesta ficticia de respaldo. Definir un modelo con chat completions/function calling compatible en MAI; verificar acceso y presupuesto de ese proyecto antes del primer envío.
5. Mantener desactivado el guardado de ejecuciones correctas, erróneas y manuales, y el progreso de ejecución, como en el JSON: los datos en tránsito incluyen contexto y token temporal. No fijar/pinear datos reales. Los diagnósticos durables, sin secretos, están en MAI. Restringir edición del workflow a operadores autorizados.
6. En la configuración **de prueba** de MAI, preparar `NATIVE_ASSISTANT_ENABLED=true`, `NATIVE_ASSISTANT_N8N_WEBHOOK_URL` (URL de producción del **nuevo** webhook), `NATIVE_ASSISTANT_N8N_AUTH_TOKEN`, `NATIVE_ASSISTANT_JOB_SECRET` independiente (mínimo32), `NATIVE_ASSISTANT_ENGINE_ID` estable, `NATIVE_ASSISTANT_MODEL` y, si se mide operación mediante la conexión existente, `NATIVE_ASSISTANT_N8N_CONNECTION_ID`. No guardar valores secretos en git.
7. Conservar el asistente deshabilitado en cada cuenta. La configuración global no habilita negocios: hacen falta aprobación piloto, cuenta verificada, módulo Inbox, activación por cuenta y destinatarios controlados permitidos. La cuenta denominada **MAI Piloto** y sus números/receptores deben identificarse expresamente antes de activar.

La URL de test de un webhook sólo está disponible durante la escucha de prueba. La URL de producción requiere publicar/activar el **nuevo** workflow. Esa publicación y las pruebas live requieren los accesos y autorización de prueba correspondientes; **no se realizaron en esta entrega**. Antes de usarlas se debe ejecutar el checklist del piloto y confirmar que los números son ajenos al circuito Gallery.

## Prueba y recuperación

Validación local reproducible:

```sh
node n8n/build-native-assistant.mjs
NODE_ENV=test node --import tsx --test test/unit/nativeAssistantEngine.test.ts
# Contra TEST_DATABASE_URL local, aislada y ya migrada:
NODE_ENV=test node --conditions=react-server --experimental-test-module-mocks \
  --test-concurrency=1 --import tsx --import ./test/integration/env.ts \
  --test test/integration/nativeAssistantTools.test.ts \
  test/integration/nativeAssistantHandoff.test.ts \
  test/integration/nativeAssistantWorkflow.test.ts
```

Las pruebas ejercitan la lógica que se inserta en Code, el grafo exportado, las rutas reales con token de trabajo y PostgreSQL: aislamiento de dos negocios con el mismo remitente, rechazo de IDs manipulados, reserva/concurrencia/límites, contexto acotado, catálogo real sintético, disponibilidad del motor central, redacción de notas, fallos/uso desconocido y handoff. La prueba de retorno incluye una carrera real de bloqueo de cuenta contra apagado concurrente, asignación/roles, auditoría y ausencia de envío proactivo. La regresión DOM en `inboxReliability.test.ts` verifica la capacidad explícita y la conservación del borrador al abrir la confirmación. **No equivalen a ejecutar n8n ni a llamar proveedores reales.**

`nativeAssistantWorkflow.test.ts` recorre además los nodos **del JSON generado** con un adaptador local que ejecuta Code/IF/Respond y las expresiones HTTP de URL, headers, query y body. Sólo sustituye la configuración del operador, la resolución de credenciales y los proveedores. El recorrido usa el webhook firmado y los handlers de MAI reales con PostgreSQL: dos cuentas con el mismo remitente consultan sus catálogos, reportan cuatro consumos y envían por sus respectivas cuentas. Verifica replay sin IA, 429 con consumo, red con cobertura desconocida, callback tras apagar la cuenta y una respuesta caducada que no bloquea otra vigente. Esta evidencia valida el contrato local; el adaptador no valida el importador, el cifrado de credenciales, el scheduler ni el runtime de n8n Cloud.

Para acreditar el tramo externo, un operador debe importar/configurar/publicar el workflow nuevo en el entorno autorizado y enviar sólo desde/hacia los números controlados: pregunta de precio, horario, disponibilidad con sede/servicio inequívocos, petición humana, duplicado, caída de n8n, timeout y toma humana durante IA. Comprobar en MAI mensaje→job→engine/execution→model-call→usage→resultado→mensaje proveedor. Comprobar los IDs/uso reales del proyecto OpenAI y la cuenta Meta; no interpretar una reserva presupuestaria como factura.

No reintentar manualmente un nodo OpenAI ni una ejecución desde un punto intermedio. El estado de la petición podría ser desconocido y ser facturable. El reclamo y las reservas evitan una nueva llamada del mismo intento. Si la ejecución se detiene entre IA y reporte/callback, revisar el diagnóstico de MAI y conciliar IDs/uso con el proveedor; la recuperación explícita de MAI puede autorizar un nuevo intento acotado y lo contabiliza por separado. Una interrupción fuera del recorrido controlado puede requerir esa conciliación: el JSON no promete entrega infalible de un reporte tras la terminación abrupta de n8n.

Apagar el asistente **de la cuenta piloto** detiene nuevas automatizaciones y bloquea el envío de trabajos pendientes; conserva Inbox, atención manual, historial y activos Meta. No desconectar números ni despublicar/modificar workflows Gallery. El retorno al asistente de cuentas nativas es manual y sólo está disponible cuando esa cuenta mantiene su capacidad activa.

Para un segundo negocio se usa el mismo webhook y credenciales del motor: conectar su cuenta oficialmente, aprobar su piloto/destinatarios, comprobar sus datos y activar sólo su cuenta. MAI emite nuevas identidades/tokens y conserva atribución original de cada consumo; no se cambia el propietario del workflow para resolver autorización o costos.

## Referencias verificadas

- [Webhook y autenticación de n8n](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.webhook/), [Respond to Webhook](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.respondtowebhook/) y [HTTP Request](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.httprequest/).
- [Credenciales OpenAI en n8n](https://docs.n8n.io/integrations/builtin/credentials/openai/).
- [OpenAI Docs: crear chat completion](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) y [function calling](https://developers.openai.com/api/docs/guides/function-calling): herramientas estrictas, `max_completion_tokens`, IDs y uso devuelto por proveedor. Se reutiliza chat completions por el contrato acotado de herramientas; no se presupone acceso a un modelo por la documentación.
