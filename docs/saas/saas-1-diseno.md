# saas-1: Diseño del motor del agente

**Fase 1 del plan SaaS. Solo diseño.** No incluye código, migraciones, PR, ni cambios en n8n o en Meta. Fecha: 2026-11-28.

Este documento describe qué va a existir cuando el bot de WhatsApp salga de n8n y viva dentro de MAI como un solo motor para todos los clientes. Explica cómo se comporta el motor, qué ven Gallery y la agencia, qué puede salir mal y en qué orden se construye.

**Cómo leerlo.**
- El cuerpo (secciones 1 a 17) está escrito para quien no programa.
- Los detalles técnicos están en los apéndices: tablas, archivos, interfaces y pasos exactos.
- Cuando hay una decisión real, se presentan las opciones con su costo y una recomendación.
- Todo lo que depende de Meta u OpenAI está enlazado a su documentación actual (apéndice J). Lo que no se pudo verificar dice **NO CONFIRMADO**, con quién y cómo puede confirmarlo.

**Base del documento.**
- `docs/saas/saas-plan-maestro.md`. Sus «Decisiones tomadas» se respetan y no se reabren. El plan dice que vive en `docs/saas/plan-maestro.md`, pero el archivo se llama `saas-plan-maestro.md`.
- `docs/saas/saas-0-mapa-de-impacto.md`.
- Una nueva lectura del código en `origin/main` (`a5524db`), sin cambios desde la fase 0.
- Consultas de solo lectura a producción y lecturas de solo lectura a la API de Meta, con el token de solo lectura que MAI ya guarda para Gallery. Ningún secreto se imprimió.

---

## 0. Lo nuevo que se supo y lo que corrige a la fase 0

Estos hechos se confirmaron durante esta fase. Cambian o precisan lo que decía `saas-0`.

1. **La app de Meta es «MontserratAI Demos»** (id `1308753707747423`), y la WABA de Gallery está suscrita a ella. La fase 0 decía que el nombre era «NO CONFIRMADO».
   - La WABA es **propiedad del cliente** (`CLIENT_OWNED`) y está verificada.
   - Tiene **un solo número**, el número vivo de Gallery (`1329841990217604`): plataforma `CLOUD_API`, estado `CONNECTED`, calidad `GREEN`.
   - **No tiene ningún desvío de webhook**, ni a nivel de WABA ni a nivel de número. Meta entrega los mensajes en la URL general de la app, que es el trigger de n8n.
   - El número demo de MAI (`1079483095237963`) está en la misma situación: misma app, `CONNECTED`, entregado a n8n.
2. **El «segundo número de Gallery» (`1307564932444168`) no pertenece a la WABA de Gallery**, y el token no puede verlo. La fase 0 lo llamaba «segundo número listado como de Gallery». Lo más probable es que sea un resto de otra configuración (pregunta 17.5).
3. **El token de solo lectura que MAI guarda es de un usuario de sistema y no caduca.** Tiene los permisos `whatsapp_business_management` y `public_profile`; no tiene `whatsapp_business_messaging`. Por eso no puede enviar.
4. **n8n sí verifica la firma de Meta.** La fase 0 lo dejaba como «NO CONFIRMADO». El código del nodo WhatsApp Trigger comprueba `X-Hub-Signature-256` con el secreto de la app (fuentes J-3).
   - Esto implica que **el secreto de la app que MAI necesita es el mismo que guarda la credencial de n8n «MAI 1 OAuth account»**, porque es la misma app.
5. **Al desactivarse, el trigger de WhatsApp de n8n borra la suscripción general de la app.** Llama a `DELETE /{app}/subscriptions`, con el objeto `whatsapp_business_account`. Al activarse, vuelve a registrar su propia URL. Esto define cómo se hace el cambio sin riesgo (sección 5).
6. **La entrada nativa de Meta que MAI ya tiene descarta los mensajes de remitentes identificados solo por BSUID**: exige que el remitente tenga forma de teléfono. **207 de las 724 conversaciones de Gallery usan BSUID.** El envío nativo tampoco sabe enviar a un BSUID. Ambas cosas tienen que corregirse antes de atender a Gallery.
7. **La entrada nativa no hace lo mismo que el registro que usa n8n.** Además de lo que ya señalaba la fase 0 (pipeline, atribución, origen, nombre de usuario), la entrada nativa:
   - crea contactos aunque el módulo CRM esté apagado;
   - suma un contador de mensajes que el camino de n8n no suma;
   - cuando escala, **no envía el correo de alerta ni el evento `conversation.escalated`**.
8. **El dueño de una conversación se decide de tres formas distintas en unos 30 lugares del código**, y la mitad no ve las conversaciones nativas. Por ejemplo, la ficha del contacto, la devolución automática al bot y la reasignación cuando se elimina a un agente (apéndice F).
9. **Meta cobra los mensajes de servicio desde el 2026-10-01.** Hay un tramo gratuito de 1.000 por número al mes. Si la cuenta de mensajería no tiene medio de pago, **los mensajes que superan ese tramo no se entregan**. Gallery envía unos 1.300 mensajes del bot al mes. Esto pasa hoy con n8n igual que pasará con el motor (pregunta 17.1).
10. **n8n llama a OpenAI por la API «Responses»** con `gpt-5.6-luna`, herramientas no estrictas y 2 reintentos (leído de una llamada guardada). Ese modelo sigue publicado por OpenAI y no está marcado como obsoleto. Precio por millón de tokens: 0,20 USD de entrada, 0,02 USD de entrada en caché y 1,20 USD de salida.
11. **La versión v25.0 de la API de Meta sigue vigente** hasta el 2028-07-29. La actual es v27.0.
12. **(Corrección de la 3.4-0, 2026-12-10.) El bot de Gallery procesa los botones del recordatorio desde el 2026-12-07** (versión `136f9643`, 65 nodos). Lo que este documento decía (§9.1: «no se procesa ni se descarta») ya no describe a Gallery.
    - Un «Confirmo» confirma la cita y envía un texto fijo, **por un camino sin comprobación de modo**.
    - Un «Necesito cambiarla», o un «Confirmo» rechazado, pasa al agente con el contexto de la cita.
    - Detalle y cifras: `saas-0`, sección 12. Cómo queda el puente: §5.3. Qué hace el motor: §9.1.

---

## 1. Resumen: qué va a existir

**Un solo motor dentro de MAI atiende el WhatsApp de todos los clientes.** Cada cliente se distingue solo por su configuración y su conexión de WhatsApp. El recorrido de un mensaje queda así:

```mermaid
flowchart LR
  M[Meta] -->|webhook firmado| E[Entrada única<br/>MAI web]
  E --> R[Registro único del mensaje<br/>Inbox, contacto, pipeline, atribución]
  R --> Q[Cola por conversación<br/>un turno a la vez]
  Q --> A[Agente<br/>modelo + herramientas internas]
  A --> S[Salida única<br/>envío por la conexión del cliente]
  S --> M
  H[Humano en el Inbox] --> S
  T[Recordatorios] --> S
  A --> L[(Registro de turnos<br/>costos, errores, tiempos)]
  L --> P[Pantalla de turnos<br/>y alertas]
```

**Las piezas, en palabras simples:**
- **Conexión de WhatsApp por cliente.** La agencia pega una vez el token, el id de la cuenta y el id del número. MAI comprueba que puede leer y enviar antes de aceptarla. Más adelante, el botón «Conectar WhatsApp» (Embedded Signup) llenará ese mismo registro.
- **Entrada única.** Una sola dirección recibe todo lo que Meta envía: verifica la firma, descarta duplicados, identifica al cliente por el número y registra el mensaje.
- **Conversación.** Atiende un turno a la vez por chat y espera 7 segundos para agrupar mensajes seguidos, como hoy. Las reglas que hoy salen de una carrera entre ejecuciones paralelas de n8n pasan a ser reglas explícitas y probadas.
- **Agente.** El mismo modelo de hoy, con los mismos ajustes, llamado desde MAI. Las 13 herramientas pasan a ser llamadas internas a la agenda y al CRM, sin pasar por internet.
- **Configuración en cuatro capas.** El núcleo y el paquete de barbería los mantiene MAI. Los datos del negocio ya viven en MAI. La personalidad y los pasos de la conversación los elige el cliente. MAI arma el prompt; nadie lo escribe a mano.
- **Registro de turnos.** Por cada respuesta queda qué escribió el cliente, qué hizo el bot, qué contestó, cuánto tardó, cuánto costó y por qué falló, si falló.
- **Alertas.** Un envío fallido, un turno atascado, una conexión rota o un silencio raro le llegan a una persona.
- **Interruptor por cliente: n8n, sombra o MAI.** Volver atrás toma minutos.

**Para Gallery no cambia nada hasta el día del cambio.** Ese día la conversación sigue en los mismos hilos del Inbox, con el mismo historial. Si algo sale mal, se vuelve a n8n en minutos sin perder mensajes (sección 5).

### Decisiones que necesitan al líder de producto

| # | Decisión | Recomendación | Sección |
|---|---|---|---|
| D1 | Qué hace el bot si llega un mensaje con mucho retraso (caída prolongada) | Responder si tiene menos de 60 min; si no, pasar a una persona con aviso interno | 6.6 |
| D2 | Qué ve el cliente si el modelo falla después de los reintentos | Nada (como hoy), pero la conversación pasa a una persona y alguien recibe una alerta | 7.4 |
| D3 | Rastreo de errores y vigilancia externa | Sentry para errores técnicos y un monitor externo gratuito que vigile la salud; las alertas de negocio se hacen dentro de MAI | 12 |
| D4 | Pruebas automáticas con conversaciones reales saneadas | Sí: unas 50 conversaciones reales, saneadas, que una persona revisa antes de guardarlas | 14.5 |
| D5 | Lista cerrada de motivos de escalamiento | Aprobar los 14 motivos propuestos | 8.4 |
| D6 | Las 7 contradicciones del prompt | Aprobar los fallos propuestos; se aplican **después** del cambio, en la versión 2 | 8.5 |
| D7 | Cliente que vuelve, con varias sedes | El bot propone la sede de siempre y pide confirmarla; nunca la asume en silencio | 8.1 |
| D8 | Medios de pago | Confirmar que los 6 medios activos de Gallery en MAI son los que de verdad acepta; si es así, el bot los lee de MAI | 8.3 |
| D9 | Audio que no se pudo transcribir | El bot pide amablemente que lo escriba | 9.4 |
| D10 | Cuánto tiempo se guardan imágenes y audios | 180 días; la transcripción se guarda junto al mensaje | 9.5 |
| D11 | Modo sombra antes en el plan | Adelantarlo a justo después de pasar la repetición (fase 3), en paralelo con las fases 4 y 5 | 16.3 |
| D12 | Tope de uso por cliente | 30 turnos por hora por conversación y un presupuesto diario por cliente; al pasarlo, el bot calla y avisa | 13.5 |

---

## 2. Un solo camino de entrada y uno de salida

MAI ya tiene, apagadas, varias piezas para hablar con Meta directamente. El diseño las aprovecha para que al final haya **una sola forma de que un mensaje entre y una sola de que salga**.

| Pieza que ya existe | Qué se hace con ella | Por qué |
|---|---|---|
| **Entrada nativa** (`/api/inbox-channels/meta`): firma de Meta, límite de tamaño, deduplicación | **Se reutiliza como la entrada única**, con cambios: acepta remitentes con BSUID, guarda los datos de archivos, botones, anuncio y nombre de usuario, y registra con el registro único | Su base es sólida (firma sobre los bytes crudos, deduplicación por wamid, 503 ante fallos para que Meta reintente). Le falta paridad con el camino de n8n. |
| **Registro de n8n** (`POST /api/handoff/v1/messages`) y sus efectos | Sus efectos se extraen a **una sola función interna de registro** que usan los dos caminos. La ruta sigue viva para n8n hasta la fase 7. | Hoy la paridad está repartida: n8n tiene los ganchos (pipeline, atribución, origen, nombre de usuario) y la entrada nativa no. Con una sola función ya no pueden diferir. |
| **Envío nativo** (`sendText.ts`) y **envío de plantillas** (`inboxTemplates/meta.ts`) | **Se reutilizan como la salida única**, ampliadas: envío a BSUID, «visto» con «escribiendo», plantillas para recordatorios y, después, archivos | Ya tienen la regla correcta: registrar «enviando» antes, un solo intento, nunca reenviar si el resultado es incierto, y conciliar con los avisos de entrega. |
| **Cuentas de canal** (`inbox_channel_accounts`) | **Pasan a ser la «conexión de WhatsApp por cliente»**, con columnas nuevas: origen (manual o automático), tipo de conexión, desvío de webhook y salud | Ya guardan el token cifrado, la WABA, el número y el estado, y ya pueden llenarse con Embedded Signup. |
| **Conexión de plantillas de solo lectura** (WA-1, `whatsapp_meta_connections`) | Sigue funcionando hasta la fase 7. Desde la fase 4, el catálogo de plantillas se lee con el token de la conexión si existe. Después queda como historial. | El token de la conexión ya puede leer plantillas. Tener dos tokens por cliente sobra. |
| **Embedded Signup** (`signup.ts`, `channelActions.ts`) | **Se conserva, apagado.** Se ajusta para que termine en la misma función de guardado que la conexión manual. | Así el motor nunca sabe de dónde salió la conexión. |
| **Coexistencia** (`coexistence*.ts`) | **Queda dormida**, salvo tres cosas que hoy viven ahí pero valen para todos: los avisos de desconexión, las ediciones y borrados de mensajes, y los mensajes «no soportados». Esas pasan a la entrada principal. | No se construye coexistencia ahora, pero tampoco se rompe (sección 4.6). |
| **Asistente nativo (prototipo)** | **Se retira el tramo n8n**: el aviso a n8n, las rutas `/api/native-assistant/v1/jobs/*`, la clave de motor y el workflow de n8n. **Se reaprovechan sus patrones**: cola con arriendo, reemplazo por mensaje nuevo, topes por cuenta y el diseño del libro de uso. Sus tablas quedan sin uso y se retiran en la fase 7. | Llamaba al modelo desde n8n y solo tenía herramientas de lectura. En producción tiene 0 cuentas y nunca estuvo vivo, así que no hay nada que migrar. |

**Recomendación sobre el prototipo: tablas nuevas para el motor, no reutilizar las del prototipo.** Las tablas del prototipo tienen columnas y límites hechos para n8n (id de ejecución de n8n, conexión de n8n, máximo 2 llamadas al modelo por regla de la base de datos). Adaptarlas costaría más migraciones que crear tablas limpias, y dejaría nombres engañosos. El costo de tablas nuevas es una migración más en la fase 2.

**El estado final queda así:**
- **Entrada:** `/api/inbox-channels/meta` → registro único → cola.
- **Salida:** el módulo de envío de MAI, para el bot, los humanos y los recordatorios.
- **Retirados en la fase 7:**
  - el registro desde n8n (`/api/handoff/v1/*`);
  - las APIs de máquina que hoy usa el bot;
  - el webhook de respuesta humana;
  - los destinos de salida que apuntan a n8n;
  - la ingesta de ejecuciones.

  Todo eso se desactiva, no se borra. Las ejecuciones guardadas quedan como historial.

El detalle de módulos y archivos está en el apéndice B.

---

## 3. Identidad y dueño de las conversaciones

### 3.1 Los hilos de Gallery continúan

Hoy cada conversación se identifica por tres cosas:
- el tenant;
- un «espacio de nombres», que es el id del workflow de n8n (`QgFYQ30VWaup56zH`);
- el identificador del cliente en WhatsApp: el `wa_id` o, si no hay, el BSUID.

Las conversaciones nativas usan otro espacio de nombres (`inbox-channel:<cuenta>`).

**El diseño: cada conexión de WhatsApp guarda el espacio de nombres de sus hilos.**
- La de Gallery lleva `QgFYQ30VWaup56zH`.
- Una conexión nueva lleva `inbox-channel:<cuenta>`, como ya hace la entrada nativa.

La entrada única busca o crea la conversación con esa clave. Así, cuando el mensaje de un cliente de Gallery llegue por MAI, cae **en el mismo hilo** donde n8n lo habría puesto. No se parte nada, no se duplica nada y la clave única de la tabla no cambia.

**La regla del identificador se copia exactamente de n8n: `wa_id` si viene, si no `user_id`.** La entrada nativa hoy usa el campo `from`; se cambia a la misma regla de n8n. Una prueba compara las dos reglas con los 5.689 eventos reales guardados.

### 3.2 Cada conversación sabe de qué cliente es

Se agregan tres columnas a las conversaciones, todas opcionales al principio:
- **el cliente dueño**;
- **la conexión de WhatsApp**;
- **la sede elegida** (sección 8.1).

Se pasa a un solo dueño en cuatro pasos, cada uno en su propio PR:

1. **Un solo «resolvedor» de dueño.** Una sola pieza de código responde «¿de quién es esta conversación?». Mira, en este orden: la columna nueva, el vínculo nativo y, por último, la fila de workflow sincronizada (la regla de hoy). Los unos 30 lugares que hoy deciden el dueño por su cuenta pasan a usarla (lista completa en el apéndice F).
   - **Para los datos actuales el resultado es idéntico.** Una prueba lo comprueba conversación por conversación en una copia de producción: el dueño nuevo es igual al viejo en el 100 % de los casos.
   - Como efecto, se corrigen los lugares que hoy no ven las conversaciones nativas: la ficha del contacto, la devolución automática y la reasignación de agentes.
2. **Rellenar la columna nueva** en todas las conversaciones existentes, con un script que el operador corre con su visto bueno. Las 724 de Gallery quedan con su cliente. Las conversaciones ambiguas se listan y no se adivinan.
3. **Cada lugar que crea conversaciones pone el dueño al crearlas.** Son 7 lugares en total: la entrada, el registro de n8n, los escalamientos, la calificación, la reserva, el registro del recordatorio y la coexistencia.
4. **En la fase 7**, cuando ya no quede ninguna conversación sin dueño, el resolvedor puede ignorar la regla vieja de workflows. Nada se borra: las filas de workflow siguen ahí como historial y como respaldo.

