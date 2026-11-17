# Entrega 1 — Mensajes confiables y claros

Base: `ab1cf8c`. Rama: `codex/mensajes-confiables-cop`.

## Comportamiento

- Cada intento conserva una copia del texto en `sessionStorage`, separada del borrador por negocio y conversación. Se mantiene la clave de borradores existente. Un rechazo permite recuperar el texto; si ya se escribió algo, se añade al final con una separación, sin sobrescribirlo. La recuperación también aparece cuando cambió el modo de la conversación y el editor está bloqueado.
- Mientras se conoce el resultado, se puede seguir redactando, pero no iniciar un segundo envío desde ese editor. Los mensajes persistidos conservan su identificador y el reintento existente.
- Una excepción o una espera superior a 20 segundos se muestra como resultado desconocido, nunca como «no enviado». El texto queda disponible para copiar y se pide revisar el hilo antes de volver a enviarlo. No hay reenvío automático ni coincidencia heurística por texto. Tras recargar, un intento que estaba en curso se considera desconocido.
- Una fila del servidor estancada en `sending` pasa visualmente a «Envío sin confirmar» a los 20 segundos, incluso sin conexión. Esto no modifica su estado en la base ni ofrece un envío nuevo.
- Buscar con resultados fuera de la pestaña muestra «Sin coincidencias en Pendientes», el número de resultados y «Ver resultados en todas». La búsqueda y el flujo activo se conservan. Bandeja vacía, búsqueda sin resultados y pestaña vacía siguen diferenciadas.
- Los filtros recuperan la apariencia original solicitada por el usuario: «Escalado», persona y asistente como iconos con conteo, y «Todas», en una fila. Se conservan nombres accesibles, foco y selección. Las variantes con etiquetas visibles completas y Prioridad quedan descartadas por decisión explícita del usuario. La ayuda sigue declarando que se busca por contacto y último mensaje, sin historial completo.
- Un fallo periódico del hilo mantiene mensajes y borradores, presenta un aviso estable con Reintentar y vuelve al estado normal al recuperar la consulta. No se repiten notificaciones por cada sondeo fallido. El reintento manual de mensajes también captura excepciones y limpia su estado transitorio.

## Validación

- 13 pruebas interactivas nuevas en `test/unit/inboxReliability.test.ts`: rechazo, texto posterior, cambio de conversación/negocio, resultado desconocido, recarga, resolución tardía, envío persistido, límite de espera, búsqueda y ámbito, vacíos, filtros accesibles, actualización/reintento y teclado.
- Suite unitaria conjunta con la corrección COP: **1.834/1.834**.
- Autenticación: **63/63**.
- Tipos del worker y web, ESLint de los archivos modificados, `git diff --check` y compilación web: aprobados. Se repitieron las 13 regresiones de Mensajes después del ajuste de altura del editor.
- Integración de Inbox y Productos: intentada con Node 22; **bloqueada por `ECONNREFUSED 127.0.0.1:5599`** en la base de pruebas configurada. La suite completa también se intentó inicialmente y falló por conectividad local del entorno. No se ejecutaron migraciones ni se preparó una base nueva.

## Revisión visual reproducible

Ejecutar `node test/ui/inbox/serve.mjs` y abrir `http://127.0.0.1:4601/`.

Este entorno compila los componentes reales y los estilos del repositorio, usa Geist local y sustituye navegación, consultas y acciones por datos sintéticos. No carga `.env`, no conecta a la base y no puede enviar mensajes. No replica el marco global de navegación ni una sesión autenticada completa.

- Lista: `/`.
- Hilo: `/?thread=1`.
- Consulta periódica fallida: `/?thread=1&stale=1`.
- Resultado de envío desconocido: `/?thread=1&outcome=unknown`.
- El envío normal de este entorno se rechaza deliberadamente para comprobar recuperación.

Revisados 360×800, 768×900 y 1440×900; etiquetas completas, Tab y foco visible, Shift+Enter sin enviar, Enter de escritorio, recuperación junto a texto nuevo, aviso de actualización y resultado desconocido. Las pruebas automatizadas también cubren Enter en dispositivo táctil. No se probó un teclado físico de móvil ni un lector de pantalla real.

Capturas con datos sintéticos:

- [Filtros a 360 px](entrega-1/mensajes-360.jpg).
- [Búsqueda y foco de teclado](entrega-1/busqueda-360-teclado.jpg).
- [Tamaño intermedio](entrega-1/mensajes-768.jpg).
- [Recuperación y actualización en escritorio](entrega-1/hilo-1440-recuperacion.jpg).
- [Recuperación en móvil](entrega-1/hilo-360-recuperacion.jpg).
- [Borrador recuperado sin sobrescritura](entrega-1/hilo-360-borrador.jpg).
- [Resultado desconocido](entrega-1/hilo-360-resultado-desconocido.jpg).

## Límites

