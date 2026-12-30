# saas-ES: «Conectar WhatsApp» con Embedded Signup v4 — punto A

Estado: **punto A aprobado el 2026-12-11** (respuestas en §5). PR 1 abierta; espera el OK para unirse. Nada escrito en Meta, n8n ni producción.

## 1. Revisión de la documentación de Meta (2026-12-10)

Páginas leídas: Embedded Signup overview, versions, version-4, version-5, implementation, onboarding-customers-as-a-tech-provider, webhooks/override y la referencia de `subscribed_apps`. Ninguna página trae fecha de «última actualización». No se encontró ningún cambio con fecha posterior al 2026-11-19.

| Tema | Lo que dice Meta hoy | Impacto |
|---|---|---|
| Versión | v4 sigue admitida, **sin fecha de retiro** («TBD»). La más reciente es v5 (2026-10-20). Una petición sin `version` o con una inválida se atiende como v4. | Se usa v4 explícita, como se pidió. |
| Coexistencia | En v4 es opcional (`featureType: whatsapp_business_app_onboarding`). En v5 viene **encendida por defecto**. | Con v4 y sin `featureType`, queda apagada. Además, el servidor rechaza `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING` y `is_on_biz_app=true`. |
| Código del popup | El código canjeable dura **5 minutos**. Se canjea con `oauth/access_token` (`client_id`, `client_secret`, `code`). | La sesión de MAI (de un solo uso, 15 min) sigue igual. El canje tiene que ocurrir dentro de esos 5 min. |
| Token que se obtiene | «Business integration system user access token». **La documentación no dice qué `type` devuelve `debug_token`.** | La comprobación 1 de la 2.4 exige `type === 'SYSTEM_USER'`. Si Meta devuelve otro valor, el alta falla en la comprobación 1. Se confirma con el sandbox en el punto B. |
| Pasos después del popup | Canje → `POST /{waba}/subscribed_apps` → `POST /{phone}/register` (PIN de 6 dígitos) → medio de pago del cliente. | Ver el orden propuesto en §2. |
| **Desvío en la misma llamada que suscribe** | El ejemplo pone `override_callback_uri` + `verify_token` en `POST /{waba}/subscribed_apps`. Pero la página de desvíos dice: «Before setting an alternate callback URL, make sure your app is subscribed to webhooks on the Messaging account». Fuentes externas (no de Meta) reportan el **error 100** si se pide el desvío sin suscripción previa. La documentación no dice si la llamada es atómica ni si Meta comprueba la URL durante la llamada. | **No se puede contar con que el desvío y la suscripción ocurran en un solo paso atómico.** El diseño no puede descansar en eso (ver §2). |
| Desvío por número antes de suscribir | La documentación no lo dice. Solo da la condición general de arriba. | No se cuenta con ello. |
| Prioridad | Número → cuenta (WABA) → URL general de la app. | Sin cambios respecto del diseño §5.2. |
| Campos que no siguen el desvío | Plantillas (`message_template_*`, `template_category_update`) y cuenta (`account_update`, `account_review_update`, `account_alerts`). | El `account_update` del alta **siempre** llega a la URL general (n8n). Esto no es un mensaje, pero puede crear una ejecución de n8n. Se mira en el punto B. |
| Suscripción automática | «you must subscribe your app» después del flujo. La documentación no menciona ninguna suscripción automática. | La suscripción la hace MAI, y es el único momento en que pueden empezar a llegar mensajes. |
| Acceso avanzado / Live | Sin acceso avanzado aprobado no se puede dar de alta a clientes. En modo Live, el popup solo muestra los permisos aprobados. | Lo confirma Santiago en el punto B. |

## 2. Dónde el plan está mal