**Mientras conviven los dos mundos,** el resolvedor responde igual para una conversación creada por n8n que para una creada por el motor. Todos los lectores (Inbox, ficha, tareas, costos, tablero de valor, pipeline, salidas) leen a través de él y no necesitan saber quién atiende.

### 3.3 Lo que cambia según quién atiende, y por qué no depende del vínculo

Hay dos comportamientos de hoy que dependen de si una conversación está vinculada a una cuenta de Meta:
- **El compositor del Inbox.** Si la conversación está vinculada, envía por Meta; si no, por el webhook de n8n.
- **La devolución automática.** Excluye las conversaciones vinculadas a Meta.

Si se vinculara el hilo de Gallery a su conexión antes de tiempo, las respuestas humanas dejarían de salir por n8n y la devolución automática se apagaría para Gallery.

**Diseño: esas decisiones pasan a depender del interruptor del cliente (sección 15), no del vínculo.**
- Con el interruptor en **n8n**, las respuestas humanas salen por el webhook de n8n, aunque exista la conexión.
- Con el interruptor en **MAI**, salen por la conexión.
- La devolución automática deja de excluir las conversaciones nativas. Solo excluirá, más adelante, las de coexistencia mientras el negocio escribe desde su celular.

### 3.4 Cómo se vuelve atrás

Los dos caminos escriben en **el mismo hilo**. Volver a n8n no deja nada huérfano:
- Las columnas nuevas siguen llenas. No molestan y n8n no las lee.
- Las citas siguen apuntando a la misma conversación (`source_conversation_id`).
- Las oportunidades también, así que el barrido de «perdidas» no se confunde.
- Los mensajes que el motor envió quedan en el hilo con remitente `bot`, y n8n los ve en su historial a través de `/context`.

---

## 4. La conexión de WhatsApp de cada cliente

### 4.1 Qué es

Es un registro por número de WhatsApp de un cliente. Sus campos, en lenguaje simple:
- de qué cliente es;
- el id de la cuenta de WhatsApp (WABA) y el id del número;
- el token de envío, **cifrado**, más sus 4 últimos caracteres para reconocerlo;
- **cómo se creó:** manual o con Embedded Signup;
- **el tipo:** «solo API» o «coexistencia»;
- el espacio de nombres de sus hilos;
- **a dónde llegan sus mensajes:** a la URL general de la app o con desvío al número;
- el estado y la última comprobación de salud;
- el nombre verificado, la calidad y el número visible.

Es la tabla de cuentas de canal que ya existe, con columnas nuevas (apéndice A). Un número solo puede pertenecer a un cliente; esa regla ya existe.

### 4.2 Qué ingresa la agencia

Antes de ingresar nada, el dueño del negocio (en Gallery, Mike) **comparte su cuenta de WhatsApp con el portafolio de MAI** en su Business Suite: Configuración → Cuentas → Cuentas de WhatsApp → Asignar socio. Lo repite para la cuenta de mensajería.

Después, en MAI, la agencia:
1. Asigna el usuario de sistema de MAI a esa cuenta.
2. Genera un token con los permisos `whatsapp_business_management` y `whatsapp_business_messaging`.
3. En la página de conexión del cliente pega tres cosas: **el token, el id de la WABA y el id del número**.

Los pasos en Meta están en el apéndice J-6. **NO CONFIRMADO:** si la app necesita «acceso avanzado» aprobado por Meta para operar la WABA de otra empresa (ver 5.1). Hoy funciona, porque el bot ya opera la WABA de Gallery, que es del cliente.

### 4.3 Cómo se valida al guardar

La conexión no se acepta hasta probar que puede leer y enviar. MAI hace las comprobaciones en este orden y muestra cada resultado con una marca verde o roja:

1. **El token es válido, es de la app de MAI y es de un usuario de sistema.** Se revisa con `debug_token`. También se guarda cuándo caduca: algunos tokens no caducan y otros duran 60 días.
2. **Tiene los dos permisos y cubren esta WABA.**
3. **El número pertenece a esa WABA y está activo.** Debe estar `CONNECTED`, en `CLOUD_API`, y se lee su calidad. Si el número usa la app de WhatsApp Business (coexistencia), se rechaza por ahora con un mensaje claro.
4. **La app de MAI está suscrita a la WABA.** Si no lo está, MAI ofrece un botón «Suscribir». Gallery ya está suscrita.
5. **Prueba de lectura:** se lee la lista de plantillas.
6. **Prueba de envío:** la agencia indica un teléfono propio de prueba y MAI le envía un mensaje real.
   - Si ese teléfono escribió al número en las últimas 24 horas, se envía un texto.
   - Si no, se envía una plantilla aprobada que la agencia elige.
   - **Ese envío no queda en el Inbox del cliente**, solo en el historial de la conexión.

Si los pasos 1 a 5 salen bien, el token se guarda cifrado y la conexión queda «comprobada, falta envío». Cuando el paso 6 sale bien, queda «lista para enviar». Pasa a «conectada» cuando llega el primer mensaje firmado de Meta a MAI para ese número. En Gallery eso solo ocurre el día del cambio (sección 5).

### 4.4 Cómo se guarda el secreto

El token se guarda cifrado igual que los demás secretos de MAI (AES-256-GCM con la clave del servidor). El diseño además:
- **guarda una versión de la clave en cada token cifrado nuevo,** para poder rotar la clave en el futuro (hoy no se puede);
- **nunca muestra el token completo:** solo los 4 últimos caracteres;
- **nunca lo escribe en registros ni en mensajes de error**;
- **lo descifra solo** en el momento de enviar o de comprobar la salud;
- **firma cada llamada a Meta** con `appsecret_proof`.

### 4.5 Cómo se detecta una conexión rota

| Señal | Cómo se detecta | Qué pasa |
|---|---|---|
| **Token revocado o caducado** | Error 190 o 200 de Meta al enviar, o la comprobación diaria con `debug_token` | La conexión pasa a «requiere atención». El bot deja de enviar en ese número, la conversación pasa a una persona, llega una alerta a la agencia y aparece un aviso en el Inbox del cliente. |
| **Token por caducar** (tokens de 60 días) | Comprobación diaria | Aviso 7 días antes |
| **Número desconectado, calidad roja o límite de envío** | Comprobación cada 6 horas del estado del número y errores al enviar (131048, 131056, 368) | Alerta; si el número está desconectado, «requiere atención» |
| **Cambió a dónde llegan los mensajes** | El vigía revisa el desvío y la suscripción cada 5 minutos | Alerta inmediata (sección 5.4) |
| **Silencio raro** | No llega ningún mensaje durante 2 horas en horario de atención, para un cliente que normalmente recibe | Alerta a la agencia |

Los avisos de Meta sobre la cuenta (`account_update`) y sobre plantillas **no siguen el desvío por número** (J-2): siempre van a la URL general de la app. Hasta la fase 7 esa URL es n8n, así que MAI no los recibe. Por eso las comprobaciones periódicas de arriba son la fuente principal de salud, y no esos avisos.

### 4.6 La configuración de Meta es global, y debe serlo

Hoy hay **una sola app de Meta para toda la instalación**, configurada con variables de entorno. Para un SaaS eso es lo correcto: todos los clientes se conectan a la app de MAI. Lo que cambia:
- **La configuración se parte en dos.**
  - Una **base**: id y secreto de la app, token de verificación y versión de la API. La necesitan la entrada y el envío.
  - Una **de Embedded Signup**: id de la configuración de signup. Hoy el código exige todas juntas, y eso impediría la conexión manual sin activar el signup.
- **Cada conexión guarda el id de la app a la que pertenece su token.** MAI rechaza un token de otra app, porque el secreto de la app es único.
- **Se usa la misma app que ya funciona, «MontserratAI Demos»**, para que el permiso de operar la WABA de Gallery no cambie. El secreto lo copia el operador desde el panel de Meta a las variables de Railway.

### 4.7 Lo que llenará Embedded Signup y lo que agregará la coexistencia

- **Embedded Signup** llenará el mismo registro, con origen «automático»: token, WABA y número. Además podrá registrar el número (con PIN) y suscribir la app. Después pasa por las mismas comprobaciones 1 a 6. El motor no nota ninguna diferencia.
- **La coexistencia** agregará:
  - el tipo de conexión «coexistencia» y la marca de número en la app de WhatsApp Business;
  - el historial importado, que se marca como importado y nunca dispara al bot;
  - los mensajes que el negocio envía desde su celular, que se guardan como mensajes del equipo y pausan al bot en esa conversación;
  - los contactos importados;
  - el límite de 20 mensajes por segundo;
  - la desconexión desde la app.

  El código para eso ya existe dormido. El diseño deja ya en el registro de la conexión los campos donde caben esos datos. La regla de «pausar al bot» usa el mismo interruptor de modo humano que ya existe.
- **El cambio del modelo de cuentas de Meta** (la WABA se parte en «cuenta de WhatsApp» y «cuenta de mensajería», con fases hasta 2028, J-1): el registro guarda los dos ids, y el segundo queda vacío hasta que Meta lo exija.

---

## 5. La entrada y el cambio de Gallery

### 5.1 Qué dice Meta sobre la app «sin publicar»

El panel de Meta muestra la app como **sin publicar**, y aun así atiende tráfico real. Esto es lo que dice la documentación (J-1):

- Una app en **modo desarrollo** solo entrega webhooks de pruebas, o de personas con un rol en la app. WhatsApp añade que «algunos webhooks no se envían» en modo desarrollo, sin decir cuáles. Recomienda pasar la app a modo «Live» para resolverlo.
- Para operar WABAs **de otra empresa**, las apps de socios necesitan **acceso avanzado**, aprobado en la revisión de apps, en los dos permisos de WhatsApp. Sin él, Meta devuelve el error 200.
- Hoy los mensajes de clientes reales de Gallery sí llegan, y el bot sí responde, en una WABA que es del cliente.

**Conclusión: NO CONFIRMADO por qué funciona.** Las tres explicaciones posibles son:
1. La app ya está en modo Live y «sin publicar» se refiere a otra cosa.
2. WhatsApp no aplica esa restricción a sus webhooks.
3. La relación de socio que comparte la WABA basta.

Lo confirma una persona en el panel de la app («Modo de la app», «Revisión de la app → Permisos y funciones», para ver si hay acceso avanzado) o el soporte de Meta para desarrolladores.

**El diseño no depende de cuál sea la explicación:** el motor usa la misma app, la misma relación de socio y los mismos permisos que ya funcionan. Lo único que cambia es la URL a la que se entrega un número. Lo que sí es un riesgo es dar de alta un segundo cliente antes de saberlo (pregunta 17.2).

### 5.2 Las opciones para desviar un solo número

La documentación de Meta (J-2) ofrece tres niveles, de mayor a menor prioridad:

| Nivel | Cómo se configura | Uso en este diseño |
|---|---|---|
| **Número** | `POST /{phone-number-id}` con `webhook_configuration.override_callback_uri` + `verify_token`. Se quita poniendo la URL en blanco. | **Este es el que se usa.** Mueve solo el número de Gallery, sin tocar el de MAI ni nada más. |
| **WABA** | `POST /{waba-id}/subscribed_apps` con `override_callback_uri` | No se usa: movería todos los números de la WABA. Hoy Gallery tiene uno solo, pero el nivel de número es más preciso. |
| **App** (URL general) | Panel de la app o `POST /{app-id}/subscriptions` con token de app | Es la de n8n hoy. Pasa a MAI solo en la fase 7. |

Condiciones que exige Meta:
- La app debe seguir suscrita a la WABA.
- El campo `messages` debe seguir suscrito a nivel de app.
- **Los avisos de plantillas y de cuenta no siguen ningún desvío**: van siempre a la URL general.
- **CONFIRMADO (2026-12-07, punto D de la 2.5):** Meta sí hace la comprobación (`hub.challenge`) contra la URL de desvío: llegó un GET a la entrada de staging 11 s después de poner el desvío del número de prueba, y la entrada respondió 200. El cambio se aplicó en menos de 10 minutos: el primer mensaje real ya llegó a staging y no a n8n. El procedimiento sigue esperando la confirmación leyendo la configuración antes de seguir.
- **El token de MAI no protege a Gallery:** el usuario del sistema de MAI alcanza todas las cuentas compartidas con la app, incluida la de Gallery. La protección está en el procedimiento: número fijo en el script, comparación de antes y después (`scripts/saas/test-number-override.sh`).

### 5.3 El cambio de Gallery

El cambio se hace en dos movimientos **separados y reversibles**:
1. **Quién contesta.** Es el interruptor de MAI. Es instantáneo.
2. **Por dónde entran los mensajes.** Es el desvío de Meta para el número.

Entre los dos hay un **puente**: mientras el interruptor está en MAI y los mensajes siguen llegando a n8n, n8n se vuelve un **retransmisor mudo**.

- **Cómo funciona el puente.** n8n registra cada mensaje en MAI y pregunta el modo de la conversación (sección 3.4 de `saas-0`). Con el interruptor en MAI, el registro, las consultas de modo y la lectura del contexto le responden a n8n **`human`**. Las **cuatro** comprobaciones del workflow de n8n fallan, así que n8n no contesta. A la vez, el registro dispara un turno del motor, que responde por la conexión de MAI.
- **Las cuatro comprobaciones** (corregido en la pieza 2.6, leídas de la exportación del workflow; antes este documento decía tres):

  | # | Nodo de n8n | Ruta de MAI | Condición para contestar |
  |---|---|---|---|
  | ① | «IF gate: ¿modo == bot?» | POST `/messages` | `conversation.mode \|\| "bot"` igual a `bot` |
  | ② | «IF re-check: ¿sigue en bot?», después de la espera de 7 s | GET `/mode` | `mode \|\| "bot"` igual a `bot` |
  | ③ | «Contexto listo para bot?», antes del agente | GET `/context` | `mode === 'bot'`, estricta, más versión, ids y `history_is_authorization` |
  | ④ | «Conserva control bot?», justo antes de enviar | GET `/mode` | `mode === 'bot'`, estricta |

  El agente vuelve a validar el contexto y lanza un error si `mode` no es `bot`.
- **Por qué lo cubre todo, y el detalle que importa.** Las comprobaciones ① y ② toman un modo **vacío o ausente** como `bot`. También ocurre cuando la llamada falla, porque esos dos nodos siguen con la salida normal ante un error. Por eso el puente responde un valor **no vacío** distinto de `bot`: `human`, que todo consumidor del contrato ya conoce. Nunca responde vacío ni nulo. Las comprobaciones ③ y ④ son estrictas, así que también las ejecuciones que estén en curso se callan en su siguiente comprobación.
- **Si MAI falla al responder.** Si la ruta da error o no responde, ① y ② dejan seguir a n8n. Por eso el puente nunca debe hacer fallar el registro: si no puede leer el interruptor, responde el modo real y contesta n8n. El motor de la 3.4 cancela su turno en ese caso (regla R5), para que conteste uno solo.
- **El quinto camino: «Confirmo» del recordatorio** (corregido en la 3.4-0; antes este documento decía que con el puente «n8n calla»).
  - Desde el 2026-12-07, el bot envía su texto fijo de confirmación **sin ninguna de las cuatro comprobaciones**: «Confirmar cita (recordatorio)» → «¿Cita confirmada?» (`statusCode === 200`) → envío.
  - Si `/confirm` respondiera 200 con el cliente en MAI, n8n respondería **y** el motor también.
  - **Decisión del operador (opción C):** mientras el puente está activo, `/confirm` **no confirma**.
    1. Guarda el toque (`assistant_reminder_taps`) y responde **202**.
    2. n8n toma su otra rama, que registra el toque por la comprobación ①. El puente responde `human` y n8n no envía nada.
    3. El registro queda enlazado al toque, y **el motor confirma** (la misma función compartida, `confirmAppointmentTool`) **y responde** según el modo de la conversación (§9.1).
  - Si el interruptor no se puede leer, `/confirm` confirma como siempre y contesta n8n.
  - En producción el puente no existe hasta la 3.4, así que nada cambia.
  - Una prueba (`n8nSendPaths`) falla si el workflow gana otro envío sin comprobación.
- **Nada se escribe en n8n.** El puente está hecho del lado de MAI, detrás del interruptor y apagado por defecto.

**Requisitos previos:**
- Una conexión de Gallery «lista para enviar».
- La revisión de la sombra y los plazos aprobados en el plan maestro. La corrección de la transición debe estar probada y publicada.
- Las respuestas humanas y los recordatorios funcionando desde MAI en la barbería de prueba.
- Una hora tranquila elegida. Los datos dicen que de 2 a 5 a. m. de Bogotá casi no hay mensajes.

| Paso | Qué se hace | Quién | Cuánto tarda | Mensajes que llegan durante el paso |
|---|---|---|---|---|
| C0 | Revisar el tablero: conexión verde, vigía verde, cola vacía, sombra en verde las últimas 48 h | Agencia (operador) | 5 min | Los atiende n8n, como siempre |
| C1 | **Interruptor de Gallery → MAI** | Agencia, en MAI | Inmediato | Mientras la conexión asociada a los hilos esté «Lista para enviar», n8n conserva las respuestas. Si ya está «Conectada», el motor responde. |
| C2 | **Mover entrada a MAI** y leer de vuelta el desvío del número | Agencia, con un botón | Depende de la propagación | La prueba de envío y el primer mensaje directo firmado y vigente habilitan el envío del motor. El mensaje se registra y verifica antes de decidir quién responde. Los reintentos comparten el mismo identificador. Las comprobaciones de n8n respetan al responsable del último mensaje del cliente, incluidos los botones. |
| C3 | Desde un teléfono de la agencia, escribir al número de Gallery | Agencia | 1 min | El mensaje llega firmado a MAI → la conexión pasa a «conectada» → queda confirmado que la entrada directa funciona |
| C4 | Vigilar 60 minutos: respuestas, tiempos, alertas | Agencia | 60 min | Normal |

