# saas-ES PR 3: coexistencia en «Conectar WhatsApp»

Punto A (revisión de Meta y plan): 2026-12-16, aprobado por el operador el mismo día.
Base revisada: `origin/staging` en 954b52f.

## 1. Lo que dice la documentación de Meta (revisada hoy)

Meta movió su documentación a `developers.facebook.com/documentation/business-messaging/whatsapp/…`. Las rutas viejas `/docs/whatsapp/…` siguen sirviendo el mismo contenido.

Las fuentes principales:

- [OB] Onboarding de usuarios de la app: https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users
- [OV] Desvíos (overrides) de webhooks: https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/override
- [V] Versiones: https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/versions y `…/embedded-signup/version-4`
- [IMP] Implementación: https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/implementation
- [ERR] Códigos de error: https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes
- [AU] Referencia de `account_update`: `…/webhooks/reference/account_update`
- Referencias de cada webhook: `…/webhooks/reference/history`, `…/smb_app_state_sync` y `…/smb_message_echoes`
- [RC] Reconexión: `…/embedded-signup/reconnect-offboarded-coexistence-clients`
- [TOK] Tokens: `…/whatsapp/access-tokens`

### 1.1 Cómo se activa la coexistencia en v4, y si cambia la configuración

- **En v4**, basta con un parámetro: `extras: { setup: {}, featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3' }` [OB].
- **La configuración** (`config_id`): ni [V], ni la página de v4, ni [IMP] mencionan un ajuste para la coexistencia. Solo piden «WhatsApp Embedded Signup login variation». **No hay nada documentado que Santiago deba cambiar en 1465903522188679.** Lo que sí exige Meta:
  - MAI debe ser Tech Provider o Solution Partner (ya lo es);
  - el celular debe tener WhatsApp Business **2.24.17 o superior**;
  - el Embedded Signup debe tener **registro de sesión** («with session logging»), ver §1.5.
- **v5** trae la coexistencia **encendida por defecto**. Por eso seguimos en v4 explícita: así el camino del número nuevo no ofrece la app sin querer.
- **Países y antigüedad del número:** Meta no publica nada. Las listas de terceros se contradicen y no son fiables. Ninguna excluye a Colombia.
- **El evento de fin** es `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING`. El ejemplo de [OB] trae **solo `waba_id`**, mientras que [IMP] sugiere los tres ids. **Se diseña para que falte `phone_number_id`:** se lee con `GET /{waba}/phone_numbers`.
- **Después del canje, «skip the phone number registration step»** [OB]. Es decir, **nunca `/register`** y no hay PIN. Tampoco existe un Deregister para estos números: el negocio se desconecta solo desde la app (Ajustes → Cuenta → Plataforma empresarial).

### 1.2 Campos de webhook y a dónde llega cada uno

- [OB] pide suscribir cuatro campos, «in addition to» los que ya hay: `account_update`, `history`, `smb_app_state_sync` y `smb_message_echoes`.
- [OV] da la lista cerrada de campos que **sí siguen el desvío** del número o de la cuenta. Incluye `messages`, `smb_message_echoes`, `smb_app_state_sync` y `history`. `account_update` y los de plantillas «do not support callback overrides»: **siempre van a la URL general (hoy el n8n de Gallery).**
- **Conclusión:** con el desvío de cuenta que ya pone el alta (`waba_override`), **el historial, los contactos y los ecos llegan a MAI**. Las fuentes que decían otra cosa no son de Meta.
- **Lo que no queda resuelto** con la documentación, y que confirma la prueba de staging (§5):
  1. ninguna página de coexistencia menciona los desvíos, así que la conclusión descansa solo en la lista de [OV];
  2. [OV] no dice si un desvío entrega un campo que la app **no** tiene suscrito. La lectura segura: los tres campos van suscritos a nivel de app, y el desvío solo cambia el destino.
- **Riesgo para Gallery:** estos eventos solo existen para números en coexistencia. Gallery no recibe nada nuevo mientras su número no esté en la app WhatsApp Business. Se comprueba en el punto B con una lectura (ver §6).
- **`account_update` no se suscribe** (restricción fija). La consecuencia es que MAI nunca recibe `PARTNER_REMOVED` y detecta la desconexión con las revisiones de salud (§1.3).

### 1.3 Ventana de 24 h, códigos y desconexión