1. **«El desvío en la misma llamada que suscribe»** no está garantizado (§1). Por eso **la garantía no puede venir de Meta. Tiene que venir del orden de los pasos:** un número **sin registrar** no recibe mensajes. Por lo tanto, la suscripción y el desvío van **antes** de `register`, y el registro va **último**, solo cuando Meta ya confirmó la ruta leyéndola de vuelta.
   - Consecuencia: un número que **ya está registrado** en Cloud API (por ejemplo, uno que viene de otro proveedor) no tiene un orden seguro. En esta pieza se rechaza: pasa a «requiere atención», no se suscribe la app y se dispara una alerta. Lo revisa la agencia. **Pide decisión del operador.**
2. **El vigía de la 2.7 trata cualquier desvío de cuenta como anomalía** (`waba_override_present`, y `webhook_route` solo admite `app | phone_override`). Si el alta desvía la cuenta (WABA), el vigía abriría «cambió la entrada» en cada alta. Hace falta un valor de ruta nuevo, `waba_override`, lo que implica una **migración aditiva** (ampliar el CHECK) y que el vigía espere el desvío propio en la cuenta. Recomiendo desviar la cuenta y no solo el número, porque así también quedan cubiertos los números que el negocio agregue después a esa cuenta.
3. **Si Meta no confirma la ruta, «la app no queda suscrita»** obliga a deshacer la suscripción (`DELETE /{waba}/subscribed_apps`) en la cuenta **del cliente nuevo**, porque Meta exige suscribir antes de desviar. No es la suscripción general ni la de Gallery, pero es una escritura que quita una suscripción. **Pide el OK del operador.** La alternativa es dejarla suscrita con el número sin registrar, lo que también es inofensivo: sin registro no hay mensajes.
4. `docs/ops/meta-native-onboarding.md`, paso 3, dice que hay que poner `/api/inbox-channels/meta` como receptor de la app. Eso cambiaría la URL general, que está prohibido. **No se sigue.** La guía se corrige en la PR 2.
5. El código archivado (`69acdd6^`, `completeMetaAuthorization`) suscribe la app **sin desvío** y guarda con `persistVerifiedMetaAuthorization`, no con la función de guardado de la 2.4. Restaurarlo tal cual dejaría al número nuevo entregado a n8n. Por eso, en la PR 1 la acción de completar **no llama a Meta**.
6. El mensaje del operador menciona «el plan de Santiago (resumen abajo)», pero **el resumen no venía en el mensaje**. Tampoco lo encontré en el repositorio. Este plan parte de `saas-plan-maestro.md`, `saas-1-diseno.md` §4–§5 y el código.

## 3. PR 1 — `saas/es-1-connect-button` (sin migración)

- Se restaura de `69acdd6^`, adaptado:
  - la carga del SDK de Facebook (`connect.facebook.net`, con tiempo de espera);
  - el `FB.login` con `config_id`, `response_type: 'code'`, `override_default_response_type` y `extras` v4 sin `featureType`;
  - la escucha de `message` solo desde `https://www.facebook.com` y `https://web.facebook.com`;
  - CANCEL y ERROR, y el tiempo de espera de 120 s.
- Sale el asistente de tres situaciones. Coexistencia y «otra plataforma» quedan fuera.
- Lado servidor (`src/connections/signup.ts`), como rutas `POST /api/whatsapp-connection/{id}/signup/{begin,complete,cancel}` detrás del mismo control de acceso de la 2.4 (`withSignupAccess`: solo el Dueño, solo con el alta encendida; si no, 404):
  - Son rutas y no server actions, porque así comparten el control de acceso y el same-origin de la página de la 2.4.
  - La sesión es un estado **sellado** con la clave del servidor (AES-256-GCM), ligado a actor, tenant y cliente, que dura 15 min.
  - No se reusan `prepare/claimChannelAuthorization` porque crean filas «configurando» en `inbox_channel_accounts`: eran justo las cuentas inertes que se limpiaron en producción con la #170.
  - Que sea de un solo uso llega en la PR 2, con una tabla de sesiones en su migración.
  - `complete` valida y responde «todavía no disponible» **sin llamar a Meta ni guardar nada**.
  - Un negocio que ya tiene cualquier conexión de WhatsApp (2.4, una fila del asistente viejo, o la conexión de plantillas WA-1, como Gallery) no ve el botón y recibe 409.
