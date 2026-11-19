# Inbox, Canales, Plantillas y MAI — entrega local

Referencia autorizada: ZIP SHA256 `7b0f40831f16272ffa8c426affc9f26c1d09032349906bfec05323619e507184`. Revisión del 19 de noviembre de 2026 sobre `origin/main` `f00f14d`, que ya contiene el PR #85. Rama: `codex/inbox-canales-plantillas-mai`. No se hizo push, merge ni despliegue.

## Cambios revisables

1. `722d8c3`: cuentas de Canales, alta persistente, permisos de administración, transporte Meta, ingreso firmado y asociaciones explícitas de cuenta/conversación. El historial permanece después de desconectar. Los canales nativos no se devuelven a un bot inexistente por inactividad.
2. `15f7905`: catálogo oficial por cuenta, estado/idioma/categoría/variables/botones/fecha, actualización que conserva la última copia, selección y revisión antes del envío explícito. Intención idempotente, recibos con precedencia y separación de rechazo frente a resultado desconocido.
3. `83488db`: MAI con conversaciones pendientes, problemas de envío y citas futuras de hoy sin confirmar según la zona horaria de su sede. Posponer una hora no modifica el contador ni resuelve la tarea; problemas de envío no se posponen. Cada lectura y posposición se limita al negocio y al usuario.
4. `e8f9642`: integración en la aplicación y en el sidebar, controles originales de estados, filtros de canal/cuenta independientes, identificación de cuentas, respuestas rápidas y borradores compartidos. Una plantilla no abre la ventana de WhatsApp. Consulta no muestra acciones de envío ni de cambio de atención. Los fallos simultáneos de lista/hilo comparten un aviso con reintento. El ámbito se reinicia por negocio y flujo.

Las cuatro migraciones son nuevas y aditivas (`1850000000000`–`1850300000000`), posteriores a la última de main. No se modificó una migración anterior ni un precio guardado. `.claude/`, sus worktrees, `.design-preview/` y `AUDITORIA-DATOS-GALLERY.md` se conservaron fuera de staging.

## Verificación

| Comprobación | Resultado |
|---|---|
| Suite unitaria completa | 1.861 pruebas aprobadas |
| Suite completa de integración | 1.005 pruebas aprobadas |
| Regresión final de los siete módulos afectados | 26 pruebas aprobadas; incluye nuevos casos posteriores a la suite completa |
| Regresión final del Inbox y navegación | 45 pruebas aprobadas |
| Worker TypeScript / compilación | Aprobado |
| Compilación web optimizada y TypeScript | Aprobado sobre los cuatro commits |
| ESLint de todos los archivos web afectados | Sin errores ni advertencias |
| Whitespace / Git | `git diff --check` aprobado; sin conflictos |

La suite completa encontró una dependencia previa de la configuración de R2 en una prueba de permisos de Campañas. La prueba ahora sustituye únicamente esa frontera: cualquier intento de subir o borrar un objeto falla. El producto no cambió. Así la matriz de permisos se puede verificar sin credenciales ni almacenamiento externo.

Se probó contra PostgreSQL nuevo, vacío y descartable, creado con autorización directa del usuario. El runner comprueba marcador, directorio, nombre de base y escucha exclusiva en `127.0.0.1`, y verifica cero tablas antes de migrar. El entorno de la aplicación vacía la configuración externa; los proveedores de las integraciones están simulados. No hubo mensajes/correos reales, cambios de cuentas reales ni datos de producción. La base nueva y el servidor de esta revisión se eliminaron al terminar la validación. El clúster previo de otras entregas y los archivos locales ajenos no se tocaron.

Casos comprobados: doble clic, rechazo y tiempo de espera; recepción duplicada concurrente; recibo anterior a la respuesta HTTP; metadatos `NULL`; aislamiento de tenant/negocio/cuenta/destinatario; revocación de permisos al siguiente request; historial desconectado; ventana cerrada después de una plantilla y abierta solo por mensaje entrante válido; reemplazo/cancelación e inserción sin perder texto ni recuperaciones; estados de catálogo; posposición y resolución real de MAI; transporte nativo sin devolución manual o automática a un bot no configurado.

## Aplicación real y capturas

Se usó la compilación optimizada de Next, autenticación normal y fixtures locales de Gallery. Las cuentas, números, mensajes, citas, plantillas y aprobaciones de las capturas son **datos sintéticos**, no evidencia de una conexión con Meta. `test/dev/seedInboxChannels.ts` añade estos casos únicamente al clúster descartable de `scripts/local-ui.py` y se niega a duplicarlos.

Se verificaron 360×800, 390×844, un viewport reducido de 390×500, 800×700, 900×700 y escritorio de 1280×720. La lista/hilo se separa en una sola vista por debajo de 820 px; el menú se puede reabrir y las tres subsecciones mantienen sus etiquetas completas. Se comprobó tabulación, Escape, devolución de foco y ausencia de desbordamiento horizontal.