- **Sincronización:** `POST /{phone}/smb_app_data` con `sync_type` en `smb_app_state_sync` (contactos) o en `history`.
  - Hay que pedirla **dentro de las 24 h** siguientes al alta; si no, el negocio tiene que desconectarse y repetir el alta.
  - Se pide **una sola vez** («You can only perform this step once»).
  - La respuesta trae un `request_id`.
- **Códigos:**
  - **2593107**: se superó el máximo de llamadas, o sea, ya se pidió. Se trata como hecho.
  - **2593108**: la ventana de 24 h terminó.
  - **2593109**: el negocio apagó el historial en la app. Llega como un webhook `history` con ese error, no como respuesta a la petición. Se guarda como «historial rechazado», separado de «sin historial».
  - **135000**, ⚠️ sorpresa: en [ERR] es un error **genérico** («unknown error with your request parameters»). La lectura «ya pedido» sale de un blog, no de Meta. Propuesta: **en una petición de sincronización**, 135000 cuenta como hecho, como pediste, pero se guarda con su código («hecho sin confirmar»), para que un 135000 real no se esconda. Decisión 3.
- **Historial:**
  - fases 0, 1 y 2 = días 0–1, 1–90 y 90–180;
  - los trozos llegan desordenados (`chunk_order`);
  - `progress` igual a 100 significa completo, y la fase no avisa cuando termina;
  - no hay `from_me`: la dirección se deduce de `from` y `from_user_id`;
  - los multimedia llegan como `media_placeholder` más un segundo webhook, y solo para los de los últimos 14 días;
  - los grupos no se sincronizan.
- **Velocidad:** el número queda fijo en **20 mensajes por segundo** [OB].
- **Lo que cambia en el celular** [OB]:
  - en los chats 1:1 se apagan los mensajes temporales, los de ver una vez y la ubicación en tiempo real;
  - las listas de difusión pasan a solo lectura;
  - ⚠️ **se desvinculan todos los dispositivos vinculados** (WhatsApp Web y escritorio). No estaba en la lista del encargo; va en la pantalla del dueño;
  - llamadas, catálogo, etiquetas y mensajes de bienvenida o ausencia siguen en la app, pero la API no los ve;
  - los mensajes desde la app no abren ni alargan la ventana de 24 h.
- **Desconexión** [AU]:
  - llega como `PARTNER_REMOVED` con `disconnection_info.reason`. `PRIMARY_INACTIVITY` es el celular inactivo unos **14 días**; los compañeros, unos 30. Las demás razones son `USER_RE_REGISTERED`, `CHANGE_NUMBER`, `BUSINESS_DOWNGRADE` y `ACCOUNT_DISCONNECTED`;
  - `ACCOUNT_OFFBOARDED` (cambio de equipo) se reconecta solo en minutos (`ACCOUNT_RECONNECTED`) [RC], y mientras tanto los envíos fallan;
  - **todo eso llega por `account_update`, que no se suscribe.**
- **¿Se puede detectar con revisiones de salud?** Sí, aunque Meta no lo dice directamente:
  - `PARTNER_REMOVED` significa que la cuenta «se dejó de compartir» con el socio. A partir de ahí, el token de MAI pierde acceso a esa WABA;
  - la revisión de token que ya existe (`evaluateScopes` por WABA) y la lectura del número fallarían con un error de permisos;
  - **Meta no documenta** qué valores toman `is_on_biz_app`, `platform_type` y `status` después de una desconexión. Lo mide la prueba de staging (§5, paso 9).
- **131060**, ⚠️ sorpresa: **no es un error de envío.** Es un webhook de mensaje **entrante** «no compatible», «expected»: el primer mensaje de un contacto nuevo, o uno desde un compañero no compatible. Se resuelve en segundos, y el mensaje solo se ve en la app. Se guarda como un aviso en el chat («Este mensaje solo se ve en WhatsApp Business del celular»), sin turno del bot.

### 1.4 Token y comprobaciones

- **Token:** [TOK] habla de «business integration system user access token», sin re-autenticación. **No documenta ninguna diferencia** para el camino de la app. El `debug_token` del sandbox ya dio SYSTEM_USER, sin vencimiento. En la prueba de staging se confirma que la coexistencia da lo mismo; si no, la comprobación 1 falla con su motivo.
- **Comprobaciones 1–6:**
  - la 1, la 2, la 4 y la 5 quedan **iguales**;
  - la **3** hoy **rechaza** `is_on_biz_app=true` y cambia: con `connection_type='coexistence'`, exige `is_on_biz_app=true` **y** `platform_type=CLOUD_API`, y con `api_only` sigue rechazando;
  - la **6**, el envío de prueba, va a **otro celular**, porque el del dueño es el número del negocio.