- El botón «Conectar WhatsApp» va en Ajustes › Conexión de WhatsApp, en el hueco de la 2.4:
  - solo para el Dueño;
  - solo si `readMetaSignupConfiguration()` (`META_CHANNELS_ENABLED=true` más la configuración de signup), que está apagado por defecto;
  - `signupAvailable` deja de ser `false` fijo.
- Textos para el Dueño sin «token», «WABA» ni «API».
- Inbox › Canales sigue de solo lectura y enlaza a esta página.
- Pruebas:
  - sin la bandera, ni el botón ni el SDK;
  - sin rol de Dueño, nada;
  - el estado es de un uso y caduca;
  - una ventana cancelada, un mensaje de otro origen o un evento de coexistencia se ignoran o cancelan;
  - `complete` nunca hace fetch.

## 4. PR 2 — `saas/es-2-signup-finish` (migración aditiva, número sobre la última de main y staging)

El orden, en `src/connections/signup.ts`, dentro de una sola función orquestadora:

1. Reclamar el estado (de un uso). Si caducó o ya se usó: «la sesión venció», sin llamadas.
2. Antes de llamar a Meta: ¿el número es de otro cliente? (`phoneNumberHolder`). Si lo es, se rechaza sin canje.
3. Canjear el código, solo en el servidor (≤5 min). Comprobaciones 1–3 con el token del negocio: app de MAI, permisos con `granular_scopes` que incluyan **esa** WABA, número de esa WABA y no coexistencia.
4. **Puerta de registro:** si el número ya está registrado o CONNECTED, «requiere atención» y alerta, **sin suscribir** (decisión pendiente, §2.1).
5. Cifrar y guardar el PIN antes de cualquier escritura en Meta.
6. Suscribir **con** `override_callback_uri` (la entrada de este entorno) y `verify_token` en la misma llamada. Si Meta responde 100, suscribir sin cuerpo y desviar enseguida. El número sigue sin registrar, así que no entra nada.
7. **Leer de vuelta** `GET /{waba}/subscribed_apps` y `GET /{phone}?fields=webhook_configuration`. El desvío propio tiene que estar en la cuenta (y nada ajeno en el número). Se reintenta dentro de un plazo acotado.
   - Si no se confirma: «requiere atención», alerta `entry_changed` o una nueva del catálogo, deshacer la suscripción (decisión pendiente, §2.3) y **no registrar**.
8. Guardar `webhook_route='waba_override'` y `webhook_override_set_at` en la misma transacción que `saveWhatsappConnection(origin:'embedded_signup')`.
9. Solo ahora: `register` con el PIN y leer otra vez el número.
10. Comprobaciones 4–5. Resultado: «comprobada, falta envío». La comprobación 6 (envío de prueba) sigue siendo la de la 2.4.

- **Vigía:** `waba_override` exige el desvío propio en la cuenta. Un desvío por número ajeno o la falta del desvío dispara la alerta.
- **Prueba de garantía:** una prueba de propiedad recorre cada fallo posible en cada paso y comprueba que nunca termina con «suscrita y registrada» sin la ruta confirmada y guardada.
- **Pruebas guardianas:**
  - ningún código fuera del orquestador hace POST a `subscribed_apps`;
  - nadie escribe en `/{app}/subscriptions`;
  - `register` solo se llama después de confirmar la ruta.
- **Pruebas de cada paso y de cada fallo:**
  - ventana cancelada;
  - sesión vencida;
  - código vencido;
  - token de otra app;
  - permisos sin esa WABA;
  - número de otro cliente;
  - número ya registrado;
  - suscripción rechazada;
  - desvío no confirmado;
  - PIN o registro fallido;
  - resultado desconocido (tiempo de espera), sin reintentos a ciegas.
- Se corrige `docs/ops/meta-native-onboarding.md`.

