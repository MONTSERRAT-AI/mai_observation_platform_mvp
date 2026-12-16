# 5. El apagado de n8n

**Qué es:** retirar n8n sin que MAI pierda nunca la entrada de mensajes.

El riesgo es uno solo y conocido. Al desactivar un workflow con disparador de WhatsApp, n8n llama a `DELETE /{app-id}/subscriptions` con `object=whatsapp_business_account`. Esa llamada **borra la suscripción completa de la app a WhatsApp**, no solo la de ese workflow.

**Cuándo:** después de **una semana estable** con Gallery en «mai» y su entrada desviada a MAI (procedimiento 4). Ninguna vuelta a n8n en esa semana, o una semana entera desde la última.

**Quién:**
- **Santiago:** panel de Meta y app de prueba.
- **Juan Pablo:** n8n y MAI; decide cada punto sin vuelta atrás.
- **Claude:** prepara, comprueba con lecturas y vigila. Nunca escribe en n8n ni en Meta.

**Cuánto tarda:**
- la prueba del paso 0: 2 horas;
- el apagado: 1 hora y media, más un día de vigilancia;
- la cancelación de n8n: cuando Juan Pablo decida, después.

## Lo que dice Meta (revisado el 2026-12-16)

Se revisó la documentación actual de Meta: webhooks de WhatsApp Cloud API, «Override callback URL», referencia de `subscribed_apps` y de `/{app-id}/subscriptions`, y el código del disparador de WhatsApp de n8n.

| # | Pregunta | Lo que dice | Fuente |
|---|---|---|---|
| A | ¿Qué gana si hay varias URL? | El desvío del número gana al de la cuenta (WABA), y este a la URL general de la app | Meta, «Override callback URL» |
| B | ¿Qué exige un desvío? | Que la app esté suscrita a la cuenta (`subscribed_apps`). La referencia de `/{app-id}/subscriptions` dice ahora que los webhooks de WhatsApp **no se configuran por esa API sino en el App Dashboard**, aunque n8n y nuestro vigía la usan | Meta |
| C | **Si se borra la suscripción general de la app, ¿siguen los desvíos por número o por cuenta?** | **No lo dice.** Solo dice que quitar la app de una cuenta (`DELETE /{waba}/subscribed_apps`) «detiene de inmediato todas las entregas de esa cuenta». Sobre borrar la suscripción general, o el campo `messages`, con desvíos puestos, no hay nada | — |
| D | ¿Qué avisos no siguen nunca un desvío? | Los de plantillas (`message_template_*`, `template_category_update`) y los de cuenta (`account_update`, `account_review_update`, `account_alerts`), más todo campo no listado: van siempre a la URL general | Meta |
| E | ¿Verifica Meta la URL del desvío y cuánto tarda? | La documentación no lo dice. Lo comprobamos en staging el 2026-12-07: verificación (`hub.challenge`) a los 11 s y el cambio aplicado en menos de 10 minutos | Prueba propia |
| F | ¿Qué hace n8n? | Al activar: lee la suscripción y **falla si ya hay otra URL**; si no hay, la crea. Al desactivar: borra la suscripción completa del objeto WhatsApp. Si el borrado falla, el error sube; no está escrito si n8n igual desactiva el workflow | Código de n8n |

**Conclusión:** la pregunta C decide el orden y Meta no la contesta. Por eso el paso 0 la prueba con una app desechable antes de tocar nada de Gallery. El orden de abajo es seguro con cualquiera de las dos respuestas: **la URL general pasa a MAI antes de desactivar nada**, y el borrado de n8n se neutraliza.

## Pasos