### 1.5 Registro de sesión

- [IMP] describe el listener de `WA_EMBEDDED_SIGNUP`. El campo de ERROR es `error_code` (no `error_id`), junto con `error_message`, `session_id` y `timestamp`. CANCEL trae `current_step` y FINISH, los ids.
- [IMP] no lo marca como obligatorio, pero [OB] lo pone como **requisito** de la coexistencia.
- Hoy el botón lee esos eventos, pero **no los guarda**. La PR los guarda en la sesión de alta: evento, paso, código y `session_id` de Meta. Nunca se guarda el código de canje ni texto libre de Meta sin recortar.

## 2. Lo que ya existe en el código (sorpresa grande)

Hay un receptor de coexistencia **ya escrito y desplegado**, apagado en la práctica porque no hay ningún número en coexistencia:

- la migración 1850500000000 creó las tablas `inbox_channel_coexistence`, `inbox_channel_sync_events` (cola cifrada) e `inbox_channel_app_contacts`;
- `src/inboxChannels/coexistence*.ts` cubre:
  - la lectura de los eventos (ya conectada en `/api/inbox-channels/meta`);
  - el procesador por lotes (`processPendingCoexistenceEvents`, que ya corre en el Worker de staging);
  - la importación de historial y ecos y el upsert de contactos;
  - la petición única de sincronización.
- `embeddedSignupExtras(v4, true)` ya arma el `featureType`.

Sirve de base, pero **no cumple el encargo** tal como está:

| # | Hoy | Encargo |
|---|---|---|
| 1 | La importación hace `last_message_at = GREATEST(…)` y crea las conversaciones en modo `pending` | No sube el chat ni lo pone en espera de una persona |
| 2 | El eco cambia el modo con SQL directo (`platform_rule`/`whatsapp_app_echo`), por fuera de `transitionMode`. La tabla de saltos legales solo permite `→human` desde `agent` | Igual que una respuesta del Inbox: el mismo camino, incluida la vuelta automática al bot por inactividad (JP-2) |
| 3 | Los ecos `edit` y `revoke` se guardan como un mensaje nuevo | Se aplican al original (`original_message_id`) |
| 4 | Sin 2593107, 2593108 ni 135000. El historial espera a que los contactos queden «aceptados» | Ver §1.3 |
| 5 | `verifyCoexistenceReadiness` exige que la URL **general** de la app sea MAI | Prohibido. Se cambia por: los 3 campos en la suscripción de la app (con cualquier URL) **y** el desvío de cuenta a MAI leído de vuelta |
| 6 | El alta nueva (`signupFinish.ts`, el botón y la comprobación 3) rechaza la coexistencia en tres lugares | Camino aceptado |
| 7 | Sin límite de velocidad | 20 mps |

`README.md` del módulo y `docs/ops/meta-native-onboarding.md` siguen diciendo que la URL general debe ser MAI. Se corrigen.

## 3. Coexistencia frente a un número registrado en otra plataforma

Se acepta como coexistencia **solo si se cumplen las cuatro condiciones**:

1. **El dueño eligió** «Conectar el WhatsApp Business que ya uso». La elección queda en la sesión sellada de `begin`; no la decide el navegador al final.
2. **El popup terminó** con `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING`.
3. **El servidor lee en Meta** `is_on_biz_app=true` **y** `platform_type=CLOUD_API`.
4. **Ninguna otra app** está suscrita a esa WABA (`subscribed_apps`), y la WABA no tiene otro número registrado que no sea de este cliente. El desvío de cuenta movería a todos.

Los demás casos:

- **Registrado sin app:** `CLOUD_API` con `is_on_biz_app=false`. Se sigue **rechazando** como hoy, con «requiere atención» y alerta, por cualquiera de los dos caminos.
- **La app con el camino equivocado:** si el dueño eligió «número nuevo» pero Meta dice que el número está en la app, se rechaza con texto propio («Elige “Conectar el WhatsApp Business que ya uso”»). No se escribe nada.
- **Elige la app pero el número no está en ella:** se aplican las reglas del número nuevo (se rechaza si ya está registrado).

