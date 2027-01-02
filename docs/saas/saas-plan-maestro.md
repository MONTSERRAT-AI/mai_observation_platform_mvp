# MAI SaaS: plan maestro del motor del agente

Documento vivo. Se guarda en `docs/saas/saas-plan-maestro.md` y se actualiza al cerrar cada fase.

## Objetivo

Pasar el bot de n8n a código dentro de MAI (Railway), como un solo motor que atiende a todos los clientes. Cada cliente se diferencia solo por su configuración. Al terminar, n8n se apaga.

## Estado final de este refactor

**MAI ya es Tech Provider de Meta.** La app «MontserratAI Demos» fue aprobada como Tech Provider el 2026-12-10 (PR #185) y está en modo Live desde ese día (según el operador). La configuración de Embedded Signup v4 es `1465903522188679` (`saas-es-plan.md` §5). El 2026-12-18, `public_profile` recibió acceso avanzado. Después, una cuenta sin rol en la app pasó el inicio de sesión de Meta; la frenó su portafolio comercial, no la app (según el operador). Todavía no se ha hecho un alta completa con una cuenta sin rol (ver «Condiciones para abrir "Conectar WhatsApp" a barberías nuevas»).

El resultado funciona así:

- **Conexión manual (2.4):** la agencia conecta el WhatsApp de un cliente pegando sus datos de Meta una sola vez, en MAI. Es la única vía en producción hoy, y la que usará Gallery.
- **«Conectar WhatsApp» (Embedded Signup, saas-ES):** el dueño conecta su número solo, con un número nuevo o con el WhatsApp Business que ya usa (coexistencia). Está construido y probado en staging. En producción sigue apagado (`META_CHANNELS_ENABLED`) hasta cumplir las condiciones de apertura.

Las dos vías guardan la conexión de WhatsApp de cada cliente como una pieza aparte, con su origen (`manual` o `embedded_signup`), y el motor nunca sabe de dónde salió.

## Coexistencia: requisito de diseño desde ya

MAI puede conectar números que hoy usan la app de WhatsApp Business, sin que el negocio pierda la app ni sus chats. Al principio no iba en este refactor; se construyó en la PR 3 de «Conectar WhatsApp» (#248 a #255, unidas a staging entre el 2026-12-16 y el 2026-12-20) y se probó en staging. El plan, las decisiones y la prueba están en `docs/saas/saas-es-coexistencia.md`. Cómo quedó cada requisito:

- **Mensajes enviados desde el celular del negocio** (ecos). Se guardan en el Inbox como mensajes del equipo y pasan la conversación a una persona por el mismo camino que una respuesta del Inbox (`phone_reply`), con la vuelta automática al bot. Las ediciones y los borrados hechos en el celular se ven en el Inbox (#254), y el asistente lee el texto editado y nunca ve lo borrado (#255).
- **Historial importado** (hasta 6 meses, una sola vez, si el negocio acepta). Entra al Inbox y al CRM marcado como importado, sin subir el chat. Nunca dispara al bot, recordatorios, automatizaciones ni Leads (#248).
- **Contactos importados** desde la app (#248).
- **Desconexión.** Meta la avisa por `account_update`, que no se suscribe (va a la URL general, hoy n8n). MAI la detecta con la revisión de salud de cada hora: dos fallas seguidas marcan la conexión, el dueño ve qué hacer y se abre la alerta `coexistence_disconnected` (#250).
- **Tipo de conexión por cliente:** `connection_type` (`api_only` o `coexistence`), guardado en la pieza de conexión (#250).
- **Velocidad:** el número en coexistencia queda en 20 mensajes por segundo. MAI envía como mucho 15 por segundo por número, en Web, Worker y Engine (#249).

## Principios

1. **Gallery no se pausa ni nota el trabajo.** Ni el bot ni las pantallas cambian para ellos hasta el día del cambio.
2. **Se construye al lado, no encima.** Módulos y tablas nuevas. Nada actual se borra hasta la fase 7.
3. **Un interruptor por cliente:** n8n o MAI. Volver atrás toma minutos.
4. **Lo comprobado es el comportamiento.** Antes de atender a un cliente real, el motor demuestra que hace bien su trabajo: evaluación de escenarios con juez (3.5), barbería de prueba y sombra. Desde el 2026-12-13, la paridad exacta con el bot de n8n ya no es requisito (decisión del líder de producto).
5. **El cliente no edita el prompt.** Configura personalidad y conversación; MAI arma el prompt.
6. **Calidad primero:** aislamiento entre clientes, secretos cifrados, pruebas, staging y RELEASE.md en todo.

## Las cuatro capas de la configuración

| Capa | Qué contiene | Quién la cambia |
|---|---|---|
| Núcleo | Reglas de turnos, herramientas, paso a humano | MAI (desarrollo) |
| Paquete de vertical | Vocabulario y valores por defecto: barbería primero; estética y peluquería después | MAI |
| Datos del negocio | Servicios, precios, horarios, profesionales | Ya viven en MAI |
| Personalidad y conversación | Nombre, tono, preguntas y su orden, políticas | El cliente |

## Las seis piezas del motor

1. **Entrada:** valida la firma de Meta, descarta duplicados, identifica al cliente por el número y encola.
2. **Conversación:** un turno a la vez por chat, agrupa mensajes seguidos, carga el historial.
3. **Agente:** ciclo de modelo y herramientas, con proveedor de IA intercambiable.
4. **Herramientas:** llaman directo al motor de citas y al CRM.
5. **Configuración:** las cuatro capas, con borrador y versión publicada.
6. **Registro:** cada turno con herramientas, tokens, costo y errores. Alimenta la página de ejecuciones y el cobro.

## Fases

Orden ajustado tras el diseño (fase 1). El detalle por pieza está en `docs/saas/saas-1-diseno.md`, sección 16.

| # | Fase | Se cierra cuando |
|---|---|---|
| 0 | Mapa de impacto y disección del bot | **Cerrada el 2026-11-28** |
| 1 | Diseño (`docs/saas/saas-1-diseno.md`) | **Cerrada el 2026-11-28.** D1 a D12 aprobadas |
| 2 | Cimientos. Primero el dueño único de cada conversación; después conexión manual de WhatsApp, entrada única, interruptor por cliente con puente, registro de turnos, alertas y vigía | Desplegado y apagado; Gallery sin cambios. **Cerrada: en producción completa con la publicación #167 (2026-12-09)** |
| 3 | Motor: herramientas internas, configuración en capas con «Gallery v1», motor y evaluación de escenarios | Evaluación de escenarios hecha (3.5) y las mejoras que apruebe el operador, aplicadas. **Cerrada el 2026-12-14** (3.6, #204 a #211). En producción con la publicación #216: el motor corre en su propio servicio de Railway, «Engine», y en producción solo redacta en sombra |
| S | **Modo sombra con Gallery.** Empieza al cerrar la fase 3 y corre en paralelo con 4A y 5 | **Una semana** sin un problema grave: una reserva que habría salido mal, un dato inventado o una respuesta a quien no debía recibirla. Si aparece uno, se arregla y la sombra empieza de nuevo antes del cambio (operador, 2026-12-14). **Termina el viernes 18 de diciembre de 2026 a las 11:59 p. m. (hora de Colombia)** (operador, 2026-12-15). Gallery en sombra en producción desde el 2026-12-15 a las 11:36 (según el operador). **Informe revisado el 2026-12-30. Publicación #277 en sombra. Cambio de atención bloqueado hasta resolver C1.** |
| 4A | Lo que hoy vive en n8n y bloquea el cambio: envío, respuestas humanas y recordatorios desde MAI | Funciona en la barbería de prueba. **Construida en staging** (#223 a #232), con la parada C pasada (según el operador); falta publicarla |
| 5 | Pantallas de agencia: turnos del asistente, comparación de sombra, configuración del asistente | La agencia opera la barbería de prueba sin tocar código. Hechas: `/sombra` (#214, en producción) y «Turnos del asistente» (#234, #235, en staging). Falta la configuración del asistente (personalización del agente) |
| 6 | Barbería de prueba en vivo, en staging y en producción | El equipo la usa a diario sin incidentes |
| 7 | Cambio de Gallery, observación y retiro de n8n conforme a la decisión de cierre del operador. Ver «Retiro operativo de n8n Cloud» en las decisiones. | Sin llamadas a la instancia retirada y con historial disponible |
| 4B | Imágenes y audios. No bloquea el cambio; se enciende para Gallery después de dos semanas estables | Encendido en Gallery |
| 8 | Versión 2 de la configuración (sedes, productos, medios de pago, contradicciones del prompt), asistente de cinco pasos para el cliente y segundo paquete de vertical | Una barbería nueva queda lista en menos de un día |

**Camino crítico hasta el cambio de Gallery:** fases 2, 3, sombra y 4A.

**Bloqueantes del cambio de Gallery (fase 7).** Sin esto, Gallery no pasa al motor. **Los cinco están resueltos en staging** (unidos el 2026-12-15); llegan a producción con la próxima publicación:

- ~~Responder a los clientes que escriben solo con BSUID, sin número de teléfono. Hoy son el 38 % de los clientes de Gallery, y el motor no les responde: el envío se rechaza con `recipient_unsupported` (3.4c). Decidido por el operador el 2026-12-11.~~ **Resuelto en staging, #219:** una sola regla de destinatario (`src/inboxChannels/recipient.ts`: teléfono → `to`; BSUID → `recipient`) para el motor, el Inbox y los recordatorios. Probado con mensajes grabados (no existe una cuenta real solo con BSUID para la prueba).
- ~~Atender los toques de los botones del recordatorio que llegan por la entrada directa como mensajes `button`. Hoy el gancho del motor los ignora (`not_customer_text`): solo atiende los que llegan por el puente de n8n.~~ El día que la entrada de Gallery pase a MAI (C2), ningún toque se puede perder. Decidido por el operador el 2026-12-13. Los botones reales de Gallery dicen «Confirmar» y «Reprogramar» (plantilla `recordatorio_cita_final`), no «Confirmo» y «Necesito cambiarla»: la etiqueta de «cambiar» se lee de la configuración de botones del cliente, no de un texto fijo (operador, 2026-12-15). **Resuelto en staging, #220** (migración `1852300000000`): «Confirmar» confirma y responde el texto fijo sin modelo; «Reprogramar» llega al modelo con el contexto de la cita.
- ~~Enlazar a la conexión las conversaciones del espacio de n8n. La entrada nativa solo enlazaba los hilos de su propio espacio (`inbox-channel:<id>`); los de Gallery viven en el espacio del workflow de n8n, así que después de C2 el motor no habría podido responder a ningún cliente de Gallery, con o sin teléfono (`channel_unavailable`).~~ Hallado en el paso 0 de saas-B (operador, 2026-12-15). **Resuelto en staging, #219.**
- ~~Entregas simultáneas del mismo mensaje: la perdedora podía chocar con la otra clave única del enlace y responder 503 (Meta reintentaba y no se perdía nada).~~ Hallado al unir la #220. **Resuelto en staging, #221.**
- ~~«Devolver al bot» (y «Descartar») en una conversación enlazada a una conexión solo funcionaba con el piloto del asistente antiguo; el motor no contaba, y la vuelta automática (JP-2) dejaba de devolver esos hilos.~~ Hallado en la prueba de botones de la #220 en staging. **Resuelto en staging, #222** (`src/assistant/returnToBot.ts`).

**saas-B (2026-12-15), decisiones del operador:**
- Un toque repetido de «Confirmar» no hace nada, salvo que el primer texto de confirmación haya fallado al enviarse: en ese caso se reenvía.
- La respuesta a clientes con solo BSUID se prueba con mensajes grabados: no hay una cuenta de WhatsApp con nombre de usuario y teléfono oculto para una prueba real en staging. Meta no ofrece una herramienta que cree un remitente así, y el botón «Test» de webhooks del panel de Meta envía a la URL de la app, que hoy es el n8n de Gallery: no se usa.
- A clientes con solo BSUID se les puede enviar cualquier mensaje, plantillas de recordatorio incluidas, salvo plantillas de autenticación (Meta, error 131062). No hay recordatorios que saltar.

## Lo que sigue, en orden

Cada paso empieza solo cuando el anterior terminó bien. Los pasos 2 a 5 siguen los procedimientos de `docs/saas/produccion/`.

1. **Informe de la sombra revisado.** El operador aprobó el 2026-12-30 acortar la observación de esta transición. El criterio habitual ante un problema grave sigue siendo corregir y repetir la sombra.
2. **Publicado en sombra** mediante la #277 con las diez migraciones previstas. Ver el Registro del 2026-12-30.
3. **Conexión de producción verificada.** La entrada general ya apunta a MAI. Se conserva el desvío del número y los hilos históricos.
4. **Gallery atiende con MAI.** El cambio de atención ya se realizó. Los recordatorios salen directamente por la conexión de WhatsApp según la #302.
5. **Retiro operativo de n8n** (procedimiento 5). Renovación cancelada por decisión del operador. La conexión se retiró desde MAI el 2027-01-01 tras publicar la #306. El historial se conserva. Falta validar la atención por WhatsApp y el primer recordatorio natural con sus botones. Vigilar la entrada cuando termine el servicio anterior.
6. **Abrir «Conectar WhatsApp» a barberías nuevas**, solo con las condiciones de abajo.
7. **Personalización del agente:** la pantalla de configuración del asistente para el dueño.

## Condiciones para abrir «Conectar WhatsApp» a barberías nuevas

Antes de abrir el botón en producción (el «punto C» de `saas-es-coexistencia.md` §9, que se ve después del cambio de Gallery; operador, 2026-12-20):

- **Un alta completa con una cuenta de Facebook sin rol en la app y con su propio número.** Hasta ahora, todas las altas de staging se hicieron con cuentas con rol.
- **`META_CHANNELS_ENABLED` sigue apagado en producción** hasta que esa alta funcione (y `META_SIGNUP_CONFIG_ID` sin poner). El dueño de Gallery nunca ve el botón que funciona (Juan Pablo, 2026-12-16).
- **La pantalla de personalización del agente** para el dueño (operador).

## Cómo se prueba, en orden

1. Pruebas automáticas.
2. Evaluación de escenarios (3.5): clientes simulados, con distintas personalidades y formas de escribir, conversan con el motor en staging, con la barbería de prueba y herramientas reales sobre una base aislada. Un juez califica cada conversación y propone mejoras. Reemplaza a la repetición contra n8n, cancelada el 2026-12-13.
3. Barbería de prueba con número propio, en staging y luego en producción.
4. Sombra: el motor nuevo recibe copia de los mensajes de Gallery, redacta y no envía.
5. Cambio, con n8n intacto para volver atrás.

## Fuera de alcance

Clínicas, Instagram, e-commerce y editor visual de flujos. El trámite de Tech Provider se hizo en otra sesión, con Santiago, y está terminado (ver «Estado final de este refactor»).

## Hallazgos de la fase 0 que cambian el plan

- **MAI no puede enviar por WhatsApp hoy.** Los tokens de envío viven en n8n. La conexión manual (token de usuario del sistema, cuenta de WhatsApp y número) es lo primero de la fase 2. *Resuelto en la 2.4 (#157).*
- **Ya existen piezas apagadas en MAI:** entrada directa de Meta, envío, coexistencia y un prototipo de motor. Se evolucionan para que quede un solo camino.
- **Las 724 conversaciones de Gallery se identifican por el id del workflow de n8n.** El motor nuevo continúa esos mismos hilos; no se parten.
- **La conexión de n8n se desactiva, nunca se borra:** borrarla elimina tokens y deja las conversaciones sin dueño.
- **El modo sombra se dispara desde el registro de mensajes que n8n ya hace en MAI,** sin tocar Meta ni n8n.
- **Faltan alertas:** un envío fallido hoy no deja rastro. Se resuelve antes del cambio de Gallery. *Resuelto: alertas de la 2.7 y del motor (3.4c), y en la 4A `human_send_failed` (#225) y `reminder_failed` (#228), en staging.*
- **La tabla de ejecuciones de MAI era el material de la repetición** (2.151 turnos). La repetición se canceló el 2026-12-13; la tabla, su guarda en CI y la copia cifrada se mantienen hasta la fase 7 (decisión del operador, 2026-12-13).

## Decisiones tomadas

| Tema | Decisión |
|---|---|
| Dueño de la cuenta de WhatsApp | El cliente (en Gallery, Mike). MAI opera con acceso compartido. Ese es el modelo para todos. |
| Segundo cliente antes de ser Tech Provider | Igual que Gallery: el cliente comparte su cuenta y la agencia carga la conexión a mano en MAI. *MAI ya es Tech Provider; mientras «Conectar WhatsApp» siga cerrado en producción, la conexión manual es la única vía allí.* |
| Número de la barbería de prueba | El segundo número, que es de MAI. |
| Base de conocimiento | Se elimina (Supabase y vectores). La reemplaza una sección «Sobre el negocio y políticas» en la configuración, que se inyecta en el prompt. |
| Sedes | El motor estándar es multisede. Con una sola sede activa, se usa sin preguntar. Con varias, «¿en qué sede?» es un paso de la conversación, temprano por defecto, y servicios, profesionales, horarios y citas se consultan para la sede elegida. |
| Orden de las preguntas | El cliente puede reordenar y encender o apagar pasos, dentro de reglas lógicas fijas: sede antes de servicio, servicio antes de horarios, nombre antes de reservar. |
| Cupos antes de preguntar por barbero | Aprobado el 2026-12-30 para preparar y probar `barberia@3`. Con servicio y fecha se consultan los cupos. Se pregunta la preferencia solo entre profesionales disponibles y se conserva la elección del cliente. Si el día está lleno se ofrece el siguiente cupo comprobado. Antes de reservar se vuelve a validar. Los perfiles ya publicados conservan su versión. |
| Continuidad de la reserva por WhatsApp | La aceptación inmediata de un único servicio ofrecido con su precio y duración vigentes permite buscar horarios sin repetir el menú. Un «sí» a varias opciones sigue siendo ambiguo. Solo tras cancelar con éxito, MAI invita a reagendar en el mismo mensaje. Aceptar inicia una reserva nueva del servicio, sin mover ni reactivar citas. Se verifican de nuevo el catálogo, el cupo y los datos para reservar. |
| Cancelación de citas por WhatsApp | **MAI solo pide confirmación si hay ambigüedad.** Si el cliente pide cancelar y la agenda identifica una sola cita activa suya que coincide con lo pedido, MAI la cancela una vez e informa el resultado. Si hay varias opciones, pregunta solo lo necesario para distinguirlas. Cuando el cliente identifica una en respuesta a esa pregunta, la cancela sin pedir otro «sí». Si los datos se contradicen o la cita cambió, aclara la duda antes de actuar. Una consulta sobre la política o una hora suelta sin una solicitud de cancelación vigente no autorizan cambios. Si la cita ya no está activa, lo informa sin sugerir cancelar otra. Esta decisión del operador del 2026-12-30 sustituye la confirmación obligatoria de la #210. Es independiente de la opción de confirmar reservas y cambios de horario. |
| Dónde vive cada dato | Si MAI ya lo guarda como dato (medios de pago, productos, reglas de cancelación, abono), el bot lo lee de MAI. Solo lo que MAI no tiene dónde guardar se escribe como texto corto en «Sobre el negocio». Nada se escribe dos veces. |
| Servicio a domicilio | Sin lógica propia por ahora: el bot escala a una persona. |
| Imágenes | Se guardan, se ven en el Inbox y el bot escala a una persona con un aviso breve al cliente. |
| Audios | Se transcriben y el bot responde. El Inbox los muestra como en WhatsApp, con reproductor y el transcript debajo, si se logra sin proveedor adicional; si no, solo el transcript. El archivo se guarda en ambos casos. |
| Otros tipos (video, documento, sticker, reacción, ubicación) | Quedan registrados en el Inbox con su tipo. El bot no responde. |
| Botones del recordatorio | Pospuestos. La entrada no los descarta: quedan en el Inbox. *Superada: los atiende el motor, por el puente (3.4-0, opción C) y por la entrada directa (#220).* |
| Motivos de escalamiento | Lista cerrada más detalle libre. |
| Imágenes y audios frente al cambio de Gallery | Se construyen con interruptor propio. Gallery cambia primero solo con texto; se encienden después. |
| Carril de publicación | Todo este refactor pasa por staging. |
| D1 a D12 del diseño | Aprobadas tal como las recomienda el diseño. D2 se revisa en la versión 2. |
| Pasos en el panel de Meta que no son del trámite de Tech Provider | Los hace Juan Pablo, con la guía que se entrega en la pieza que los necesite. Los secretos se cargan directamente en Railway o en MAI, nunca en un chat. |
| «Sobre el negocio» en Gallery v1 | Solo con lo que hoy sabe el bot (concepto, lema, Instagram, sede única). Los temas sin respuesta quedan vacíos: el bot dice que el equipo lo confirma y escala, como hoy. Las respuestas de Mike no bloquean nada. |
| Costo de IA | Incluido en el precio de MAI, con tope de uso. |
| Costo de Meta | Lo paga el cliente directamente a Meta, con su propio medio de pago. Desde el 2026-10-01 Meta cobra los mensajes de servicio después de 1.000 gratis por número al mes, y sin medio de pago deja de entregarlos. MAI muestra al cliente su consumo del mes y el motor responde en un solo mensaje cuando puede. Tener medio de pago en Meta es requisito de alta. |
| Regla operativa desde hoy | Nadie activa, desactiva ni edita un workflow de n8n con disparador de WhatsApp hasta la fase 7: al desactivarse, n8n borra la suscripción de la app en Meta y corta la entrada de todos los números. |
| Fin de la sombra y estabilidad | La sombra terminó el 18 de diciembre de 2026. El operador autorizó acortar la observación previa el 30 de diciembre. Mantener la vigilancia después del retiro y verificar la entrada cuando termine el servicio de n8n. |
| Retiro operativo de n8n Cloud | El operador aprobó acortar la observación y canceló la renovación sin desactivar flujos. El retiro desde MAI es un paso separado, con autorización expresa según el [procedimiento 5](produccion/5-apagado-de-n8n.md). Mantener el historial, los hilos, la entrada y los envíos directos. La instancia cancelada deja de ser una ruta de recuperación. No tocar los disparadores de WhatsApp ni modificar Meta. |
| Dónde corre el motor | En su propio servicio de Railway («engine»), con el mismo código y el mismo repo que Web y Worker. Así, si el motor se cuelga o se queda sin memoria, no se lleva consigo al vigía ni a las alertas, y escala por su cuenta. Se construye así en la pieza 3.4. Decidido el 2026-12-09. Así corre en staging y en producción (en producción, según el operador). |
| Rotación de los secretos de n8n (2.8) | No se hace. Los receptores de n8n se retiran en la fase 7 y la exposición está limitada a la cuenta de n8n y al Mac de Juan Pablo. A cambio: se borran o cifran las exportaciones locales y se revisa quién tiene acceso a n8n. El mecanismo queda construido por si hace falta. Decidido el 2026-12-09. |
| «Sobre el negocio» de Gallery v1 (3.3) | Queda como está: concepto, lema, Instagram, sede única y «el servicio a domicilio lo coordina el equipo». Se edita desde MAI cuando exista la pantalla de configuración. Decidido el 2026-12-10. |
| Dirección de Gallery en MAI (3.3) | La corrige Juan Pablo en MAI (hoy dice «…Chapinero. Bogotra, Colombia»). Gallery v1 sigue usando el texto del prompt de hoy (`legacy_overrides.direccion_sede`); pasar a leerla del dato es de la versión 2. Decidido el 2026-12-10. |
| Descripciones de las herramientas (3.3) | Pasan al núcleo en la pieza 3.4, junto con las herramientas internas del motor. Núcleo@1 tiene solo el prompt. Decidido el 2026-12-10. |
| Prueba de la fase 3 (3.5) | Se cancela la repetición contra n8n (sin tres brazos, sin copia nueva, sin base `mai_replay`, sin publicación a producción para esto). El bot de Gallery es funcional, no una identidad muy personalizada: el objetivo es que el bot de MAI haga bien su trabajo con un tono amable y empático por defecto, y cada cliente lo personalice después en MAI. La 3.5 pasa a ser una **evaluación de escenarios con juez**, solo en staging, con el cliente de prueba de MAI y un presupuesto fijo de 10 USD. Su resultado es una lista de mejoras al núcleo, al paquete de barbería o a la configuración, que se aplican después con el OK del operador. La paridad con n8n deja de ser requisito. Decidido por el líder de producto el 2026-12-13. |
| Modo sombra sin paridad con n8n | La sombra no mide si el motor iguala a n8n, sino si habría hecho bien su trabajo. Una persona revisa los borradores en `/sombra`, empezando por las marcas automáticas, calculadas sin modelo. Decidido por el operador el 2026-12-13; criterio fijado el 2026-12-14. |
| Configuración de Gallery para la sombra | Núcleo@2 + barbería@2, «Siempre tú», confirmación apagada, publicada como versión nueva de la configuración de Gallery. n8n no la lee. Decidido por el operador el 2026-12-14. |
| Motor en producción | El operador aprobó el 2026-12-30 que todos los negocios actuales y futuros puedan usar «MAI responde» sin configurar una lista en Railway. Sustituye ese requisito de la #242. Cada negocio conserva su interruptor, motivo y auditoría. Requiere producción verificada y WhatsApp «Lista para enviar» o «Conectada». En staging solo se permite al cliente de prueba. La sombra conserva su lista independiente. |
| Sombra en producción | Solo para los clientes de la variable `MAI_ENGINE_SHADOW_CLIENT_IDS`. La sombra nunca envía ni escribe: lo que habría hecho queda en el registro del turno. Presupuesto: los borradores cuestan lo mismo que el tráfico de Gallery (unos 3 USD por semana), y cualquier revisión automática con modelo, menos de 3 USD por semana. Decidido por el operador el 2026-12-14. |
| Salida de las respuestas humanas y los recordatorios (4A) | La elige el interruptor del cliente: con «MAI responde» y conexión salen directo por Meta; en n8n (o al volver a n8n) todo queda como hoy, sin editar el trigger. Decidido por el operador el 2026-12-15. |
| Recordatorio con resultado incierto (4A-4) | Si se cae la red o Meta no responde, queda «sin confirmar», con alerta y sin reintento automático: mejor un recordatorio de menos que dos. Decidido por el operador el 2026-12-15. |
| Texto fuera de la ventana de 24 h con «MAI responde» (4A-2) | Se bloquea y se ofrecen plantillas. Hoy n8n lo manda y Meta lo descarta en silencio (3 de 73 respuestas humanas de Gallery en 30 días). Decidido por el operador el 2026-12-15. |
| Formato de la hora del recordatorio directo (4A-4) | El mismo texto que arma n8n («3:30 p.m.»), en la zona horaria de la sede. MAI hoy le manda a n8n la hora local de la sede con su desfase (`…T18:23:50-05:00`), y n8n la usa tal cual. Decidido por el operador el 2026-12-15. |
| WABA de la conexión de Gallery (4A-3) | Requisito antes del cambio: la WABA de su conexión 2.4 debe ser la misma que la de Integraciones (WA-1); si no, sus triggers pierden el vínculo con la plantilla. Decidido por el operador el 2026-12-15. |
| Alertas de envío fallido (4A) | Se disparan de verdad: `human_send_failed` en la 4A-2 para las respuestas humanas y `reminder_failed` en la 4A-4 para los recordatorios. Hoy existen en el catálogo y nadie las dispara. Decidido por el operador el 2026-12-15. |
| Tabla `executions` después de cancelar la repetición | Se mantienen la tabla, su guarda en CI y la copia cifrada hasta la fase 7. Decidido por el operador el 2026-12-13. |
| Orden de secciones del diseño (8.0) | Llega con núcleo@2, en la versión 2. Núcleo@1 conserva el orden de hoy, donde las capas van intercaladas, porque es la única forma de que el prompt sea idéntico. Decidido el 2026-12-10. |
| Tech Provider | MAI es Tech Provider de Meta: «MontserratAI Demos» aprobada el 2026-12-10 (#185), en modo Live desde ese día (según el operador). Embedded Signup v4 con la configuración `1465903522188679`, solo WhatsApp Cloud API, en v4 explícita para que la coexistencia salga solo cuando el dueño la elige (`saas-es-plan.md` §5, `saas-es-coexistencia.md` §1.1). |
| `META_CHANNELS_ENABLED` en producción | Apagado (y `META_SIGNUP_CONFIG_ID` sin poner) hasta abrir «Conectar WhatsApp» a barberías nuevas. El dueño de Gallery nunca ve el botón que funciona. Decidido por Juan Pablo el 2026-12-16. |
| Procedimientos 2 y 3 | Encender Meta en producción y crear la conexión de Gallery se hacen el mismo día, uno detrás del otro. Decidido por Juan Pablo el 2026-12-16. |
| Configuración de Gallery en el cambio | La misma publicada para la sombra: núcleo@2 + barbería@2, «Siempre tú», confirmación antes de agendar apagada (operador). |
| Abrir «Conectar WhatsApp» en producción (punto C) | Se ve después del cambio de Gallery. Condición: un alta completa con una cuenta de Facebook sin rol en la app y con su propio número (operador, 2026-12-20). También hace falta la pantalla de personalización del agente para el dueño (operador). |
| «Conectar WhatsApp»: números ya registrados y desvío no confirmado | Un número ya registrado en Cloud API se rechaza («requiere atención» y alerta). Si Meta no confirma el desvío, se desuscribe la app de la cuenta del cliente nuevo (nunca la de Gallery). No se suscribe `account_update`. Decidido por el operador el 2026-12-11 (`saas-es-plan.md` §5). |
| Coexistencia: condiciones | Se acepta solo si el dueño la eligió, Meta terminó con el evento de la app, el número está en la app y en Cloud API, y ninguna otra app está suscrita a la cuenta. Si Meta rechaza la suscripción con desvío, el alta se detiene. La desconexión se declara tras dos revisiones fallidas seguidas. Decidido por el operador el 2026-12-16 (`saas-es-coexistencia.md` §7). |

## Decisiones abiertas


- Cuánto historial de ejecuciones de n8n se conserva después del retiro.
- ~~Modo de la app de Meta y su nivel de acceso: bloquea al segundo cliente, no a Gallery. Va en la sesión de Tech Provider.~~ La app está en modo Live desde el 2026-12-10 y `public_profile` tiene acceso avanzado desde el 2026-12-18; desde entonces una cuenta sin rol pasa el inicio de sesión (según el operador). Lo que queda abierto es la condición del punto C: un alta completa con una cuenta sin rol en la app.
- Los 6 medios de pago de Gallery en MAI: se confirman antes de la versión 2.
- ~~A quién le llegan las alertas~~: decidido en la 2.7, una tabla de destinatarios (`ops_alert_recipients`) que el equipo de MAI edita en «Alertas», con cada cambio auditado. Alcance «equipo de MAI» (recibe todas) o un cliente (solo las de ese cliente; listo, sin pantalla para el dueño todavía). Cada entorno tiene su propia lista: `staging:refresh` borra la copiada de producción.

## Registro

> Las entradas describen lo que se probó en cada fecha. Para cancelar citas, la decisión del 2026-12-30 en «Decisiones tomadas» reemplaza la exigencia histórica de pedir siempre un «sí».

- 2026-11-28: fase 0 cerrada; fase 1 cerrada con D1 a D12 aprobadas; Gallery confirma medio de pago en Meta.
- 2026-11-28: pieza 2.1 (dueño único de la conversación) en staging, PR #123. 741 de 741 conversaciones iguales; 34 lectores movidos.
- 2026-11-28: revisión de 2.1 en staging aprobada; desempate del orden de citas en PR #127.
- 2026-11-28: pieza 2.2 (columnas de dueño) en staging, PR #125, Postgres 18.6. Relleno en staging 609 de 609, 0 desacuerdos. Pendientes: punto B (producción) y C (relleno en producción).
- 2026-12-03: punto B en producción con la PR #132 (main 2ac5fb7). Igualdad 838 de 838.
- 2026-12-04: punto C hecho. 856 de 856 conversaciones con dueño guardado, 0 desacuerdos. **Pieza 2.2 cerrada.** El refactor se pausa hasta que terminen los fixes de UI y datos; la siguiente pieza es la 2.3.
- Pieza 2.3 (función única de registro): PR #156. 59 pruebas de contrato sin editar; 640 de 640 llamadas idénticas en staging; sin diferencia de tiempos.
- Pieza 2.4 (conexión manual de WhatsApp): PR #157. Número de prueba de MAI «Lista para enviar» en staging; usuario del sistema «MAI Motor» con solo la cuenta MontserratAI; Gallery sin cambios. Primera vez que MAI envía un WhatsApp sin n8n.
- Siguiente: publicación de staging a main (2.3 y 2.4 más lo que haya en staging), después la 2.5.
- 2026-12-07: publicación #159 a main con 2.3, 2.4 y el arreglo #158. 923 de 923 sin desacuerdos; ruta de n8n más rápida que la base.
- Pieza 2.5 (entrada única endurecida): PR a staging. Idempotencia real y efectos independientes en el registro; la entrada nativa registra todo tipo de mensaje por la función única, con remitentes BSUID, anuncios, usuario, ediciones, borrados y estados. En producción, 0 ids repetidos de n8n en 30 días (0 efectos duplicados) y la entrada nativa sin tráfico. Ningún número se movió.
- 2026-12-07: 2.5 en staging (PR #160). Punto D (PR #161): desvío por número solo para el número de prueba de MAI hacia staging, aplicado a las 23:58 UTC. Meta hizo la comprobación contra la URL de desvío. El primer mensaje real llegó a staging y la conexión de prueba pasó a «conectada»; 0 ejecuciones de n8n desde ese número; Gallery sin cambios. Limpieza en producción del mensaje de prueba del 7 que había caído en los datos de Gallery: 2 mensajes y 1 identidad borrados, la conversación vuelta a su última actividad real.
- Cierre de la 2.5: Gallery tuvo 0 duplicados en 30 días. Meta verifica la URL del desvío D1 en ~11 s. Limpieza del mensaje de prueba en Gallery: 2 / 1 / 1. **Cerrada**, salvo confirmar el próximo mensaje real de Gallery por n8n (se revisa al inicio de la 2.6).
- Pieza 2.6 (interruptor por cliente y puente con n8n): PR a staging, migración 1851400000000 (aditiva, sin filas: un cliente sin fila está en n8n). Solo el equipo de MAI ve y cambia el interruptor; cada intento queda auditado, aplicado o rechazado. Sombra se rechaza hasta que exista el motor; MAI exige conexión «lista para enviar» o «conectada» y motor disponible, que en producción no existe hasta la 3.4 (en staging, solo el cliente de prueba de MAI, variable `MAI_ENGINE_TEST_CLIENT_IDS`). Volver a n8n no tiene requisitos. Con el cliente en MAI, las cuatro comprobaciones del workflow de Gallery (registro, re-chequeo, contexto, antes de enviar) reciben «human» y n8n calla, también en ejecuciones en curso; el modo real de la conversación no cambia. Producción: 3 clientes, 0 conexiones manuales.
- Pieza 2.7 (registro de turnos, alertas, salud y vigía): PR a staging, migración 1851500000000 (aditiva, sin filas). Tablas de turnos listas para la 3.4 (nada escribe en ellas todavía). Alertas con tiempo de espera y correo a los destinatarios de la tabla `ops_alert_recipients`, editable en «Alertas» por los administradores de plataforma y auditada; desde staging nunca se escribe a los destinatarios de un cliente. Sentry para web y worker, solo errores y trazas, con los datos de clientes borrados antes de salir. `/api/health` en staging ya no da 503 por n8n. El vigía revisa cada 5 minutos, solo lectura, el desvío del número de prueba, la suscripción de la app a su cuenta y la suscripción general de la app; en producción queda inerte mientras Meta no esté configurado. La facturación de OpenAI sale del ciclo de ingesta.
- Pieza 2.7 en staging: PR #164, más el arreglo del doble correo en #165. La alerta de entrada cambiada llegó a los dos destinatarios, sin repetirse, y se cerró sola. Destinatarios en /alertas, editables desde MAI.
- Piezas 2.8 y 2.9 (un PR a staging, migración 1851600000000, aditiva). **2.8:** el nodo de n8n de respuestas humanas compara la cabecera entera con una sola firma, así que el solapamiento de 24 horas del recordatorio no sirve aquí; decisión del operador: cambio rápido en dos pasos («Preparar clave nueva», que no firma, y «Activar clave nueva»), con las respuestas humanas de los últimos 30 minutos a la vista y auditoría sin secretos. Una respuesta rechazada por la firma queda «No se envió.» con `INVALID_SIGNATURE` y «Reintentar». Ninguno de los dos workflows tiene disparador de WhatsApp; ningún commit de la historia tuvo exportaciones ni los valores. **2.9:** prueba en CI que impide borrar o reescribir `executions` (y las tablas que la borran en cascada) y copia cifrada con verificación y restauración (`npm run executions:backup`, clave `EXECUTIONS_BACKUP_KEY`). Las reglas de retención existentes no tocan el material de la repetición. Guía: `docs/saas/guia-operador-2.8-2.9.md`.
- Piezas 2.8/2.9 en staging: PR #166. Copia cifrada probada en staging (5.570 filas, sumas de control iguales). Bucket privado mai-executions-backup creado.
- **Fase 2 completa en staging.** Siguiente: publicación 3 a producción y pasos del operador (variables, destinatarios, rotación de secretos, primera copia).
- Pieza 3.1 (capa compartida de herramientas): PR #168. 322 pruebas de contrato sin cambios; 736 llamadas reales repetidas, idénticas salvo marcas de tiempo; las herramientas corren fuera de la app web.
- 2026-12-09: pieza 3.2 en staging (PR #171, migración 1851700000000, aditiva, sin filas). Valor «bot» en el origen de las citas, en quién las creó y en el actor de sus eventos; «n8n» sigue válido. Todos los lectores tratan «n8n» y «bot» como un solo bot a través de `src/scheduling/botValues.ts`, y una prueba guardiana impide filtrar por «n8n» solo. El diseño contaba 12 lectores; son 17 (faltaban la agrupación por origen de las métricas, la cuadrícula de reservas, el reconteo de conversaciones, el script de verificación de métricas, «Reservada por» en la ficha de la cita, la actividad de la Agenda y la franja de citas del Inbox). Comparación en producción, solo lectura: código viejo y nuevo dan lo mismo en los 3 clientes de septiembre a diciembre; 0 filas «bot». Además: desempate por id en las identidades de un contacto (deuda de la 3.1) y Node 22 fijado en el proyecto.
- 2026-12-09: limpieza de las 2 cuentas del antiguo asistente «Canales» en producción (#170): 0 cuentas de canal.
- 2026-12-09: publicación #167 a producción con la fase 2 completa (2.5 a 2.9). 958 de 958 conversaciones con dueño; entrada directa sin tráfico; 3 clientes en n8n.
- 2026-12-09: primera copia cifrada de ejecuciones en producción, verificada: 7.102 filas (2026-06-24 a 2026-12-09), carpeta `private/executions-backup/production/20261209T230121Z-c07e7f46f19534846d605acbb99b7c16`, huella de clave cf392574.
- 2026-12-09: publicación #159 cerrada tras 23 h: 87 de 87 registros, p95 de 301 ms (antes 733), 933 de 933 conversaciones con dueño, 0 errores.
- Mientras el desvío D1 esté puesto, el número de prueba no responde. Si se quita, vuelve a entrar al bot de Gallery.
- 2026-12-10: pieza 3.3 en staging (PR #174, migración 1851800000000, aditiva, sin filas). Versiones de configuración por cliente (`agent_profile_versions`: un borrador y una publicada; publicar es atómico y auditado en `agent_profile_audit`; volver atrás publica una copia de una versión anterior). Núcleo@1 y barbería@1 en código (`src/agentProfile`), armado del prompt, validador de pasos (prueba exhaustiva, 8,7 millones de órdenes) y «Gallery v1». **Prueba dorada en producción, solo lectura: 1.800 de 1.800 turnos idénticos** (todos los del prompt actual, desde el 2026-11-05), salvo las 4 diferencias decididas: las 3 menciones de la base de conocimiento (el diseño contaba 1) y la sección «Sobre el negocio». La base de conocimiento decía que Gallery sí hace domicilios y casi todo era «[CONFIRMAR]». Los horarios y cierres de `/sites` y del motor salen ahora de una sola función. Repetir: `scripts/saas/agent-profile-golden.sh production`.

- 2026-12-10: revisión 3.4-0 del bot de Gallery en n8n, solo lectura (`saas-0`, sección 12).
  - Desde la fase 0 cambió dos veces:
    - descripciones de cuatro herramientas (2026-12-06);
    - los botones del recordatorio, procesados por el bot (2026-12-07, versión `136f9643`).
  - **El diseño estaba mal en un punto:** el «Confirmo» envía su texto fijo sin comprobación de modo, así que el puente habría respondido dos veces.
  - Decisión del operador: **opción C** (`/confirm` responde 202 y guarda el toque; n8n no envía; el motor confirma y responde). Con una persona atendiendo: confirmar, sin texto, con nota interna.
  - PR a staging:
    - #179 vigilancia de envíos;
    - #180 `/confirm` compartido;
    - #181 textos de los botones, con dorada 7/7 y 16/16;
    - #182 la regla del puente, migración 1851900000000, aditiva, sin filas;
    - #184 vigía de versiones de n8n: alerta «Cambió el bot de un cliente en n8n» cuando n8n corre otra versión de un workflow que atiende conversaciones. Usa la misma lista que la sincronización, sin llamadas nuevas. Migración 1852000000000, aditiva; va después de la #182.
  - La copia vigente del bot es la exportación «(21) + botones recordatorio», fuera del repositorio; `n8n/exports/…(21).json` está una versión atrás.
- 2026-12-10: el operador aprueba unir #179, #180, #181, #182 y #184. Antes pidió una prueba: si `/confirm` no puede leer el interruptor y confirma como siempre, el motor no debe responder también. La prueba encontró que sí respondería; se corrigió en la #182 (`answered_by_n8n`, con la confirmación misma como marca). Decisiones:
  - nota interna en la franja de citas;
  - contexto de «Necesito cambiarla» en la 3.4;
  - concurrencia de las pruebas de unidad limitada en CI (#186).

- 2026-12-11: pieza 3.4, paso 0 aprobado por el operador: tres PR.
  - **3.4a** cola y servicio «Engine», sin modelo ni envío;
  - **3.4b** el agente, solo en borrador;
  - **3.4c** envío y staging.

  Correcciones al diseño aprobadas: el índice «uno a la vez» cubre también `sending` (con la tabla de la 2.7 quedaba abierto el hueco de las dos respuestas seguidas); el modelo ve 12 herramientas, no 13; la nota de D1 va en el motivo y el detalle del escalamiento; los borradores son turnos `drafted`. Presupuesto diario por defecto: 2 USD por cliente. El punto B va en dos partes.

  Corrección en la 3.4b: el modelo ve **13** herramientas, no 12. La versión vigente de n8n tiene 14 (13 por HTTP y la de base de conocimiento); al retirar la de base de conocimiento quedan 13. El comportamiento no cambia: son las mismas que usa hoy el agente de n8n.
- Pieza 3.4a: PR a staging, migración 1852100000000 (aditiva, sin filas).
  - El gancho del registro encola el turno.
  - La cola en la base: espera de 7 s, uno a la vez, arriendos con recuperación, punto de confirmación, D1 y D12.
  - El servicio `npm run start:engine` con `/health` y cierre ordenado. Sin agente, no toma turnos; en producción no atiende a ningún cliente.
  - Hallazgo en la exportación de n8n: después de `escalar_a_humano`, la última comprobación de modo ve «pending» y n8n **no envía** el texto del modelo. En producción, solo lectura: 93 de 99 escalamientos del bot en 90 días no tienen ningún mensaje del bot en los 3 minutos siguientes. El motor hace lo mismo: el turno termina «escalated» sin enviar. El mapa de impacto (§3.4) decía que el bot avisa al cliente al escalar; corregido después de la 3.4a. Avisarle al cliente queda para la versión 2 (decisión del operador, 2026-12-10).
  - Lo que el servicio necesita: solo `DATABASE_URL` (y `PORT`, que pone Railway). Con eso arranca, responde `/health` y no atiende a nadie.
- Pieza 3.4b: PR a staging, sin migración. El agente del turno, solo en borrador.
  - `src/engine/engineAgent.ts` hace lo que hace hoy el nodo «AI Agent» de n8n: la configuración publicada, los datos del negocio, el mismo historial que `/context`, hasta 10 rondas de modelo y herramientas, 120 s por turno y 60 s por llamada, y el texto de respaldo de n8n si el modelo no escribe nada.
  - `src/engine/provider.ts`: la API Responses de OpenAI con `gpt-5.6-luna` y razonamiento «medium». Ante 429 o 503 espera lo que pide `Retry-After`, como mucho dos reintentos; la falta de saldo no se reintenta.
  - `src/engine/tools.ts`: las 13 herramientas llaman a las mismas funciones que las rutas de n8n (3.1), con un único chequeo de módulo (`src/tools/gate.ts`) para la ruta web y el motor. En borrador, las que escriben se simulan.
  - Las descripciones de las 13 herramientas pasaron al núcleo (`src/agentProfile/core/v1Tools.ts`), copiadas de la versión vigente (`136f9643`); el nombre del negocio, la zona y el barbero de ejemplo salen de los datos y de la configuración.
  - Los botones del recordatorio: «Confirmo» confirma y responde el texto fijo sin llamar al modelo; con una persona atendiendo, confirma sin texto. «Necesito cambiarla» llega al modelo con el contexto de la cita.
  - Cada llamada al modelo y a una herramienta queda como paso del turno (tokens, costo a precio de lista, tiempos, lo que entró y salió). El turno guarda las versiones y el `prompt_hash`.
  - La clave va en `ENGINE_OPENAI_API_KEY` (no en `OPENAI_API_KEY`, que es la de las reuniones). Sin clave, el servicio no toma turnos, como en la 3.4a. En staging, la salida hacia OpenAI la abre la 3.4c.
- Pieza 3.4c: PR a staging, sin migración. El envío y las barreras de staging.
  - `src/engine/sender.ts`: la respuesta sale por la conexión de WhatsApp del propio cliente, con la misma llamada a Meta y las mismas reglas que el envío humano del Inbox. Antes de llamar a Meta queda en el Inbox como mensaje del bot «enviando»; después, «enviado» con el id de Meta o «fallido» con el motivo. Si la respuesta de Meta no prueba nada, el turno queda «sin confirmar» y nunca se reenvía.
  - R4: «visto» y «escribiendo» sobre el último mensaje del cliente al empezar a trabajar, renovado cada 20 s.
  - Un envío fallido pasa la conversación a una persona (`error_tecnico`) y dispara la alerta, como hacía el prototipo.
  - Staging: OpenAI solo para los clientes de `MAI_ENGINE_TEST_CLIENT_IDS`; Meta solo por los números de `STAGING_META_PHONE_ALLOW` y solo hacia los teléfonos de `STAGING_ENGINE_RECIPIENT_ALLOW` (vacía = a nadie), con el «visto» incluido.
  - El cliente de prueba de MAI tiene su propia configuración y sus propios datos de negocio, todos ficticios (decisión del operador, 2026-12-11): `src/agentProfile/testClientV1.ts` y `npm run saas:engine-test-client`, que solo corre en staging y solo para ese cliente.
  - Lo que el servicio «Engine» necesita para enviar: las variables base de Meta (`META_APP_ID`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, `META_GRAPH_VERSION`) y `ENCRYPTION_KEY`, más las dos listas de staging. Sin las de Meta, todo turno queda en borrador.
  - Enviar a clientes que escriben solo con BSUID queda como bloqueante del cambio de Gallery (ver «Fases»); hoy se rechaza con `recipient_unsupported`.
- 2026-12-11: «Conectar WhatsApp» (Embedded Signup v4), PR 1 (#195, el botón para el Dueño, apagado por defecto) y PR 2 (#198, migración `1852200000000`) en staging. El orden del alta lo garantiza MAI y no Meta: la app se suscribe con el desvío a la cuenta, la ruta se lee de vuelta y solo entonces se registra el número. Plan y decisiones en `docs/saas/saas-es-plan.md`.
- 2026-12-13: cambio de plan del líder de producto. Se cancela la repetición contra n8n. Del plan de la repetición no se construyó nada: no hubo copia nueva, ni base `mai_replay`, ni publicación. La 3.5 pasa a ser la evaluación de escenarios con juez (ver «Decisiones tomadas»). Dato que queda de ese análisis, contado en producción en solo lectura: el bot de n8n no calcula «primer contacto» ni «tiempo de silencio». Saluda solo cuando el mensaje del cliente es solo un saludo, y en el primer mensaje de un lead de anuncio.
- 2026-12-13: **3.5 cerrada.** Dos corridas de las 72 conversaciones (2,05 USD de 10, veredictos estables en 70 de 72). Problemas que se repiten: pasa a una persona sin avisar, no se presenta, pierde el «sí» que llega en una ráfaga, escala el regateo, pregunta el barbero antes de decir que la hora no se puede y tutea a quien escribe de usted. El informe es la base de la 3.6.
- Pieza 3.6, PR 1 (arreglos del motor, sin cambio de prompt), a staging, sin migración:
  - **Una ráfaga es un solo mensaje actual.** Todos los textos que el turno agrupa van en `mensaje_actual`, uno por línea; ninguno queda en el historial, donde el núcleo lo lee como cita pasada que no autoriza. Así se perdían 4 de las 5 reservas perdidas de la 3.5.
  - **Sin paso a persona en silencio.** Tras cada escalamiento del turno (la herramienta del bot o las reglas D1, D2 y D12), el motor le envía al cliente un mensaje corto de que una persona sigue y termina el turno. El texto sale de la configuración (`handoff_message`) o, si no hay, del núcleo. Nunca si una persona ya tomó la conversación (modo `human`) ni si el escalamiento no ocurrió. No aplica tras un envío fallido ni al barrido de turnos vencidos.
  - **Una promesa debe coincidir con una acción.** Si la respuesta le dice al cliente que pasa su caso a una persona y el turno no escaló, el motor escala (motivo `promesa_de_paso`) y esa respuesta es el aviso. Si no puede, dispara la alerta «El bot prometió una persona y no se pudo escalar». Las ofertas («puedo pedirle al equipo…»), las preguntas y las negaciones no cuentan.
- Pieza 3.6, PR 2 (núcleo@2 y barbería@2, cambios de prompt como versiones nuevas), a staging, sin migración. Cada versión nueva es la anterior más una lista de ediciones con su motivo (`src/agentProfile/core/v2Template.ts`, `packs/barberia.ts`); núcleo@1 y barbería@1 quedan idénticos.
  - Saludo: en el primer mensaje de una conversación nueva se presenta en una línea y responde en el mismo mensaje (bloque `presentate` del turno). Si el cliente vuelve a la misma conversación tras 12 horas o más, saluda breve, con su nombre si lo tiene («¡Hola de nuevo, Kevin!»), sin volver a presentarse (bloque `saluda_de_nuevo`; ajuste del operador, 2026-12-14). Lo decide el motor.
  - Trato «espejo»: de usted a quien escribe de usted, de tú en lo demás; la configuración puede forzar uno.
  - Contesta todas las preguntas del turno; ante un regateo sostiene el precio y ofrece reservar; un día cerrado o una hora imposible se dice antes de preguntar el barbero.
  - Gallery sigue publicado en núcleo@1 y publicar por defecto sigue siendo núcleo@1. Solo el cliente de prueba (y la evaluación) pasa a núcleo@2 + barbería@2, con versiones explícitas al publicar.
- Pieza 3.6, PR 3 (solo la evaluación), a staging, sin migración:
  - El juez ve las llamadas a herramientas del motor y sus resultados (líneas «[herramienta]», que el cliente simulado no ve) y el nombre del perfil de WhatsApp del cliente.
  - El toque «Confirmo» llega al motor como llegaría con n8n (antes tomaba el camino «responde n8n»: se confirmaba en silencio y el motor no contestaba; por eso E17 parecía sin texto de confirmación).
  - El arnés ya informaba mal los turnos: comparaba con una foto tomada después de encolar el turno actual, así que nunca veía sus herramientas ni un final sin respuesta. Arreglado.
  - La copia del cliente de prueba en la evaluación tiene un «concepto» neutro (el publicado dice «las citas no se atienden», para quien escriba al número de prueba). E20: el cliente ya no pide una cita normal.
  - Cada corrida guarda en `eval_runs.notes` las versiones que midió; `report --before … --after …` compara por criterio y por escenario y lista lo que se repite.
  - `run --core core@1|core@2` (por defecto núcleo@2): el «antes» de la comparación es una corrida nueva de núcleo@1 con el arnés y el juez corregidos, no las corridas de la 3.5 (operador, 2026-12-14). Así la diferencia es solo el prompt; los arreglos del motor (PR 1) están en las dos partes.
- Pieza 3.6, correcciones del operador a la ronda (2026-12-14), a staging, sin migración:
  - Opción de configuración «pedir confirmación antes de agendar o reprogramar» (`confirm_before_booking`, apagada por defecto, solo núcleo@2). Apagada: con todos los datos, agenda o reprograma sin preguntar. Encendida: resumen y «sí» antes de escribir. En los dos modos, una propuesta distinta a lo pedido (otra hora, otro barbero, un día ambiguo) espera a que el cliente la acepte. Cancelar pide confirmación siempre.
  - Trato con tres opciones: «Siempre tú» (`tu`), «Siempre usted» (`usted`), «Adaptarse al cliente» (`espejo`). El cliente de prueba queda en «Siempre tú».
  - Escalar en la primera respuesta (núcleo@2): el aviso empieza con la presentación del saludo configurado; ante una queja, con una disculpa. Lo arma el motor, no el modelo.
  - El juez lee la configuración del cliente: lo que la barbería eligió no cuenta como falla. También deja de calificar el historial sembrado «(antes)», y el cliente de E19 ya no reserva.
- 2026-12-14: empieza la fase S (sombra con Gallery, una semana). PR #213: sombra en el motor. Los borradores nunca envían ni escriben; las reglas que escalaban de verdad también en borrador (respuesta tardía, tope, fallo) solo lo anotan en la sombra. PR #214: página `/sombra`, marcas sin modelo y resumen diario al equipo de MAI. Después: publicación a producción, servicio Engine en producción y Gallery en sombra, cada paso con el OK del operador.
- 2026-12-14: última ronda de la 3.6, a staging, sin migración. **Evaluación de escenarios cerrada.**
  - #210: cancelar es una regla del motor (`src/engine/cancelGuard.ts`). Solo se cancela si el mensaje anterior del bot pidió confirmar esa cita concreta y el cliente respondió que sí; si no, el motor rechaza la cancelación y le da al bot la pregunta.
  - #211 (núcleo@2): lo que no está en las herramientas, en los datos del negocio ni en «Sobre el negocio» nunca se afirma; con la confirmación apagada, se agenda sin «¿la reservo?»; «me da igual» del barbero es aceptar el disponible; «pasado mañana» se toma del calendario y se pregunta solo con duda real; no se repite una pregunta ya respondida.
  - Corrida de los 8 escenarios afectados con sus tres personajes: 21 de 24 aprobadas (antes 15 de 24). E10:P2 y E12:P7 arreglados. Gasto total de la evaluación: unos 7,05 de 10 USD; la base `mai_eval` se borró.
  - La evaluación completa pasó de 31 % (núcleo@1) a 66 % (núcleo@2) y a 88 % (núcleo@2, tras la #209); la última ronda, 21 de 24 (según el operador).
- 2026-12-14: publicación #216 a producción (staging@a0e5584, main 8238523): #168 a #215, con 6 migraciones (`1851700000000` a `1852200000000`). Llegan a producción la fase 3, el motor (sin poder atender a ningún cliente), «Conectar WhatsApp» apagado y el modo sombra. Todos los clientes siguen en n8n.
- 2026-12-15: Gallery en «sombra» en producción desde las 11:36, en el servicio «Engine» (según el operador). n8n responde y el motor solo redacta.
- 2026-12-15: saas-B, los bloqueantes del cambio de Gallery, en staging. #218 (documentación), #219 (clientes solo con BSUID y enlace de los hilos del espacio de n8n), #220 (botones del recordatorio por la entrada directa, migración `1852300000000`), #221 (entregas simultáneas sin 503) y #222 («Devolver al bot» con el motor). Ver «Bloqueantes».
- 2026-12-15: plan de la 4A aprobado (respuestas humanas y recordatorios sin n8n), con las cinco decisiones y las alertas de envío fallido. Orden: 4A-1 → 4A-2 → 4A-3 → 4A-4; la parada C, al final. PR #223 (4A-1, solo pruebas): pruebas de contrato de las dos peticiones que MAI le manda hoy a n8n, para que la 4A-2 y la 4A-4 no cambien lo que reciben los clientes en n8n.
- 2026-12-15: la 4A en staging. Respuestas humanas y recordatorios salen desde MAI, sin n8n, para los clientes en «mai»; en n8n o en «sombra» todo queda como antes.
  - #225 (4A-2): las respuestas del Inbox siguen al interruptor, con una sola regla (`src/inboxChannels/replyRoute.ts`), enlace al enviar, ventana de 24 h y alerta `human_send_failed`.
  - #226 (4A-3, migración `1852400000000`): las automatizaciones leen las plantillas por la conexión de WhatsApp, con la de Integraciones (WA-1) de respaldo y la comprobación de la WABA.
  - #228 (4A-4, migración `1852500000000`): los recordatorios salen directo a Meta, con el mismo mensaje que arma n8n («3:30 p.m.» en la zona de la sede) y la alerta `reminder_failed`. #230: solo necesitan la configuración base de Meta.
  - #229 y #232: en staging, la respuesta del Inbox y la lectura del catálogo pasan por la puerta de la conexión, solo hacia los números y el cliente permitidos.
  - #227 y #233: documentación (fin de la sombra, semana estable, apagado de n8n; deuda de la fase 5).
  - Parada C de la 4A pasada en staging con el cliente de prueba (según el operador): recordatorio directo, toque por la entrada directa y respuestas humanas directas.
- 2026-12-15: saas-C1 en staging (#231, sin migración): crear un negocio sin n8n. Recibe un borrador del motor en núcleo@2 + barbería@2, «tú», con la confirmación apagada: el estándar para negocios nuevos. Plan en `docs/saas/saas-c1-plan.md`.
- 2026-12-16: «Turnos del asistente» en staging (#234 y el arreglo #235): el registro de turnos del motor para el equipo de MAI, con enlaces desde las alertas y el Inbox y el costo del motor en «Costos de IA» (el de la sombra, solo en la vista de agencia).
- 2026-12-16: procedimientos de producción en `docs/saas/produccion/` (#236, solo documentación): publicación después de la sombra, encender Meta, conexión de Gallery, cambio de Gallery y apagado de n8n, cada uno con quién, comprobaciones, vuelta atrás y duración. La documentación de Meta no dice si los desvíos por número o por cuenta sobreviven al borrado de la suscripción general de la app: el procedimiento 5 lo prueba primero con una app desechable y pasa la URL general a MAI antes de desactivar nada en n8n. Lista de piezas que faltan antes del cambio en `produccion/README.md`.
- 2026-12-16: Juan Pablo aprueba las cuatro piezas de los procedimientos 3 y 4, una PR por pieza: «Hilos de n8n» (#239, migración `1852700000000`), «Desactivar conexión» (#240), «mai» en producción solo para `MAI_ENGINE_LIVE_CLIENT_IDS` (#242) y «Mover / Devolver / Restaurar entrada» (#241). Los procedimientos 2 y 3 se hacen el mismo día, seguidos. `META_CHANNELS_ENABLED` no se enciende en producción hasta lanzar la ES. El orden del procedimiento 5 está aprobado (#243).
- 2026-12-16: las cuatro piezas, unidas a staging: #239, #240, #241 y #242. Después, #245: «Restaurar entrada» siempre reescribe la dirección propia de MAI y la lee de vuelta, para poder probarla en staging sin que la entrada salga de MAI. En staging no se usa «Devolver entrada a n8n»: mandaría el número a la URL general de la app, que es el n8n de Gallery en producción.
- 2026-12-16: «Conectar WhatsApp» probado en staging.
  - Con el sandbox: las dos incógnitas de Meta quedaron resueltas (el token del alta es `SYSTEM_USER` y no caduca; el desvío de la cuenta quedó confirmado), pero la prueba de envío falló porque el alta dejó omitir el método de pago (`saas-es-plan.md` §9).
  - Arreglos: #237 (capacidad de envío leída de Meta y aviso de método de pago, migración `1852600000000`), #238 (aviso del método de pago antes de abrir la ventana de Meta), #244 (staging anota los ids cuando frena un alta).
  - Con un número real, «MAI Piloto»: #246 (la cuenta oficial de Meta no es un cliente; «Conectada» exige la prueba de envío confirmada y un mensaje de una persona real; textos del dueño según quién responde; migración `1852800000000`) y #247 (pedir «hola» antes de una prueba de envío que no puede llegar). «MAI Piloto» quedó «Conectada», con la prueba de envío confirmada, el 2026-12-16 a las 23:18 UTC (según el operador).
- 2026-12-16: coexistencia, punto A aprobado por el operador. #248 (recibir historial, ecos y contactos según las reglas, migración `1852900000000`), #249 (máximo 15 envíos por segundo por número, migración `1853000000000`), #250 (el alta en coexistencia y su salud, migración `1853100000000`) y #251 (la página del dueño) en staging.
- 2026-12-18: termina la sombra a las 11:59 p. m. (hora de Colombia). El informe está pendiente. Ese día `public_profile` recibió acceso avanzado en la app de Meta. Después, una cuenta sin rol en la app pasó el inicio de sesión y la frenó su portafolio comercial, no la app (según el operador).
- 2026-12-20: prueba de coexistencia de punta a punta en staging, con el número del operador (según el operador) y una cuenta con rol en la app. Arreglos de la prueba:
  - #253: el Worker procesa los eventos de coexistencia con la configuración base de Meta (antes exigía la configuración del alta, que el Worker no tiene, y el historial se quedaba sin procesar);
  - #254 (migración `1853200000000`): las ediciones y los borrados hechos en WhatsApp se ven en el Inbox, y ninguno se pierde en silencio;
  - #255: el asistente lee el texto editado y nunca ve los mensajes borrados (también el `/context` de n8n);
  - #256: textos del alta (Meta conectó pero no entregó el código; los chats de grupo no pasan a MAI).
  
  Después, la línea de prueba se limpió de staging con `npm run saas:coex-test-cleanup` (#252): 18.589 filas (según el operador). Decisión: el punto C (producción) se ve después del cambio de Gallery (`saas-es-coexistencia.md` §9).
- 2026-12-20: #257: la alerta del vigía `app_subscription_changed` guarda las huellas de antes y después de la dirección y de los campos, nunca la dirección misma.
- 2026-12-21: plan maestro puesto al día. En staging y no en main: #218 a #257, con 10 migraciones (`1852300000000` a `1853200000000`). **Siguiente:** el informe de la sombra (ver «Lo que sigue, en orden»).

- 2026-12-21: llegadas tarde (decisión de Juan Pablo, pendiente de probar en staging). En núcleo@2 la tolerancia se configura por negocio en la versión del perfil (`late_grace_minutes`). Para Gallery se aprobaron 10 minutos desde el inicio original. Sin política, el equipo decide. Se ofrecen hasta dos inicios disponibles con el mismo profesional y servicio, también en días posteriores. Un horario libre posterior solo sirve para reprogramar. Se conserva la cita y solo se mueve si el cliente elige una opción y la agenda la vuelve a validar. Una excepción, la falta de cupos o una cita terminada o ambigua pasan al equipo. Sin migración. El perfil ya publicado de Gallery sigue intacto hasta aprobar una nueva versión.

- 2026-12-23: confirmación antes de cancelar (#210). El motor y la sombra interpretan las horas de 12 y 24 horas como la agenda. Si la hora es inválida, hay cero o varias citas activas para ese día y hora, o la pregunta previa indica otra hora, se rechaza la cancelación. Sigue siendo obligatorio el sí del cliente a la pregunta del bot sobre esa cita. Sin migración. Pendiente de verificar en staging.

- 2026-12-23: simulación de agenda en sombra. El motor consulta la disponibilidad y devuelve al modelo el resultado previsto al reservar, mover o cancelar. Mantiene la confirmación obligatoria para cancelar. «Ver mis citas» refleja los cambios simulados solo durante ese turno. Al pasar a una persona, el borrador termina con el aviso configurado. El informe conserva los intentos en los pasos y solo cuenta como acciones los que tuvieron éxito. Sin envíos, cambios de agenda, cambios de responsable ni migraciones. Pendiente de contrastar los nuevos borradores con la atención real antes de decidir el cambio de motor.

- 2026-12-23: evaluación de la simulación de agenda (#261) con las pruebas de la #262, en staging. Pasaron 16 de 16 conversaciones ficticias con el modelo real, dos variantes por situación. Se revisó cada borrador junto con las acciones del turno.
  - Cuatro reservas correctas, dos con consulta posterior de la cita en el mismo turno. En dos casos faltaba el nombre y MAI lo pidió. En dos casos la hora estaba ocupada y ofreció alternativas disponibles. Cambió dos citas correctamente.
  - La protección de cancelaciones (#260) frenó dos intentos sin confirmación. MAI pidió el sí en ambos y solo simuló cancelar en los dos casos con autorización. Las únicas dos derivaciones fueron solicitadas por el cliente.
  - Cero intentos de envío y ningún cambio en los datos de la barbería durante los turnos. La corrida completa usó 52 llamadas al modelo, unos 0,0294 USD según las tarifas del repositorio. Se retiró la base temporal. Las pruebas no reproducen los turnos históricos de Gallery. Sigue pendiente contrastar nuevos borradores antes de decidir el cambio de motor.

- 2026-12-29: nombre antes de reservar (#264, staging `9e75a32`). En vivo y en sombra, el alias de WhatsApp y un «sí» por sí solos no bastan para la primera cita. El motor pide el nombre si falta y detiene el intento sin pasar la conversación a una persona. Para un cliente que vuelve, puede reutilizar el nombre de una ficha única del mismo negocio con alguna cita no cancelada. Si va otra persona, necesita el nombre de quien asiste.
  - Decisión de Juan Pablo. Solo al crear con éxito una cita propia se actualiza la ficha con el nombre que la persona indicó o corrigió expresamente. La agenda muestra el cambio también en citas anteriores. La sombra, los reintentos, las horas ocupadas y las reservas para terceros no corrigen la ficha de quien escribe. Sin migraciones ni cambios en la confirmación final.
  - Pasaron las pruebas de compilación, unitarias y de integración. Se probaron reservas locales y simuladas con datos ficticios. Queda pendiente verificar por WhatsApp en staging con el modelo real la primera reserva sin nombre, la corrección y el regreso de un cliente.

- 2026-12-29. Aclarar antes de pasar el chat al equipo (#266, staging `be6a7e4`). El núcleo `core@3` con `barberia@2` pide aclarar una sola vez cuando la intención es ambigua. Conserva los casos en que una persona debe intervenir de inmediato. Se elige expresamente al publicar un perfil. No se cambió ningún perfil publicado ni la configuración de producción.
  - Se ejecutaron 11 escenarios ficticios de sombra con el modelo real en staging y se revisaron los borradores y las acciones. Pasaron 10 de 11 controles automáticos. Ante una consulta sobre distancia, el asistente dio la ubicación y preguntó si la persona buscaba atención a domicilio. Aclaró sin escalar ni prometer el servicio, pero el control esperaba que preguntara si podía acudir al local. Queda pendiente probar una pregunta neutral que no sugiera servicios.
  - En los otros diez casos aclaró la duda sobre fotos, respondió dos consultas de asesoría con los datos del negocio, pasó seis casos al equipo y retomó una reserva simulada con los datos correctos. Las seis derivaciones correspondieron a una excepción, una duda persistente, una solicitud de atención humana, una queja, una reserva de grupo y un medio de pago indispensable sin confirmar.
  - En las 11 pruebas completas se verificó que no hubo intentos de envío ni cambios en los datos de la barbería durante el turno. Se repitió el sexto caso al perder la conexión tras guardar el borrador y antes de terminar las comprobaciones. El costo total estimado, incluido el intento interrumpido, fue de 0,0316 USD. Se retiró la base temporal. La evaluación no prueba la respuesta en conversaciones reales ni activa la versión para ningún negocio.

- 2026-12-29. Aclaraciones neutrales (#268, staging `b66e482`). Con `core@4` y `barberia@2`, MAI debe aclarar la intención sin introducir servicios, descuentos ni excepciones que la persona no haya mencionado. La versión se elige expresamente. No se modificaron los perfiles publicados ni producción.
  - Pasaron los 14 escenarios ficticios de sombra con el modelo real en staging. Se revisaron los borradores y las acciones uno por uno. Pasaron los 11 casos anteriores (antes 10 de 11) y tres nuevos. Tanto ante la distancia como ante la mención de otra ciudad, MAI dio la ubicación y preguntó si era posible ir a la sede, sin sugerir domicilio. Ante la mención de una foto preguntó para qué la usaría, sin solicitarla.
  - Respondió dos consultas de asesoría y consultó el catálogo para informar el precio sin ofrecer rebajas. Retomó una reserva simulada con los datos correctos. Las siete derivaciones previstas fueron por una excepción explícita, una duda persistente, una solicitud de atención humana, una queja, una reserva de grupo, un medio de pago indispensable sin confirmar y una petición expresa de domicilio según la política del negocio ficticio.
  - Cero intentos de envío y ningún cambio en los datos de la barbería durante los turnos. Se hicieron 18 llamadas al modelo, con un costo estimado de 0,0111 USD. Se retiró la base temporal. Estos resultados corresponden a una corrida con datos ficticios. Falta validar el comportamiento con el perfil y las políticas de Gallery antes de decidir el cambio de motor.

- 2026-12-29. Confirmación de cancelaciones entre varias citas (#270, staging `8b50ca0`). El motor distingue la pregunta de cancelación de la lista anterior y comprueba qué cita se quiere conservar. La respuesta debe autorizar una sola cita activa. Si el cliente cambia de intención, la cita cambió desde la pregunta o la fecha y hora coinciden con más de una reserva, se detiene. Sin migraciones ni cambios de perfiles.
  - Los 14 escenarios pasaron con respuestas programadas. En sombra con el modelo real, `core@4` y `barberia@2` pasaron 12 de 14 controles automáticos en una corrida con datos ficticios. Se revisaron los 14 borradores y las acciones. Se simularon correctamente cuatro de las seis cancelaciones autorizadas. En los otros dos casos (una lista seguida de una pregunta concreta y una hora expresada en formato de 24 horas) el modelo volvió a preguntar sin consultar la agenda ni intentar cancelar. En una comprobación local adicional, la regla tampoco reconoció un segundo sí ante una de esas dos formulaciones. Hay riesgo de repetir la pregunta.
  - En los ocho casos en que debía detenerse se conservaron todas las citas. Cuando la persona eligió una hora, el motor frenó un intento de cancelación y pidió confirmación. En la revisión manual se detectó un riesgo adicional que el control automático dio por bueno. Al no encontrar la cita indicada, MAI ofreció cancelar la otra cita activa sin que se lo pidieran.
  - Ninguna cancelación equivocada, ningún intento de envío ni cambio de datos de la barbería durante los turnos. La corrida usó 29 llamadas al modelo, unos 0,0155 USD. Se retiró la base temporal. Queda pendiente evitar confirmaciones repetidas y propuestas de cancelar otra cita, y comprobar el siguiente turno antes de considerar resuelta la situación para Gallery.

- 2026-12-30. Cancelación de la cita confirmada (#272, staging `61cb4ff`). Ante un sí claro a una pregunta concreta, el motor consulta la agenda, verifica que siga siendo la misma reserva y cancela una sola vez. Si la cita ya no está activa termina sin ofrecer otra. Si cambió de hora pide confirmar el nuevo horario. Sin migraciones ni cambios de perfiles.
  - Pasaron los 20 escenarios con respuestas programadas y los 20 en una corrida en sombra con datos ficticios, `core@4`, `barberia@2` y el modelo real habilitado. Se revisaron los 20 borradores y las acciones. Se simularon las 10 cancelaciones autorizadas sin volver a preguntar, incluidas las dos que fallaron en la #270. En las otras 10 se conservaron todas las citas. En los tres casos de cita ausente o ya cancelada no se propuso cancelar otra. Al elegir una hora sin confirmar, el motor bloqueó un intento del modelo y pidió confirmación.
  - El motor resolvió 15 casos directamente. En los otros 5 hizo 9 llamadas al modelo por unos 0,0078 USD. Durante los turnos no hubo intentos de envío ni cambios en los datos de la barbería. Se retiró la base temporal.
  - En una comprobación local adicional de la regla, un nuevo sí autorizó solo la cita correcta tras las dos preguntas explícitas y ninguna tras una aclaración, una selección, un aviso de ausencia o una cancelación ya realizada. También se comprobó en local con dos turnos y envío simulado que se registra una sola cancelación. Queda validar por WhatsApp en staging la conversación completa antes del cambio de Gallery.

- 2026-12-30. **Cambio de criterio para cancelar, aprobado y pendiente de implementación.** En la prueba de WhatsApp de staging con dos citas activas, el motor identificó la hora elegida y bloqueó tres intentos de cancelar. Primero exigió una confirmación adicional y después no reconoció las respuestas como autorización. Ambas citas siguieron activas. Los 20 escenarios de la #272 evaluaban la regla anterior.
  - Rige la decisión «Cancelación de citas por WhatsApp» de «Decisiones tomadas». La selección de una cita inequívoca completa la solicitud de cancelación en curso. El motor debe comprobar que sigue siendo la misma reserva del cliente antes de cancelarla. Una respuesta repetida, una negativa o un cambio de intención no autorizan cancelar otra cita.
  - Esta actualización solo modifica el plan. Staging conserva el comportamiento de la #272. Falta alinear el motor, la sombra, las instrucciones del asistente y la evaluación. La prueba de aceptación debe cubrir la conversación completa con dos reservas y comprobar en la agenda que solo se canceló la elegida, una sola vez y sin otra pregunta.

- 2026-12-30. Cancelar sin pedir otro sí cuando la cita está clara (#275, staging `b759498`). El motor aplica la decisión de la #274 en vivo y en sombra. Si necesita preguntar cuál, comprueba la elección contra las citas que mostró en esa conversación y la agenda actual. En vivo exige que el envío de la lista haya tenido éxito. Se añadió `core@5` para evaluación y se actualizó el criterio del evaluador. Sin migraciones ni cambios de perfiles publicados.
  - Pasaron los 30 escenarios con modelo simulado y los 30 controles automáticos en una corrida en sombra con datos ficticios, `core@5`, `barberia@2` y el modelo real habilitado. Se revisaron los 30 borradores finales y las acciones. En 14 casos se simuló cancelar una sola vez la cita correcta y en 16 se conservaron todas. En la prueba de dos turnos con dos horas distintas, MAI preguntó cuál, aceptó la hora elegida y simuló cancelar solo esa reserva sin pedir otro sí.
  - El motor resolvió directamente 23 escenarios. Los otros 7 requirieron 9 llamadas al modelo por unos 0,0060 USD. Durante los turnos no hubo intentos de envío ni cambios en los datos del negocio. Se retiró la base temporal.
  - Observación de la revisión manual. Ante dos citas del mismo día a la misma hora con distintos profesionales, MAI evitó cancelar, pero pidió de nuevo día y hora además del profesional. Falta comprobar cómo termina ese caso después de aclarar el profesional. La prueba por WhatsApp con dos horas distintas queda pendiente. La línea de staging conserva `core@2` y `barberia@2`, con la misma regla de cancelación del motor.

- 2026-12-30. Publicación #277 (`143a601`) autorizada en modo sombra. El operador aprobó acortar los tiempos de observación y mantener bloqueado el cambio de atención hasta resolver el riesgo de silencio. Durante esta operación, el operador se encarga también de los pasos manuales de Meta.
  - La revisión de la sombra distinguió los intentos de reserva antes de validar el nombre, las diferencias de simulación y de derivación y los casos con atención humana. Las pruebas posteriores de cancelación se evaluaron aparte. La publicación incluye las PR #217 a #276 y las diez migraciones de `1852300000000` a `1853200000000`. No cambia los perfiles publicados.
  - Web, Worker y motor en la misma versión. Migraciones completas, salud correcta y rutas privadas protegidas. Sin diferencias en los controles de asignación de conversaciones ni en la comparación en la base de las consultas del tablero, ventas, ocupación y recuento con corte fijo. Se comprobó la continuidad de respuestas, recordatorios y confirmaciones por n8n. Quedan por observar el resumen diario y los casos sin tráfico durante la verificación.
  - **Bloqueo del procedimiento 4 antes de C1.** El interruptor admite «Lista para enviar» y el puente puede silenciar n8n. El enlace de hilos y el envío del motor exigen «Conectada». Con la regla actual esa conexión requiere recibir un mensaje directo verificado, previsto después de C2. Ver `src/assistant/switch.ts`, `src/assistant/bridge.ts`, `src/db/repositories/inboxChannels.ts`, `src/engine/sender.ts` y `src/connections/connectedRule.ts`. No ejecutar C1 ni C2 hasta resolver y probar la transición sin silencios ni duplicados. La publicación #277 no autoriza mover la entrada.

- 2026-12-30. Corrección del intervalo entre C1 y C2, aprobada para desarrollo y pruebas. Para los hilos compartidos con una conexión pendiente, n8n sigue respondiendo a los mensajes que recibe. La primera entrega directa válida y la prueba de envío permiten que MAI responda. Una entrega repetida no debe iniciar otra respuesta. La conexión conserva sus requisitos de verificación. Sin migraciones. Sigue bloqueado el cambio de atención hasta validar en staging, publicar la corrección y recibir la aprobación del operador.

- 2026-12-30. **Transición de mensajes (#280) y publicación en sombra (#281, `bdbe4bd`).** El operador autorizó adelantar esta publicación durante la hora pico. La excepción se limita a esta publicación. Sin migraciones ni cambio de atención.
  - En staging pasaron las pruebas unitarias, la compilación y la integración. Por WhatsApp se comprobó el envío directo, la atención humana y la devolución del chat al asistente. La primera entrega firmada y las entregas simultáneas por ambas rutas se ensayaron de forma aislada. Se mantiene la precaución de la #245 sobre la entrada de la línea de prueba.
  - El operador preparó la conexión manual, confirmó la prueba de envío y enlazó los hilos existentes. En producción se verificaron la misma versión en los tres servicios, la salud del motor y de Web, la asignación de conversaciones y la coincidencia del tablero. El vigía confirmó la suscripción de la app y de la cuenta y la ausencia de desvío en el número.
  - La conexión queda «Lista para enviar», con verificación de entrada pendiente. La atención sigue en n8n. Antes de C1 queda comprobar que n8n responde y permite volver atrás, revisar los requisitos del procedimiento 4 y obtener el OK específico del operador. La primera respuesta real por la entrada directa se comprobará después de C2.

- 2026-12-30. **Disponibilidad del motor para todos los negocios.** El operador aprueba implementar, probar en staging y publicar con los controles en verde. El motor vuelve a consultar los negocios activos en cada ciclo y comprueba el interruptor y la conexión antes de responder. Los turnos pendientes al volver a n8n se descartan al comprobar el modo. La publicación conserva la atención actual y la ruta de entrada de cada negocio.
  - Pruebas locales con negocios ficticios sobre el cambio de modo sin reiniciar, aislamiento entre negocios, conexión sin verificar, entrega duplicada, vuelta atrás y entornos mal configurados. Sin migraciones. El paso a atención real sigue el procedimiento 4.

- 2026-12-30. **Motor para todos los negocios (#284) y publicación (#285, `0d15056`).** El operador aprobó el paso por staging y la publicación en verde. La #286 sincronizó los archivos de las dos ramas sin diferencias. Sin migraciones, variables nuevas ni cambios automáticos de atención.
  - Pasaron las pruebas unitarias, la compilación y la integración. En staging el motor reconoció únicamente al negocio de prueba y rechazó un identificador ficticio. En producción se verificó la disponibilidad general sin lista de negocios. Cada activación sigue exigiendo la conexión y el interruptor de ese negocio.
  - Web, Worker y motor desplegaron la misma versión. Salud de Web y motor en 200, cola vacía, sin diferencias de asignación ni de tablero y sin alertas nuevas. La publicación conservó la sombra y la entrada por n8n. El procedimiento 4 requiere comprobar una respuesta única antes de mover la entrada y otra tras la primera entrega directa.

- 2026-12-30. **Cambio de atención del procedimiento 4 (C1 a C3).** Después de publicar, el operador cambió el interruptor. La prueba de transición recibió una única respuesta de n8n sin turno real del motor. El operador movió después la entrada desde la conexión del negocio. La verificación de Meta respondió con 200 y el vigía confirmó la ruta propia.
  - La primera entrada directa verificada dejó la conexión «Conectada». El motor respondió una vez en el mismo hilo. El operador confirmó la recepción. Ninguna ejecución nueva de n8n ni alertas de entrada en esa prueba. Empieza la vigilancia de la primera hora y del primer día. Queda comprobar los primeros recordatorios, las acciones de agenda y los escalamientos reales cuando ocurran.
  - Al sincronizar staging, una ejecución falló al ordenar identificadores aleatorios del catálogo ficticio antes de probar disponibilidad. La repetición de integración pasó en el mismo commit. Queda pendiente hacer determinista esa preparación de prueba.

- 2026-12-30. Primera hora de atención directa tras el procedimiento 4. Los seis controles confirmaron una entrada sana, sin respuestas duplicadas, turnos sin atender ni ejecuciones del bot anterior. Solo hubo tráfico de prueba. Quedan por verificar las acciones de agenda, las respuestas humanas y los recordatorios cuando haya actividad.
- 2026-12-30. **Cupos antes de preguntar por barbero**. En una prueba de reserva para un día sin cupos, la regla anterior pedía elegir entre profesionales sin disponibilidad. Se prepara `barberia@3` con orden de pasos propio. Cada inicio incluye todas las opciones reales del equipo. Si el día está lleno se comparan los siguientes inicios verificados, incluyendo empates. Sin migraciones ni publicación automática de perfiles.
  - Pruebas con agenda sintética y respuestas programadas. Para la revisión posterior con el modelo real en staging, el evaluador de sombra admite `--openings` con seis conversaciones de prueba y las mismas protecciones de gasto y aislamiento. Revisar cada borrador antes de aplicar la regla a un negocio.

- 2026-12-31. **Cupos antes de preguntar por barbero (#288, staging `b1d098c`).** Se ejecutaron los seis escenarios de `--openings` con el modelo real, `core@5` y `barberia@3` en sombra sobre una base temporal de staging. Pasaron cinco de los seis controles automáticos. Fueron 17 llamadas por unos 0,0134 USD. Se revisaron los seis borradores. No hubo intentos de envío ni modificaciones del negocio durante los turnos. Se retiró la base temporal.
  - Sin fecha, pidió el día. Con un barbero libre, ofreció la única opción. Sin cupos, ofreció el primer horario del día siguiente con ambos profesionales. Cuando el cliente aceptó cualquiera, indicó quién podía atender sin preguntar de nuevo.
  - Con dos profesionales libres a la misma hora, informó ambos nombres pero faltó preguntar la preferencia. Con el elegido ausente, respetó la elección y ofreció su siguiente hora. El control pasó aunque dejó pendiente concretar la alternativa con otro profesional para el día solicitado.
  - Recomendación antes de actualizar un perfil real. Cerrar la elección con una pregunta breve si hay varios disponibles y ofrecer una alternativa concreta cuando ya está verificada. Repetir la evaluación y revisar cada borrador. La publicación de un perfil queda pendiente de autorización.

- 2026-12-31. **Elección y alternativas concretas**. El operador aprobó corregir los dos casos de la #288. Se prepara `barberia@4` sin cambiar los perfiles publicados. Si hay varios barberos libres y falta la preferencia, MAI debe cerrar la respuesta preguntando con quién reservar. Si el elegido no tiene cupo, debe indicar su próxima hora y ofrecer una opción concreta ese día cuando exista y sea aceptable. No se sustituye a nadie sin consentimiento.
  - Para una fecha, la consulta por profesional incluye los inicios válidos de cada alternativa, calculados por la agenda. Las pruebas comprueban bloqueos, duración, ausencia de alternativas y compatibilidad con la versión anterior. El evaluador de los seis chats exige una pregunta de elección y, en el caso del profesional ausente, el nombre y la hora del otro. Pendiente repetir con el modelo real en staging y revisar los borradores antes de cambiar un perfil.

- 2026-12-31. **Elección y alternativas comprobadas (#290, staging `cb8b954`).** Se repitieron los seis escenarios de `--openings` en sombra con el modelo real, `core@5` y `barberia@4`. Pasaron los seis controles y se revisaron los seis borradores. Hubo 20 llamadas por unos 0,0139 USD. No hubo intentos de envío ni cambios en los datos del negocio durante los turnos. Tras verificar que quedó vacía, se retiró la base de evaluación.
  - Con dos barberos libres, indicó ambas opciones y preguntó la preferencia. Si el elegido estaba ausente, ofreció otro profesional a la hora pedida y al elegido en su primer cupo del día siguiente. Preguntó cuál prefería, sin sustituir al elegido.
  - Sin fecha, pidió el día. Con una única opción, ofreció ese profesional. Con el día completo, propuso el primer cupo del siguiente. Al aceptar cualquiera, indicó la asignación sin repetir la pregunta.
  - La evaluación se hizo con datos ficticios y no publicó perfiles. Antes de activar la combinación nueva, comprobar el orden de pasos, la conservación de los ajustes del negocio y el recorrido completo en staging. El cambio de núcleo incluye aclaraciones y cancelaciones. La publicación en producción y la actualización del perfil requieren autorización.

- 2026-12-31. **Cupos antes de elegir profesional en producción (#292, `1b2827e`).** El operador aprobó la publicación de `4b56785` en hora pico y, como excepción limitada a esta operación, guardar y publicar el perfil del negocio activo mediante el gestor de versiones de MAI. Sin migraciones.
  - En staging se publicó `core@5` con `barberia@4` para la línea de prueba. En tres turnos de WhatsApp, MAI consultó la agenda, ofreció ambos profesionales y volvió a comprobar el cupo tras la elección. Creó una sola cita y canceló esa misma en el turno de solicitud, sin confirmación adicional. El horario volvió a estar disponible para ambos. Las tres respuestas se entregaron.
  - La publicación pasó los controles de GitHub. Los tres servicios desplegaron el mismo commit. Web y motor respondieron 200. Antes y después coincidieron las 24 comparaciones de reportes y no hubo diferencias de asignación de conversaciones.
  - Con los servicios verificados y sin turnos en curso, se publicó una versión del perfil de producción con `core@5` y `barberia@4`. Se comprobó que el motor la carga. La fecha y hora pasan antes de la elección de profesional. Se verificó que todos los demás ajustes eran idénticos. La versión anterior (`core@2` y `barberia@2`) quedó disponible en el historial. No se modificaron conexiones ni se enviaron mensajes de prueba en producción.

- 2026-12-31. **Elección de servicio y menú de WhatsApp.** El operador aprobó impedir que el motor consulte horarios o reserve un servicio supuesto y pidió mostrar nombre, duración y precio por línea. Se prepara la protección compartida por las consultas generales, por profesional y por la creación de citas. En un cambio de horario se puede consultar el servicio de una única cita activa sin usarlo para crear otra.
  - Comprobación local con datos ficticios, PostgreSQL temporal, modelo programado y envío simulado. Pasaron 331 pruebas y la compilación. Se verificaron el formato, las tarifas específicas de la sede, las respuestas en varios turnos, los rechazos sin cambios de agenda y la simulación en sombra. Pendientes de aprobación la unión a staging y la publicación posterior. Sin migraciones ni cambios de perfiles.

- 2026-12-31. **Servicio elegido antes de consultar horarios o reservar, publicado.** La #294 quedó en staging en `130e3e7`. En la prueba por WhatsApp con el modelo real se entregaron las seis respuestas. Antes de la elección se mostró el menú con nombre, duración y precio de cada servicio, sin consultar cupos. Tras elegir, se ofrecieron los profesionales disponibles y se volvió a comprobar el horario. Se verificaron la reserva de corte, la cancelación inequívoca sin repetir la confirmación, la liberación del cupo y la reserva de barba con el profesional, la duración y el precio esperados.
  - Con aprobación del operador y controles en verde, la #295 pasó a producción en `914958f` sin migraciones nuevas ni cambios de perfil o de conexión. Web, Worker y motor quedaron en la misma versión. Web y motor respondieron correctamente. Coincidieron las 24 comparaciones de reportes y los cinco lectores de asignación de conversaciones.
  - Durante la publicación se procesaron dos entradas y se enviaron dos respuestas sin fallos ni turnos atrasados. En el primer control había una entrega confirmada y otra respuesta en estado de enviada. La verificación del menú y la elección en el motor publicado se hizo con datos ficticios en memoria, sin generar reservas ni mensajes reales.

- 2026-12-31. **Catálogo completo desde la primera oferta.** El operador aprobó retirar el límite de tres opciones para todas las barberías. El motor muestra todos los servicios reservables de la sede con duración y precio vigentes, primero los destacados. Si la lista supera los 4096 caracteres, indica cómo pedir la página siguiente sin cortar filas. Se conserva el requisito de elegir antes de consultar horarios o reservar.
  - La #298 quedó en staging en `f2f9d2c`. Pasaron la compilación y 296 pruebas locales del motor. Los menús de las tres sedes de staging coincidieron con su oferta reservable. En los ensayos con datos ficticios, 11 opciones cupieron en un mensaje y 280 se distribuyeron en cuatro páginas sin omisiones ni repeticiones.
  - La #299 se publicó con aprobación del operador y controles en verde en `ae36584`, sin migraciones ni cambios de perfiles. Web, Worker y motor quedaron en la misma versión. Coincidieron las 24 comparaciones de reportes y los cinco lectores de asignación de conversaciones. El motor publicado pasó la verificación con datos ficticios. En el primer control la conexión seguía sana y aún no habían llegado mensajes nuevos para comprobar la entrega del menú por WhatsApp.

- 2026-12-31. **Recordatorios de WhatsApp sin destino externo obligatorio.** El operador aprobó la migración 1853300000000 en staging y producción. La #301 quedó en staging en `77bd381`. Pasaron 343 pruebas unitarias y 84 de integración locales, la compilación y la comprobación de tipos de la web.
  - En staging se comprobó la migración y pasaron seis ensayos con una base temporal, citas ficticias y transportes simulados. Envío sin URL, destino previo pausado, falta de conexión, reintento tras fallo pasajero, resultado incierto sin reenvío y pausa en la ruta anterior. Dos procesos en paralelo, cero llamadas externas y una sola entrega por cita elegible. Se retiró la base temporal.
  - La #302 se publicó en `1873993` con autorización del operador. Los tres servicios quedaron en la misma versión, con la migración aplicada, web y motor sanos, cinco lectores sin diferencias y 24 comparaciones idénticas. Se verificó que la regla activa usa la cola de MAI y conserva el destino anterior para la vuelta. La primera comprobación no encontró entregas nuevas ni alertas de recordatorios. Falta observar un envío natural en esta versión.
  - No se modificó Meta ni n8n. El cierre de n8n sigue siendo una operación separada del procedimiento 5. Mantener la suscripción de entrada y comprobar que el cierre no la elimine antes de cancelar.

- 2027-01-01. **Ensayo del retiro de n8n Cloud en staging.** La #304 quedó en `d77bbc9` con los tres servicios en la misma versión y sin migraciones nuevas. Publicar el código y retirar una conexión son dos operaciones separadas.
  - En bases temporales de staging, el retiro se bloqueó por falta de enlace del hilo, cuenta ajena, modo anterior o entregas pendientes o en curso. Dos solicitudes simultáneas pausaron una sola vez los cuatro destinos ficticios y la salida antigua del Inbox. Se conservaron los identificadores de conversaciones, mensajes, citas, contactos, flujos y ejecuciones, y se comprobó el dueño del hilo.
  - Con el modelo y los envíos simulados se comprobó la entrada al mismo hilo, la ruta directa de respuesta, la pausa y la vuelta del asistente, la reserva, el cambio y la cancelación. Funcionaron los botones de confirmar y reprogramar. Repetir la confirmación no duplicó la respuesta. Pasaron los seis escenarios de recordatorios sin llamadas a n8n.
  - A los 612 segundos, el monitor con la regla de producción en la base temporal devolvió 200 para la conexión retirada y 503 para el control activo atrasado. Se eliminaron las bases de prueba. No se modificó ninguna conexión real.
  - Pendientes de autorización por separado la publicación y el retiro del procedimiento 5. Verificar el chat real y el primer recordatorio natural con sus botones, y vigilar la suscripción de entrada cuando termine el periodo pagado.

- 2027-01-01. **Publicación de la limpieza de n8n Cloud.** La #306 publicó las #303, #304 y #305 en producción en `a4ec4ca`, con autorización del operador y sin nuevas migraciones. Los archivos publicados coincidieron con staging. La web, el Worker y el motor quedaron en la misma versión. La comprobación de migraciones terminó, la web y el motor respondieron 200 y no hubo fallos de servidor durante la revisión.
  - Los cinco controles del dueño del hilo no mostraron diferencias. Coincidieron las 24 comparaciones del tablero y, con fecha fija, los totales de citas, ventas por cantidad de visitas, tiempos de ocupación y ejecuciones. El vigía confirmó la suscripción activa, los campos y la entrada directa. La alerta del cambio previo de entrada seguía abierta.
  - Publicar no retiró la conexión. No hubo mensajes entrantes de WhatsApp durante esta comprobación. Quedan el inventario final de dependencias externas con el operador, la autorización del retiro, la verificación por WhatsApp, el primer recordatorio natural con sus botones y la vigilancia del fin del servicio anterior.

- 2027-01-01. **Retiro operativo de n8n Cloud en producción.** El operador confirmó que ningún negocio dependía de la instancia y autorizó el retiro desde MAI. La conexión quedó inactiva, sus cuatro destinos pausados y la salida antigua del Inbox deshabilitada. No se modificaron Meta, los flujos de n8n ni las credenciales.
  - Coincidieron los conteos por negocio de conversaciones, mensajes, citas y ejecuciones anteriores al corte. Los cinco controles de asignación de hilos dieron cero diferencias, las 24 comparaciones del tablero coincidieron y los reportes conservaron los mismos totales para el periodo revisado.
  - Pasados más de diez minutos, la última sincronización seguía siendo anterior al retiro. Sin entregas nuevas a los destinos retirados ni trabajos pendientes para ellos. Web, motor y vigía sanos, suscripción de entrada activa y campos intactos. La alerta del cambio anterior de entrada seguía abierta. El hilo histórico conserva la ruta directa y el recordatorio sigue habilitado en MAI.
  - Durante esa revisión aún no hubo tráfico entrante para comprobar la atención real. Faltan el ensayo por WhatsApp desde un hilo anterior, la toma y devolución al asistente, la comprobación de agenda y el primer recordatorio natural con sus botones. Volver a revisar la suscripción al terminar el servicio anterior.

- 2027-01-01. **Continuidad de la reserva por WhatsApp en staging.** Con aprobación del operador, se unió la #309 en `3985037`. La aceptación inmediata de un servicio único con precio y duración vigentes permite consultar horarios. Tras una cancelación verificada se ofrece reagendar en el mismo mensaje. Aceptar inicia una reserva nueva sin mover otras citas.
  - Pasaron 2.783 pruebas unitarias locales y 209 de integración del motor. En dos evaluadores de sombra se distinguió la invitación de una segunda confirmación. Pasaron los 55 escenarios de ambas suites locales y los tres controles finales de GitHub. En la prueba con dos citas, los intentos de mover o cancelar la otra y de reservar una hora inventada quedaron bloqueados.
  - Web, Worker y motor en la misma versión. Salud del motor correcta, perfil de prueba publicado y línea habilitada. Sin migraciones, cambios de perfil ni publicación a producción. Falta probar los dos recorridos por WhatsApp con el modelo real y revisar sus registros antes de promoverlos.

- 2027-01-01. **Pruebas de botones de recordatorios.** La #311 quedó en staging en `581bab7`. Al usar el día siguiente en UTC, ocho casos podían intentar reservar en domingo con la sede ficticia cerrada. Se reprodujeron los ocho fallos y al usar el miércoles hábil del escenario pasaron las 15 pruebas y los tres controles de GitHub. Sin cambios en el producto.

- 2027-01-01. **Continuidad de las reservas publicada en producción.** Antes de publicar se completó el ensayo en staging por WhatsApp con el modelo real. El servicio se conservó al consultar horarios. Con dos citas activas, MAI pidió distinguirlas, canceló únicamente la elegida e invitó a reagendar en la misma respuesta. Tras elegir un horario se creó una reserva nueva. La cancelada siguió cancelada y la otra conservó día y hora.
  - Con autorización del operador y controles en verde, la #312 publicó las #307, #308, #309, #310 y #311 en `fe467b3`. Los archivos coincidieron con staging. Sin migraciones nuevas, cambios de perfiles ni cambios de conexión. Web, Worker y motor desplegaron la misma versión. Terminó la comprobación de migraciones y respondieron correctamente la web y el motor. Las marcas de registro revisadas correspondían a arranque, advertencias e información. No hubo errores HTTP del servidor durante la comprobación inicial.
  - Los cinco controles de asignación de conversaciones dieron cero diferencias. Coincidieron las 24 comparaciones del tablero y los totales de reportes con fecha fija. El negocio siguió en modo MAI con la línea sana, entrada directa, suscripción activa y campos intactos. La alerta de entrada anterior no cambió y el recordatorio siguió configurado para envío directo. La alerta existente conservó su fecha.
  - En el ensayo por WhatsApp tras publicar, el operador confirmó la recepción. Se registraron una entrada, un turno, una llamada al modelo y una respuesta entregada. El motor tardó 14,6 segundos desde la entrada hasta el envío. Sin errores, duplicados ni operaciones de agenda. Las reservas y cancelaciones se probaron en staging.

## Requisitos para la pieza 3.4 (el motor), salidos de la 3.1

- ~~Los permisos por módulo y el permiso del Inbox viven hoy en la capa HTTP, no en las herramientas. El motor debe aplicarlos en un único envoltorio común a la ruta web y al motor, para que ningún camino se los salte.~~ Hecho en la 3.4b (`src/tools/gate.ts`).
- El escalamiento se identifica hoy por conexión más el `workflow_ref` de n8n. En el motor se identifica por conversación y cliente. También necesita el envío de alertas y emite `conversation.escalated`.

## Requisitos para la pieza 3.4 (el motor), salidos de la 3.4-0

- **Modelo:** `gpt-5.6-luna`, con razonamiento «medium» y lo demás por defecto: sin temperatura, sin formato de salida, las iteraciones por defecto del agente de n8n. El historial sale de `/context`, porque el nodo de memoria está apagado.
- **Herramientas:** las 13 por HTTP (la de base de conocimiento se retira; corregido en la 3.4b, antes decía 12), con las descripciones **de hoy**. Incluyen las frases de alternativas del 2026-12-06. Se toman de la versión vigente (`136f9643`), no de `n8n/exports/…(21).json`.
- **Botones del recordatorio** (diseño §9.1):
  - «Confirmo»: confirmar con `confirmAppointmentTool` y `{"source":"reminder"}`.
    - Modo `bot`: el texto fijo de `confirmationReply`. Si se rechaza, el turno de `buttonAgentTurn`.
    - Persona atendiendo: sin texto, con nota interna. Lo dice `planReminderTap` (`src/assistant/reminderTaps.ts`).
  - «Necesito cambiarla»: el turno con el contexto de la cita.
  - Se registran el toque y la respuesta.
- **Durante el puente:**
  - `afterInboundRegistered` devuelve `reminderTap` cuando el texto registrado es un toque que `/confirm` dejó al motor. El motor lo confirma y responde con esas reglas.
  - Devuelve `answered_by_n8n` cuando n8n ya confirmó y contestó ese «Confirmo». Pasa si `/confirm` no pudo leer el interruptor y confirmó como siempre (lo que pide la salvaguarda), o si el interruptor cambió entre las dos llamadas. **El motor no responde ese texto.** El siguiente mensaje del cliente sí le llega normal.
- ~~**Después de C2:** el gancho debe atender los mensajes `button` de la entrada directa con las mismas reglas. Hoy los ignora (`not_customer_text`). Desde el 2026-12-13 es bloqueante del cambio de Gallery (ver «Fases»).~~ Hecho en staging en la #220.
- **«Necesito cambiarla» o un «Confirmo» rechazado que entran por n8n** llegan como texto plano, sin el contexto de la cita. **Decisión del operador (2026-12-10):** el motor arma ese contexto en la 3.4, con las citas activas del contacto.
- **La prueba dorada** de los botones hoy compara con lo que produjo n8n. Con el motor, MAI produce los textos: repetir la comparación sobre los turnos del motor.
- **La nota interna** (persona atendiendo) va en la **franja de citas del Inbox**, como el evento de confirmación con su motivo (decisión del operador, 2026-12-10). Las notas internas de verdad quedan para la fase 5.

## Deuda pendiente

**Para el inicio de la fase 3 (dejada por la 2.9):**
- La tabla `executions` de staging tiene texto real de conversaciones sin limpiar: `staging:refresh` copia `raw_data` tal cual. Hay que limpiar staging, en el saneado del refresh y en la copia que ya está allí. Ya no bloquea a la 3.5: la evaluación de escenarios no usa `executions` (la repetición se canceló el 2026-12-13).

**Resuelta en la pieza 2.5:** el id de mensaje repetido ya no repite efectos del CRM, y cada efecto falla solo con su registro.

**Resueltas en la pieza 3.2 (pedidas para el inicio de la fase 3):** desempate fijo por id en las identidades empatadas en `created_at`, como se hizo con las citas en la #127, y versión de Node del proyecto fijada en 22 (la de CI y producción).

**Para la pieza 3.4 (dejadas por la 2.7):**
- Escribir cada turno con `src/agentTurns/repository.ts` (crear, pasos, cerrar); la apertura ya exige que el resolvedor dé la conversación al cliente.
- Conectar las alertas que nacen con el motor: envío fallido del bot, turno fallido o atascado, respuesta lenta, silencio raro, ráfaga de 429 y tope de uso (`raiseAlert` con su tipo del catálogo).
- La purga de textos de 90 días (`purgeTurnPayloads`) existe pero no está programada: el diseño los conserva hasta la fase 7.

**Para la pieza 3.4 (dejadas por la 2.6):**
- ~~El turno del motor se encola en `afterInboundRegistered` (`src/assistant/bridge.ts`), que hoy no hace nada.~~ Hecho en la 3.4a (`src/engine/queue.ts`).
- `engineAvailability` (`src/assistant/mode.ts`) pasa a medir la salud real del motor en producción.
- Si el interruptor no se puede leer, n8n responde: el motor debe cancelar su turno en ese caso (regla R5) para que conteste uno solo.
- Un workflow de n8n compartido por dos clientes (dueño ambiguo) nunca se silencia; hoy hay 0 en producción.

**Para la pieza 3.4 (dejada por la 3.2):**
- ~~El motor escribe `BOT_VALUE` («bot») como origen, creador y actor; las rutas de n8n siguen con `LEGACY_BOT_VALUE` («n8n»). Hoy las herramientas de `src/tools/scheduling` fijan «n8n»: deben recibir el valor de quien llama.~~ Hecho en la 3.4b (`writerValue` en `src/tools/outcome.ts`).

**Para la pieza 3.4 (dejadas por la 3.3):**
- ~~Las descripciones de las 13 herramientas (menos la de base de conocimiento, que se retira) pasan al núcleo. Hoy llevan escritos el `site_id` de Gallery y los nombres de ejemplo; salen de los datos y de la configuración.~~ Hecho en la 3.4b (`src/agentProfile/core/v1Tools.ts`).
- Gallery v1 vive en código (`src/agentProfile/galleryV1.ts`); nada la guarda todavía en la base. Se publica para el cliente de Gallery cuando el motor la necesite, con el OK del operador.
- ~~Cada turno guarda `prompt_hash`, `core_version`, `pack_version` y `config_version_id` del resultado de `assemblePrompt`.~~ Hecho en la 3.4b.

**Fase 5 (decisión del operador en la 3.4-0):**
- Notas internas de verdad en el Inbox. Hasta entonces, la nota de un toque con una persona atendiendo va en la franja de citas.

**Fase 5 (decisión del operador en la 3.2):**
- La franja de citas del Inbox dice «Agendada» sin actor para los eventos del bot (el código comparaba con «bot», que nunca existió). Pasar a «Agendada por el bot» es un cambio de una línea en `MessageTranscript.tsx`.

**Fase 5 (decisión del operador en la 3.6):**
- La pantalla de configuración del asistente trae las dos opciones de la 3.6: «pedir confirmación antes de agendar o reprogramar» (apagada por defecto) y el trato («Siempre tú», «Siempre usted», «Adaptarse al cliente»; etiquetas en `ADDRESS_FORM_LABELS`).
- El género o la palabra del rol del asistente («el recepcionista», «la recepcionista», «asistente») sale de la configuración del cliente. Hoy núcleo@1 y núcleo@2 dicen fijo «el recepcionista virtual» en la identidad.
- Lista para el dueño de «preguntas que el bot no supo responder»: cada vez que el bot dijo que el equipo lo confirma porque el dato no estaba en las herramientas, en los datos del negocio ni en «Sobre el negocio». Cada pregunta enlaza a su conversación y tiene la opción de agregar la respuesta a «Sobre el negocio», que pasa por el borrador y la versión publicada de la configuración, como cualquier otro cambio (decidido el 2026-12-14).

**Fase 5 (decisión del operador en la 4A-4, 2026-12-15):**
- Resuelta por decisión de JP. Los recordatorios programados de WhatsApp con MAI se reparten por negocio, sin URL. Una regla anterior conserva el destino para la vuelta explícita a n8n o la transición de una única línea a la espera de su primera entrada verificada. Un fallo de Meta genera alerta y nunca activa ese destino. Las reglas nuevas sin destino externo requieren MAI.

**Para la sombra (fase S), dejada por la 3.6:**
- Con la confirmación apagada, el bot a veces pregunta «¿Quieres que la reserve?» aunque ya tiene todos los datos (E14:P2, E01:P5, E21:P9 en la última corrida). El prompt solo no lo elimina. Se revisa en la sombra; si sigue, la salida es una regla del motor como la de cancelar.

**Antes de mover cualquier número a la entrada nativa (C2):**
- **Paso de operador, antes del cambio de Gallery:** crear en producción la conexión del número de Gallery en MAI, con el token de «MAI Motor» (operador, 2026-12-15). Hoy Gallery no tiene conexión en MAI en producción: sin ella, la entrada nativa no reconoce el número y el motor no tiene con qué enviar. Crearla no cambia nada mientras Meta siga enviando a n8n: la entrada nativa solo actúa cuando el número se desvía a MAI.
  - **Orden:** esa conexión se crea solo después de que la 4A-2 esté en producción (operador, 2026-12-15). Antes de la 4A-2, el Inbox envía directo a toda conversación enlazada a una conexión aunque el cliente siga en n8n, porque `sendActions` no lee el interruptor; con la conexión creada, las respuestas humanas de Gallery dejarían de pasar por n8n sin que nadie lo decida.
- La conexión de Gallery debe tener `thread_namespace` = id del workflow de n8n, para que la entrada nativa escriba en los mismos hilos (sin eso abriría hilos nuevos). *El equipo de MAI lo pone desde la página con «Hilos de n8n» (#239, en staging); se hace en el procedimiento 3.*
- El workflow de Gallery en n8n tiene una rama para el número de prueba de MAI. Con el desvío D ya no le llega nada desde ese número; si se quita D, vuelve a escribir en los datos de Gallery.
- Los contadores de la entrada nativa viven en memoria y en los logs. Desde la 2.7 los mensajes para números desconocidos también se cuentan en `ops_alerts`; las demás señales siguen solo en logs.
- Opcional: un índice único de wamid por tenant como segunda barrera contra registro doble (necesita migración).
- El botón «Mover entrada a MAI» (C2) debe, igual que `scripts/saas/test-number-override.sh` desde la 2.7, guardar en la conexión `webhook_route = 'phone_override'` y `webhook_override_set_at` cuando Meta confirme el desvío, y volver a `'app'` con la fecha vacía al quitarlo. Si no, el vigía ve un desvío que MAI no registró y abre «cambió la entrada». *Hecho en staging en la #241 (y la #245 para «Restaurar entrada»).*

**Para cuando MAI sea Tech Provider:**
- ~~Reconstruir Embedded Signup (se retiró en ux-1 el 2026-11-24), llamando a la función de guardado compartida de la 2.4.~~ Hecho en staging: #195 y #198, más los arreglos #237, #238, #244, #246, #247 y #256, y la coexistencia (#248 a #255).

**Versión 2:**
- Un mensaje simple en un chat ya vinculado no guarda el nombre de usuario de WhatsApp ni el origen.
- Comparar tiempos de la ruta en producción después de publicar la 2.3 (hoy p50 70 ms y p95 988 ms, con solo 25 muestras).
- Ordenar por nombre (y luego id) las listas de profesionales que el bot recibe hoy en orden de uuid: el personal de la explicación de disponibilidad y «Staff who do: …» (decisión del operador en la 3.2). La asignación automática no depende de ese orden.
- Un escalamiento sobre una conversación ya pendiente o humana responde 200 sin revisar el permiso del Inbox.
- Núcleo@2: el orden de secciones del diseño (8.0), los pasos configurables, «usted», varias sedes, la dirección leída del dato y las contradicciones de D6. Cada cambio pasa otra vez la prueba dorada y la repetición.
- La lista cerrada de motivos de escalamiento (3.3, `src/agentProfile/escalation.ts`) está definida pero núcleo@1 no la usa: Gallery v1 conserva los códigos de hoy.
- Cuando el bot pasa la conversación a una persona, avisarle al cliente con un mensaje breve. Hoy no recibe nada: n8n no envía el texto del modelo al escalar, y el motor hace lo mismo para no cambiar lo que ve Gallery (hallazgo de la 3.4a). Es el mismo aviso que ya se decidió para las imágenes (fila «Imágenes» de «Decisiones tomadas»). Decidido por el operador el 2026-12-10.


- ~~`/api/health` en staging responde 503 siempre~~ Resuelto en la 2.7: en staging la ingesta de n8n se informa (`ingestion_enforced: false`) pero no da 503.
- En integración local, a veces faltan los enlaces a las dependencias de `web/` en la primera corrida.
- El script de pruebas del tablero de valor solo funciona con `NODE_OPTIONS=--test-reporter=tap`. Arreglo pequeño, fuera del camino crítico.
