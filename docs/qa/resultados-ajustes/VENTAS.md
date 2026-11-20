# Ventas: morado oscuro legible

Base: `origin/main` en `1231caa`. Rama: `codex/resultados-ocupacion-dia`.

Ventas conserva su identidad morada en Servicios, Productos y Por profesional. En oscuro, las barras y los segmentos usan el morado profundo de los bloques de Servicios, con límites visibles para distinguirlos del fondo; se elimina el lila claro de los gráficos. Cada serie tiene un par de colores de fondo/texto por tema para conservar la legibilidad. Las inasistencias siguen en ámbar y los otros estados en gris. Selección y foco tienen contornos reconocibles.

No cambian las consultas, importes, filtros ni permisos de Ventas.

## Validación

- Pruebas de contraste contra las variables CSS reales, incluido porcentaje y hover: texto al menos 4,5:1; indicadores o sus límites visibles y selección al menos 3:1.
- Pruebas DOM de Ventas y contraste: 10 correctas; suite completa de 1.922 unitarias y 1.013 integraciones correctas.
- 63 pruebas de autenticación correctas. Compilaciones worker y Next.js, TypeScript y ESLint de los archivos web modificados: correctos.
- Revisión en la aplicación completa con datos sintéticos, a 360 × 800, 1280 × 900 y 1440 × 1000. Comprobados Servicios, Productos, Por profesional, selección por teclado, foco visible y ausencia de desbordamiento horizontal de la página. Las pestañas/tablas conservan su desplazamiento interno existente.

## Capturas finales

Paleta morada oscura final, capturada sobre `next start`:

- [Productos, oscuro, escritorio](capturas/ventas-morado-productos-dark-desktop.jpg)
- [Productos, oscuro, móvil](capturas/ventas-morado-productos-dark-mobile.jpg)
- [Productos, claro, escritorio](capturas/ventas-morado-productos-light-desktop.jpg)
- [Servicios, oscuro, escritorio](capturas/ventas-morado-servicios-dark-desktop.jpg)

Capturas de la primera corrección de contraste, anteriores al ajuste de las barras a morado oscuro:

- [Servicios, oscuro, escritorio](capturas/ventas-dark-desktop.jpg)
- [Servicios, claro, escritorio](capturas/ventas-light-desktop.jpg)
- [Productos, oscuro](capturas/ventas-productos-dark-desktop.jpg)
- [Por profesional, oscuro](capturas/ventas-profesional-dark-desktop.jpg)
- [Móvil, cabecera](capturas/ventas-dark-mobile.jpg)
- [Móvil, bloques y selección con teclado](capturas/ventas-dark-mobile-bloques.jpg)

Los nombres largos mantienen el recorte existente en bloques estrechos; el nombre completo sigue disponible mediante el nombre accesible y el panel de detalle.