## 4. Orden del alta en coexistencia y la ventana sin ruta

1. Las mismas negativas que hoy (paso A de `signupFinish.ts`, más el §3), antes de escribir nada en Meta.
2. Se reserva la fila (sin PIN) con `connection_type='coexistence'`.
3. **Se suscribe la app con el desvío en la misma llamada, enseguida después del canje.**
   - **En coexistencia no existe la suscripción simple de respaldo.** Hoy, ante un error 100, el alta suscribe sin desvío y pone el desvío después. Con un número vivo, ese hueco mandaría mensajes al n8n de Gallery.
   - Si Meta rechaza la suscripción con desvío, **no se suscribe nada**: «requiere atención» y alerta.
   - No se sabe si en las dos altas de staging Meta aceptó la llamada combinada, porque el registro de conexión no lo distingue. La PR lo registra.
4. Se lee la ruta de vuelta (igual que hoy). Si no se confirma, se desuscribe y se alerta, igual que hoy.
5. **No hay `/register`.**
6. Comprobaciones 1–5 (la 3 adaptada), se guarda y queda «comprobada, falta envío».
7. Se piden contactos e historial, una sola vez, desde el Worker. Primero contactos, después historial; Meta no exige ese orden, pero es el que usa el código existente.

**Por qué el hueco no llega a Gallery:** Meta solo entrega webhooks a las apps suscritas a la WABA, y antes del paso 3 no hay ninguna. Los mensajes del hueco quedan **solo en el celular**.

**El hueco se mide** en el registro de conexión:

- Inicio: el evento FINISH del popup, con la hora del navegador según el registro de sesión, y el momento en que `complete` empieza en el servidor.
- Fin: el momento en que la ruta queda confirmada.
- Referencia: en MAI Piloto, `complete` tardó unos 19 s en total.

**¿Los recupera el historial?** [OB] dice «within 180 days of the time when the business was onboarded», y la fase 0 cubre «day 0 through day 1». **No dice** si incluye lo que llega después del alta y antes de la suscripción. Se mide en la prueba de staging (§5, paso 4).

## 5. Prueba en staging (la que resuelve lo que la documentación no dice)

Con la segunda línea de Santiago (WhatsApp Business ≥ 2.24.17, con chats), un cliente nuevo de staging con un Dueño y un celular controlado aparte:

1. **Antes de añadir los campos:** el vigía guarda la referencia de la suscripción de la app. Santiago añade los 3 campos cuando yo dé la señal. El vigía abre `app_subscription_changed` (esperado) y se cierra a mano.
2. **Alta por «Conectar el WhatsApp Business que ya uso».** La primera vez termina en `staging_blocked`, por la lista de números permitidos: el operador añade el id y se repite. Se revisa:
   - el registro de sesión;
   - el hueco medido;
   - `waba_override` confirmado y el vigía verde;
   - el `debug_token` igual a SYSTEM_USER y sin vencimiento.
3. **Dónde llega cada evento.** En los registros de la entrada de MAI deben aparecer `history`, `smb_app_state_sync` y `smb_message_echoes`. Se compara contra las ejecuciones del n8n de Gallery en esa ventana. Esa comparación la hace el operador o Santiago leyendo n8n; yo no escribo en n8n.
4. **Durante el hueco:** el celular controlado escribe justo cuando se cierra el popup. Después se mira si ese mensaje aparece en el historial importado.
5. **Historial:** se revisan las fases y los trozos, el avance hasta 100, los chats en su fecha (no arriba), sin no leídos, sin Lead, sin turno del bot, y marcados como importados.
6. **Eco:** la segunda línea responde desde el celular. La respuesta aparece en el Inbox como mensaje del equipo y la conversación pasa a humano. Después se editan y se borran mensajes desde el celular.
7. **Entrante real:** el celular controlado escribe. Entra como cliente; con el bot apagado nadie responde, y con el bot encendido responde el bot.
8. **Prueba de envío:** se envía al celular controlado, el dueño confirma y queda «Conectada».
9. (Opcional, al final, con tu OK) **Desconexión desde la app** (Plataforma empresarial). Se mira qué devuelven el token, el número, `is_on_biz_app` y un envío. Con eso se calibra la revisión de salud.
   - ⚠️ Volver a conectar exige un alta nueva, y la sincronización ya no se puede repetir.

