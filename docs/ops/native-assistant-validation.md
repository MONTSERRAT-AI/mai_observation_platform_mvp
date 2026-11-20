# Validación de la entrega del piloto

**Implementado; validación real pendiente.** PR borrador: [#88](https://github.com/MONTSERRAT-AI/mai_observation_platform_mvp/pull/88). Rama: `codex/whatsapp-mai-n8n-pilot`, creada desde `origin/main` `1231caa` en worktree separado.

## Comprobaciones locales

| Comprobación | Resultado |
| --- | --- |
| `npm run test:unit` | **1937/1937**, sin fallos ni omitidas |
| `npm run test:auth` | **63/63**, sin fallos ni omitidas |
| `npm run test:integration` | **1054/1054**, sin fallos ni omitidas; 251,6 s |
| `npm run build:worker` / typecheck backend | Correctos |
| Typecheck web / `npm run build:web` | Correctos |
| `git diff --check` | Sin errores de espacios |
| Migraciones nuevas 185040 / 185050 / 185060 / 185070 | Aplicadas desde cero únicamente en PostgreSQL local aislado y descartable |

Tras añadir 185070, otra base nueva validó desde cero **11/11 integraciones focales** de consumo, acceso y costos legacy. El borrado del usuario conserva tarifas/comprobantes/repartos y la inmutabilidad de sus importes/atribución. Las pruebas unitarias, de orden de migraciones y tipos volvieron a pasar; CI reejecuta la suite completa del commit final.

La integración completa incluye los 11 casos del núcleo y cuatro casos que recorren el JSON n8n exportado mediante un adaptador local: se ejecutan sus expresiones y nodos Code/IF/HTTP/Respond contra los handlers reales de MAI y PostgreSQL. Las peticiones IA y Meta se interceptan con respuestas deterministas; no hay red hacia proveedores.

Incluye firma/deduplicación, dos negocios con el mismo remitente, herramientas reales de catálogo/horarios/disponibilidad, consumo por solicitud, rechazo de identidades manipuladas, pérdida de ACK, concurrencia tardía, respuesta obsoleta en cola, reinicio, cuotas, toma humana, pausa/revocación, ventana cerrada, rechazo explícito y envío desconocido conciliado después. Historial, contactos y ecos se prueban sin bot/ventana; un lote de 101 mensajes acredita checkpoint y recuperación entre transacciones. La fecha del callback no puede cambiar el periodo contable fijado por MAI.

Las suites legacy de handoff, contexto, CRM, agenda, Inbox, autoReturn, plantillas, envío nativo y costos pasan con datos sintéticos propios. No se consulta Gallery real para acreditar regresión. El PostgreSQL de integración se detuvo y eliminó al terminar; ningún cambio se aplicó a bases existentes.

## Revisión visual

Se revisa la aplicación Next real con autenticación normal y fixtures `.test` en otra base descartable, sin proveedores ni asistentes activos. Las capturas están en [evidence/native-assistant](evidence/native-assistant/). El informe visual de esa carpeta detalla tamaños, teclado y correcciones.

## Evidencia externa

| Servicio | Estado |
| --- | --- |
| n8n remoto | JSON nuevo entregado inactivo, sin secretos. No importado ni publicado por esta entrega. El adaptador local no es un runtime n8n. |
| OpenAI | Ninguna llamada real. Proyecto, credencial, modelo y presupuesto autorizados pendientes. |
| Meta | Sin alta, lectura de catálogo, sincronización ni envío real. App identificada por el usuario; permisos, revisión, receptor, elegibilidad y pago pendientes de comprobar. |
| Coexistencia celular | Implementación y pruebas locales separadas; aceptación real pendiente de línea elegible, consentimiento, contactos/historial/ecos y ciclo de vida oficiales. |
| Números controlados | Receptor y destinatario aún no confirmados. No se activó ninguna lista abierta ni se enviaron mensajes reales. |

Los checks remotos `unit`, `build` e `integration` se consultan en el PR. El PR permanece en borrador por las dependencias externas, aunque CI sea verde. No se hizo merge, despliegue, migración de números ni cambio de workflows/credenciales/suscripciones de Gallery. Los archivos locales protegidos y otros worktrees no se incorporaron a la rama.

La [guía de operación](native-assistant-pilot.md) contiene la matriz de los diez criterios de aceptación, responsables, activación de prueba y reversión.
