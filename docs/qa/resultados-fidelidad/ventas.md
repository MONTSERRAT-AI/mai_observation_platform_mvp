# Ventas: implementación de la referencia

La composición procede de `Resultados-Final.html`: cabecera, pestañas Servicios / Productos / Por profesional, tarjetas de resumen, bloques de servicios, barras de productos y profesionales, detalle y tabla inferior. Conserva los radios, separación, escala tipográfica, colores magenta, alturas y cambio a una columna. La navegación de la aplicación sigue siendo la reorganización vigente del sidebar.

## Datos y permisos

- El periodo sigue la fecha de inicio de la cita en la zona horaria del negocio; el valor inicial es el último mes cerrado. Los cobros anulados y los contactos TEST no cuentan.
- Las reservas excluyen canceladas. Un grupo compuesto únicamente por citas canceladas sin cobro de servicio desaparece del resultado; una cancelada con un cobro de servicio registrado mantiene ese cobro y su denominador.
- Los totales por profesional se calculan desde el agregado real servicio × profesional, conservando su desglose. Los productos se agrupan por producto; el filtro se llama **Vendedor registrado** en esa pestaña porque usa la persona registrada en la línea del cobro.
- El nuevo agregado SQL calcula `count(DISTINCT payment_id)` por producto y para el periodo completo. Un producto vendido por dos personas en un mismo cobro cuenta una vez; un cobro con dos productos también cuenta una vez en el resumen general. Las cantidades e importes sí se suman.
- El servidor conserva el alcance de negocio y la restricción Staff a su propia persona. Un rol sin `analytics.view` no recibe claves monetarias. Orden, bloques, porcentajes, barras y CSV pasan a medidas de actividad. La reducción local `qaMoney=0` elimina los valores antes de serializar los props.

## Ajustes localizados de significado

- La descarga se llama **Descargar CSV** y produce `.csv`, con filas, total, nombres escapados y el mismo permiso monetario que la pantalla. El ticket total queda vacío; no se suma ni se promedia entre filas.
- Los bloques mantienen el mínimo legible de la referencia, incluidos importes registrados de cero. El pie de tabla explica que los tamaños pequeños tienen un mínimo y los porcentajes contienen la parte exacta del total. No se cambia de gráfico para resolverlo.
- Los encabezados monetarios de tabla reservan ancho suficiente para conservar sus nombres completos. En móvil la tabla dispone de desplazamiento horizontal.
- La referencia profesional sin importes presenta algunos subtotales como “atendidas” aunque superan el total atendido del profesional. El adaptador usa las asistencias reales de cada servicio y mantiene la presentación del desglose; no introduce esa inconsistencia en datos reales.

## Estados

La referencia local reproduce normal, cargando, vacío, parcial y error con cálculo anterior. Los datos de ejemplo se indican y sólo se sirven tras autorización real y el guard local `RESULTS_QA` con base de prueba autorizada; `qaData=real` permite verificar el adaptador real. Staff siempre usa sus filas reales propias.

En producción no existe un cálculo guardado persistido. Un fallo real posterior a la autorización conserva el periodo y filtros verificables, y muestra **No pudimos cargar este cálculo**, bloques con **— / Cálculo no disponible** y **Reintentar** real. No afirma que haya una copia guardada, no presenta cero como resultado y no muestra una hora de actualización falsa. La configuración de periodo indisponible también se identifica. La recuperación vuelve a consultar el servidor.

Una consulta de calidad de datos de sólo lectura identifica cobros registrados cuyo total supera la suma de todas sus líneas de servicio y producto, incluido el legado sin líneas. Usa el mismo negocio, periodo por fecha de cita, exclusión de TEST y profesional de la cita. Esos resultados reales muestran el aviso parcial existente: hay importes sin desglosar y no se atribuye a un servicio la diferencia. Los importes por servicio siguen procediendo exclusivamente de líneas de servicio. Un cobro de sólo productos completamente asignado no genera el aviso. La señal enviada a recepción no incluye el total ni la diferencia monetaria, y se elimina el estado parcial al completar el desglose.

## Regresión y comprobaciones

- `salesView.test.ts`: agregación por servicio, ausencia de dinero y canceladas con/sin actividad de cobro.
- `salesResults.test.ts`: total por profesional, permiso reducido, orden y CSV sin dinero, agregados de productos y total de la descarga.
- `salesPanel.test.ts`: selección compartida entre gráfico y tabla, detalle de importe cero, métricas por actividad, pestañas con teclado y ámbito de URL, tres vistas y estados disponibles/desconocidos.
- `salesLoaderFailure.test.ts`: fallo de lectura/configuración real tras autorización, alcance Staff y rechazo de acceso antes de consultar datos.
- `salesByService.test.ts`: agregado real y permisos; productos por vendedor y agregado único por producto/periodo; cobro con varios productos y vendedores; cancelación sin actividad frente a cancelación con cobro registrado; pagos legacy incompletos, producto-only completo, aislamiento y recuperación del estado parcial sin filtrar importes a Setter/Staff.

Typecheck de web y worker y ESLint de los archivos de Ventas completados sin errores. Las capturas y comparaciones visuales están en `capturas/` y `comparaciones/` de este directorio.