## 6. Plan de PRs (staging; producción solo en el punto C)

Migración: una sola, aditiva, con número ≥ 1852900000000. Se vuelve a comprobar contra main y staging justo antes de fusionar.

**PR 3a: `saas/es-coex-1-receive`, recibir bien (sin interfaz)**

- Importación según el encargo:
  - idempotente por id de mensaje;
  - dirección según el remitente;
  - marcada como importada;
  - sin bot, recordatorios, automatizaciones, avisos ni no leídos;
  - sin subir el chat;
  - sin ventana de 24 h;
  - sin Lead (nunca pasa por `registerInboundMessage` ni por `pipelineOnInboundMessage`);
  - una conversación nueva queda en el modo inicial del cliente y en la fecha de su último mensaje.
- **Ecos:**
  - se guardan como mensaje saliente del equipo;
  - un salto legal nuevo `bot|pending → human`, con `source='platform_rule'` y `reason_code='phone_reply'`, pasa por `transitionMode`;
  - la vuelta automática JP-2 cuenta el eco como respuesta humana;
  - `edit` y `revoke` se aplican al original.
- **Contactos:** upsert; un `remove` solo marca el contacto como inactivo en la app y nunca borra datos de MAI.
- **Peticiones de sincronización:** 2593107 cuenta como hecho, 135000 como hecho sin confirmar, 2593108 como vencido, y 2593109 se guarda aparte como «rechazado». Se amplían los CHECK de estado en la migración.
- **131060:** queda como aviso en el chat.
- **Vigía:** una condición de nivel `coexistence_fields_missing`, mientras exista una conexión en coexistencia (crítica, abierta mientras dure). Así se nota cuando una reactivación de n8n reescriba los campos a solo `messages`. El vigía corre cada 5 min.
- Se reemplaza `verifyCoexistenceReadiness`.
- **Pruebas:** fixtures grabados para historial (fases, trozos, avance, rechazado), ecos (texto, media, edición, borrado), contactos (alta y baja), 135000 y 131060, más una prueba de «nada importado ni eco dispara turno, recordatorio, automatización o Lead».

**PR 3b: `saas/es-coex-2-signup`, el alta**

- `begin` guarda el camino elegido.
- `featureType` solo para el camino de la app.
- El parser acepta `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING` solo si la sesión lo eligió.
- La rama de coexistencia en `signupFinish.ts`, según §3 y §4 (sin respaldo simple, sin `/register`), y `connection_type='coexistence'`.
- La comprobación 3 adaptada.
- El registro de sesión.
- La petición de sincronización en el Worker, dentro de las 24 h.
- **Salud:**
  - si fallan el acceso del token a la WABA, `is_on_biz_app`, `platform_type`, `status` o los envíos, durante dos ciclos seguidos (para no saltar con un `ACCOUNT_OFFBOARDED` que se reconecta en minutos), se marca como desconectado;
  - el dueño ve «Abre WhatsApp Business en tu celular para volver a conectar»;
  - se abre una alerta nueva `coexistence_disconnected`.
- Las reglas de #246 y #247 se mantienen. Ni los ecos ni el historial cuentan como «mensaje de una persona real».

**PR 3c: `saas/es-coex-3-owner-page`, la pantalla del dueño**

- Las dos opciones, con la coexistencia primero.
- La pantalla de «qué cambia en tu celular y qué no»: mensajes temporales, ver una vez, ubicación en vivo, difusión en solo lectura, dispositivos vinculados que se desconectan, abrir la app cada 13 días.
- El aviso de pago de #238 en los dos caminos.
- Una línea para la prueba: «Escribe “hola” desde otro celular, porque el tuyo ya es el WhatsApp del negocio».
- El estado del historial (importando / listo / no lo compartiste).
- Capturas con el arnés real, como en el rediseño.

**PR 3d: `saas/es-coex-4-pacing`, 20 mps**

- Un ritmo por número, compartido entre Web, Worker y Engine (contador por segundo en Postgres; tope de 15/s para tener margen).
- Se usa en los cinco caminos de envío: `sendText`, `outbound/direct`, `engine/sender`, `inboxTemplates/meta` y el envío de prueba.
- Se aplica a todos los números, porque el costo es mínimo.