| # | Qué se hace | Quién | Se comprueba antes | Se comprueba después | Tarda |
|---|---|---|---|---|---|
| 0a | **Probar la pregunta C con una app desechable.** Una app nueva de Meta con su número de prueba gratuito, nada de Gallery ni de «MontserratAI Demos». (1) URL general → URL A de staging; desvío del número → URL B de staging; mensaje al número: llega a B. (2) `DELETE /{app}/subscriptions` con `object=whatsapp_business_account`, lo mismo que hace n8n; mensaje: ¿llega a B, a A o a ninguna? (3) Volver a crear la suscripción general; mensaje: ¿llega a B sin volver a poner el desvío? | Santiago hace las llamadas; Claude prepara los comandos (sin secretos) y lee las llegadas en los logs de staging | Distinguir A de B en los logs de staging (Claude lo prepara; si exige código, con OK) | Respuesta a C escrita en este documento | 1 h |
| 0b | **Probar qué hace n8n si el borrado falla.** En n8n, un workflow nuevo con disparador de WhatsApp y una credencial de la app desechable. Activarlo, cambiar el secreto de esa credencial por uno inválido y desactivarlo. ¿Queda desactivado? ¿La suscripción de la app desechable sigue? | Juan Pablo (n8n); Santiago lee la suscripción | 0a hecho | Respuesta escrita aquí; workflow y app desechable borrados | 30 min |
| 1 | **Inventario:** todo número y cuenta suscritos a «MontserratAI Demos», y a dónde le llega hoy cada uno | Claude (lecturas) con Santiago (panel) | — | Lista. Todo número que dependa de la URL general (sin desvío) y no tenga conexión en MAI se decide antes: Gallery tiene desvío; el número de prueba de MAI y cualquier otro, uno por uno | 20 min |
| 2 | Comprobar que la entrada de producción responde **200** a avisos de plantillas y de cuenta, y no los cuenta como mensajes. Si responde 4xx, Meta reintenta y termina avisando | Claude | — | Prueba en staging con un aviso firmado de ejemplo. Si falla, una PR con OK antes de seguir | 20 min |
| 3 | **Pasar la URL general de la app a MAI** en el App Dashboard (WhatsApp › Configuración › Webhook): URL de la entrada de producción, el token de verificación de producción y **los mismos campos que hoy** (leídos antes). Anotar la URL de n8n y el id de su nodo para volver | Santiago, con Juan Pablo | Paso 1 cerrado; vigía en `ok` | Lectura de la suscripción: URL de MAI, `active`, mismos campos con `messages`. El vigía levanta `app_subscription_changed`: es esperada, se cierra a mano y queda la nueva referencia. Gallery sigue entrando por su desvío | 15 min |
| 4 | **Neutralizar la credencial de n8n** «MAI 1 OAuth account»: cambiar su secreto por uno inválido, para que el borrado de la suscripción falle. **Nunca** rotar el secreto de la app en Meta: lo usan MAI y la verificación de firmas | Juan Pablo | Respuesta de 0b | La credencial ya no autentica (lo confirma el paso 5) | 5 min |
| 5 | **Desactivar primero los workflows sin disparador de WhatsApp:** handoff (`n8aWOcGitH4xWtHy`), recordatorio (`YDiSB1UqC5h8OSnJ`) y «Update RAG» (`tmx3B6njue71vRSx`). Con Gallery en «mai», ninguno se usa | Juan Pablo | En los últimos 7 días: 0 llamadas de MAI al handoff y al recordatorio de n8n | Suscripción general intacta (lectura y vigía). Gallery sigue respondiendo | 10 min |
| 6 | **Desactivar el bot de Gallery** (`QgFYQ30VWaup56zH`), el único activo con disparador de WhatsApp | Juan Pablo | Los pasos 3 a 5 bien; hora tranquila | Inmediatamente y a los 5 y 15 minutos: suscripción general **intacta** (URL de MAI, campos, `active`), desvío de Gallery intacto, mensajes de Gallery llegando a MAI, 0 alertas `entry_changed`. Si la suscripción desapareció: rehacer el paso 3 enseguida | 20 min |
| 7 | Los tres inactivos con disparador de WhatsApp (V2 `XQvk67Aj2j96PK8s`, DEMO `zaKaJ6oo1XNwqi6u`, prueba parcial `Sa5OKxSlkdvOrPtE`): **no se tocan**. No se activan ni se desactivan; se exportan en el paso 10 | — | — | — | — |
| 8 | **El desvío del número de Gallery se queda** (recomendado, al revés del diseño D-3, que lo quitaba). Si alguien cambia la URL general, Gallery sigue entrando a MAI porque el desvío gana. Decide Juan Pablo | Juan Pablo | — | La base sigue en `phone_override`; vigía `ok` | — |
| 9 | En MAI: desactivar la conexión n8n de Gallery **sin borrarla** (`is_active = false`), apagar su ingesta y desactivar sus destinos y el webhook de n8n | Juan Pablo (con una pieza si no hay botón) | — | Ingesta de n8n en 0 sin alertas; nada de MAI llama a n8n | 15 min |
| 10 | Exportar todos los workflows y credenciales (sin secretos), y guardarlos como historial **privado**, nunca en este repositorio, que es público | Juan Pablo | — | Exportación completa revisada | 30 min |
| 11 | Quitarle a n8n el acceso a Meta: revocar sus tokens o su usuario del sistema en el Business Manager. **No** el de «MAI Motor» | Santiago | Paso 10 hecho; Gallery estable un día después del paso 6 | MAI sigue enviando y recibiendo (salud de la conexión `ok`) | 15 min |
| 12 | **Cancelar n8n.** Punto sin vuelta atrás | Juan Pablo | Todo lo anterior, y una semana más sin usar n8n | — | — |

## Por qué este orden no pierde la entrada

- **Antes de desactivar nada (paso 3), la URL general ya es la de MAI.** Si el borrado de n8n ocurriera igual, lo que se borra es la suscripción que apunta a MAI. El vigía lo ve en 5 minutos y el paso 3 la rehace en otros 5.
- **El paso 4 hace que ese borrado falle.** Que n8n desactive el workflow igual o no, lo dice la prueba 0b. Si n8n se niega a desactivarlo con la credencial inválida, el workflow queda activo pero sin función: Gallery ya no entra por n8n, y se sigue con el paso 10.
- **El desvío del número protege a Gallery de cambios en la URL general.** Si la prueba 0a muestra que el desvío sobrevive al borrado, Gallery no pierde nada ni en el peor caso. Si no sobrevive, el riesgo queda acotado a los minutos que tarde rehacer el paso 3, con alerta inmediata.
- **Los workflows que pueden borrar la suscripción no se tocan hasta el final.** Primero se apagan los que no pueden (paso 5) y después el único activo que puede (paso 6), en hora tranquila y con todo vigilado.

## Cómo se revierte

| Hasta el paso | Qué se hace | Quién | Tarda |
|---|---|---|---|
| 3 | Volver a poner la URL de n8n anotada en el App Dashboard. n8n sigue activo y no notó nada | Santiago | 10 min |
| 4–5 | Devolver el secreto válido a la credencial y reactivar los workflows. Para reactivar, la URL general debe ser la de n8n, porque n8n falla si encuentra otra: primero el paso 3 al revés | Juan Pablo y Santiago | 20 min |
| 6 | Igual: URL general a n8n, credencial válida, reactivar el bot y volver a n8n con el procedimiento 4 (V1 y V2). Lleva unos 30 minutos, no los minutos del procedimiento 4: **por eso el paso 6 se hace solo después de la semana estable** | Juan Pablo y Santiago | 30 min |
| 9–11 | Reactivar la conexión n8n en MAI y volver a dar acceso a Meta. Lleva horas | Juan Pablo y Santiago | Horas |
| 12 | Sin vuelta atrás: habría que reconstruir n8n desde la exportación | — | Días |