La persistencia tiene el mismo alcance de pestaña que los borradores anteriores: si `sessionStorage` está restringido o lleno, se conserva en memoria mientras viva la pestaña. Un resultado desconocido requiere revisión humana; no se atribuye automáticamente una fila por similitud del texto. No se desplegó, no se migró y no se tocó producción.

## Ajuste posterior — controles más compactos

A petición del usuario se redujeron altura y relleno de los botones de Mensajes. Los filtros usan solo texto y conteo, sin los iconos redundantes: 32 px de alto con puntero preciso y 40 px con puntero táctil. Se adaptan al contenido y pasan a otra línea cuando no caben. Con los datos de prueba, los cuatro caben en una fila tanto en 360 px como en la columna de escritorio. Los botones de acción compartidos, controles del hilo y acciones de estados vacíos también son más compactos; se conservan nombres completos, foco y selección.

Verificación: las 34 pruebas relacionadas con Mensajes pasaron; tipos web, ESLint de los componentes modificados y `git diff --check` aprobados. Revisión visual a 360×800 y 1440×900 con el entorno sintético. No se amplió la validación de base de datos porque el cambio solo afecta presentación.

- [Vista compacta a 360 px](entrega-1/mensajes-360-compacto.jpg).
- [Vista compacta en escritorio](entrega-1/mensajes-1440-compacto.jpg).

Las capturas anteriores se conservan como evidencia de la primera entrega.

## Diseño elegido — Prioridad

El usuario eligió la alternativa Prioridad después de comparar tres propuestas. Se implementó la fila destacada de Pendientes con su conteo a la derecha; debajo aparecen En atención, Asistente y Todas como pestañas de texto. La selección secundaria usa subrayado y cada control conserva foco, nombre accesible y conteos.

Se sustituyó el icono de bandeja de la propuesta por una burbuja de conversación con tres puntos, a petición del usuario, para evitar su parecido con archivar. El cambio se concentra en los filtros y sus estilos; la búsqueda, el ámbito por flujo y los borradores mantienen sus mecanismos existentes.

Verificación: **35 pruebas relacionadas con Mensajes aprobadas**, incluida una regresión que alterna ambas filas, comprueba una única selección y conteos grandes (99+ visible, número completo accesible). Tipos web, ESLint, compilación web y `git diff --check` aprobados. Revisión visual a 360×800, 768×900 y 1440×900; navegación con Tab y Enter, búsqueda de Miguel desde Pendientes y acceso a resultados en Todas sin perder búsqueda ni flujo. Solo datos sintéticos; sin migraciones ni despliegues.

- [Prioridad en móvil](entrega-1/mensajes-360-prioridad.jpg).
- [Selección con teclado](entrega-1/mensajes-360-prioridad-teclado.jpg).
- [Prioridad a 768 px](entrega-1/mensajes-768-prioridad.jpg).
- [Prioridad en escritorio](entrega-1/mensajes-1440-prioridad.jpg).

Esta selección sustituye la barra de filtros compacta del ajuste anterior. Las capturas anteriores se mantienen como registro de revisión.

## Decisión final — restaurar únicamente la apariencia original

El usuario descartó las alternativas visuales y pidió volver a los botones de la captura: Escalado con reloj, persona y asistente con iconos/conteos, y Todas. Se restauraron también las medidas y espaciados originales de los botones de acción del hilo. Se mantiene visible «Escalado» en la fila; los nombres accesibles expresan Pendientes, En atención y Asistente, con conteos completos.

Se conservaron íntegramente las funciones de la primera entrega: copias recuperables de respuestas, separación de borradores por conversación/negocio, tratamiento explícito del resultado desconocido sin reenvío automático, límite del estado Enviando, reintento de filas persistidas, actualización del hilo con aviso y recuperación, vacíos de búsqueda correctos y ámbito por flujo. El vacío continúa diciendo «Sin coincidencias en Pendientes», independiente de la etiqueta visual «Escalado». La corrección de precios COP sigue en su cambio separado.

Verificación final: **41 pruebas relevantes aprobadas** (35 de Mensajes y 6 nuevas de COP), tipos web, ESLint de los archivos modificados, compilación web y `git diff --check`. Se confirmó por comparación con `db65f8f` que Composer, InboxThread, el almacén de borradores y envío no perdieron lógica funcional. Revisión visual a 360×800 y 1440×900, con datos sintéticos; búsqueda de Miguel y acceso a Todas conservan la consulta y el flujo.

- [Apariencia original restaurada en móvil](entrega-1/mensajes-360-original-restaurado.jpg).
- [Apariencia original restaurada en escritorio](entrega-1/mensajes-1440-original-restaurado.jpg).

El usuario autorizó comunicar este cierre a la conversación BGTR. No se desplegó, migró ni modificó producción. La integración con Postgres continúa pendiente por la indisponibilidad de la base de pruebas local indicada anteriormente.
