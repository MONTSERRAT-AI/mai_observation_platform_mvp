# Resultados: implementación de la referencia fija

Rama: `codex/resultados-fidelidad-html`. La entrega partió de `d1f99e9` y se actualizó con `origin/main ec4fd51` (PR #86) mediante un merge sin conflictos. Conserva los últimos ajustes de Inbox, Canales, Plantillas, MAI y navegación. Se verificó que los archivos incorporados coinciden con main y que el código de Resultados conserva la entrega revisada. Worktree aislado: no se cambió el checkout original ni se incluyeron `.claude/`, sus worktrees, `.design-preview/` o `AUDITORIA-DATOS-GALLERY.md`.

Referencia: `Resultados-Final.html`, SHA256 verificado `4461ee997bf2fd72ba9d86f983616d0354387a421e100fcced8f3995667350dd`. Se inspeccionó el HTML ejecutado en navegador, su marcado y los seis JPG del ZIP. No se incorporó el runtime del exportador ni bibliotecas nuevas.

## Inventario visual aplicado

| Elemento | Medidas y composición |
|---|---|
| Superficie | Fondo `#F3F4F6`, tarjetas `#FFFFFF`, borde `#E4E6EB`, radio 16 px y sombra tenue. Una superficie con desplazamiento interior. |
| Tipografía | Geist; título 30 px/600 en escritorio y 24 px/600 en móvil, interlineado normal, tracking −.03em. Cabeceras de tarjeta 17 px/600. Cifras tabulares. |
| Espaciado | Contenido 28/32/40 px en escritorio; 16/12/32 px en móvil. Gaps 18/14 px; rejillas de tarjetas 16/12 px. |
| Navegación | Sidebar actual conservado. Barra móvil del contenido con Pipeline, Ocupación y Ventas, nombres completos, selección, foco visible y menú real. Sin barra Demostración. |
| Pipeline | Cuatro indicadores; Embudo/Recorrido y distribución actual separados; origen y publicidad; lista/tablero y detalle. Cinco colores de etapa del HTML. No hay bloque superior de pendientes de respuesta. |
| Ocupación | Columnas diarias con escala 0–100; horas con más flujo; anillos de agendado/atendido; filas de profesionales; próximos siete días independientes; mapa por hora con detalle y alternativa de tabla. Verde `#1E8E5A`, atendido `#0E5A37`. |
| Ventas | Servicios en treemap, Productos y Profesional en barras; selección, panel de detalle y tabla. Magentas `#8E3B78`, `#B8619E`, `#D9A3C8`. Sin sustitución del tipo de gráfico. |

## Comparaciones

Las parejas de escritorio recortan sólo el contenido: referencia `(200,8,1232,944)` dentro del JPG 1440×960; aplicación `(211,9,1232,944)` en viewport 1452×962. Así no se compara el sidebar antiguo de 200 px con el actual de 210 px. Móvil conserva el encuadre completo 390×844. No se estiraron imágenes para hacerlas coincidir. Las capturas finales se toman de la compilación de producción local, tras conectar los adaptadores; el fixture sólo reemplaza el DTO, no los componentes.

| Pantalla | Escritorio | Móvil |
|---|---|---|
| Pipeline | [Lado a lado](comparaciones/pipeline-desktop.jpg) · [Superposición](comparaciones/pipeline-desktop-overlay.jpg) | [Lado a lado](comparaciones/pipeline-mobile.jpg) · [Superposición](comparaciones/pipeline-mobile-overlay.jpg) |
| Ocupación | [Lado a lado](comparaciones/occupancy-desktop.jpg) · [Superposición](comparaciones/occupancy-desktop-overlay.jpg) | [Lado a lado](comparaciones/occupancy-mobile.jpg) · [Superposición](comparaciones/occupancy-mobile-overlay.jpg) |
| Ventas | [Lado a lado](comparaciones/sales-desktop.jpg) · [Superposición](comparaciones/sales-desktop-overlay.jpg) | [Lado a lado](comparaciones/sales-mobile.jpg) · [Superposición](comparaciones/sales-mobile-overlay.jpg) |

Los archivos `capturas/extra-*` y `visual-audit.json` registran revisión adicional a 360/1024 px, oscuro, sin importes, vacío, incompleto, error, carga, teclado, gráficos alternativos y adaptadores reales. Las cifras de las capturas con fixture son ejemplos del prototipo. Las capturas `*-real` usan exclusivamente la base PostgreSQL sintética descartable.

## Correcciones encontradas con las comparaciones

- Interlineado del título y metadatos separados en fragmentos flexibles; evita subir las tarjetas o partir la explicación en líneas distintas del patrón de referencia.
- Ancho y alineación de Origen, profesional y periodo, incluido el calendario dentro del botón.
- Separación de 16/12 px en la rejilla superior de Ocupación y altura del encabezado móvil; ya no hay un segundo gutter por el wrapper.
- El ancho útil reproduce los JPG con scroll superpuesto. Las tablas conservan desplazamiento horizontal propio; la página no desborda a 360 px.
- La nota sobre mínimos legibles del treemap está al pie de la tabla; no aumenta la altura del bloque principal ni desplaza el panel de detalle.
- Encabezados monetarios completos en la tabla; retirada la barra vertical accidental de sus pestañas.
- Sin sede se conserva el estado compartido y su ayuda según permiso, sin controles que no puedan calcular nada.
- Un error real conserva la composición y muestra datos desconocidos. No inventa un cálculo anterior ni una hora de actualización.
- La navegación opcional falla cerrada sin impedir el panel de recuperación ya autorizado.

## Diferencias intencionales y límites

1. **Orden posterior del usuario (19 de noviembre):** Pipeline usa **leads** en títulos, explicaciones, leyendas, accesibilidad y detalles. Los JPG originales dicen ventas. No se alteró la referencia fija para disimular esta diferencia. El módulo financiero sigue llamándose Ventas.
2. El HTML muestra cuatro indicadores de Pipeline; se priorizó esa composición frente a los tres que enumera el README original.
3. Se conservó el sidebar autorizado más reciente y se retiraron controles externos de demostración. Los filtros abren controles reales, no avisos simulados del prototipo.
4. El archivo descargado es CSV y el botón dice **Descargar CSV**. No se presenta como Excel/XLSX.
5. Se usa la paleta hexadecimal del HTML. Los JPG adjuntos y la captura del mismo HTML en este navegador presentan diferencias raster de tono; no se aplicaron filtros para ocultarlas. Las superposiciones también muestran diferencias acumuladas pequeñas, aproximadamente 1–6 px en las alturas de algunos bloques: interlineado normal de Geist local y ajuste de texto frente al raster adjunto. Se preservaron las medidas CSS del HTML. No se afirma identidad píxel a píxel.
6. La publicidad no tiene una fuente persistente por negocio/periodo en el modelo actual. Su bloque permanece con la dependencia visible; la calculadora de ejemplo sólo existe en QA. La razón se llama coste por lead que llegó a pago y no CAC de clientes nuevos. ROI/LTV siguen sin una fuente suficiente.
7. Estancamiento exige una transición fiable de entrada en la etapa actual. Backfills o historia insuficiente se muestran como desconocidos; no se usa edad del contacto, último mensaje ni `updated_at` como sustituto.
8. Ocupación depende de los rollups de horarios existentes. Días/profesionales sin cálculo y ventanas históricas incompletas se avisan; no se sustituyen por cero. Horas sin cita no se llaman huecos reservables. El corte de la semana y los próximos siete días son ventanas distintas.
9. Las definiciones de fecha se mantienen: Pipeline por inicio de la cohorte y corte de observación; Ocupación por horario de la sede; Ventas por fecha de la cita. Los ejemplos entre pantallas no se fuerzan a reconciliar.
10. Los cobros antiguos sin desglose no se imputan a un servicio por su total. Una consulta de calidad detecta el importe no asignado y activa el aviso parcial real; los pagos completamente asignados a productos no disparan ese aviso. La integración comprueba aislamiento, permisos y recuperación al completar el desglose.

Más detalle de fuentes y pruebas por módulo: [Pipeline](pipeline.md), [Ocupación](ocupacion.md), [Ventas](ventas.md).

## QA aislado y permisos

El fixture exige simultáneamente `RESULTS_QA=1`, URL de aplicación de loopback, `DATABASE_URL === TEST_DATABASE_URL` y una base de loopback llamada `montserrat_ui_` seguida de ocho dígitos hexadecimales. Rechaza entornos declarados Railway/Vercel/Render. Un parámetro público no activa el modo. Primero se ejecutan los gates reales de cuenta, negocio, módulo y rol. Staff conserva su alcance propio. `qaMoney=0` sólo reduce permisos.

Los estados locales son `qaState=empty|partial|error|loading`; `qaData=real` conserva los adaptadores reales. No existen controles de demostración en la interfaz. El modo sin importes elimina dinero antes de enviarlo al cliente y evita orden, proporciones, ayudas y CSV basados en dinero. En Pipeline también se protegen las tarjetas y la consulta posterior del drawer.

La validación usa `scripts/local-ui.py` y datos sintéticos. No se ejecutaron migraciones nuevas ni se tocaron bases existentes: únicamente se aplicó el esquema existente al clúster nuevo autorizado por el usuario. Sin envíos, cobros reales, despliegue o merge a main. La publicación de esta rama y apertura de PR fueron autorizadas por el usuario después de la validación inicial.

## Comprobaciones

Los resultados finales y sus comandos se conservan en `validacion.txt`. La suite unitaria general, autorización, las integraciones de Resultados y las compilaciones se ejecutaron con las variables aisladas de la base local. ESLint de los archivos modificados pasa. El lint global tiene errores anteriores en archivos no modificados (por ejemplo AutoRefresh, ScopeProvider, AgendaView y BookingLinkCard); no se presentan como fallos resueltos por este cambio.

La aplicación completa de revisión se deja en [127.0.0.1:3010](http://127.0.0.1:3010/clients/04c2de30-ebf2-48e9-b441-0bc23fa35964/pipeline), con datos sintéticos. Acceso local: `demo@montserrat.test` / `MontseLocal2026!`. No usa la base del checkout original ni sus proveedores. El clúster se conserva mientras sirve esta revisión local; su cierre se hace con el mismo runner y su comprobación de identidad: `python3 scripts/local-ui.py stop /private/tmp/montserrat-local-ui-pf1zbjfw/state.json`, después de detener el servidor de 3010. No se debe borrar ni reutilizar otro clúster.