Duración total: unos 15 minutos de trabajo, más una hora de vigilancia. **Gallery no ve ninguna interrupción.** En los minutos del cambio, una respuesta puede tardar unos segundos más.

**Volver a n8n.** Los mismos pasos al revés. **El orden importa**, porque así ningún mensaje queda sin respuesta:

| Paso | Qué se hace | Quién | Cuánto tarda | Mensajes que llegan durante el paso |
|---|---|---|---|---|
| V1 | **Devolver entrada a n8n** y confirmar la ruta | Agencia, con un botón | Depende de la propagación | Con la conexión pendiente contesta n8n. Si ya se verificó, el motor responde por el puente hasta V2. |
| V2 | **Interruptor de Gallery → n8n** | Agencia | Inmediato | n8n vuelve a contestar. Los turnos del motor en curso comprueban el interruptor justo antes de enviar y se cancelan. |

Si no hay tiempo para nada, **basta con V2 para que vuelva a contestar n8n** en los mensajes que lleguen por n8n. Los que lleguen todavía por el desvío quedan registrados en el Inbox sin respuesta del bot hasta completar V1. Por eso V1 va primero.

**n8n nunca se toca en todo el proceso.** Su workflow sigue activo y sin cambios, y por eso volver atrás siempre está a mano hasta la fase 7.

**Respuestas humanas y recordatorios** siguen al mismo interruptor:
- En MAI, salen por la conexión de MAI.
- En n8n, salen por los workflows de n8n.

Las plantillas y los datos de la cita son los mismos en los dos caminos.

### 5.4 Que n8n no se quede con la suscripción sin que nadie lo note

Hay tres riesgos:
1. **Que alguien active alguno de los tres workflows inactivos** de n8n que tienen trigger de WhatsApp. Al activarse, cambian la URL general de la app a la suya. El desvío por número tiene prioridad, así que Gallery seguiría entrando a MAI, pero el número demo de MAI y los avisos de cuenta irían a otro sitio.
2. **Que alguien desactive cualquier workflow con trigger de WhatsApp**, incluido el bot. n8n borra la suscripción general de la app a WhatsApp. Lo más probable (NO CONFIRMADO en la documentación) es que eso **corte todas las entregas**, también las desviadas, porque Meta exige que el campo `messages` siga suscrito a nivel de app.
3. **Que alguien quite el desvío** desde otra herramienta.

Las protecciones del diseño son tres:
1. **Una regla operativa escrita** en la guía del cambio: hasta la fase 7 no se activa, desactiva ni edita ningún workflow de n8n con trigger de WhatsApp. En la fase 7 hay un procedimiento propio para hacerlo (apéndice D).
2. **Un vigía en MAI** que revisa cada 5 minutos dos cosas:
   - el desvío de cada número movido;
   - la suscripción de la app a cada WABA.

   Con el secreto de la app ya cargado, también revisa la suscripción general de la app: URL y campos. Si algo cambia, salta una **alerta inmediata**. Junto con la alerta de silencio raro, en el peor caso nadie pasa más de unos minutos sin enterarse.
3. **Un botón de reparación en MAI**: «Restaurar entrada». Vuelve a poner el desvío y, desde la fase 7, también la suscripción general.

### 5.5 La barbería de prueba

Usa el número de MAI **`1079483095237963`** (pregunta 17.5): está en la misma app, `CONNECTED` y hoy entregado a n8n, que no tiene ningún cliente real en él. Con el desvío por número se lo puede mover solo a él, sin tocar a Gallery:
- **En staging:** desvío a la URL de staging. La salida en staging solo permite Meta y OpenAI para esa conexión y para teléfonos de prueba en lista (sección 13.6).
- **En producción:** desvío a la URL de producción, con un cliente de prueba propio. Ya existe un cliente «Demos» con una sede, dos profesionales y un servicio, que puede servir.

---

## 6. La conversación: un turno a la vez, con reglas explícitas

### 6.1 La idea

Hoy cada mensaje abre una ejecución de n8n, y varias ejecuciones compiten entre sí: la tabla de espera en Supabase, los 7 segundos y las dos preguntas de «¿sigo siendo el último?». El motor reemplaza esa carrera por **una fila de turnos por conversación, con una regla: nunca hay dos turnos corriendo a la vez para el mismo chat**.

### 6.2 Las reglas

| # | Regla | Equivale a lo que hace hoy n8n |
|---|---|---|
| R1 | **Agrupar.** Cada mensaje de texto del cliente deja un turno «en espera» que vence 7 s después. Si llega otro mensaje antes, el vencimiento se corre a 7 s desde el nuevo. | La espera de 7 s y «¿sigo siendo el último?» |
| R2 | **Uno a la vez.** Un turno vencido se toma solo si no hay otro corriendo en esa conversación. Lo garantiza la base de datos con un índice único, no una convención. | No existía: era la causa de las dos respuestas seguidas |
| R3 | **Qué recibe el modelo.** El último mensaje del cliente va como mensaje actual, y los anteriores de la ráfaga como historial. Los límites del historial son los mismos de hoy: 50 mensajes, 2.000 caracteres por mensaje y 24.000 en total. | Idéntico, incluido el detalle de que el modelo ve solo el último mensaje como actual |
| R4 | **Visto y «escribiendo».** Al tomar el turno se marca como leído el último mensaje, que marca también los anteriores, y se activa «escribiendo». Si el turno dura más de 20 s, se renueva, porque Meta lo apaga a los 25 s. | Hoy cada mensaje recibe su «visto» a los 7 s de llegar; ahora todos lo reciben juntos al empezar la respuesta. El cliente ve lo mismo. |
| R5 | **Quién atiende, tres veces.** Al tomar el turno, durante la generación, justo antes de enviar. Si la conversación deja de estar en modo bot, o el interruptor del cliente deja de estar en MAI, el turno se cancela sin enviar. | Las cuatro comprobaciones de hoy (5.3) caben en estos tres momentos, pero todas estrictas: si no se puede leer el modo, no se responde. Hoy dos de las cuatro suponen «bot» si el modo llega vacío o si falla la consulta. |
| R6 | **Punto de confirmación.** Antes de enviar, en una sola transacción con la conversación bloqueada, se comprueba: «¿llegó un mensaje del cliente después del último que vio este turno?». Si llegó, el turno se descarta y el turno nuevo responde todo. Si no, se marca «enviando» y se envía. | Igual que «Descartar: la responde la ejecución nueva» |
| R7 | **Lo que llega después de confirmar** abre un turno nuevo, que ya ve en su historial la respuesta enviada. Así deja de existir el hueco de hoy, donde dos ejecuciones responden a lo mismo (82 casos en el Inbox). Solo puede haber dos respuestas seguidas si el cliente escribió algo nuevo entre ellas. | Cierra el hueco conocido |
| R8 | **Orden.** Los mensajes se ordenan por la hora de Meta y, si empatan, por orden de llegada. | Hoy, por id del buffer |
| R9 | **Duplicados.** Un mensaje con el mismo wamid se registra una sola vez, venga por la entrada directa o por el puente de n8n. Un duplicado no abre turno ni corre la espera. | Hoy no se deduplicaba en n8n; en datos aparece 1 caso |
| R10 | **Lo que no es texto.** Con los archivos apagados, imágenes, audios y botones se registran en el Inbox, pero **no abren turno ni corren la espera**. Para el bot es como si no hubieran llegado, igual que hoy. | Igual para el bot; mejor para el Inbox |

### 6.3 Caídas y reinicios

- **Arriendo de 120 s.** El proceso que toma un turno lo renueva cada 30 s. Si el proceso muere, otro retoma el turno cuando vence el arriendo, siempre que todavía **no se hubiera marcado «enviando»**. Se permiten 3 intentos y luego el turno falla con alerta.
- **Repetir un turno a medias es seguro:**
  - una reserva usa la clave de idempotencia (el wamid del último mensaje), así que no se duplica;
  - un escalamiento repetido no hace nada si la conversación ya pasó a persona;
  - las lecturas no tienen efectos.
- **Si el proceso muere después de «enviando»,** el resultado es incierto. **No se reenvía nunca**, para no mandar dos veces, y se marca «sin confirmar» con alerta. El aviso de entrega de Meta lo resuelve después: «enviado», «entregado» o «fallido».

### 6.4 Tamaño

| | Hoy (pico observado) | Diseño |
|---|---|---|
| Mensajes de clientes por minuto | 6 | — |
| Conversaciones activas en el mismo minuto | 3 | — |
| Ejecuciones de n8n por minuto | 16 | — |
| Turnos en paralelo | — | 10 por instancia (ajustable) |
| Turnos por minuto | — | ~60 por instancia, con turnos de unos 10 s |
| Tope por cliente | — | 5 turnos en paralelo, para que un cliente con mucho tráfico no frene a los demás |

- Con una sola instancia, el diseño absorbe unas **10 veces el pico de hoy**. Se crece agregando instancias: la cola admite varios procesos sin coordinarse entre sí.
- El límite de OpenAI para `gpt-5.6-luna` en el nivel inicial (5.000 peticiones por minuto) queda muy lejos.
- Las conexiones a la base de datos se fijan explícitamente (hoy usan el valor por defecto).
- **El motor corre como un servicio propio de Railway** («Engine»), separado de la ingesta y de las salidas. Así un problema en otra parte no frena las respuestas, y se puede escalar por separado. Cuesta un servicio más en Railway, del orden de 5 a 10 USD al mes. NO CONFIRMADO el precio exacto, que depende del uso.

### 6.5 Meta de tiempo de respuesta

Hoy, desde el último mensaje del cliente: **mediana de 16,9 s y percentil 95 de 27,5 s**. Incluye la espera fija de 7 s.

| Mientras dura la equivalencia (se conservan los 7 s) | Mediana | Percentil 95 |
|---|---|---|
| Meta | **≤ 15 s** | **≤ 25 s** |

- La mejora viene de quitar las 10 a 12 llamadas por internet entre n8n y MAI de cada turno. NO CONFIRMADO cuánto se gana: lo medirá el modo sombra.
- **Alerta** si el percentil 95 pasa de 40 s durante 15 minutos.
- Bajar la espera de 7 s es una decisión de producto para después del cambio: cada segundo menos son más respuestas a medias.

### 6.6 Mensajes muy atrasados (decisión D1)

Después de una caída, el motor puede encontrar mensajes de hace mucho. Hoy n8n respondería cuando fuera.

**Recomendación:**
- Responder normalmente si el mensaje tiene menos de 60 minutos.
- Si es más viejo, no responder con el bot: pasar la conversación a una persona con la nota «el bot no pudo responder a tiempo» y una alerta.

El motivo es que una respuesta automática dos horas tarde, con horarios que ya no son válidos, hace más daño que una persona que retoma la conversación.

---

## 7. El agente y sus herramientas

### 7.1 La llamada al modelo

- **Detrás de una interfaz de proveedor.** El motor habla con «un modelo» a través de una sola interfaz: instrucciones, mensajes, herramientas y ajustes entran; texto, llamadas a herramientas y uso de tokens salen. La primera implementación es OpenAI. Cambiar de proveedor después sería escribir otra implementación de esa interfaz, sin tocar el motor.
- **Fijado a lo de hoy mientras dura la equivalencia:**
  - modelo `gpt-5.6-luna`;
  - esfuerzo de razonamiento «medio»;
  - **API Responses**, la misma que usa n8n;
  - herramientas no estrictas, como hoy;
  - el resto con los valores por defecto.

  El prompt de sistema va como instrucciones y el mensaje actual como entrada, en el mismo formato JSON de hoy. El orden (primero el prompt fijo, luego las herramientas) aprovecha la **caché automática** de OpenAI: la parte repetida cuesta una décima parte. Eso ya pasa hoy; la mayor parte del costo de Gallery son escrituras de caché.
- **Límites por turno:**
  - hasta **10 rondas de modelo y herramientas**. Es el valor por defecto del agente de n8n; NO CONFIRMADO en esta instancia, pero el máximo observado es 6;
  - **60 s por llamada al modelo**;
  - **120 s por turno** en total.

### 7.2 Límite de tasa de OpenAI

Si OpenAI responde 429 o 503:
- se respeta su `Retry-After` con un pequeño margen aleatorio;
- se hacen hasta 2 reintentos dentro del presupuesto del turno;
- un error de cuota o de facturación no se reintenta.

Hoy, 8 ejecuciones murieron así en octubre y el cliente no recibió nada.

### 7.3 Salida vacía

