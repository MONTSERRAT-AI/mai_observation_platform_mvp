# Ocupación: referencia e integración

Referencia: `01-referencia/Resultados-Final.html`, componente Ocupación y su estado inicial `pal: a`, `histMode: d`, semana del 16 al 22 de noviembre de 2026. Las capturas 02/05 son ejemplos; el HTML es la autoridad para composición, medidas y colores. Se conserva el sidebar vigente de la aplicación.

## Composición trasladada

Fondo continuo, tarjetas de radio 16 px, tipografía Geist 30/24 px, contenido 28/32/40 px en escritorio y 16/12/32 px en móvil. El gráfico diario ocupa todo el ancho del mismo grid que contiene el anillo/profesionales y la tarjeta de próximos siete días. Esos bloques usan separación 16/12 px; el mapa posterior usa separación 18/14 px. En anchos intermedios el gráfico/flujo, anillo/próximos días y mapa/detalle se apilan. El mapa presenta las horas reales con capacidad; cuando exceden el espacio admite desplazamiento horizontal.

El gráfico tiene selección de día, siete semanas y seis meses; las filas de profesionales revelan su detalle. El mapa se filtra por profesional en el servidor, ofrece tabla alternativa, detalle al foco y recorrido con las cuatro flechas. Los enlaces de calendario y horarios apuntan a páginas reales.

## Datos reales y alcance

- Se reutilizan los agregados existentes `staff_day_occupancy`: minutos de horario, servicio agendado, atendido, inasistencias y dinero autorizado. Los queries nuevos son de lectura, sin migraciones.
- Diario y horas de mayor flujo se calculan desde las celdas reales del motor de horarios, sumando minutos antes de dividir. El histórico agrega los cálculos guardados por semana/mes; los días de mayor flujo también ponderan por minutos, no por promedio simple de porcentajes.
- Cada consulta de agregado queda limitada a negocio y sede en SQL. El loader limita profesionales antes de construir el payload; el mapa de una cuenta profesional siempre queda fijado a su recurso. El metadato es la fecha más antigua de cálculo usada en el periodo autorizado, no la hora del navegador.
- `analytics.view` habilita campos de dinero en el servidor. Sin esa capacidad no hay campos monetarios en el payload, detalle ni ordenación/ranking derivados de dinero. QA puede reducir ese permiso, nunca concederlo.
- Atendido sigue incluido dentro de agendado: el anillo interior y la línea bajo cada barra no se suman como una ocupación adicional.
- El periodo elegido y los próximos siete días desde hoy tienen límites independientes. El tiempo sin servicio agendado lleva la advertencia del prototipo: no es disponibilidad reservable del motor, porque no incluye duración requerida, márgenes y anticipación.

## Estados y dependencias pendientes

Una consulta fallida conserva la composición y los cálculos disponibles; ofrece `Reintentar`, que ejecuta una actualización real de la ruta. Un profesional o periodo sin cálculo aparece sin dato, nunca como un porcentaje cero inventado. La tarjeta siguiente también distingue cálculos ausentes de tiempo cero. Los periodos históricos sin rollup se muestran con `—` y el estado parcial explica la dependencia del cálculo histórico existente. No se ejecuta un backfill ni una migración para rellenarlos.

La fuente del mapa usa los horarios actuales del motor para el periodo elegido; no hay instantáneas versionadas de cambios de horario. Los históricos por semana/mes usan los rollups guardados, de modo que pueden diferir del horario configurado después. No se afirma que todas las tarjetas se calcularon simultáneamente. Sin ningún horario conocido, la vista presenta el estado vacío de horario, separado de error y carga.

## Fixture local y correcciones de significado

`makeOccupancyReferenceFixture()` contiene exclusivamente los números del HTML, etiquetados como ejemplo. Se elige después del gate real de permisos, sólo con el flag QA local estricto compartido. `qaData=real` utiliza el adaptador real, y `qaMoney=0` reduce la capacidad en el loader antes de serializar. Cambiar a otra semana no repite los ejemplos.

Los valores de horas redondeadas del prototipo no son aritméticamente consistentes en todas sus filas: por ejemplo, 19/47 h son 40 %, aunque Martín está dibujado con 41 %, y las horas atendidas de ambos profesionales no suman las 11 h del ejemplo del anillo. Esas aproximaciones sólo se preservan en la fixture para comparación visual. Producción calcula todos los porcentajes y horas desde minutos reales.

Se conserva la marca mínima de 4 px para el día con 0 % del HTML, como marca de la base etiquetada `0 %`, no como una duración proporcional positiva. Los porcentajes, el detalle y la tabla conservan el cero real.

## Validación automatizada

- `test/unit/occupancyResults.test.ts`: ponderación por minutos, cero vs. ausencia, agregación histórica, equivalencia de valores del prototipo, periodos independientes y fixture con dinero/alcance limitado.
- `test/unit/occupancyPanel.test.ts`: cambiar entre día/histórico, detalle de profesional con/sin dinero, mapa con teclado y foco, tabla alternativa, conservación de parámetros al navegar, enlaces reales y estados normal/parcial/error/vacío/cargando.
- Se ejecutaron además las pruebas existentes de occupancyView, occupancyCompute y occupancyWiring; 21 pruebas pasaron en conjunto. Se usó un DATABASE_URL ficticio sin conexión para los tests puros que validan configuración al importar.
- `test/integration/occupancyResultsFailure.test.ts`: fallo de lectura con permisos y mapa reales, sin timestamp inventado ni expansión de ámbito; pasó en la base local descartable autorizada. Las integraciones existentes de permisos y consultas pasaron 5/5 en esa misma base.
- TypeScript de worker y web, y ESLint de los archivos web editados: sin errores.

Las capturas y comparación visual se realizan en el único navegador de QA coordinado por la tarea principal, contra la aplicación completa local y la referencia, sin cuentas ni mensajes reales.