| Evidencia | Archivo |
|---|---|
| Inbox de escritorio, ventana cerrada y borrador | [inbox-desktop.jpg](evidence/inbox-canales-plantillas-mai/inbox-desktop.jpg) |
| MAI respeta cabecera y editor | [escritorio](evidence/inbox-canales-plantillas-mai/mai-desktop.jpg), [390 px](evidence/inbox-canales-plantillas-mai/mai-390.jpg) |
| Selector oficial | [selector-desktop.jpg](evidence/inbox-canales-plantillas-mai/selector-desktop.jpg) |
| Canales | [canales-desktop.jpg](evidence/inbox-canales-plantillas-mai/canales-desktop.jpg) |
| Biblioteca y detalle | [plantillas-desktop.jpg](evidence/inbox-canales-plantillas-mai/plantillas-desktop.jpg), [detalle](evidence/inbox-canales-plantillas-mai/plantilla-detalle-desktop.jpg) |
| Inbox y búsqueda a 360 px | [inbox-360.jpg](evidence/inbox-canales-plantillas-mai/inbox-360.jpg), [búsqueda](evidence/inbox-canales-plantillas-mai/busqueda-360.jpg) |
| Historial desconectado a 360 px | [historial-desconectado-360.jpg](evidence/inbox-canales-plantillas-mai/historial-desconectado-360.jpg) |
| Hilo y respuestas rápidas a 390 px | [hilo-390.jpg](evidence/inbox-canales-plantillas-mai/hilo-390.jpg), [respuestas rápidas](evidence/inbox-canales-plantillas-mai/respuestas-rapidas-390.jpg) |
| Canales y biblioteca a 390 px | [canales-390.jpg](evidence/inbox-canales-plantillas-mai/canales-390.jpg), [plantillas](evidence/inbox-canales-plantillas-mai/plantillas-390.jpg) |
| Preparación y falta de configuración Meta | [preparación](evidence/inbox-canales-plantillas-mai/alta-preparacion-390.jpg), [bloqueo recuperable](evidence/inbox-canales-plantillas-mai/alta-meta-pendiente-390.jpg) |
| Editor enfocado con viewport reducido | [editor-390-viewport-reducido.jpg](evidence/inbox-canales-plantillas-mai/editor-390-viewport-reducido.jpg) |
| Anchos intermedios | [800 px](evidence/inbox-canales-plantillas-mai/hilo-800.jpg), [900 px](evidence/inbox-canales-plantillas-mai/hilo-900.jpg) |

El viewport reducido y el foco simulan el espacio disponible con teclado. No se usó un teléfono físico ni se validó un teclado de iOS/Android. MAI se oculta al enfocar el textarea móvil, durante plantillas y durante respuestas rápidas. Al abrir su bandeja se miden cabecera y editor para dejar visibles sus acciones.

## Disponibilidad y límites

La aplicación y sus estados están implementados y probados localmente. **No está activada una conexión real con Meta.** El operador debe preparar app, permisos, configuración de Embedded Signup v4, HTTPS, webhook, secretos del servidor y titularidad del receptor. El recorrido de número nuevo queda preparado; solo una autorización verificada y un mensaje entrante auténtico pueden completar la conexión. No se pide pegar tokens/IDs en la interfaz cotidiana.

Coexistencia con WhatsApp Business del celular permanece bloqueada antes de autorizar: falta implementar y verificar la sincronización de historial/estado/echo exigida para ese recorrido. La transferencia desde otra plataforma requiere revisión explícita del cambio de receptor; no se mueve un número automáticamente. Los adaptadores directos de Instagram/Messenger y las notificaciones de revocación/integridad de la cuenta todavía no están habilitados. Un rechazo de token al intentar enviar sí pausa la cuenta. Antes de activar cuentas reales debe cerrarse esa cobertura del ciclo de vida.

El catálogo permite consultar formatos no compatibles; el envío de multimedia, autenticación, carruseles y botones no soportados queda bloqueado con explicación. Crear/editar/aprobar plantillas sigue en Meta. La búsqueda histórica, campañas, publicaciones, comentarios y nuevos grupos de MAI están fuera de esta entrega.

Las automatizaciones existentes conservan sus contratos y su receptor. El canal de la conversación se obtiene de una asociación autenticada, nunca del nombre o la etiqueta del contacto. No se activan dos receptores sobre el mismo número. Configuración, fuentes oficiales y reglas de activación: [src/inboxChannels/README.md](../../src/inboxChannels/README.md).

## Fidelidad con el HTML entregado

Rama `codex/fidelidad-html-inbox`, cortada desde `codex/inbox-canales-plantillas-mai` (incluye `37ad771`). Se compararon los prototipos del ZIP en modo oscuro (el que usa la app) con la app real sobre un clúster local descartable nuevo y datos sintéticos. Sin push, merge, despliegue, migraciones nuevas ni envíos reales.

