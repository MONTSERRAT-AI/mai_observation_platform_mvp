# Piloto WhatsApp → MAI → n8n → MAI

**Estado: implementado; validación real pendiente.** La entrega usa una rama de funcionalidad desde `origin/main` (`1231caa`), un worktree independiente y PostgreSQL local descartable. No activa cuentas, no despliega, no migra números ni modifica workflows/credenciales/suscripciones de Gallery.

## Cuenta y dependencias identificadas

| Elemento | Estado y siguiente acción | Responsable |
| --- | --- | --- |
| Negocio | Propuesto **MAI Piloto**, separado de Gallery. Crear/verificar su ficha real antes de aprobar el piloto. No se creó ningún negocio de producción. | Agencia/usuario |
| Número receptor | Segunda línea aún sin WhatsApp Business; número exacto no confirmado. Prepararla y comprobar elegibilidad oficial para coexistencia. | Usuario + Meta |
| Destinatario | Falta confirmar otro número controlado expresamente autorizado. No habilitar una lista abierta. | Usuario |
| App Meta | [1308753707747423](https://developers.facebook.com/apps/1308753707747423/). Falta comprobar revisión, permisos avanzados, configuración de alta, activos, receptor y modalidad de pago. Un enlace no acredita estos requisitos. | Administrador Meta/agencia |
| n8n | [Instancia indicada](https://montserratai.app.n8n.cloud). JSON nuevo entregado inactivo; importación, versión instalada, credenciales y publicación de prueba pendientes. Los prototipos no acreditan ejecución real. | Operador n8n |
| IA | OpenAI: proyecto, credenciales, modelo compatible y presupuesto de prueba autorizados pendientes. No se efectuó ninguna llamada real. | Administrador OpenAI/agencia |
| Facturación | Meta según la modalidad real del negocio, sin asumir línea de crédito MAI. Proyecto de IA de MAI solo tras aprobación. Tarifas/comprobantes deben tener fuente, vigencia y moneda. | Agencia/negocio |

Guías específicas: [alta/coexistencia](meta-native-onboarding.md), [motor y contratos](../../n8n/native-assistant.md), [consumo y conciliación](../native-assistant-costs.md). El cliente final utiliza Canales e Inbox; la configuración técnica pertenece a la agencia.

## Garantías del recorrido

1. El receptor verifica firma sobre los bytes originales y resuelve la cuenta registrada de Meta. Mensaje, deduplicación y trabajo se confirman en la misma transacción; no espera IA. Un remitente compartido por dos negocios no es una autorización.
2. La ruta está apagada por defecto. Requiere configuración global válida, aprobación expresa por agencia, cuenta conectada, Inbox habilitado, activación de esa cuenta y hasta cinco destinatarios controlados. Aprobar guarda el asistente apagado. Los demás contactos siguen en atención manual.
3. Cada trabajo conserva identidad, versión, modelo, límites y cuenta originales. Una identidad de workflow legacy no sustituye su autorización. El token HMAC por trabajo/intento tiene nonce y vencimiento; no incluye credenciales Meta.
4. El worker hace como máximo tres despachos HTTP con backoff para el mismo intento. La aceptación HTTP no acredita generación: el reclamo atómico de MAI permite solo una generación por intento. Hay un máximo global de dos trabajos en despacho/generación/envío activo, con leases y recuperación entre procesos.
5. Cada intento permite dos reservas de IA y cuatro herramientas. Por cuenta, los valores iniciales son 20 mensajes iniciadores/día, 40 llamadas/día, 500.000 tokens reservados/día, 400 tokens máximos de salida, 16 KiB de petición IA y 1.500 caracteres de respuesta. Día de cuota: UTC. Una reserva conservadora es un límite, nunca una factura ni prueba de consumo.
6. Se coordina el último mensaje vivo del hilo; una entrada posterior invalida respuestas anteriores. El piloto admite texto reciente (máximo 15 minutos al crear el trabajo). Medios/identidades no soportadas quedan visibles para atención manual, sin una pregunta ficticia al modelo. El contexto está acotado; no es búsqueda de todo el historial.
7. Antes de enviar se bloquean/revalidan cuenta, módulo, configuración, modo, destinatario, revisión y trabajo. Una toma humana o pausa que se confirmó primero impide el envío. Una vez iniciado un POST externo no puede retirarse; la operación ya en curso se concilia por su mensaje persistido.
8. MAI persiste el ID de la respuesta y el reclamo único **antes** del POST Meta. Si el proceso cae antes/después de ese POST, el reclamo no desaparece por un rollback. Un envío interrumpido pasa a resultado desconocido; no se reenvía automáticamente. Un recibo posterior de la cuenta original puede conciliarlo incluso después de la desconexión local. Estados/historial/ecos nunca abren la ventana de 24 horas.
9. Fuera de la ventana no se envía texto libre. Esta ruta no transforma una respuesta en plantilla o campaña. El flujo manual de plantillas mantiene sus permisos/guards. Un retorno al asistente es manual, requiere capacidad activa y espera el próximo mensaje del contacto; no vuelve a procesar una pregunta vieja.
10. La atribución de consumo permanece ligada al trabajo original aunque cambie el dueño del workflow. Se deduplican solicitudes del proveedor; llamadas realmente distintas conservan cargos separados. Uso no confirmado, modelo sin tarifa y resultado desconocido no se muestran como cero.

## Diagnóstico y recuperación

Canales muestra aprobación, activación, límites y trabajos recientes con referencias y causas. Inbox conserva respuestas del bot y fallos de envío; Costos muestra el vínculo mensaje recibido → trabajo/intento/versión → ejecución → solicitud IA → mensaje de respuesta y su tarifa guardada. Los logs operativos no contienen payloads, tokens, PIN ni texto del contacto.

| Situación | Comportamiento |
| --- | --- |
| n8n inaccesible/ACK perdido | Se conserva Inbox y el trabajo. Despacho acotado del mismo intento; si ya fue reclamado no vuelve a generarse. Tras agotar transportes, revisión y atención manual. |
| Generación sin resultado / reinicio | El trabajo vence a los 15 minutos y pasa a revisión, con la conversación pendiente. Consumo confirmado se conserva; faltantes quedan desconocidos. |
| Fallo de generación recuperable | «Volver a generar» exige confirmación de posible consumo adicional, cuenta vigente, mismo mensaje actual y máximo tres intentos. Cambia nonce/intento. Nunca acepta reenviar un trabajo con respuesta ya reclamada para Meta. |
| Pausa de cuenta | Cancela trabajos automáticos pendientes y devuelve hilos del asistente a Pendientes con auditoría; conserva Inbox e historial. |
| Revocación/desconexión | Bloquea generación/envío; la autorización debe comprobarse de nuevo. No se inventa reconexión a partir de un evento de recuperación. |
| Rechazo explícito Meta | Mensaje fallido conservado y atención manual. No hay reenvío automático. |
| Timeout/5xx/respuesta ambigua Meta o caída durante envío | «Resultado del envío desconocido». Puede haberse entregado. Conciliar con recibos/Meta antes de decidir una intervención manual; no hay botón de regeneración/reintento automático. |

El barrido de recuperación funciona también con el asistente global apagado, para que un reclamo de envío previo no permanezca indefinidamente en «Enviando». La sincronización de coexistencia importa bloques de hasta 100 elementos con checkpoint cifrado durable, intercalando cuentas y sin generar IA.

## Activación de prueba y reversión

Antes de activar, comprobar el negocio/números identificados de la tabla anterior, [alta oficial](meta-native-onboarding.md), [configuración exacta del motor](../../n8n/native-assistant.md), proyecto/modelo autorizado y presupuesto. Importar como workflow **nuevo**, seleccionar sus credenciales, mantener secretos fuera de exports y comprobar las políticas de guardado de ejecuciones. Confirmar que el receptor/emisor de Gallery no se toca. La publicación del workflow de prueba y cualquier conexión real se realizan únicamente en ese entorno expresamente autorizado.

Desde Canales: aprobar destinatarios controlados con el asistente apagado; comprobar recepción auténtica y lectura de plantillas; activar solo esa cuenta. Probar pregunta de precio, horario, disponibilidad, derivación humana, toma durante IA y caída de n8n. Comprobar IDs del proveedor, uso y diagnóstico en MAI. No usar números ajenos como prueba.

Para revertir la automatización, pausar **la cuenta piloto**. Conserva Inbox, borradores, historial y activos Meta. Opcionalmente deshabilitar la configuración global del motor después de revisar envíos en curso. No borrar trabajos/cargos, ejecutar migraciones down, desconectar números ni modificar workflows Gallery. No se necesita reescribir datos legacy.

Para sumar un segundo negocio se reutiliza el mismo motor/webhook; se conecta y aprueba su cuenta y destinatarios por separado. No se clona el workflow ni se cambia su propietario para resolver contexto, permisos o costos.

## Evidencia de aceptación

Las suites siguientes usan fixtures propios de PostgreSQL aislado y proveedores deterministas. **Ninguna constituye evidencia live de Meta, n8n u OpenAI.** Los resultados globales, capturas y CI se registran en el [informe de validación](native-assistant-validation.md) y en el PR. Las migraciones nuevas 185040–185070 se validan desde cero; la última conserva los registros al borrar un usuario y no edita las anteriores.

| Criterio | Pruebas locales principales | Pendiente real |
| --- | --- | --- |
| 1. Alta, OAuth, pertenencia, permisos | `inboxChannels`, `metaCoexistence`, unidades de canales y coexistencia | App/revisión, permisos y autorización de la línea piloto |
| 2. Firma → Inbox/trabajo → herramientas → resultado/envío/consumo | `nativeAssistant`, `nativeAssistantTools`, `nativeAssistantWorkflow`, `inboxTemplates` | Importación n8n y ejecución con Meta/OpenAI reales |
| 3. Mismo remitente, dos negocios, IDs manipulados | `nativeAssistant`, `nativeAssistantTools`, `nativeAssistantUsage` | Segundo negocio controlado en prueba externa |
| 4. Duplicados, concurrencia, reinicio, ACK perdido, no-live | `nativeAssistant`, `metaCoexistence`, `nativeAssistantEngine` | Ensayo controlado de fallos en entorno n8n autorizado |
| 5. Toma humana, pausa/revocación | `nativeAssistant`, `nativeAssistantHandoff`, `nativeAssistantActions` | Toma humana con generación IA real en curso |
| 6. Ventana, rechazo, envío desconocido/conciliación | `nativeAssistant`, `inboxNativeSend` | Recibos Meta reales y ventana de prueba |
| 7. Reintentos reales distintos, duplicados padre/hijo, atribución | `nativeAssistantUsage`, `nativeAssistantCosts`, regresión `aiCosts` | Uso/proyecto OpenAI y comprobantes/tarifas efectivos |
| 8. Roles y acceso directo | `nativeAssistantActions`, `nativeAssistantCostAccess`, `nativeAssistantHandoff`, auth/middleware | Revisión operativa de roles piloto |
| 9. Legacy Gallery con datos sintéticos | Suites completas handoff/contexto, autoReturn, CRM, scheduling, Inbox/costos | No se hacen pruebas ni escrituras sobre Gallery real |
| 10. Coexistencia separada | `metaCoexistence`: consentimiento, historial/contactos/ecos, ciclo de vida y reinicio por bloques | Celular elegible, consentimiento y sincronización oficiales; sigue pendiente aunque funcione número nuevo |

Fuera de alcance: crear/modificar reservas, campañas automáticas, pedidos/envíos/inventario, búsqueda histórica completa, rediseño global, cobro automático y migración de números de otros proveedores.