**El orden:** 3a, 3d y 3b se pueden revisar en paralelo; 3c depende de 3b. La prueba de staging (punto B) va cuando estén las cuatro.

## 7. Decisiones del operador (2026-12-16)

1. **Plan y orden:** se aprueban las cuatro PR en el orden 3a, 3d, 3b, 3c.
2. **Condiciones:** se aprueban las cuatro condiciones del §3. Si otra app está suscrita a la cuenta, el dueño lee: «Tu WhatsApp está conectado a otra plataforma. Desconéctalo de ahí y vuelve a intentarlo».
3. **135000:** queda como «hecho sin confirmar» (`unconfirmed`, con su código guardado), visible para el equipo de MAI.
4. **Llamada combinada:** si Meta rechaza la suscripción con desvío, el alta se detiene. El dueño recibe un mensaje claro y el equipo de MAI una alerta.
5. **Desconexión:** se declara después de dos ciclos fallidos seguidos. En los números con coexistencia, la revisión de salud corre cada hora, y un envío que falla por desconexión cuenta de inmediato.
6. **Paso 9 de la prueba:** sí, siempre que Santiago esté de acuerdo.
7. **Lectura en producción:** el operador dio OK explícito para una sola lectura, el GET de `is_on_biz_app` del número de Gallery, y nada más.
   - La sesión no la pudo hacer: para tener la credencial había que leer el token cifrado de la base de producción, y eso va más allá de «solo el GET». El modo automático la bloqueó.
   - Queda pendiente antes de que Santiago agregue los campos. Las salidas posibles: Santiago lo confirma mirando el celular de Gallery (si no aparece en la app WhatsApp Business, `is_on_biz_app` es falso), o el operador aprueba también esa lectura del token.

## 8. Avance

- **PR 3a** (`saas/es-coex-1-receive`, migración 1852900000000): el receptor según el §6.
  - Los fixtures de `test/fixtures/meta-coexistence/` siguen la forma documentada por Meta con datos sintéticos. Después de la prueba de staging se agregan los eventos reales, sin datos de clientes.