## 5. Decisiones del operador (2026-12-11)

1. Los números ya registrados se rechazan en esta pieza: «requiere atención» más alerta. El piloto es un número nuevo.
2. Si Meta no confirma el desvío: se desuscribe la app de la cuenta **del cliente nuevo** (nunca la de Gallery), la conexión queda en «requiere atención» y se manda la alerta.
3. Aprobados la migración `waba_override` y el cambio del vigía (PR 2).
4. La prueba de envío (comprobación 6) la hace el Dueño desde su página, con «¿Te llegó?». El equipo de MAI también puede hacerla (PR 2).
5. **Webhook:** no se agrega ningún campo a la app; solo `messages`. El alta se completa con lo que devuelve la ventana de Meta, sin `account_update`.

De Santiago, listo en Meta: configuración `1465903522188679` (v4, solo WhatsApp Cloud API, solo cuentas de WhatsApp, los dos permisos, token de usuario del sistema que no vence). SDK de JavaScript activado, con producción y staging en las URI de redirección y en los dominios permitidos.

## 6. Comprobación de la decisión 5 con la documentación (2026-12-11)

- **La página de implementación dice:** «You must be subscribed to the account_update webhook, as this webhook is triggered whenever a customer successfully completes the Embedded Signup flow». Es la única frase que lo pide.
- **Técnicamente no hace falta.** Lo que el alta necesita llega por otros caminos:
  - la cuenta y el número, en el evento `WA_EMBEDDED_SIGNUP` / `FINISH` de la ventana (session info v3);
  - el código, en el callback de `FB.login`.
  - Ningún paso posterior (canje, suscripción, desvío, registro) depende de `account_update`.
- **Además, conviene no agregarlo:**
  - `account_update` no sigue desvíos: llegaría a la URL general, es decir, a n8n.
  - El disparador de n8n no filtra por campo, así que cada evento crearía una ejecución en Gallery.
  - Cambiar la lista de campos de la app rompe la comprobación de n8n, que exige exactamente `messages` (§7).
- **Lo que se pierde:**
  - Si el navegador se cierra entre el FINISH y el canje (el código dura 5 minutos), MAI no se entera del alta. Se vuelve a pulsar el botón.
  - Las bajas desde Meta (PARTNER_REMOVED y similares) tampoco llegarían. Hoy ya no llegan a MAI, por la misma razón (no siguen desvíos). Las detectan la salud diaria (`debug_token`) y el vigía.
- **Riesgo residual:** que Meta exija el campo en una revisión de la app. La documentación no dice que la revisión lo verifique.

## 7. El disparador de WhatsApp de n8n (exportación «(21) + botones recordatorio», solo lectura)

- **El nodo:** `whatsAppTrigger` v1, `updates: ["messages"]`, `messageStatusUpdates: []`. Código del nodo en n8n (master):
  - `webhook()` no filtra por campo: todo evento firmado de `whatsapp_business_account` crea una ejecución, salvo los que traen `statuses`, que `[]` descarta.
  - Al activarse, `checkExists` busca una suscripción de la app con los campos **exactamente** iguales a `updates`. Si no la encuentra, `create` hace `POST /{app}/subscriptions` con su URL y `fields=["messages"]`.
  - Al desactivarse, `delete` borra la suscripción entera del objeto `whatsapp_business_account`.
  - Si guardar o republicar un workflow activo lo desactiva y lo vuelve a activar depende del núcleo de n8n, que no se revisó.
- **Sorpresa:** en esta exportación, «Switch: número entrante» solo tiene salidas para el número de prueba de MAI y los dos de Gallery, sin salida por defecto. Un mensaje de un número desconocido crea una ejecución pero termina en ese switch, sin respuesta ni registro en MAI. La garantía de la ruta sigue haciendo falta, por las ejecuciones y porque la versión viva puede cambiar.

## 8. PR 2 tal como quedó (2026-12-11)