Si el modelo no devuelve texto, se envía el mismo texto de respaldo de hoy («Perdón, se me cruzaron los cables un segundo 🙈 ¿Me repites lo último?"). **Lo que se registra en el Inbox es lo que realmente se envió.** Hoy se registraba la salida vacía del modelo.

### 7.4 Si el modelo falla del todo (decisión D2)

Recomendación:
- **El cliente no recibe nada**, como hoy.
- La conversación **pasa a una persona** con el motivo «error técnico».
- **Llega una alerta.**

La alternativa sería enviar un texto fijo tipo «dame un momento». No se recomienda: es un comportamiento nuevo, y si el fallo es masivo enviaría ese texto a todos los clientes a la vez.

### 7.5 Las 13 herramientas, como llamadas internas

Hoy cada herramienta es una llamada HTTP de n8n a MAI. En el motor son **llamadas directas a las mismas funciones** que usan esas rutas.

Para lograrlo, la lógica que hoy vive dentro de las rutas web pasa a un módulo compartido. Esa lógica incluye:
- el formato compacto y la etiqueta de precio;
- las ventanas de inicio y la explicación de disponibilidad;
- la resolución de nombres de servicio, profesional y hora;
- las pistas de horas cercanas.

Ese módulo lo usan las rutas (mientras viva n8n) y el motor. **Así no puede haber dos versiones de la verdad.** Pruebas de contrato comparan la respuesta de cada ruta antes y después del cambio.

| Herramienta | Función interna | Qué hay que conservar |
|---|---|---|
| `ver_servicios` | `listBookableServicesForSite` + formato de precio | Solo los destacados si los hay; la etiqueta de precio exacta |
| `buscar_cliente` | `findContactIdsByIdentity` + ficha compacta | Teléfono o BSUID según la regla de identidad |
| `ver_disponibilidad` y `ver_disponibilidad_barbero` | `prepareAvailability` + `computeAvailability` + la vista de rangos y la explicación | Tope de 45 días; el error de profesional que no hace el servicio; **los rangos de inicio y el formato compacto, idénticos** |
| `ver_estado_artista` | `explainStaffStatus` | Los mensajes públicos en español, idénticos |
| `ver_barberos` | `listStaff` / `listStaffForService` | Solo datos públicos; mismo orden |
| `agendar_cita` | `createAppointment` | **Idempotencia** con el wamid del último mensaje del turno; vínculo a la conversación (`source_conversation_id`); los efectos que ya hace la función (contacto, consentimiento, origen, evento de salida, pipeline) |
| `ver_mis_citas` | `listAppointments` | Solo las citas activas del remitente |
| `cancelar_cita` | `resolveAppointmentTarget` + `transitionStatus` | Gancho del pipeline (la venta vuelve a «calificado»); evento de salida «cancelada por el bot» |
| `reprogramar_cita` | `resolveAppointmentTarget` + `rescheduleAppointment` | Misma sede; evento de salida con la hora anterior |
| `guardar_datos_cliente` | `resolveContactByIdentity` + `updateContact` + consentimiento | Que el nombre de perfil **no** se tome como nombre declarado |
| `marcar_calificado` | `qualifyFromBot` | Una vez por turno; si falla, se sigue la conversación normal |
| `escalar_a_humano` | `transitionMode` (bot → pendiente), **más el correo de alerta y el evento `conversation.escalated`** | La entrada nativa de hoy no envía ni el correo ni el evento; el motor sí, como la ruta de n8n. El motivo pasa a la lista cerrada (8.4). |
| Base de conocimiento | — | **Se elimina** (decisión tomada). La reemplaza la sección «Sobre el negocio» del prompt (8.3). |

Las descripciones que ve el modelo se conservan **palabra por palabra** durante la equivalencia, porque son parte del prompt. Hay una excepción: el texto de `escalar_a_humano` que dice «no hay herramienta para cancelar», que se corrige en la versión 2.

**Los efectos del registro de mensajes** se conservan con la función de registro única (sección 2):
- crear el contacto si el CRM está encendido, más sus identidades;
- la atribución a anuncios (Gallery tiene 569 toques atribuidos);
- el origen del contacto;
- el nombre de usuario de WhatsApp;
- abrir o reabrir la oportunidad del pipeline;
- la marca de la ventana de 24 horas.

### 7.6 El valor «n8n» en el origen de las citas y en el actor

Hoy las citas del bot quedan con `origin = 'n8n'` y `created_by_type = 'n8n'`, y los cambios del bot con `actor_type = 'n8n'`. Lo leen al menos 12 lugares como «lo hizo el bot»: salidas, pipeline, canal preferido, tablero de valor, costos, agenda y la línea de tiempo del contacto.

| Opción | Costo | Problema |
|---|---|---|
| A. El motor sigue escribiendo «n8n» | Ninguno | Un nombre engañoso para siempre, en un SaaS que ya no usa n8n |
| B. Se agrega el valor «bot» y todos los lectores tratan «n8n» y «bot» igual; el motor escribe «bot» | Una migración que amplía tres reglas de la base de datos, y unos 12 lectores con una función común «¿es el bot?» | Más trabajo ahora |

**Recomendación: B, hecha en la fase 3 antes de que el motor escriba su primera cita.** La historia queda con «n8n», lo nuevo con «bot», y los reportes los suman. Se hace antes para que nunca exista una cita del motor que algún lector no reconozca.

---

## 8. La configuración en cuatro capas

### 8.0 Cómo queda armada

| Capa | Dónde vive | Quién la cambia | Versiones |
|---|---|---|---|
| **Núcleo** | En el código de MAI: las reglas de turnos, herramientas, paso a humano, seguridad y formato, más las definiciones de herramientas | Desarrollo | Versionado en el repositorio («núcleo@1», «núcleo@2»…). Cada turno registra qué versión usó. |
| **Paquete de vertical** | En el código de MAI: vocabulario (profesional = «barbero o artista»), pasos por defecto, motivos de escalamiento activos y reglas propias de barbería (asesoría de estilo, preferencia de barbero) | MAI | «barbería@1». Estética y peluquería vendrán después como paquetes nuevos. |
| **Datos del negocio** | Las tablas de MAI: sedes, horarios, cierres, servicios, precios, profesionales, productos, medios de pago, promociones y anuncios | El cliente, en las pantallas que ya existen | Se leen en vivo en cada turno |
| **Personalidad y conversación** | Una tabla nueva de versiones de configuración por cliente: nombre del asistente, saludo, trato (tú o usted), emojis, pasos de la conversación, motivos de escalamiento activos y la sección «Sobre el negocio» | El cliente (o la agencia por él) | **Un borrador y una versión publicada.** Publicar valida y fija la versión. Volver atrás es publicar de nuevo una versión anterior. |

**Cómo se arma el prompt en cada turno.** En orden fijo y siempre igual para los mismos datos:
1. La identidad y el tono, desde la personalidad.
2. Las reglas del núcleo, con el vocabulario del paquete.
3. Los pasos de la conversación, generados a partir de la lista del cliente.
4. «Sobre el negocio».
5. Las reglas de anuncios y de conversación devuelta.
6. El calendario, en la zona horaria de la sede.
7. El horario y los cierres de la sede elegida.

Las herramientas van aparte, con sus descripciones del núcleo. Cada turno guarda la **huella** del prompt armado, la versión del núcleo, la del paquete y la de la configuración. Así cualquier turno se puede reconstruir después. El cliente nunca edita el prompt; edita su configuración.

**Gallery entra sin cambiar de comportamiento.** La versión 1 del núcleo es el prompt actual de Gallery partido en secciones, con huecos donde van los datos de cada cliente: nombre, saludo, dirección, eslogan, ejemplos de nombres y sede. La configuración «Gallery v1» llena esos huecos con los valores de hoy.

Una **prueba dorada** comprueba que el prompt armado es idéntico, carácter por carácter, al de hoy, con los mismos datos de fecha y sede. Las únicas diferencias permitidas, listadas y probadas en la repetición, son:
1. Se quita la herramienta de base de conocimiento, y la frase «Concepto, ubicación y políticas comerciales: base de conocimiento confirmada» pasa a remitir a «Sobre el negocio».
2. El `site_id` sale de los datos, no del texto.

Las correcciones del prompt (8.5) y los pasos configurables van en la **versión 2**, después del cambio, y cada una pasa otra vez la repetición.

### 8.1 Sedes

**Qué hace el motor:**
- **Con una sola sede activa,** la usa sin preguntar. Gallery tiene una.
- **Con varias,** «¿en qué sede?» es un paso temprano de la conversación. La sede elegida **se guarda en la conversación** y todo se lee para esa sede: servicios, profesionales, horarios, cierres, disponibilidad y citas.
- **Herramientas nuevas, solo con varias sedes:** `ver_sedes` (nombre, dirección, horario breve) y `elegir_sede`.

**Qué tiene hoy la agenda** (revisado en el código):
- Ya funciona por sede: los horarios, los cierres, la configuración de reservas, la disponibilidad, las citas y los profesionales. Cada profesional pertenece a una sola sede.
- Los servicios son del cliente, y cada sede activa los suyos con precio y duración propios.
- Las rutas de servicios, profesionales, estado, disponibilidad y crear cita exigen la sede.

**Qué falta:**

| Falta | Diseño |
|---|---|
| Un lugar donde guardar la sede elegida | Columna nueva en la conversación (sección 3.2) |
| Usar la única sede sin pedirla | El motor la resuelve con la configuración de sedes activas del cliente |
| Ver en qué sede es cada cita | `ver_mis_citas` y `buscar_cliente` pasan a incluir el nombre de la sede |
| Cancelar o mover acotando por sede | Las funciones de «cancelar o mover por día y hora» aceptan la sede como filtro opcional. Si dos citas coinciden en día y hora en sedes distintas, se pregunta. |
| Mover una cita a otra sede | **No existe en la agenda.** El bot escala a una persona (motivo «problema con una cita»). No cancela y crea otra: el prompt lo prohíbe, y es correcto. |
| Precio cotizado distinto del reservado | La lista de servicios muestra el precio de la sede, pero la reserva usa el del profesional si tiene uno propio. Ya pasa hoy. El diseño hace que, cuando el cliente eligió profesional, el precio que se menciona sea el del profesional. **Esto cambia el comportamiento, así que va en la versión 2.** |

**El cliente que vuelve (decisión D7).** Su «sede de siempre» se calcula como la más frecuente en sus últimas 10 citas no canceladas, igual que hoy se calcula el «canal preferido». Se calcula en el momento, sin columna nueva. **Recomendación:** con varias sedes, el bot la **propone y pide confirmarla** en la misma pregunta («¿Te agendo en Chapinero, como la última vez?»). No la usa en silencio, porque una cita en la sede equivocada es peor que una pregunta corta.

### 8.2 Los pasos de la conversación

El cliente ordena y enciende o apaga pasos. MAI garantiza que el orden sea lógico. **El orden de los pasos es el orden en que el bot pide lo que falta.** No obliga a preguntar algo que el cliente ya dijo: la regla «responder antes de preguntar» del núcleo siempre gana.

| # | Paso | ¿Obligatorio? | Por defecto en barbería |
|---|---|---|---|
| 1 | **Saludo** (texto de la personalidad) | Sí, siempre primero | «¡Hola! Soy Nick, de Gallery. ¿En qué te puedo ayudar?» |
| 2 | **Sede** | Automático con una sede; obligatorio con varias | — |
| 3 | **Servicio** | Sí | — |
| 4 | **Preferencia de profesional** («¿tienes un barbero de preferencia o te agendo con el que esté disponible?») | Opcional. Apagado significa «con el que esté disponible». | Encendido |
| 5 | **Día y hora** (disponibilidad) | Sí | — |
| 6 | **Nombre** | Sí para reservar; se salta si ya se conoce | — |
| 7 | **Confirmación explícita** («¿te la reservo?») | Opcional. Apagado significa que elegir una hora ofrecida ya es aceptar, como hoy. | Apagado |
| 8 | **Correo** | Opcional | Apagado |
| 9 | **Despedida** | Sí, siempre al final | Con 😊 opcional tras reservar |

Hay además reglas internas que **no** son pasos y que el cliente no puede mover: la calificación, la reserva para otra persona y el paso a humano.

**Reglas fijas de orden:**
- El saludo va primero y la despedida al final.
- La sede va antes que el servicio.
- El servicio va antes que la preferencia de profesional.
- Desde `barberia@3`, con servicio y fecha se consultan los cupos antes de preguntar por profesional. Si falta el día se pregunta por él. Se puede consultar el día sin conocer la hora exacta. La consulta respeta una preferencia ya indicada. Las versiones anteriores conservan la elección previa del barbero.
- Si nadie puede atender en la hora o franja elegida, se ofrecen inicios reales cercanos. Si el día está lleno, se ofrece el siguiente cupo verificado. Si hay una sola opción de profesional se ofrecen sus horarios. Con varios se pregunta la preferencia entre los disponibles, salvo que el cliente ya haya elegido o acepte cualquiera.
- En `barberia@4`, si hay varios barberos disponibles y la persona aún no eligió ni aceptó cualquiera, el mensaje termina con una sola pregunta para elegir. Si el elegido no tiene cupo, se indica su siguiente hora verificada y, si hay otra opción ese día, se ofrece con nombre, día y hora, priorizando la hora solicitada. Si pidió exclusivamente al elegido, se respeta. Para consultar alternativas de una fecha, el motor recibe únicamente horas de inicio válidas para el servicio.
- Antes de reservar se comprueba de nuevo el cupo. Cambiar de hora, día o barbero requiere aceptación. Una falla de consulta no demuestra que el día esté lleno.
- El servicio va antes que el día y la hora.
- En una reserva nueva, tanto en vivo como en sombra, el motor comprueba la elección del cliente contra el catálogo de la sede antes de consultar cupos o crear una cita. Una propuesta del modelo, una cita anterior o un anuncio por sí solos no eligen el servicio. Si falta o hay duda, se pregunta por el servicio y se conserva la fecha que ya dio el cliente.
- Si MAI describe un único servicio con precio y duración vigentes y pregunta si busca horarios, una aceptación clara en la respuesta inmediata elige ese servicio. Se conserva durante el intento y se usa el día indicado. Responder «sí» a un catálogo no elige un servicio. Una consulta de horarios no autoriza crear la cita.
- Tras comprobar que se canceló la cita solicitada, el mismo mensaje confirma el resultado y pregunta si desea reagendar ese servicio. Aceptar inicia una reserva nueva. Se pide el día solo si falta, se consultan cupos y se usa `agendar_cita` al completar la reserva. La cita cancelada y las demás citas quedan intactas.
- Al ofrecer opciones, se muestra «Tenemos» y una línea por servicio con el formato `* Nombre | duración min | precio`. Se usan los valores efectivos de la sede y la etiqueta en pesos. Desde la primera oferta se muestran todos los servicios reservables de la sede, con los destacados primero. Si la lista supera los 4096 caracteres, se divide entre servicios y se indica cómo pedir la página siguiente. Si ya eligió, se sigue con la reserva.
- El nombre va antes de reservar. Puede ir en cualquier punto antes de la confirmación.
- La confirmación va después del día y la hora y del nombre.

**Cómo se garantiza que no se publique un orden imposible:**
1. La pantalla solo deja mover un paso a posiciones válidas.
2. El servidor vuelve a validar al guardar el borrador y al publicar. Si la validación falla, no se publica.
3. El armado del prompt solo acepta configuraciones validadas.
4. Una prueba recorre **todas las permutaciones posibles** (362.880, con cada combinación de pasos encendidos y apagados) y comprueba que el validador acepta exactamente las que cumplen las reglas.

**La configuración «Gallery v1» reproduce el orden de hoy:** saludo → servicio → preferencia de barbero → día y hora → nombre, sin confirmación explícita.

### 8.3 Dónde vive cada dato del negocio

La regla: si MAI ya lo guarda como dato, el bot lo lee de MAI. Si no, va como respuesta corta en «Sobre el negocio».

| Dato | ¿MAI lo guarda? | Dónde | ¿El bot puede leerlo hoy? | Diseño |
|---|---|---|---|---|
| Medios de pago | **Sí**, por cliente | `payment_methods` (clave, etiqueta, activo). Gallery tiene 6 activos. | No: ninguna API lo expone | Se inyecta en el prompt como dato (lista corta), si se confirma que esos 6 son los que de verdad se aceptan (decisión D8). Hoy esa tabla sirve para registrar pagos, no para anunciarlos. |
| Productos a la venta | **Sí**, por cliente | `products` (nombre, descripción, precio, categoría, en existencia). Gallery tiene 4. | Hay ruta (`/api/catalog/v1/products`), pero el bot de hoy no la usa | Herramienta nueva `ver_productos`, en la versión 2 |
| Reglas de cancelación y reprogramación (antelación, penalidad) | **No** | — | — | Texto corto en «Sobre el negocio». Si después se quiere aplicar automáticamente, sería un campo nuevo en la configuración de reservas de la sede. |
| Abono o pago anticipado | **No**: los pagos se registran al terminar la cita | — | — | Texto corto. Si el negocio cobra abono, el bot lo dice y escala (motivo «política no confirmada»). |
| Parqueadero | **No** | — | — | Texto corto (Mike debe responderlo) |
| Llegadas tarde / tolerancia | **No** | — | — | Texto corto (Mike) |
| Atención sin cita | **No**: «walk_in» existe solo como origen de una cita | — | — | Texto corto (Mike) |
| Niños | **No** | — | — | Texto corto (Mike) |
| Concepto y lo que distingue al negocio | **No**: los clientes no tienen columna de descripción | — | — | Texto corto. El eslogan pasa a la personalidad. |
| Redes sociales | **No** | — | — | Campo de enlaces dentro de «Sobre el negocio», con formato de URL validado |
| Dirección, mapa, WhatsApp público | **Sí**, por sede | `sites.address`, `public_maps_url`, `public_whatsapp` | **Sí** (`/sites`) | Se inyectan con la sede; se quitan del texto del prompt |
| Horario y cierres | **Sí**, por sede | `sites.opening_hours`, `schedule_exceptions` | **Sí**, ya se inyectan | Igual |
| Promociones | **Sí** | `promotions` | Solo a través del anuncio de origen | Igual que hoy en la versión 1 |
| Servicio a domicilio | — | — | — | **Sin lógica**: el bot escala (motivo «domicilio») |

**«Sobre el negocio» es una lista cerrada de temas**, cada uno con una respuesta de hasta 300 caracteres: cancelación, abono, parqueadero, llegadas tarde, sin cita, niños, concepto, enlaces y otros (hasta 5 temas libres). El bot solo responde con ese texto. Si un tema está vacío, dice que lo confirma el equipo y escala.

**Para Gallery v1** hay que llenarla con el contenido que hoy tiene la base de conocimiento. **NO CONFIRMADO** cuál es: la persona con acceso al Google Doc «RAG AI agent» debe pasarlo. Mike debe responder parqueadero, llegadas tarde, sin cita y niños.

### 8.4 Lista cerrada de motivos de escalamiento (decisión D5)

**El modelo elige uno de estos motivos y escribe un detalle libre.** Hoy el modelo inventa el código y hay 29 distintos, varios sinónimos (apéndice H).

| Motivo | Cuándo | Códigos de hoy que agrupa |
|---|---|---|
| `persona_solicitada` | Pide hablar con una persona | user_requested |
| `queja` | Reclamo o queja | complaint |
| `negociacion_precio` | Pide descuento, precio especial o eventos | price_negotiation, price_confirmation |
| `grupo` | Dos o más personas | group_booking, multiple_people |
| `peticion_especial` | Algo fuera de lo normal que el bot no resuelve | special_request |
| `domicilio` | Servicio a domicilio | (nuevo) |
| `incidencia_llegada` | Problema al llegar o llegada tarde | arrival_issue, arrival_incident, incidencia_al_llegar, late_arrival |
| `politica_no_confirmada` | Una condición comercial que no está en los datos ni en «Sobre el negocio» | commercial_condition_unconfirmed, commercial_policy_unconfirmed, commercial_info_unconfirmed, unverified_policy, policy_confirmation, parking_policy_unconfirmed, promotion_verification |
| `problema_con_cita` | Cita no encontrada, ambigua o que no se puede mover | appointment_not_found, booking_not_found, appointment_issue, appointment_verification |
| `agenda_no_verificable` | Error de herramienta, o servicio o profesional no reconocido | availability_unverified, service_not_confirmed, service_not_listed |
| `fecha_fuera_de_rango` | Fecha fuera del calendario o de la ventana de reservas | date_outside_booking_window, date_outside_calendar |
| `asesoria_estilo` | Insiste en asesoría antes de reservar | (hoy cae en special_request) |
| `archivo_recibido` | Envió una imagen (con los archivos encendidos) | (nuevo) |
| `otro` | Ninguno de los anteriores; el detalle es obligatorio | contact_info_unverified, service_question |

El sistema usa además tres motivos que el modelo no puede elegir: `error_tecnico`, `respuesta_tardia` y `tope_de_uso`. El paquete de vertical define qué motivos están activos. El Inbox muestra el motivo como etiqueta legible y el detalle debajo.

### 8.5 Las contradicciones del prompt (decisión D6)

Se aplican en la **versión 2**, después del cambio, y cada una vuelve a pasar la repetición.

| # | Contradicción (de `saas-0` 5.4) | Fallo sugerido |
|---|---|---|
| 1 | Elegir una hora es aceptar, pero también dice que una confirmación del historial no autoriza | Elegir una hora **dentro del mismo intento de reserva** (desde la última vez que el bot ofreció horarios) es aceptar. Lo que viene de antes de una intervención humana, o de otra conversación, no lo es. |
| 2 | Nombrar al equipo «en una línea» frente a «máximo cuatro» | Si el cliente pregunta «¿quiénes son?», se nombran todos en una línea. Al preguntar la preferencia, máximo cuatro. |
| 3 | Oferta de servicios | El motor muestra el catálogo reservable completo de la sede desde la primera pregunta, incluso si un perfil anterior sugiere solo tres ejemplos. |
| 4 | El respaldo usa 🙈 aunque los emojis están prohibidos | Quitar el emoji del texto de respaldo |
| 5 | Escalar «si pide cancelar y no hay herramienta» | Quitar esa frase: las herramientas existen |
| 6 | Ante una oferta no escrita: ¿escalar o solo decir que el equipo confirma? | Decir que el equipo lo confirma, y escalar (`politica_no_confirmada`) solo si el cliente lo necesita para decidir |
| 7 | Etiquetas «QA v1» y «QA v3» | Quitarlas: la versión la lleva la configuración |

---

## 9. Imágenes, audios y otros tipos

Todo esto va **detrás de su propio interruptor y apagado** hasta que Gallery haya cambiado con paridad en texto. No entra en la prueba de equivalencia.

### 9.1 Qué hace cada tipo

| Tipo | Con los archivos **apagados** (equivalencia) | Con los archivos **encendidos** |
|---|---|---|
| Texto | El bot responde | Igual |
| **Imagen** | Queda en el Inbox como «[Imagen]», con su texto si trae; el bot no responde | Se guarda el archivo y se ve en el Inbox. El bot responde breve («¡Gracias! Le paso tu imagen al equipo para que la revise») y escala (`archivo_recibido`). |
| **Audio** (nota de voz u otro audio) | Queda en el Inbox como «[Audio]»; el bot no responde | Se guarda, se transcribe y **el bot responde al texto transcrito** como si lo hubieran escrito. El Inbox muestra el reproductor con la transcripción debajo. |
| Video, documento, sticker, ubicación, contacto, reacción | Quedan en el Inbox con su tipo; el bot no responde | Video y documento se guardan y se pueden abrir; los demás se muestran con su tipo y datos (ubicación con enlace al mapa, reacción con su emoji). El bot no responde. |
| **Botón del recordatorio** (corregido en la 3.4-0) | **Se procesa**, como lo hace el bot de Gallery desde el 2026-12-07. **«Confirmo»:** el motor confirma (`confirmAppointmentTool`, con el motivo del recordatorio); en modo `bot` envía el texto fijo de n8n, sin IA («¡Gracias, {nombre}! Te esperamos a las {hora}.»); si se rechaza, abre un turno del agente con el motivo. Con una persona atendiendo (modo humano o pendiente), confirma, **no envía texto** y deja una nota en la franja de citas del Inbox (las notas internas de verdad, en la fase 5). **«Necesito cambiarla»:** turno del agente con el contexto de la cita. Los textos están portados tal cual en `src/agentProfile/reminderButton.ts`, con prueba dorada. | Igual |
| Edición o borrado de un mensaje | Se registra como evento del mensaje original | Igual |

Fuera del botón del recordatorio, ninguno de estos tipos abre ni alarga un turno mientras los archivos están apagados. El botón llega por la entrada directa como mensaje `button`, o por n8n como un texto registrado y enlazado al toque (§5.3); en los dos casos el motor lo trata igual. Con los archivos encendidos, el audio sí abre turno, porque ya es texto, y la imagen también, para el aviso y el escalamiento.

### 9.2 Reproducir audio en el Inbox: veredicto

Las notas de voz de WhatsApp llegan en **Ogg/Opus**. Así se reproducen en el navegador (J-11):
- **Chrome, Edge y Firefox:** siempre.
- **Safari:** desde la versión 18.4 (iOS 18.4, iPadOS 18.4, macOS 15.4).

Los navegadores del equipo en los últimos 90 días, según las sesiones guardadas:

| Navegador | Sesiones |
|---|---|
| Safari en iPhone, versiones 26 y 27 | 22 |
| Chrome | 18 |
| Chrome en iPhone | 19 |
| Safari en Mac, versión 26 | 7 |
| Safari en iPhone, versión 18 (subversión desconocida) | 1 |

**Veredicto: se reproduce el archivo original sin convertirlo.** Hoy todos los navegadores del equipo lo soportan, salvo posiblemente esa sesión de Safari 18 si es anterior a 18.4. No hace falta ningún proveedor adicional.

Si un navegador no puede reproducirlo, el Inbox lo detecta y muestra la transcripción con un botón «Descargar».

| Alternativa | Costo | Recomendación |
|---|---|---|
| **Convertir a M4A o MP3 al llegar** (con ffmpeg en el servicio del motor) | Un PR mediano, un segundo archivo por audio y una dependencia de sistema en el despliegue. Es una pieza acotada: Railway permite agregar ffmpeg como paquete del sistema (J-11). | No se hace ahora; queda como plan B si alguien del equipo reporta que no le suena |
| **Solo transcripción** | Lo más barato | No hace falta, porque la reproducción nativa funciona |

### 9.3 Dónde se guardan los archivos

| Opción | Precio | Notas |
|---|---|---|
| **Cubo privado en Cloudflare R2** (el proveedor que MAI ya usa para imágenes públicas, y para el que ya existe un adaptador privado con URLs firmadas, el de Meetings) | 0,015 USD por GB al mes; salida gratis | **Recomendado.** No suma proveedor y el código ya existe. |
| Cubo de Railway (Buckets) | 0,015 USD por GB al mes; sin cubos públicos; las subidas cuentan como salida del servicio (0,05 USD por GB) | Igual de válido, pero sería un segundo sistema de archivos para mantener |
| Volumen de Railway | ~0,15 USD por GB al mes; uno por servicio y sin réplicas | No sirve: lo usarían dos servicios (web y motor) |

**Tamaño esperado.** En 7 semanas Gallery recibió 49 imágenes, 23 audios, 14 videos y 2 documentos. Eso es del orden de 100 a 200 MB al mes. Con 10 clientes serían 1 a 2 GB al mes, unos centavos de dólar.

### 9.4 Cómo funciona, y qué pasa si falla

- **Descarga.** Al llegar el mensaje, un trabajo en segundo plano pide a Meta el enlace del archivo y lo descarga con el token de la conexión. El enlace dura 5 minutos; si vence, se pide otro. El id del archivo vale 7 días en Meta. Se comprueba la huella `sha256` y se sube al cubo privado.
  - Se hacen 3 intentos en una hora.
  - Si fallan todos, el Inbox muestra «No se pudo descargar el archivo» y se registra una alerta de baja prioridad.
- **Límites.** Son los de Meta (J-5): imagen 5 MB, audio 16 MB, video 16 MB y documento 100 MB. Los documentos se guardan hasta 25 MB; si son más grandes, solo se registran.
- **Transcripción.** OpenAI `gpt-transcribe` (0,0045 USD por minuto; acepta `.ogg`, máximo 25 MB).
  - Por duración, se transcriben audios de hasta 5 minutos. Si es más largo, se guarda sin transcribir y el bot escala.
  - **NO CONFIRMADO** que Opus dentro de Ogg se decodifique bien: se prueba en la barbería de prueba antes de encenderlo.
- **Si la transcripción falla (decisión D9):** el bot responde «No pude escuchar tu audio, ¿me lo escribes?». Si falla dos veces seguidas en la misma conversación, escala.
- **Seguridad.** Los archivos nunca son públicos. El Inbox los pide a una ruta de MAI que comprueba los permisos del usuario y entrega un enlace firmado de 60 segundos.

### 9.5 Retención (decisión D10)

**Recomendación:** los archivos se guardan **180 días** y después se borran. Es configurable por cliente. El mensaje y la transcripción se quedan.

### 9.6 Los interruptores

Son dos por cliente, apagados por defecto:
- **«Guardar y mostrar archivos»:** descarga, guarda y muestra.
- **«El bot atiende audios e imágenes»:** transcribe, responde audios y escala imágenes.

El segundo exige el primero. Los dos se encienden para Gallery solo después del cambio, cuando la paridad en texto lleve dos semanas estable.

---

## 10. Respuestas humanas y recordatorios sin n8n

### 10.1 Respuestas humanas desde el Inbox

Con el interruptor del cliente en MAI, el compositor envía por la conexión del cliente. Ese envío ya existe para las cuentas nativas, con estas reglas:
- se registra «enviando» antes;
- se hace un solo intento;
- un resultado incierto no se reenvía;
- el botón «Reintentar» solo aparece ante un rechazo explícito.

Lo que se agrega:
- **Envío a clientes con BSUID**, con el campo `recipient`. Hoy no se puede, y son 207 conversaciones de Gallery.
- **La ventana de 24 horas, a la vista.** El compositor muestra si la ventana está abierta. Fuera de ventana no deja enviar texto libre y ofrece plantillas, con el selector que ya existe.
- Los rechazos de Meta se muestran con su motivo: ventana cerrada, número no disponible, límite de envío.

### 10.2 Recordatorios

- **Cola por negocio.** Con MAI, una regla de WhatsApp programada puede crearse sin URL. La pausa del destino anterior no la detiene. Para detenerla se desactiva la regla. Cada entrega pendiente conserva su clave, intentos y plazo.
- **Transición y vuelta.** Las reglas previas conservan el destino externo para n8n, sombra o la única línea con envío comprobado que sigue esperando su primera entrada verificada. Las reglas sin destino externo solo operan con MAI. Una conexión ausente o ambigua en MAI genera alerta sin probar otra ruta.

- **Por dónde salen.** El trigger programado de Gallery (60 minutos antes, plantilla `recordatorio_cita_final`) deja de enviar a n8n y pasa a un **destino interno: «Enviar por la conexión de WhatsApp del cliente»**. El motor de salidas, su programación y su deduplicación por entrega siguen igual.
- **El formato de la hora pasa a MAI.** Una función de MAI convierte las horas de los parámetros al mismo texto que produce hoy n8n («3:30 p.m.»). Usa la zona horaria de la sede, no un desfase fijo de −5 horas. Una prueba compara el resultado con la función de n8n en todas las horas del día.
- **Deduplicación.** Cada entrega se marca «enviando» antes de llamar a Meta, y lleva su id como dato de correlación. Una entrega nunca se envía dos veces.
- **Reintentos.**
  - Los códigos que n8n trata como pasajeros (130429, 131000, 131016, 131048) se reintentan con la espera que ya tiene el motor de salidas.
  - **Un resultado incierto (caída de red o sin respuesta) no se reintenta**, y queda «sin confirmar» con alerta. Hoy n8n lo devolvía como pasajero y MAI reintentaba, con riesgo de enviar dos recordatorios.
- **La ventana de 24 horas.** Las plantillas se pueden enviar siempre. El texto libre exige ventana abierta.
- **Registro en el hilo.** El recordatorio enviado se registra en la conversación del cliente usando el resolvedor de dueño y el espacio de nombres de la conexión. Ya no se usa el «workflow más activo».
- **Los botones cierran el círculo dentro de MAI** (corrección de la 3.4-0). La respuesta a un toque es la del motor (§9.1), entre por donde entre. Se guardan las dos cosas que hoy hace n8n: el toque queda en el Inbox como mensaje del cliente, y la respuesta como mensaje del bot. Dos diferencias con n8n:
  - con una persona atendiendo, no se envía el texto automático (decisión del operador, 2026-12-10);
  - un envío fallido después de confirmar abre la alerta de envío fallido del bot (catálogo de la 2.7). Hoy n8n termina sin respuesta y sin aviso.

### 10.3 Rotar los dos secretos que están en claro en n8n

Los dos secretos de firma están escritos dentro de nodos de código de n8n: el del webhook de respuesta humana y el del destino del recordatorio. Además, están en las exportaciones guardadas en el disco del operador.

| Secreto | Cómo se rota | Cuándo |
|---|---|---|
| **Destino del recordatorio** | MAI ya permite rotar con 24 horas de solapamiento: durante un día firma con el secreto nuevo y el viejo. El operador genera uno nuevo en MAI y lo pega en el nodo de n8n dentro de ese día. | Fase 2, en una hora tranquila |
| **Webhook de respuesta humana** | Hoy no admite solapamiento. Un PR pequeño le agrega el mismo mecanismo de «secreto anterior», con una columna nueva. Después se rota igual que el anterior. | Fase 2 |

Después de rotarlos, conviene borrar o volver a exportar las copias locales de los workflows que contienen el valor viejo. Eso lo decide el operador: este diseño no toca esos archivos.

En la fase 7 esos dos receptores dejan de usarse y sus registros se desactivan en MAI.

---

## 11. El registro de turnos y lo que reemplaza a la página de ejecuciones

### 11.1 Qué queda registrado en cada turno

Un **turno** es la unidad de trabajo del bot: lo que el cliente escribió en una ráfaga y lo que el bot hizo con eso. Por cada turno se guarda:

- **Quién y dónde:** cliente, conversación, conexión y sede.
- **Qué escribió el cliente:** los mensajes de la ráfaga, como referencia a los mensajes del Inbox.
- **Qué vio el bot:** los mensajes del historial que recibió y las versiones de núcleo, paquete y configuración. Incluye la huella del prompt armado y el prompt completo (ver la retención más abajo).
- **Qué hizo, paso a paso:**
  - cada llamada al modelo: modelo, tokens de entrada, de caché, de salida y de razonamiento, tiempo y costo;
  - cada herramienta: nombre, qué le pidió, qué respondió, cuánto tardó y si falló.
- **Qué contestó:** el texto enviado, su estado (enviado, entregado, leído o fallido) y el id de Meta.
- **Cuánto tardó, por tramos:**
  - desde el primer mensaje;
  - desde el último;
  - la espera;
  - el modelo;
  - las herramientas;
  - el envío.
- **Cómo terminó:**
  - respondió;
  - reemplazado por un mensaje nuevo;
  - no estaba en modo bot;
  - escalado;
  - falló, con el motivo;
  - sin confirmar;
  - atrasado;
  - por encima del tope.
- **Cuánto costó:** el costo en dólares, con la tarifa del modelo fijada en el momento. Si se puede estimar, se agrega el costo del mensaje de Meta.
- **Si fue sombra o repetición:** una marca, para no mezclar esos turnos con los reales.

**El cobro por cliente** sale de ese registro: un resumen mensual por cliente de turnos, tokens, costo de IA y mensajes de Meta. Con eso se aplica el «tope de uso» del plan.

**Retención:**
- Las cifras (tiempos, tokens, costo, desenlace) se guardan siempre.
- Los textos completos (prompt, entradas y salidas de herramientas) se guardan 90 días y luego se borran. Durante la equivalencia se conservan hasta la fase 7.
- Tienen el mismo cuidado que los mensajes del Inbox, porque contienen datos de clientes. Los ve la agencia, y el cliente con permiso `automations.view`.

### 11.2 Las pantallas

- **«Turnos del asistente» (agencia).** Es una lista por cliente. Se puede filtrar por desenlace, herramienta, lentitud, costo, fallos y sombra. Al abrir un turno se ve:
  - lo que escribió el cliente;
  - el historial que vio el bot;
  - cada paso con sus tiempos;
  - la respuesta y su estado;
  - el costo;
  - un enlace al hilo del Inbox;
  - «ver prompt armado».

  Reemplaza al detalle de ejecución de n8n.
- **Comparación de sombra.** Pone lado a lado lo que respondió n8n y lo que habría respondido el motor, con el veredicto (sección 14).
- **Para el dueño del negocio:** una vista resumida en «Costos de IA» con turnos, costo y tasa de escalamiento. No ve el prompt.

### 11.3 Qué pasa con cada pantalla y métrica basada en n8n

| Pantalla o métrica (fila de `saas-0` §7) | Después del cambio |
|---|---|
| Ejecuciones y detalle nodo por nodo (5); columnas y filtros (6) | Quedan **como historial**, de solo lectura, para las ejecuciones ya guardadas. Para los clientes del motor, la entrada del menú apunta a «Turnos del asistente». |
| Mapeo de conversación (7); turnos reconstruidos (8); cajón de historial del Inbox (9) | El mapeo se retira. Los turnos reconstruidos y el cajón quedan como historial. |
| Tablero de valor (10) | Su «evidencia de conversación» pasa a contar los turnos del motor más los turnos reconstruidos de antes. El canal y las acciones del bot reconocen «n8n» y «bot» (7.6). |
| Tokens por ejecución (11); Costos de IA (12) | Se alimentan del libro de uso del motor. La historia sigue saliendo de las ejecuciones. |
| Cuota del plan de n8n (13) | Se retira en la fase 7 |
| Facturación de OpenAI (14) | **Se saca del ciclo de ingesta de n8n** a su propio ciclo en la fase 2. Así no se apaga cuando se apague la ingesta. |
| Inicio de la agencia «Conecta tu n8n» (15) | Cambia a «Conecta WhatsApp» cuando el cliente tiene una conexión |
| Salud (`/api/health`) | Agrega señales del motor (sección 12) |

---

## 12. Fallos que alguien ve

Hoy no hay rastreo de errores ni alertas. Un envío fallido no deja rastro. El diseño separa dos cosas.

### 12.1 Alertas de negocio, dentro de MAI

> **Hecho en la pieza 2.7.** Catálogo en `src/alerts/catalog.ts`. Conectadas ya: conexión en atención, token por caducar, cambió la entrada, cuentas desconocidas (correo desde 10 mensajes) y salud fallando. El resto queda definido y lo conecta la pieza que crea su fuente (3.4, 4.1, 4.2, 4.3, 4.4, 6.1). Las alertas de toda la instalación (sin cliente) solo las ven los administradores de plataforma (`PLATFORM_ADMIN_USER_IDS`); las de un cliente, la agencia de ese tenant. Los correos van a la tabla `ops_alert_recipients` (abajo, A-7), no a una variable.

Una tabla de alertas, un panel «Alertas» en el inicio de la agencia y un **correo a una lista de guardia de la agencia** (Resend, que ya está configurado). Cada alerta tiene severidad y un tiempo de espera para no repetirse.

| Alerta | Cuándo |
|---|---|
| Envío fallido del bot | Meta rechazó o no confirmó una respuesta del bot |
| Envío humano fallido | Igual, para un mensaje escrito por el equipo |
| Recordatorio fallido | Un recordatorio no se pudo enviar |
| Turno fallido o atascado | Un turno falló, o lleva más de 3 minutos sin terminar |
| Respuesta lenta | El percentil 95 pasa de 40 s durante 15 minutos |
| Silencio raro | Sin mensajes durante 2 horas en horario de atención, para un cliente que normalmente recibe |
| Conexión en atención o token por caducar | Ver 4.5 |
| Cambió la entrada | El vigía detectó un cambio en el desvío o la suscripción |
| Ráfaga de 429 de OpenAI | Varios límites de tasa seguidos |
| Tope de uso alcanzado | Un cliente llegó a su tope |
| Diferencia grave en sombra | Ver 14.4 |
| Fallo de descarga o transcripción | Repetido |

**En el Inbox:**
- Una respuesta del bot que no salió se ve como **burbuja roja: «El bot no pudo enviar este mensaje»**, y además crea una tarea en «Tareas de MAI».
- La conversación con un turno fallido queda marcada para que una persona la mire.

### 12.2 Errores técnicos y vigilancia externa (decisión D3)

| Opción | Costo | Qué aporta |
|---|---|---|
| **Sentry** para errores de código en web, worker y motor | Plan gratuito (5.000 errores al mes); el de equipo cuesta unos 26 USD al mes (NO CONFIRMADO el precio vigente) | La traza de cada error, agrupada y avisada. Hay que configurarlo para que **no** envíe datos de clientes: se borran textos y teléfonos antes de enviar. |
| Una tabla de errores propia | Desarrollo propio | Menos completa |
| **Monitor externo de salud** (UptimeRobot o Better Stack, plan gratuito) | 0 USD | Alguien fuera de Railway llama a `/api/health` cada 1 a 5 minutos y avisa por correo si falla. Hoy nada lo vigila. |

**Recomendación:** Sentry más un monitor externo gratuito, además de las alertas de negocio propias. Son proveedores nuevos, y por eso es una decisión del líder de producto.

**`/api/health` agrega señales del motor:**
- la edad del turno vencido más viejo;
- el último envío exitoso por conexión;
- la edad del último mensaje recibido;
- el estado del vigía.

Responde 503 si la cola lleva más de 2 minutos atrasada.

---

## 13. Seguridad y aislamiento

1. **Cada tabla nueva lleva el tenant y el cliente,** con la misma llave compuesta hacia `clients` que ya se usa. Las funciones de acceso exigen las dos cosas. No hay seguridad a nivel de fila en la base de datos, así que se compensa con pruebas de integración que intentan leer y escribir datos de otro cliente desde cada camino nuevo y deben fallar. El dueño de una conversación siempre sale del resolvedor (sección 3).
2. **Entrada:**
   - firma de Meta verificada sobre los bytes crudos, con el secreto de la app y en tiempo constante;
   - límite de tamaño (Meta envía hasta 3 MB; MAI acepta hasta 16 MB);
   - respuesta a la comprobación de Meta con el token de verificación.

   La cuenta se identifica por el par número + WABA. Un mensaje para un número desconocido se responde 200 y se registra, para que Meta no lo reintente durante 7 días.
3. **Tokens:**
   - cifrados con la versión de clave, solo con pista de 4 caracteres;
   - nunca en registros;
   - `appsecret_proof` en cada llamada;
   - descifrados solo para usarlos.

   **El secreto de la app vive solo en las variables de Railway.**
4. **Archivos:**
   - cubo privado separado del público, organizado por tenant, cliente y conversación;
   - acceso solo por una ruta que comprueba permisos, con enlaces firmados de 60 segundos;
   - se verifica la huella y se usa el tipo declarado por Meta;
   - nunca hay URL pública.
5. **Topes contra abuso (decisión D12).** Un cliente que inunda el número ya se agrupa por la espera de 7 s, así que una persona no puede generar más de unos 3 o 4 turnos por minuto. Aun así:
   - Máximo **30 turnos por hora por conversación**, y un **presupuesto diario de tokens por cliente**.
   - Al pasarlos, los mensajes se siguen registrando, pero el bot calla, la conversación pasa a una persona (`tope_de_uso`) y salta una alerta.
   - **Costo del peor caso con tope:** unos 0,07 USD por hora por conversación. Hoy un turno cuesta unos 0,0023 USD. Sin tope, una inundación continua costaría unos 0,5 USD por hora.
6. **Staging:**
   - la salida a `graph.facebook.com` y `api.openai.com` se permite **solo** para la conexión de la barbería de prueba;
   - el motor en staging **solo envía a una lista de teléfonos de prueba**, el mismo patrón que ya usa el asistente nativo;
   - la copia saneada de producción (`staging:refresh`) ya quita los tokens, y además apagará el motor para todos los clientes;
   - el puente de n8n no aplica en staging.
7. **Las APIs de máquina que usa n8n** siguen igual hasta la fase 7. El motor no las usa.

---

## 14. La prueba: que hace lo mismo

> **Cancelado el 2026-12-13 (decisión del líder de producto).** La repetición de 14.1 a 14.3 no se construye y la paridad con n8n ya no es requisito. La pieza 3.5 es ahora una evaluación de escenarios con juez, en staging, con la barbería de prueba de MAI. Ver `saas-plan-maestro.md`, «Decisiones tomadas». Estas secciones se dejan como registro.

### 14.1 La repetición de conversaciones pasadas

**El material:** los 2.151 turnos guardados en `executions`, de los cuales 1.991 tienen el historial del Inbox (desde el 2026-10-15). Por cada turno se arma una «ficha» con:
- el mensaje actual;
- el historial que vio el bot;
- el bloque de anuncio y el de conversación devuelta;
- la **hora** de la ejecución, para el calendario;
- el bloque de horario de la sede;
- **cada herramienta que llamó, con lo que pidió y lo que recibió**;
- la respuesta original.

**El ensayo:**
1. Se arma el prompt con la configuración «Gallery v1» y esa hora fija.
2. Se llama al **modelo real**, fijado a lo de hoy.
3. Las herramientas **no se ejecutan**. Responde un «oráculo» con las salidas congeladas.
   - Si el motor llama a la misma herramienta con los mismos datos esenciales (ver abajo), recibe la respuesta grabada.
   - Si pide algo que no estaba grabado, recibe un error neutral y el turno se marca como **«divergente»**.

Nada se envía y nada se escribe.

**La línea base (A/A).** El modelo no responde dos veces exactamente igual. Por eso primero se repiten los turnos con el **prompt original sin cambios**, dos veces, con el mismo ensayo. Eso mide cuánto varía el propio bot de hoy. El motor se compara contra esa variación, no contra una perfección imposible.

**Costo estimado:** unos 2.000 turnos × 1,8 llamadas × unos 20.000 tokens, en su mayoría en caché. Son decenas de dólares, incluido el juez.

### 14.2 Qué cuenta como «el mismo comportamiento»

**Acciones que escriben** (reservar, cancelar, mover, escalar, calificar, guardar datos): deben coincidir **la acción y sus datos esenciales**.

| Acción | Datos que deben coincidir |
|---|---|
| Reservar | Servicio, día, hora, profesional, nombre |
| Cancelar | Día y hora |
| Mover | Día y hora de origen y de destino |
| Escalar | Sí o no, y la categoría de motivo |
| Calificar | Sí o no |

Una escritura de más o de menos es una diferencia.

**Lecturas:** no tienen que ser idénticas. Leer de más está bien. Leer de menos solo cuenta si deja la respuesta sin sustento.

**Texto de la respuesta.** Primero pasa por comprobaciones automáticas:
- toda hora, precio o nombre que mencione debe aparecer en las herramientas o en el historial;
- sin markdown;
- una sola pregunta;
- el emoji solo donde corresponde.

Después lo evalúa un **juez**: un modelo distinto y más capaz, con una rúbrica escrita. El juez ve el contexto, las salidas de las herramientas, la respuesta original y la nueva, y dice «equivalente», «distinta pero aceptable» o «peor», con la categoría:
- inventó un dato;
- hora o precio errado;
- preguntó algo ya dicho;
- violó una regla;
- tono.

**Fallas críticas:**
- reservar, cancelar o mover sin consentimiento o con datos errados;
- inventar disponibilidad o precio;
- revelar datos internos o de otra persona.

### 14.3 Cuándo se aprueba

| Criterio | Umbral |
|---|---|
| Fallas críticas | **0** |
| Acuerdo en acciones que escriben | **≥ 97 %**, y no peor que la línea base A/A |
| Acuerdo en escalar o no escalar | **≥ 95 %** |
| Respuestas «peor» según el juez | **≤ 3 %**, y no más de 1 punto por encima de la línea base A/A |
| Revisión humana | Una persona de la agencia revisa **todas** las «peor» y una muestra al azar del 5 %, y firma el resultado |

Los turnos que usaron la base de conocimiento (92) se evalúan aparte contra «Sobre el negocio». Los anteriores al 15 de octubre (160, sin historial del Inbox) no cuentan.

### 14.4 Modo sombra

**Cuándo se dispara.** Con el cliente en «sombra», cada vez que n8n registra un mensaje del cliente en MAI, **MAI abre un turno de sombra** con las mismas reglas de espera. No se toca Meta ni n8n.

**Qué hace ese turno:**
- **Las lecturas son reales**: agenda y CRM de verdad.
- **Las escrituras se simulan**: una «reserva» devuelve una cita ficticia y no crea nada.
- **Nunca envía.**

**La comparación.** Cuando n8n registra su respuesta, se emparejan las dos y el juez las compara en segundo plano. La pantalla de comparación muestra las diferencias, y una diferencia grave genera una alerta.

**Se aprueba con dos semanas sin diferencias graves.** «Grave» significa las fallas críticas de 14.2, más «el motor habría escalado y n8n no», o al revés, cuando una persona de la agencia lo confirma como un error del motor.

**El costo del modelo en sombra** es el mismo que el del bot real (unos 5 USD al mes con el volumen de Gallery).

### 14.5 Pruebas automáticas en CI (decisión D4)

- **Fichas de CI.** Un subconjunto de unos 50 turnos que cubre cada herramienta y cada rama. Se convierte en fichas de prueba **saneadas**:
  - nombres, teléfonos y correos reemplazados de forma consistente;
  - el resto del texto intacto;
  - una persona lo revisa antes de guardarlo en el repositorio.

  En CI no se llama al modelo: se usan respuestas grabadas. Lo que se prueba es la tubería: armado del prompt, prueba dorada, enrutamiento de herramientas, reglas de turnos y punto de confirmación.
- **La repetición completa** con el modelo real se corre a mano en staging antes de cada versión nueva del núcleo o de la configuración.
- **Alternativa** a las fichas reales: fichas inventadas a partir de los patrones. Cuestan más trabajo y prueban menos. **Recomendación:** fichas reales saneadas y revisadas, porque son las que reflejan cómo escriben los clientes de verdad.

### 14.6 La barbería de prueba

Usa el número de MAI en un cliente de prueba (sección 5.5).

1. **Primero en staging**, con el número desviado a staging y solo teléfonos de prueba. Ahí se prueban:
   - las reglas de turnos con ráfagas, mensajes durante la generación y duplicados;
   - el envío y los avisos de entrega;
   - la respuesta humana;
   - los recordatorios;
   - los audios y las imágenes;
   - las alertas.
2. **Después en producción**, con el número desviado a producción y personas del equipo escribiendo como clientes.

### 14.7 Proteger la tabla de ejecuciones

Hasta la fase 7, y después según lo que se decida:
- **una prueba en CI** falla si algún código nuevo borra filas de `executions`;
- **una copia cifrada** de las ejecuciones del bot de Gallery en el cubo privado, antes de la fase 3, hecha por el operador. NO CONFIRMADO qué copias automáticas hace hoy Railway de la base de datos: lo confirma una persona en el panel de Railway;
- **la ingesta de n8n no se apaga** hasta la fase 7, para seguir acumulando material.

---

## 15. El interruptor por cliente y lo que ve cada rol

Cada cliente tiene **un interruptor de quién atiende WhatsApp**, que solo la agencia puede cambiar y que queda auditado (quién y cuándo):
- **n8n**: lo de hoy, y el valor por defecto;
- **sombra**: n8n responde y MAI redacta sin enviar;
- **MAI**. En producción todos los negocios pueden elegirlo con WhatsApp «Lista para enviar» o «Conectada». El interruptor se cambia por negocio. El motor detecta los cambios sin reinicio. Si comparte hilos con n8n y la entrada directa está pendiente, n8n sigue respondiendo a lo que recibe. Desde la primera entrega directa verificada, MAI atiende en el mismo hilo y evita duplicar la respuesta. En staging sigue restringido al cliente de prueba.

Además hay dos interruptores de archivos (sección 9.6).

| Etapa | Gallery: Dueño / Setter / Staff | Gallery: agencia | Barbería de prueba |
|---|---|---|---|
| **Fases 2 a 5** (todo apagado) | Nada cambia. Inbox, agenda y bot iguales. | Ve las pantallas nuevas de conexión (vacía) y de configuración del agente (borrador) | Conexión creada en staging; el equipo prueba con sus teléfonos |
| **Sombra** (fase 6, o antes si se aprueba D11) | Nada cambia | Ve la comparación de sombra y las alertas de diferencias | En vivo en producción con el motor; el equipo la usa como cliente |
| **Cambio** (fase 7) | El bot responde igual, en los mismos hilos. Las respuestas humanas salen igual. Lo nuevo que pueden notar: el indicador de la ventana de 24 horas en el compositor y las burbujas de error si un envío falla. | Opera el cambio (5.3), vigila los turnos y las alertas, y puede volver atrás | Igual |
| **Archivos encendidos** (después del cambio) | Ven imágenes y audios en el Inbox, con transcripción. El bot avisa y escala las imágenes, y responde los audios. | Enciende el interruptor | Probado antes que en Gallery |
| **Fase 8** | El dueño ve «Configuración del asistente» (personalidad, pasos, «Sobre el negocio») con borrador y publicar | Ayuda o lo hace por él | Primer cliente del asistente de cinco pasos |

Lo que el **Staff** ve, en todas las etapas: su agenda y sus citas, como hoy. No ve configuración, turnos ni costos. El **Setter** ve el Inbox y responde, como hoy.

---

## 16. Plan de entrega

Cada PR sale apagado y se verifica en staging. Las migraciones son solo aditivas y siempre esperan el visto bueno del operador. Todo pasa por staging, como manda el plan. Las tallas son S, M y L.

### 16.1 Las piezas, en orden

**Fase 2: cimientos**

| PR | Qué hace | Depende de | Migración | Talla | Queda apagado / se verifica en staging | Persona fuera del código |
|---|---|---|---|---|---|---|
| 2.1 | **Resolvedor único de dueño**, y los unos 30 lectores pasan a usarlo | — | No | M | Comportamiento idéntico: prueba «dueño nuevo = dueño viejo» en la copia saneada | — |
| 2.2 | Columnas nuevas en conversaciones (cliente, conexión, sede); script de relleno; los creadores las llenan | 2.1 | **Sí** | S | Relleno en staging; conteo de ambiguas | Operador: visto bueno de la migración y del relleno en producción |
| 2.3 | **Función de registro única**, extraída de la ruta de n8n; la ruta la usa | — | No | M | Pruebas de contrato: la ruta responde igual y hace los mismos efectos | — |
| 2.4 | **Conexión de WhatsApp manual**: columnas nuevas, formulario de agencia, las 6 comprobaciones, la configuración de Meta partida en base y signup, y la versión de clave en el cifrado | — | **Sí** | M | Sin variables de Meta en producción, la página dice «no configurado» | Operador: cargar el id y el secreto de la app y el token de verificación en staging; preparar el número de prueba |
| 2.5 | **Entrada única endurecida**: BSUID, referral, nombre de usuario, datos de archivo y botón, edición y borrado, espacio de nombres por conexión, registro único; cuentas desconocidas → 200 | 2.3, 2.4 | No | M | En producción la entrada sigue sin recibir nada: ningún número desviado | — |
| 2.6 | **Interruptor por cliente** (n8n / sombra / MAI) con auditoría, y el **puente** (las rutas de n8n responden `human` con el cliente en MAI, en las cuatro comprobaciones) | 2.2 | **Sí** | S | Todos en «n8n»; pruebas del puente con el workflow de n8n exportado | — |
| 2.7 | **Registro de turnos** (tablas), **alertas** (tabla, panel, correo), salud ampliada, **vigía** de entrada, facturación de OpenAI en su propio ciclo | 2.4 | **Sí** | M | Alertas solo a la lista de guardia de staging | Decisión D3; si se aprueba, crear las cuentas de Sentry y del monitor |
| 2.8 | Doble secreto en el webhook de respuesta humana; guía de rotación | — | **Sí** | S | — | **Operador:** rotar los dos secretos en MAI y en n8n en una hora tranquila |
| 2.9 | Protección de `executions` (prueba en CI) y script de copia cifrada | — | No | S | — | Operador: correr la copia |

**Fase 3: motor**

| PR | Qué hace | Depende de | Migración | Talla | Verificación |
|---|---|---|---|---|---|
| 3.1 | **Capa de herramientas compartida**: la lógica de las rutas web pasa a `src/` y las rutas la llaman | — | No | L | Pruebas de contrato de cada ruta (mismas respuestas byte a byte) |
| 3.2 | Valor «bot» en origen y actor, y los 12 lectores | — | **Sí** | S | Los reportes suman «n8n» y «bot» |
| 3.3 | **Configuración en capas**: tablas de versiones, núcleo@1 y barbería@1 en código, armado del prompt, «Gallery v1», **prueba dorada** | — | **Sí** | M | Prueba dorada en verde |
| 3.4 | **Motor** (servicio «Engine»): cola por conversación, espera, punto de confirmación, arriendos, interfaz de proveedor (OpenAI Responses), herramientas internas, salida, registro de turnos | 2.x, 3.1, 3.3 | **Sí** (tablas de turnos, si no entraron en 2.7) | L | Apagado para todos; pruebas de reglas R1 a R10 con relojes simulados |
| 3.5 | ~~Repetición~~ (cancelada el 2026-12-13). **Evaluación de escenarios con juez**: clientes simulados contra el motor en staging, con herramientas reales sobre una base aislada; juez por conversación; informe con mejoras; escenarios y personas como fixtures sintéticas | 3.4 | No | M | Se cierra con el informe y las mejoras que apruebe el operador, aplicadas |

**Fase 4: lo demás que vive en n8n, más archivos**

| PR | Qué hace | Migración | Talla |
|---|---|---|---|
| 4.1 | **Salida**: BSUID, visto + escribiendo, plantillas generalizadas, conciliación de avisos | No | M |
| 4.2 | Respuesta humana por la conexión según el interruptor; ventana de 24 horas visible; correo y evento de escalamiento desde el motor | No | S |
| 4.3 | **Recordatorios por destino interno**, formato de hora en MAI y registro en el hilo con el resolvedor | **Sí** (tipo de destino) | M |
| 4.4 | **Archivos**: tabla de archivos, descarga, cubo privado, visor en el Inbox (imagen, reproductor, transcripción, documento), transcripción, los dos interruptores | **Sí** | L |

Operador en la fase 4: crear el cubo privado de R2 y sus llaves.

**Fase 5: pantallas de agencia**

| PR | Qué hace | Migración | Talla |
|---|---|---|---|
| 5.1 | «Turnos del asistente» y la comparación de sombra | No | M |
| 5.2 | «Configuración del asistente»: personalidad, pasos con validación, motivos, «Sobre el negocio», borrador y publicar | No | M |
| 5.3 | Costos de IA y tablero de valor alimentados por el motor | No | S |

**Fase 6: barbería de prueba en vivo y modo sombra con Gallery**

| PR | Qué hace | Migración | Talla |
|---|---|---|---|
| 6.1 | Modo sombra: disparo desde el registro de n8n, escrituras simuladas, emparejamiento y juez en segundo plano | No | M |

Pasos de operación de la fase 6:
- desviar el número de prueba a staging y luego a producción (agencia, con botón);
- la barbería de prueba en uso por el equipo;
- Gallery en «sombra»;
- llenar «Sobre el negocio» de Gallery (Mike y la persona con el Doc de la base de conocimiento).

**Fase 7: cambio de Gallery y retiro de n8n**

1. **Cambio de Gallery** con la guía de la sección 5.3. Persona: agencia.
2. **Dos semanas estables.**
3. **Retiro**, siguiendo el apéndice D:
   - pasar la URL general de la app a MAI (panel de Meta, operador);
   - **neutralizar la credencial «MAI 1 OAuth account» en n8n antes de desactivar nada**, para que n8n no pueda borrar la suscripción;
   - desactivar los workflows de n8n;
   - desactivar la conexión n8n en MAI, **sin borrarla**;
   - apagar la ingesta;
   - retirar las APIs de máquina que usaba el bot;
   - cancelar n8n.

   Migraciones: ninguna destructiva.
4. **Decidir la conservación** de las ejecuciones guardadas (decisión abierta del plan).

**Fase 8: asistente para el cliente y segundo paquete**

| PR | Qué hace | Talla |
|---|---|---|
| 8.1 | Asistente de cinco pasos: negocio y sedes, servicios y equipo, conexión de WhatsApp, personalidad y pasos, «Sobre el negocio» y prueba | L |
| 8.2 | Paquete «estética» o «peluquería» | M |
| 8.3 | Versión 2 de la configuración de Gallery con los fallos de 8.5, sedes, productos y medios de pago, cada uno con su repetición | M |

### 16.2 Pasos que necesitan a alguien en el panel de Meta

| Fase | Qué hay que hacer en Meta |
|---|---|
| 2 | Confirmar el modo de la app y su acceso avanzado (17.2). Copiar el secreto de la app y crear el usuario de sistema con permiso de envío sobre la WABA de Gallery y sobre la del número de prueba. Confirmar que Gallery tiene medio de pago en su cuenta de mensajería (17.1). |
| 6 | Ninguno: el desvío por número lo hace MAI con su API |
| 7 | Cambiar la URL general de la app a MAI, en el panel o con la API |

### 16.3 Lo que cambiaría del orden del plan maestro

1. **Adelantar el modo sombra (decisión D11).** El plan lo pone en la fase 6, después de las pantallas. Puede empezar apenas pase la repetición (fin de la fase 3), con una pantalla de comparación mínima, y correr en paralelo con las fases 4 y 5. Así se juntan dos semanas de evidencia sin alargar el calendario. Además, la sombra usa los mensajes reales de Gallery, que son mejor prueba que la barbería de prueba.
2. **Partir la fase 4.** Las respuestas humanas y los recordatorios son **requisito del cambio**. Los archivos (imágenes y audios) **no lo son**, porque se encienden después del cambio según el propio plan. Con la fase 4 junta como está, los archivos podrían retrasar el cambio de Gallery sin necesidad.
3. **El resolvedor de dueño va primero en la fase 2.** Es la base de todo lo demás: identidad, interruptor y registro. Hoy el plan no lo nombra.
4. **El costo de Meta entra en la decisión de «costo de IA incluido».** Desde octubre de 2026 Meta cobra los mensajes de servicio después de 1.000 gratis por número al mes. Para Gallery pesa más que el costo de IA (unos 0,009 USD por conversación).
5. **Un detalle de forma:** el plan dice que vive en `docs/saas/plan-maestro.md`, pero el archivo es `saas-plan-maestro.md`.

---

## 17. Riesgos y preguntas

### 17.1 Riesgos

| Riesgo | Probabilidad | Impacto | Mitigación |
|---|---|---|---|
| Alguien activa o desactiva un workflow de n8n con trigger de WhatsApp y se corta la entrada | Media | Alto | Regla operativa, vigía cada 5 minutos, alerta de silencio y botón «Restaurar entrada» (5.4) |
| La app «sin publicar» deja de recibir o enviar para cuentas ajenas | Baja | Alto | Confirmar en el panel (17.2); no dar de alta otro cliente antes de saberlo |
| Mensajes de servicio no entregados por falta de medio de pago en Meta (más de 1.000 al mes) | Media | Alto, y ya afecta a n8n hoy | Confirmar el medio de pago (17.1) |
| La repetición no alcanza los umbrales | Media | Retrasa | La línea base A/A evita exigir lo imposible; se itera la versión 1 del núcleo |
| Los efectos del registro (pipeline, atribución) difieren en el motor | Media | Medio | Una sola función de registro con pruebas de contrato (2.3) |
| Algún lector olvidado sigue mirando la fila de workflow | Media | Medio | Resolvedor único, prueba de igualdad y el apéndice F como lista de control |
| Opus en Ogg no se transcribe | Baja | Bajo | Se prueba antes de encender; plan B: convertir con ffmpeg |
| Mensajes que no son texto ahora visibles en el Inbox de Gallery | Segura | Bajo, y positivo | Es una mejora acordada; se avisa al equipo de Gallery el día del cambio |
| Error humano en el día del cambio | Baja | Medio | Guía con pasos y botones; volver atrás en dos clics |

### 17.2 Preguntas que solo pueden responder el líder de producto o alguien en el panel de Meta

**Líder de producto:** las decisiones D1 a D12 (sección 1).

**Panel de Meta** (operador o Santiago):

1. **¿La cuenta de mensajería de Gallery tiene medio de pago?** Gallery envía unos 1.300 mensajes de servicio al mes, más que el tramo gratuito. Dónde verlo: Administrador de WhatsApp → Facturación.
2. **¿La app «MontserratAI Demos» está en modo desarrollo o Live? ¿Tiene acceso avanzado a `whatsapp_business_messaging` y `whatsapp_business_management`?** Dónde verlo: Panel de la app → Modo, y Revisión de la app → Permisos y funciones. Esto decide si se puede sumar un segundo cliente con su propia WABA antes de ser proveedor de tecnología.
3. ¿Qué usuario de sistema del portafolio de MAI está detrás de «WhatsApp account» y de «MAI WhatsApp account» en n8n? ¿Caducan sus tokens? ¿Quién crea el token de envío para MAI?
4. ¿Qué campos tiene suscritos hoy la app a nivel general (`messages` y otros)? Lo leerá el vigía cuando MAI tenga el secreto de la app.
5. **El número `1307564932444168`**, ¿de quién es? **¿El número de prueba es `1079483095237963`?** ¿En qué WABA está y quién la posee?
6. Las plantillas de Gallery: ¿hay otras además de `recordatorio_cita_final`? ¿Quién las crea de ahora en adelante?
7. ¿El desvío por número hace la comprobación (`hub.challenge`) y cuánto tarda en aplicarse? Se puede probar con el número de prueba en la fase 6.

**Personas fuera de Meta:**

8. **Mike:** parqueadero, llegadas tarde, atención sin cita, niños, política de cancelación y si hay abono.
9. **Quien tenga el Google Doc «RAG AI agent»:** su contenido, para llenar «Sobre el negocio» de Gallery v1.
10. **Operador:** qué copias automáticas tiene hoy la base de datos de Railway.

---

# Apéndices

## A. Modelo de datos

Todo es aditivo. «tc» significa `tenant_id` + `client_id`, con una llave compuesta `(client_id, tenant_id) → clients(id, tenant_id)`. Los nombres son propuestas.

**A-1. Columnas nuevas en `conversations`** (PR 2.2)
- `client_id uuid NULL`, con FK compuesta a clients.
- `channel_account_id uuid NULL`, FK a `inbox_channel_accounts`.
- `site_id uuid NULL`, FK compuesta a sites.
- Índice `(tenant_id, client_id, last_message_at DESC)`.
- La clave única `(tenant_id, n8n_workflow_id, conversation_ref)` **no cambia**. La columna `n8n_workflow_id` sigue siendo el «espacio de nombres» (no se renombra en este refactor).

**A-2. Columnas nuevas en `inbox_channel_accounts`** (PR 2.4). Todas son NULL o tienen valor por defecto, y no alteran la regla `connected_evidence`:
- `origin text` con CHECK en (`manual`, `embedded_signup`); NULL para las filas existentes.
- `connection_type text NOT NULL DEFAULT 'api_only'`, con CHECK en (`api_only`, `coexistence`).
- `app_id text`.
- `thread_namespace text`. NULL significa `'inbox-channel:'||id`. Para Gallery vale `QgFYQ30VWaup56zH`.
- `token_hint text`, `token_expires_at timestamptz`, `token_scopes jsonb`.
- `send_verified_at timestamptz`.
- `webhook_route text DEFAULT 'app'`, con CHECK en (`app`, `phone_override`).
- `webhook_override_set_at`, `webhook_override_checked_at`.
- `display_phone`, `verified_name`, `quality_rating`, `platform_type`.
- `health_checked_at`, `health_issue`.
- `messaging_account_id` y `whatsapp_account_id`, para el modelo de cuentas de Meta.

**Regla de envío en el código.** Se permite enviar si `state = 'connected'`, o si `state = 'verification_pending'` con `send_verified_at` no nulo y el interruptor del cliente en `mai`.

**A-3. `client_assistant_settings`** (PR 2.6): tc, `mode text NOT NULL DEFAULT 'n8n'` con CHECK en (`n8n`, `shadow`, `mai`), `media_store_enabled bool DEFAULT false`, `media_bot_enabled bool DEFAULT false`, `turns_per_conversation_hour int DEFAULT 30`, `daily_token_budget int`, `updated_by`, `updated_at`. Se agrega `client_assistant_settings_audit`, de solo inserción.

**A-4. Turnos** (PR 2.7 / 3.4)
- **`agent_turns`**:
  - Identidad y ubicación: tc, `conversation_id`, `channel_account_id`, `site_id`.
  - Estado y origen: `kind` (`live`, `shadow`, `replay`); `status` (`waiting`, `running`, `sending`, `sent`, `superseded`, `skipped_mode`, `escalated`, `failed`, `unknown`, `stale`, `capped`).
  - Ventana del turno: `due_at`, `first_inbound_at`, `last_inbound_at`, `inbound_cursor_message_id`.
  - Arriendo e intentos: `lease_token`, `lease_until`, `attempt_no`.
  - Versiones: `core_version`, `pack_version`, `config_version_id`, `prompt_hash`.
  - Respuesta: `reply_message_id`.
  - Tiempos: `timings jsonb`.
  - Totales: `tokens_in`, `tokens_cached`, `tokens_out`, `tokens_reasoning`, `cost_usd numeric`, `meta_cost_usd numeric NULL`.
  - Error: `error_code`, `error_detail`.
  - Fechas: `created_at`, `finished_at`.
  - Índices únicos parciales: `(conversation_id) WHERE status = 'running'` y `(conversation_id) WHERE status = 'waiting'`. Índice `(status, due_at)`.
- **`agent_turn_steps`**: tc, `turn_id`, `seq`, `kind` (`model_call`, `tool_call`, `send`, `error`), `name`, `started_at`, `duration_ms`, `ok`. Los textos van en `payload jsonb` (entrada y salida, recortados a 64 KB), que se purgan a los 90 días con `payload_purged_at`. Para `model_call` se agregan `provider`, `model`, `request_id`, los tokens, `tariff_snapshot jsonb` y `cost_usd`.
- **`agent_usage_monthly`**: vista o resumen por cliente y mes, para el tope y el cobro.

**A-5. Configuración** (PR 3.3)
- **`agent_profile_versions`**: tc, `version_no`, `status` (`draft`, `published`, `superseded`), `payload jsonb` validado por un esquema zod versionado, `core_version`, `pack_version`, `validation_report jsonb`, `created_by`, `published_by`, `published_at`. Índices únicos parciales: un `draft` por cliente y un `published` por cliente.
- El `payload` contiene:
  - `assistant_name`, `greeting`, `address_form` (`tu` o `usted`), `emoji_policy`;
  - `steps[]` con `{key, enabled}` en orden;
  - `escalation_reasons_enabled[]`;
  - `about{cancelacion, abono, parqueadero, llegadas_tarde, sin_cita, ninos, concepto, enlaces[], otros[≤5]}`, cada texto de hasta 300 caracteres;
  - `legacy_overrides`, usado solo por Gallery v1 para los textos fijos de hoy: eslogan y ejemplos de nombres.

**A-6. Archivos** (PR 4.4)
- **`message_media`**: tc, `message_id` (FK a `handoff_messages`), `meta_media_id`, `mime_type`, `sha256`, `file_size`, `voice bool`, `storage_key`, `status` (`pending`, `stored`, `failed`, `too_large`, `purged`), `attempts`, `transcript text`, `transcript_status`, `transcript_model`, `duration_s`, `created_at`, `purge_after`.

**A-7. Alertas** (PR 2.7)
- **`ops_alerts`**: `tenant_id`, `client_id NULL`, `kind`, `severity`, `subject_ref`, `detail jsonb`, `first_at`, `last_at`, `count`, `acknowledged_by`, `acknowledged_at`.
- **`ops_alert_recipients`**: `scope` («equipo de MAI», que recibe todas, o «cliente», que recibe solo las de ese cliente), `tenant_id` y `client_id` (solo para el alcance de cliente), `email` en minúsculas, `created_by`. La editan en «Alertas» solo los administradores de plataforma, porque esas direcciones ven alertas de todos los tenants. El alcance de cliente queda listo, sin pantalla para el dueño, y desde staging nunca recibe correos. Cada alta y baja queda en **`ops_alert_recipients_audit`** (solo inserción: quién, cuándo, qué dirección y qué alcance). **`ops_alert_notifications`** registra cada intento de correo por audiencia (enviado, fallido u omitido) con el número de destinatarios, nunca las direcciones. La 2.7 agrega además `notify_threshold`, `last_notified_at`, `resolved_at`, `dedupe_key` y `environment` en `ops_alerts`, y dos tablas para el vigía y la salud: `entry_watch_state` y `ops_heartbeats`.
- En **`agent_turns`** la 2.7 agrega `inbound_message_ids` y `context_message_ids` (referencias a mensajes del Inbox, nunca texto), para poder mostrar «qué escribió el cliente» y «qué historial vio el bot» después de la purga de 90 días.

**A-8. Salidas** (PR 4.3): en `outbound_destinations` se agrega `kind text NOT NULL DEFAULT 'webhook'` con CHECK en (`webhook`, `whatsapp_connection`) y `channel_account_id uuid NULL`. Los destinos de webhook no cambian.

**A-9. Valor «bot»** (PR 3.2): se amplían los CHECK de `appointments.origin`, `appointments.created_by_type` y `appointment_events.actor_type` para incluir `'bot'`.

**A-10. Handoff webhook** (PR 2.8): `handoff_webhooks.previous_secret_encrypted`, `previous_secret_expires_at`.

## B. Módulos y archivos

| Módulo nuevo o cambiado | Contenido | Archivos actuales afectados |
|---|---|---|
| `src/conversations/owner.ts` (nuevo) | El resolvedor: fragmento SQL y función | Todos los del apéndice F |
| `src/messaging/register.ts` (nuevo) | `registerInboundMessage()`: contacto e identidades (con la misma regla CRM de hoy), referral y atribución, origen, nombre de usuario, oportunidad, inserción deduplicada, `last_user_message_at`, encolar turno o sombra | `web/app/api/handoff/v1/messages/route.ts` (pasa a llamarlo), `src/inboxChannels/ingress.ts` |
| `src/inboxChannels/webhook.ts` + `ingress.ts` | Parseo de BSUID (`wa_id ‖ user_id`), `referral`, `profile.username`, datos de archivo, botón e interactivo, edición y borrado, `user_changed_user_id`; espacio de nombres por conexión | Se modifican |
| `src/inboxChannels/meta.ts` | `readMetaBaseConfiguration` y `readMetaSignupConfiguration` por separado; `debug_token` y lecturas de número y WABA reutilizables para la conexión manual; lectura y escritura del desvío | Se modifica |
| `src/connections/whatsapp.ts` (nuevo) | `saveWhatsappConnection()`, compartido por el formulario manual y Embedded Signup; las comprobaciones 1 a 6; salud; vigía | `web/lib/channelActions.ts` |
| `src/messaging/send.ts` (nuevo, a partir de `sendText.ts`) | `sendText`, `sendTemplate`, `markReadTyping`, más adelante `sendMedia`; `to`/`recipient`; «enviando» antes; un intento; `biz_opaque_callback_data` | `src/inboxChannels/sendText.ts`, `src/inboxTemplates/meta.ts`, `web/lib/sendActions.ts` |
| `src/tools/*` (nuevo) | La capa de herramientas compartida (la lógica que hoy está en las rutas) | `web/lib/schedulingApi.ts`, `semanticParams.ts`, `crmApi.ts`, `availabilityView.ts`, `startWindows.ts`, `availabilityExplainBuild.ts`, `money.ts` (hoy son `server-only`) y sus rutas |
| `src/engine/*` (nuevo) | `queue.ts` (turnos, espera, arriendos), `runtime.ts` (punto de confirmación), `agent.ts` (bucle), `provider/openai.ts`, `prompt/assemble.ts`, `core/v1/*`, `packs/barberia/v1/*`, `replay/*`, `shadow.ts` | — |
| `src/engineMain.ts` + `railway.engine.json` (nuevo) | El servicio «Engine» | — |
| `src/ops/alerts.ts`, `watchdog.ts` (nuevos) | Alertas, vigía, salud | `web/app/api/health/route.ts` |
| `src/outbound/whatsappDelivery.ts` (nuevo) | Destino interno; formato de hora | `src/outbound/dispatch.ts`, `conversationRecord.ts` |
| `src/media/*` (nuevo) | Descarga, almacenamiento (reusa `s3PrivateStore`), transcripción | `web/components/MessageTranscript.tsx` |
| `src/nativeAssistant/*` y `web/app/api/native-assistant/*` | Se dejan de usar (fase 7 los retira) | — |
| `src/handoff/autoReturn.ts` | Incluye las conversaciones nativas; usa el resolvedor | Se modifica |

## C. Interfaces

**C-1. Proveedor de modelo**

```ts
interface ModelProvider {
  id: 'openai';
  respond(req: {
    model: string;
    instructions: string;              // prompt de sistema armado
    input: ModelItem[];                // mensaje actual + resultados de herramientas
    tools: ToolSpec[];                 // {name, description, parameters, strict:false}
    settings: { reasoningEffort?: 'low'|'medium'|'high'; maxOutputTokens?: number };
    timeoutMs: number;
    previous?: ProviderState;          // ítems de razonamiento a devolver
  }): Promise<{ items: ModelItem[]; text: string | null; toolCalls: ToolCall[];
                usage: { input: number; cached: number; output: number; reasoning: number };
                requestId: string }>;
}
```

- La implementación de OpenAI usa `POST /v1/responses`, con `store: false` y los ítems de razonamiento devueltos con `encrypted_content`.
- Ante un 429 o 503 se respeta `Retry-After` con un margen aleatorio, hasta 2 reintentos. Los errores de cuota no se reintentan.
- Fijado para la equivalencia: `gpt-5.6-luna`, `reasoning.effort = medium`, `parallel_tool_calls` por defecto, `strict: false`.

**C-2. Herramienta interna**

```ts
interface EngineTool<I, O> {
  name: string;                        // igual que hoy: 'agendar_cita', ...
  description: string;                 // del núcleo, palabra por palabra en v1
  parameters: JSONSchema;              // los mismos nombres que $fromAI hoy
  run(ctx: TurnContext, input: I): Promise<O>;  // ctx: tc, conversation, site, identity, lastWamid, mode(live|shadow|replay)
}
```

- En modo `shadow`, las herramientas que escriben devuelven un resultado simulado.
- En modo `replay`, todas las herramientas responden desde el oráculo.

## D. Guías de operación

**D-1. Cambio de Gallery.** Es la tabla de la sección 5.3. Para cada paso, los detalles técnicos:
- **C1:** `client_assistant_settings.mode = 'mai'`. Eso queda auditado.
- **C2:** `POST /v25.0/1329841990217604` con `{"webhook_configuration":{"override_callback_uri":"https://app.montserratai.com.co/api/inbox-channels/meta","verify_token":"<META_WEBHOOK_VERIFY_TOKEN>"}}`. Se usa el token de la conexión con `appsecret_proof`. Después se confirma con `GET /v25.0/1329841990217604?fields=webhook_configuration`: debe devolver `phone_number = URL de MAI`.
- **C3:** el primer mensaje firmado deja `webhook_verified_at`, y la cuenta pasa a `connected`.
- **Criterio para volver atrás:** cualquier alerta de envío fallido del bot que no se explique, o un percentil 95 de más de 40 s, en la primera hora.

**D-2. Volver a n8n.**
- **V1:** `POST /{phone}` con `override_callback_uri: ""`. Se confirma con un `GET`: ya no debe aparecer `phone_number`.
- **V2:** `mode = 'n8n'`.

**D-3. Retiro (fase 7, después de dos semanas estables).** Los pasos van en este orden:
1. Con un token de app (id + secreto de la app de MAI), registrar la URL general de la app en MAI: `POST /{app-id}/subscriptions`, `object=whatsapp_business_account`, `callback_url` de MAI, con los mismos `fields` que tiene hoy (leerlos antes con `GET`) y `verify_token`. Desde ese momento también llegan a MAI los avisos de plantillas y de cuenta.
2. Comprobar con `GET` que la URL y los campos quedaron bien.
3. En n8n, **cambiar la credencial «MAI 1 OAuth account» a un secreto inválido**, para que al desactivar el trigger su llamada `DELETE /{app}/subscriptions` falle. **NO CONFIRMADO** qué hace n8n si esa llamada falla al desactivar: se prueba antes en el workflow inactivo «partial test observability flow», con la barbería de prueba vigilando.
4. Desactivar, en este orden, el bot, el handoff, el recordatorio, «Update RAG» y los tres inactivos con trigger. Tras cada uno, comprobar con `GET` que la suscripción general sigue intacta. Si no, repararla con el paso 1.
5. Quitar el desvío por número de Gallery. Ya no hace falta, y deja la URL general como única fuente.
6. En MAI: desactivar la conexión n8n (`is_active = false`, sin borrar), apagar la ingesta y desactivar los destinos y el webhook de n8n.
7. Cancelar n8n después de exportar todos los workflows, que se guardan como historial privado.

## E. Por qué no se reutilizan las tablas del prototipo

`native_assistant_jobs` tiene `execution_id`, `n8n_connection_id`, `max_model_calls ≤ 2` (CHECK), `dispatch_attempts` y estados ligados al despacho a n8n, más disparadores que cancelan trabajos. `native_assistant_ai_usage` es inmutable y está ligado a esos trabajos.

Adaptarlas implicaría varias migraciones y dejaría columnas sin sentido. En producción tienen 0 filas útiles (`native_assistant_accounts` = 0). Se reutilizan sus **patrones** (arriendo, reemplazo, topes, tarifa congelada en el libro de uso), no sus tablas.

## F. Lectores del dueño de la conversación y su paso al resolvedor

Fuente: lectura del código, regla por regla. W = solo workflow (la fila más reciente); B = workflow y nativo; N = solo nativo; X = una unión no canónica con workflows.

| Lector | Archivo | Hoy | Con el resolvedor |
|---|---|---|---|
| Hilo y detalle del Inbox (`getConversationForClient`) y sus ~15 llamadores | `src/db/repositories/handoff.ts:766` | B | Resolvedor |
| Lista del Inbox y tareas (`listConversationsForClient`) | `handoff.ts:879` | B | Resolvedor |
| Insignia de pendientes | `handoff.ts:1164` | B | Resolvedor |
| Página «Escalados» | `handoff.ts:1097, 1145` | B | Resolvedor |
| Vista por workflow (`?workflow=`) | `handoff.ts:819, 961, 944, 796` | W, sin cliente | Queda como historial (solo agencia) |
| Enlace desde la ejecución | `handoff.ts:982` | W | Historial |
| Liberar conversaciones al eliminar un agente | `handoff.ts:591` | **W: las nativas nunca se liberan** | Resolvedor (corrige) |
| Tareas de MAI | `maiTasks.ts:34, 60, 122` | B (copia) | Resolvedor |
| Devolución automática | `src/handoff/autoReturn.ts:44, 65` | **Excluye las nativas; W** | Resolvedor e incluye las nativas |
| Lista de contactos (última conversación) | `contacts.ts:631` | W | Resolvedor |
| Conversaciones en la ficha del contacto | `contacts.ts:766` | **W: no muestra las nativas** | Resolvedor |
| Línea de tiempo del contacto | `contactTimeline.ts:86` | W | Resolvedor |
| Vincular por teléfono y relleno E-5 | `contactIdentities.ts:264, 296, 376` | W | Resolvedor |
| Citas → conversación de origen | `scheduling/appointments.ts:470` | W | Resolvedor |
| Contexto del bot (`/context`) | `handoffContext.ts:30` | W por conexión | Lo usa n8n hasta la fase 7; el motor usa una función interna con el resolvedor |
| Evento `conversation.escalated` | `outbound/snapshot.ts:225` | **W: las escaladas nativas no emiten** | Resolvedor |
| Vista previa de triggers | `outbound/service.ts:576` | W | Resolvedor |
| Registro del recordatorio | `outbound/conversationRecord.ts:134, 144` | X y «el más activo» | Resolvedor + espacio de la conexión |
| Bloqueo al apagar el Inbox | `clientModules.ts:160` | **W: no cuenta las nativas** | Resolvedor |
| Analítica de envíos | `analytics.ts:36`, `n8nExecutionsUsage.ts:157` | X | Resolvedor |
| Actividad en Costos de IA | `llmUsage.ts:189` | **X: riesgo de duplicados** | Resolvedor |
| Relleno de referrals | `attribution/backfill.ts:76` | **X: riesgo de duplicados** | Resolvedor |
| Tablero de valor (Q0 y uniones de turnos) | `valueDashboardSql.ts:31, 51, 173` | Regla «sin ambigüedad», W | Resolvedor (mantiene la exclusión de ambiguas) |
| Asistente nativo, plantillas, envío y avisos | `nativeAssistant*`, `inboxTemplates.ts:50`, `sendText.ts:28`, `ingress.ts:66` | N | Resolvedor o conexión |
| Pipeline, oportunidades, «perdidas», métricas de campaña | `pipeline.ts`, `engine.ts`, `autoLost.ts`, `campaignMetrics.ts` | Sin resolución (las oportunidades tienen `client_id`) | Sin cambio |
| Rutas de máquina (`resolveWorkflowForConnection`) | `workflows.ts:116` | Fila por conexión con `LIMIT 1` | Sin cambio (solo n8n) |

## G. Validador de pasos

Las claves de los pasos son `saludo`, `sede`, `servicio`, `profesional`, `fecha_hora`, `nombre`, `confirmacion`, `correo` y `despedida`.

**Obligatorios:** `saludo`, `servicio`, `fecha_hora`, `nombre` y `despedida`. `sede` es obligatoria si el cliente tiene más de una sede activa y automática si tiene una; por eso el validador recibe el número de sedes.

**Precedencias** (A < B significa «A antes que B»):
- `saludo` < todos los demás;
- todos los demás < `despedida`;
- `sede` < `servicio`;
- `servicio` < `profesional`;
- En `barberia@1` y `barberia@2` se usa `profesional` < `fecha_hora`. Desde `barberia@3` se usa `fecha_hora` < `profesional` para consultar cupos antes de preguntar la preferencia.
- `servicio` < `fecha_hora`;
- `nombre` < `confirmacion`;
- `fecha_hora` < `confirmacion`;
- `correo` < `confirmacion` si ambos están encendidos.

Un paso apagado no participa.

**Prueba exhaustiva:** las 9! = 362.880 permutaciones con todas las combinaciones de encendido.

## H. Correspondencia de motivos de escalamiento

Es la tabla de la sección 8.4. Los 29 códigos que aparecen en `conversation_mode_transitions` se mapean así para la historia y los reportes:
- `user_requested` → `persona_solicitada`
- `special_request` → `peticion_especial`
- `arrival_issue`, `arrival_incident`, `incidencia_al_llegar`, `late_arrival` → `incidencia_llegada`
- `commercial_condition_unconfirmed`, `commercial_policy_unconfirmed`, `commercial_info_unconfirmed`, `unverified_policy`, `policy_confirmation`, `parking_policy_unconfirmed`, `promotion_verification` → `politica_no_confirmada`
- `complaint` → `queja`
- `group_booking`, `multiple_people` → `grupo`
- `price_negotiation`, `price_confirmation` → `negociacion_precio`
- `appointment_not_found`, `booking_not_found`, `appointment_issue`, `appointment_verification` → `problema_con_cita`
- `availability_unverified`, `service_not_confirmed`, `service_not_listed` → `agenda_no_verificable`
- `date_outside_booking_window`, `date_outside_calendar` → `fecha_fuera_de_rango`
- `contact_info_unverified`, `service_question` → `otro`

## I. Lecturas hechas en esta fase (sin escribir nada)

**Meta**, con el token de solo lectura de WA-1, descifrado en memoria y sin imprimir:

| Lectura | Resultado |
|---|---|
| `GET /{waba}/subscribed_apps` | Una app, «MontserratAI Demos» (`1308753707747423`), sin `override_callback_uri` |
| `GET /1329841990217604?fields=webhook_configuration,…` | Solo `application` = la URL del trigger de n8n. `CLOUD_API`, `CONNECTED`, calidad `GREEN`, rendimiento `STANDARD`. |
| `GET /debug_token` | `SYSTEM_USER`, app «MontserratAI Demos», válido, `expires_at = 0`, permisos `whatsapp_business_management` y `public_profile` |
| `GET /{waba}` | `ownership_type = CLIENT_OWNED`, revisión `APPROVED`, empresa verificada |
| `GET /{waba}/phone_numbers` | Un solo número (el de Gallery) |
| `GET /1079483095237963` | `CLOUD_API`, `CONNECTED`, `GREEN`, entregado a la misma URL de n8n |
| `GET /1307564932444168` | Error 100: no existe o no hay permiso |

**Producción**, en solo lectura y con cifras agregadas:
- Navegadores de las sesiones de los últimos 90 días (sección 9.2).
- Gallery tiene: 1 sede activa, 6 medios de pago activos, 4 productos, 2 campañas, 569 toques de atribución, 11 servicios y 2 profesionales que reciben citas.
- Ningún `client_modules.settings` tiene contenido.
- El modelo y las opciones de la última llamada guardada de n8n: `use_responses_api = true`, `max_retries = 2`, `supports_strict_tool_calling = false`.

**Variables de producción**, revisando solo si existen: `R2_*` y `RESEND_API_KEY` están definidas. `META_*`, `NATIVE_ASSISTANT_*`, `OPENAI_API_KEY` y `MEETINGS_STORAGE_*` no lo están en «Web service».

## J. Fuentes externas

- **J-1. Modos de app, permisos y modelo de cuentas:**
  - https://developers.facebook.com/docs/development/build-and-test/app-modes
  - https://developers.facebook.com/docs/graph-api/webhooks/
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview/
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/permissions/
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/app-review
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/whatsapp-business-accounts/
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/account-model-evolution/onboarding/
- **J-2. Desvío de webhooks y suscripciones:**
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/override
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-account/subscribed-apps-api
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/manage-webhooks/
  - https://developers.facebook.com/docs/graph-api/reference/app/subscriptions/
- **J-3. Trigger de WhatsApp de n8n:**
  - https://raw.githubusercontent.com/n8n-io/n8n/master/packages/nodes-base/nodes/WhatsApp/WhatsAppTrigger.node.ts
  - https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.whatsapptrigger/
- **J-4. Entrega, reintentos, firma y TLS:**
  - https://developers.facebook.com/docs/whatsapp/webhooks/create-webhook-endpoint
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/support
- **J-5. Mensajes, BSUID, archivos, visto, «escribiendo», ventana, precios, rendimiento y errores:**
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/audio
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids/
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/mark-message-as-read.md
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/typing-indicators.md
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing.md
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/throughput.md
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes
  - https://developers.facebook.com/docs/graph-api/changelog/
- **J-6. Tokens de usuario de sistema, `debug_token` y `appsecret_proof`:**
  - https://developers.facebook.com/docs/business-management-apis/system-users/install-apps-and-generate-tokens
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/access-tokens
  - https://developers.facebook.com/docs/graph-api/reference/debug_token/
  - https://developers.facebook.com/docs/graph-api/security
- **J-7. Embedded Signup y coexistencia:**
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/overview
  - https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users/
- **J-8. OpenAI: Responses, modelos, razonamiento, herramientas, caché y límites:**
  - https://developers.openai.com/api/docs/guides/migrate-to-responses
  - https://developers.openai.com/api/docs/models/all
  - https://developers.openai.com/api/docs/models/gpt-5.6-luna
  - https://developers.openai.com/api/docs/pricing
  - https://developers.openai.com/api/docs/guides/reasoning
  - https://developers.openai.com/api/docs/guides/function-calling
  - https://developers.openai.com/api/docs/guides/prompt-caching
  - https://developers.openai.com/api/docs/guides/rate-limits
- **J-9. OpenAI: transcripción:**
  - https://developers.openai.com/api/docs/guides/speech-to-text
  - https://developers.openai.com/api/docs/models/gpt-transcribe
  - https://developers.openai.com/api/docs/deprecations
- **J-10. Almacenamiento:**
  - https://railway.com/pricing
  - https://docs.railway.com/reference/volumes
  - https://docs.railway.com/storage-buckets
  - https://docs.railway.com/storage-buckets/billing
  - https://developers.cloudflare.com/r2/pricing/
- **J-11. Ogg/Opus en navegadores y ffmpeg en Railway:**
  - https://caniuse.com/opus
  - https://webkit.org/blog/16574/webkit-features-in-safari-18-4/
  - https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Formats/Containers
  - https://railpack.com/config/environment-variables
  - https://docs.railway.com/builds/railpack

**NO CONFIRMADO en las fuentes:**
- si Meta comprueba la URL de desvío y cuánto tarda;
- si el borrado de la suscripción general corta también las entregas desviadas;
- por qué una app «sin publicar» recibe y envía para una WABA ajena;
- el precio vigente de Sentry;
- que `gpt-transcribe` decodifique Opus dentro de Ogg.
