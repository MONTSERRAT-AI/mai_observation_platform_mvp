# 2. Encender Meta en producción

**Qué es:** poner en producción la **configuración base de Meta**, es decir, los datos de la app «MontserratAI Demos» (`1308753707747423`). Sin ella, todo lo que habla con Meta sigue inerte. **No** se enciende el registro integrado (Embedded Signup).

**Cuándo:** después del procedimiento 1. Lo mejor es justo antes del procedimiento 3: así la página que empieza a ver el dueño de Gallery (ver «Qué cambia») muestra su conexión poco después.

**Quién:** **Juan Pablo** o **Santiago** escriben las variables en Railway; Claude nunca escribe variables de Railway. **Santiago** saca los valores de la app de Meta. **Claude** prepara y hace las comprobaciones de solo lectura.

**Cuánto tarda:** 30 minutos, más una hora de vigilancia.

## Las variables (solo nombres)

| Variable | Web service | Worker | Engine | De dónde sale |
|---|---|---|---|---|
| `META_APP_ID` | sí | sí | sí | App Dashboard de Meta |
| `META_APP_SECRET` | sí | sí | sí | App Dashboard › Configuración básica. **No se rota** |
| `META_WEBHOOK_VERIFY_TOKEN` | sí | sí | sí | Nuevo, al azar (`openssl rand -hex 32`), distinto del de staging |
| `META_GRAPH_VERSION` | sí | sí | sí | La misma que usa staging (forma `v23.0`) |
| `ENCRYPTION_KEY` | ya está | ya está | **falta** | En Engine, la **misma** de Web y Worker (variable de referencia de Railway, no una copia a mano) |

**Que no se pongan:** `META_CHANNELS_ENABLED` y `META_SIGNUP_CONFIG_ID` (el registro integrado sigue apagado en producción), ni las de solo staging: `STAGING_META_PHONE_ALLOW`, `STAGING_ENGINE_RECIPIENT_ALLOW` y `MAI_ENGINE_TEST_CLIENT_IDS`.

El código toma la configuración solo si **las cuatro** variables `META_*` y una `ENCRYPTION_KEY` válida (64 hexadecimales) están bien formadas. Si falta una, sigue inerte, sin error.

La variable de Engine no cambia nada mientras ningún cliente esté en «mai»: la sombra nunca envía. Se pone ahora para que el día del cambio (procedimiento 4) no haya que tocar variables.

## Qué cambia al encenderlas

| Parte | Hoy (sin variables) | Con las variables |
|---|---|---|
| **Vigía de entrada** (Worker) | Inerte: no llama a nadie | Cada 5 minutos lee, **sin escribir**, la suscripción general de la app en Meta (sale de MAI una lectura). Como en producción todavía no hay conexiones, solo mira eso. La primera lectura (la URL de n8n, como huella) queda como referencia. Si cambia o desaparece, se levanta una alerta crítica `entry_changed`. **Es lo que avisa si n8n borra la suscripción** |
| **Salud de las conexiones** (Worker) | Inerte | Revisa las conexiones de WhatsApp; hoy hay 0, así que no llama a nadie |
| **Página «Conexión de WhatsApp»** (Web) | Solo la ve el equipo de MAI; para los dueños responde 404 | Aparece en el menú para los **dueños con permiso de canales**, **también el de Gallery**. Muestra «Conecta tu WhatsApp a MAI» con los pasos y un botón deshabilitado («Muy pronto podrás conectarlo tú mismo…») |
| **Entrada directa** `/api/inbox-channels/meta` (Web) | Responde 503 | Responde la verificación de Meta con el token y acepta entregas firmadas con el secreto de la app. **Ningún número apunta ahí todavía**, así que no llega nada |
| **Recordatorios directos** (Worker) y **envío del motor** (Engine) | Sin configuración | Solo actúan para clientes en «mai»: ninguno |
| **Catálogo de plantillas y registro integrado** | Leen la configuración con registro integrado | Sin cambio (siguen sin ella) |