Archivos:
- `src/connections/signupFinish.ts`: el orquestador.
- `src/connections/signupGraph.ts`: las únicas cuatro escrituras de configuración en Meta (canje del código, suscripción con desvío, desuscripción y registro).
- `src/db/repositories/whatsappSignup.ts`: el SQL.
- La migración `1852200000000`.

El orden vive en el comentario de `signupFinish.ts`, pasos A a F. En qué cambió frente a §4:

- **La conexión se reserva antes de escribir en Meta.** Es una fila en «configuring» con el token y el PIN cifrados (no se vigila y no puede recibir). Así, un alta interrumpida que el dueño repite con la misma cuenta y el mismo número se completa **sobre esa misma fila y con el mismo PIN**, sin duplicar (operador, 2026-12-11).
  - La ruta (`webhook_route='waba_override'`) se guarda **solo** después de la lectura de vuelta.
  - `saveWhatsappConnection` (origin `embedded_signup`) llega al final, tras las comprobaciones 1–5. No va en la misma transacción que la ruta, porque entre las dos está el registro.
  - Otro número mientras uno está pendiente se rechaza con «other_pending».
- **Rechazos extra antes de cualquier escritura:**
  - cualquier número de la cuenta elegida que sea de Gallery (ids fijos) o de otro negocio, porque un desvío por cuenta mueve todos sus números;
  - una cuenta de otro negocio en MAI (también WA-1);
  - una cuenta que la app de MAI ya desvía a otro lugar;
  - un entorno sin entrada propia HTTPS conocida.
- **Después de registrar se lee la ruta otra vez.** Si cambió, se deshace igual que una ruta no confirmada: desuscribir, «requiere atención» y alerta.
- **Alerta:** un tipo nuevo `signup_attention` (grave) en el catálogo.
  - Si la desuscripción se confirma, el token se borra: no queda nada que vigilar.
  - Si no se confirma, el token se conserva y el vigía ve la cuenta.
- **Guardas:** la suscripción simple sin cuerpo de `graph.ts` («Suscribir» de la 2.4) sigue existiendo. Por eso la guarda no prohíbe todo POST a `subscribed_apps`, sino cuatro cosas fuera de `signupGraph.ts`:
  - fijar `override_callback_uri` (salvo el script de la 2.4 para el número de prueba);
  - `/register`;
  - el DELETE de `subscribed_apps`;
  - el canje del código.

  Además, solo `signupFinish.ts` importa `signupGraph.ts`, y el canje archivado de `meta.ts` no lo importa nadie.
- **Prueba de garantía** (`test/integration/whatsappSignup.test.ts`, con un Meta falso con estado):
  - por cada punto de fallo se comprueba que ningún número quede registrado con la app suscrita sin el desvío propio en la cuenta, también en el instante del registro;
  - y que nada toque el webhook general ni el número de Gallery.
  - Una mutación que se salta la lectura de vuelta hace fallar tres de esas pruebas.
- **Vigía:** `waba_override` exige el desvío propio en la cuenta y ningún desvío ajeno en el número. Si falta: `waba_override_removed`; si es ajeno: `waba_override_elsewhere`.
- **Prueba de envío del dueño (decisión 4):**
  - el dueño escribe solo su teléfono;
  - MAI elige una plantilla aprobada sin variables, o texto si no hay;
  - el dueño confirma «¿Te llegó?» solo de una prueba que envió él;
  - el equipo de MAI sigue pudiendo hacer las dos cosas.
- **Fuera de esta PR:** v5, coexistencia y `account_update`.

Dos incógnitas de Meta que se comprueban en el punto B; las dos fallan del lado seguro:
1. El `type` que devuelve `debug_token` para el token de integración del alta. La comprobación 1 exige `SYSTEM_USER`. Si Meta dice otra cosa, el alta se detiene antes de escribir.
2. Si `webhook_configuration` de un número sin registrar muestra la cuenta. Si no la muestra, decide `subscribed_apps` (desvío exacto). Si muestra algo ajeno, se deshace.