**Criterio.** El HTML se usó como referencia visual. Sus datos, conexiones y botones punteados de demostración no se trasladaron. Se conservaron los tokens Grafito aprobados (superficies, tipografía, burbujas, selección) y la apariencia cerrada de los botones de estado y de la cabecera del hilo. Tampoco se cambió la regla de la plataforma de que la píldora roja del menú marca la página y no el grupo abierto.

| Área | Corrección |
|---|---|
| Lista | Título y chip de pendientes en una línea con elipsis. La fila de canal va debajo de la fila de estado: «Todos los canales N» más los logotipos de marca, y el canal elegido muestra nombre y conteo. Cada fila lleva un chip con canal y cuenta, y el sello del avatar es la marca de 16 px con anillo. |
| Menú lateral | La fila «Inbox» vuelve a mostrar el contador real de pendientes; se había perdido al convertir Inbox en grupo. |
| Conversación | El nombre del canal aparece en su color. El chip de ventana cerrada es ámbar y, después de una plantilla, dice «Plantilla enviada · esperando respuesta». |
| Compositor | Una sola barra flotante con marca del canal, campo, rayo de respuestas rápidas, icono de plantilla (solo con la ventana abierta) y envío cuadrado. La pastilla centrada dice «Ventana de 24 h cerrada · retómala con una plantilla» o «Esperando respuesta de … · Otra plantilla». En móvil la pastilla ocupa dos líneas. |
| Canales | Una fila por cuenta con marca de 40 px, estado con icono y texto y acciones a la derecha. La leyenda reúne todos los estados. |
| Plantillas | Sin el panel interior, con controles de 32 px y un único menú de «Estado» con punto y conteo por estado. Las tarjetas usan los tokens oscuros en lugar del beige claro. |
| Usar plantilla | Cabecera «Paso N de 3» y una lista agrupada: nombre, estado y «idioma · categoría · pide: …» o el motivo del bloqueo. |
| MAI | Cabecera con mascota, «N pendientes» y el resumen por tipo. «Ver pendientes» lleva a Escalado. Cada grupo muestra tres tareas y el resto sigue en el contador. |
| Anchos | La columna de la lista mide 324, 340 o 360 px. Los cuatro botones de estado caben a 360 px (335 de 335 px medidos). No hay desplazamiento horizontal a 360, 390, 900 ni 1408 px. |

Se mantuvieron estos comportamientos: borradores por conversación, recuperación de envíos rechazados o inciertos, permiso de consulta, historial desconectado, ventana de WhatsApp (una plantilla no la abre), idempotencia de envíos y plantillas, y conteos reales de MAI y del menú.

**Pruebas.** Suite unitaria completa: 1.862 aprobadas, incluida una nueva prueba del menú de Estado. Al final se añadieron tres pruebas de pastilla, barra y fila de canal; las 92 pruebas `inbox*` posteriores están aprobadas. El TypeScript de web y ESLint de los archivos tocados no muestran errores. No se ejecutaron la compilación optimizada de Next ni la integración: el servidor de desarrollo ocupaba `.next` y no se tocó código de servidor ni de base de datos. Las dos quedan pendientes antes del PR.

| Comparación (referencia · antes · después) | Archivo |
|---|---|
| Conversación, escritorio | [cmp-thread.jpg](evidence/fidelidad-html-inbox/cmp-thread.jpg) |
| Usar plantilla | [cmp-selector.jpg](evidence/fidelidad-html-inbox/cmp-selector.jpg) |
| MAI | [cmp-mai.jpg](evidence/fidelidad-html-inbox/cmp-mai.jpg) |
| Canales | [cmp-canales.jpg](evidence/fidelidad-html-inbox/cmp-canales.jpg) |
| Plantillas | [cmp-plantillas.jpg](evidence/fidelidad-html-inbox/cmp-plantillas.jpg) |
| Conversación a 390 px | [cmp-thread-390.jpg](evidence/fidelidad-html-inbox/cmp-thread-390.jpg) |
| Lista a 360 y 390 px | [360](evidence/fidelidad-html-inbox/cmp-list-360.jpg), [390](evidence/fidelidad-html-inbox/cmp-list-390.jpg) |
| Ancho intermedio de 900 px | [cmp-thread-900.jpg](evidence/fidelidad-html-inbox/cmp-thread-900.jpg) |

**Diferencias que quedan a propósito.**
- El bloque «Gallery», el botón para ocultar el menú y la píldora roja en el grupo no se incorporaron, porque el menú es común a toda la plataforma.
- El chip de quién atiende sigue siendo el icono redondo Grafito.
- Los datos de las capturas son sintéticos. El escenario de la conversación es «esperando respuesta tras plantilla»; la ventana cerrada sin plantilla está cubierta por una prueba.