**Decisión para Juan Pablo antes del paso 3:** el dueño de Gallery empieza a ver «Conexión de WhatsApp» con una invitación a conectar. Hay dos opciones:

- avisarle antes («vas a ver esta página; la conectamos nosotros»);
- hacer este procedimiento el mismo día que el 3, para que la página muestre su conexión enseguida.

Lo recomendado es la segunda, más el aviso.

## Pasos

| # | Qué se hace | Quién | Se comprueba antes | Se comprueba después | Tarda |
|---|---|---|---|---|---|
| 0 | Línea base, solo lectura: `assistant-mode` (Gallery en «sombra»); peticiones a la entrada directa en las últimas 24 h (deben ser 0); alertas abiertas `entry_changed` (deben ser 0) | Claude | El procedimiento 1 está en producción | Resultados guardados | 10 min |
| 1 | Sacar `META_APP_ID`, `META_APP_SECRET` y `META_GRAPH_VERSION`, y generar el token de verificación | Santiago | — | Los valores pasan por un canal seguro, **nunca por el chat ni por el repositorio** | 5 min |
| 2 | Escribir las cuatro variables en **Worker** y desplegar | Juan Pablo o Santiago | — | Worker en SUCCESS; en el log, `entry watcher started … configured: true` y `whatsapp connection health started … configured: true` | 5 min |
| 3 | Esperar dos vueltas del vigía (10 minutos) | Claude | — | En `entry_watch_state` (solo lectura) hay una fila `app_subscription` en estado `ok`; 0 alertas nuevas. Si sale `unreadable`, el secreto o el id están mal: revertir el paso 2 | 10 min |
| 4 | Escribir las cuatro variables en **Web service** y desplegar | Juan Pablo o Santiago | El paso 3 está bien | Web en SUCCESS; health 200; `GET /api/inbox-channels/meta` sin parámetros ya no responde 503 (responde 403 al no traer el token) | 5 min |
| 5 | Escribir las cuatro variables y `ENCRYPTION_KEY` (referencia a la de Worker) en **Engine** y desplegar | Juan Pablo o Santiago | — | Engine en SUCCESS; health 200; siguen entrando turnos de Gallery como «Borrador (sombra)» | 5 min |
| 6 | Comprobar que Gallery no cambia (abajo) | Claude | — | Todo igual a la línea base | 15 min |
| 7 | Vigilar la primera hora | Claude | — | 0 alertas `entry_changed`; 0 peticiones a la entrada directa; n8n sigue respondiendo | 1 h |

## Cómo se comprueba que Gallery no cambia

- `assistant-mode`: Gallery en «sombra», el resto en n8n.
- Cada mensaje de cliente de Gallery en esa hora tiene su respuesta de n8n, como antes.
- La entrada directa: 0 peticiones de Meta. **Si llega alguna, algo apunta a MAI que no debería**: se revierte y se investiga.
- Los turnos de la sombra siguen como «Borrador (sombra)»; 0 envíos del motor.
- El siguiente recordatorio de Gallery sale por n8n.
- Health de los tres servicios en 200; sin errores nuevos en Sentry.

## Cómo se revierte

| Situación | Qué se hace | Quién | Tarda |
|---|---|---|---|
| Cualquier problema | Borrar las cuatro variables `META_*` del servicio afectado (y `ENCRYPTION_KEY` de Engine) y redesplegar: todo vuelve a inerte. Las alertas que se hayan levantado se cierran a mano | Juan Pablo o Santiago | 5 min por servicio |
| Se filtró el token de verificación | Generar otro y cambiarlo en los tres servicios. No afecta a Meta hasta que algo apunte a MAI | Juan Pablo o Santiago | 10 min |
| Se filtró el secreto de la app | **No** rotarlo sin plan: n8n y la app lo usan. Parar y decidir con Santiago | Santiago | — |