## 9. Prueba con el sandbox en staging y arreglo de capacidad de envío (2026-12-16)

**Lo que salió en la prueba** (staging, «Sandbox ES», solo lectura):
- Las dos incógnitas del punto B quedaron resueltas:
  - el token del alta es `SYSTEM_USER` y no caduca;
  - el desvío propio en la cuenta quedó confirmado y Meta verificó la entrada de MAI.
- El número quedó registrado y las comprobaciones 1 a 5 pasaron.
- La prueba de envío falló:
  - dos intentos sin destinatario de prueba: 131030, rechazado en el acto;
  - dos intentos aceptados por Meta, que luego mandó el estado `failed` en ~1 s, por la entrada de MAI.
- La causa la dio `health_status` del número: la cuenta (WABA) está BLOCKED por 141006, falta el método de pago (el alta lo dejó omitir). Meta bloquea los mensajes que inicia el negocio (plantillas: recordatorios, la prueba); las respuestas a quien escribe sí salen.
- Otros datos de Meta: `account_review_status` = PENDING (el «pendiente»), negocio sin verificar (141010, solo LIMITED), `account_mode` = SANDBOX.

**Dos huecos y su arreglo** (PR `saas/es-health-and-delivery`, migración aditiva 1852600000000):
1. **Las comprobaciones no veían el bloqueo.** Ahora se lee la *capacidad de envío* (`health_status` del número, que cubre cuenta, negocio y app):
   - **cuándo se lee:**
     - con la comprobación 3: nunca la hace fallar, pero la avisa;
     - en la revisión de salud cada 6 h: se registra solo cuando cambia;
     - antes de cada prueba de envío;
     - con «Ya lo agregué»;
   - **dónde se guarda:** en `inbox_channel_accounts.send_capacity` (`payment_method` / `blocked` / `limited` / NULL), con los errores de Meta para el equipo;
   - **qué ve el Dueño:** si es `payment_method` o `blocked`, un aviso en palabras simples con los pasos: agregar el método de pago en el Administrador de WhatsApp y pulsar «Ya lo agregué», que vuelve a leer a Meta en el momento. «Limitada» no se le muestra;
   - **la prueba del Dueño:** si la cuenta está bloqueada, sale como texto (una plantilla la aceptaría Meta y luego fallaría).
2. **El motivo del fallo se perdía.** Ahora, el estado (`sent`/`delivered`/`read`/`failed`) de un envío de prueba se guarda en su fila del historial, junto con el código de Meta:
   - un `failed` pasa a ser el resultado de la prueba, con el motivo;
   - «¿Te llegó?» responde con ese motivo, en palabras del Dueño;
   - cualquier `failed` 131042 de la conexión marca también la capacidad `payment_method`.

   «Entregado» se guarda, pero no confirma la prueba solo: la confirmación sigue siendo del Dueño o del equipo.

**Seguimiento (2026-12-16), PR `saas/es-signup-payment-notice`:**
- Antes de abrir la ventana de Meta, la tarjeta del alta dice: «Cuando Meta te pida un método de pago, agrégalo ahí mismo». Explica que sin él no salen los recordatorios de citas. Ya no dice «puedes agregarlo al terminar».
- **Enlace directo a pagos: no se agregó.** Meta no documenta ningún enlace a la página de pagos con el id de la cuenta (`waba_id`/`asset_id`). Solo hay rutas de Billing Hub sin id, citadas por proveedores y no por Meta. Por eso se quedan los pasos escritos.
- Desde el cambio de modelo de cuentas, la facturación de Meta vive en la «cuenta de mensajería» (el mismo id de la WABA). Conviene que Santiago confirme los nombres de los menús de los pasos.
- La respuesta desde el Inbox en el sandbox falló con **131031** («cuenta bloqueada»), no con 131042 (pago). Meta mostraba la WABA ACTIVE y solo el bloqueo por pago en `health_status`. La prueba de envío pasa a «MAI Piloto», con método de pago.