- **PR 3d** (`saas/es-coex-4-pacing`, migración 1853000000000, #249): ritmo de 15 envíos por segundo por número, compartido entre Web, Worker y Engine; se fusiona después de #248.
- **PR 3b** (`saas/es-coex-2-signup`, migración 1853100000000, apilada sobre 3a): el alta en coexistencia.
  - El camino elegido viaja **sellado** en el estado de la sesión (y queda en la fila para el registro). El navegador no lo puede cambiar.
  - Las cuatro condiciones del §3, con las palabras del operador para «otra plataforma». Si falta el número en el evento de Meta, se lee de la cuenta: el único número, o el único que está en la app; nunca se adivina entre varios.
  - La llamada combinada va justo después del canje y de las lecturas de rechazo (en paralelo), **sin** suscripción simple de respaldo. Si Meta la rechaza: se deshace, «requiere atención» y alerta (`route_rejected`).
  - Sin PIN y sin `/register`. El hueco queda medido en el registro de conexión (`signup_route_confirmed` → `gap`: popup→servidor, servidor→canje, canje→ruta).
  - **Nada se pierde en el hueco:** mientras la fila en coexistencia está ruteada pero sin guardar, la entrada responde 503 a mensajes y ecos, y Meta los vuelve a enviar.
  - Contactos e historial se piden justo después de guardar; la revisión de salud (cada 15 min) barre lo que falte dentro de las 24 h y, pasado el plazo, marca «vencido» sin llamar a Meta.
  - **Salud** (`src/connections/coexistenceHealth.ts`): cada hora, token con acceso a la cuenta, número `CONNECTED` en `CLOUD_API` e `is_on_biz_app`. Dos fallas seguidas = desconectado: «requiere atención», el dueño lee «Abre WhatsApp Business en tu celular para volver a conectar» y se abre la alerta `coexistence_disconnected`. Un envío del Inbox o del motor que falla con un código de desconexión cuenta de inmediato. Si vuelve a pasar, la conexión se restablece sola y la alerta se cierra. Los códigos se calibran en el paso 9 de la prueba.
  - Los recordatorios (plantillas) no cuentan todavía como envío fallido; los cubre la revisión horaria.
- **PR 3c** (`saas/es-coex-3-owner-page`, sin migración, apilada sobre 3b): la pantalla del dueño.
  - Primero se elige cómo: «Conectar el WhatsApp Business que ya uso» (primero) o «Usar un número nuevo». El botón de Meta aparece después de elegir.
  - El camino de la app muestra «qué cambia en tu celular» antes de abrir Meta: lo que sigue igual, y lo que cambia (WhatsApp Web y computador se desconectan, mensajes temporales, ver una vez y ubicación en tiempo real se apagan, difusión solo lectura, abrir la app cada 13 días). El aviso de pago de #238 está en los dos caminos.
  - Una conexión en coexistencia dice en una línea que el «hola» de la prueba sale de otro celular, y muestra los chats anteriores: trayéndolos, ya en MAI, no compartidos, o desde que conectaste.
  - «Volver a conectar» abre el mismo camino que la conexión tenía.
  - Capturas del arnés real: `WA_COEX_SHOTS=<carpeta>` en `test/unit/whatsappCoexistenceLayout.test.ts`.
- **Limpieza de la línea de prueba** (`saas/es-coex-cleanup`, sin migración): `npm run saas:coex-test-cleanup` borra de staging todo lo que trajo la línea de prueba y deja el cliente y su Dueño vacíos. Simula por defecto, cuenta y compara cada tabla, y se niega fuera de staging o si el cliente tiene algo que no viene de esa línea. Se corre después del paso 10 y solo con el OK del operador (scripts/saas/README.md).
- **Ediciones y borrados** (`saas/es-coex-message-updates`, migración 1853200000000; operador, 2026-12-20). En la prueba de staging, Meta sí envió la edición y el borrado hechos desde la app, y MAI los guardó, pero el Inbox no los mostraba.
  - El Inbox muestra el texto editado con «Editado» junto a la hora, y un mensaje borrado como «Mensaje eliminado», sin el texto anterior. Vale para los mensajes del equipo y para los de los clientes, en la conversación y en la lista (`whatsappChange` en `web/lib/inboxView.ts` y `visibleMessageText` en `src/db/repositories/handoff.ts`; las dos siguen la misma regla). El texto original se sigue guardando.
  - Una edición o un borrado sin su mensaje original nunca se descarta en silencio ni se vuelve un mensaje nuevo. Espera cifrado en `inbox_channel_pending_updates` y se aplica en cuanto llega el original (`src/inboxChannels/pendingUpdates.ts`).
  - Si no tiene original, queda un aviso en el historial de la conexión, «Sincronización con WhatsApp Business»: con cantidades, sin el texto de ningún mensaje. El aviso se deja una sola vez por cambio, en estos casos:
    - un eco, después de sus tres intentos;
    - una edición en vivo de un cliente, solo en números de coexistencia;
    - una edición del historial, cuando el historial termina.
  - El historial aplica las ediciones y los borrados antiguos sobre su mensaje original, aunque el original llegue después, en otro trozo.
  - No cubre todavía: el contexto que ve el asistente, el Pipeline y la ficha del contacto siguen mostrando el texto original.
- **Alerta del vigía con huellas** (`saas/watcher-alert-fingerprints`, sin migración; operador, 2026-12-20). Antes, cuando cambiaba la suscripción general de la app, el vigía cambiaba su referencia, y después nadie podía saber qué había cambiado. Ahora la alerta `app_subscription_changed` guarda en su detalle:
  - de la dirección: el tipo y la huella, antes y después (nunca la dirección misma);
  - de los campos: los nombres y su huella, antes y después;
  - los campos agregados y quitados, y qué partes cambiaron.
  
  Se lee con un SELECT de solo lectura sobre `ops_alerts.detail`. La página de alertas y el correo siguen sin mostrar el detalle.

## 9. Punto C (producción): condición para abrirlo

Se ve después del cambio de Gallery (operador, 2026-12-20). **Condición para abrirlo:** un alta completa en coexistencia con una cuenta de Facebook **sin rol en la app** y con **su propio número**. Antes del 2026-12-18, a quien no tenía rol Meta le decía que la app «está en cambios». El 2026-12-18, `public_profile` recibió acceso avanzado; después, una cuenta sin rol en la app pasó el inicio de sesión de Meta y la frenó su portafolio comercial, no la app (según el operador). Lo pendiente es un alta completa con una cuenta sin rol. La prueba de staging del 2026-12-20 se hizo con una cuenta con rol.
