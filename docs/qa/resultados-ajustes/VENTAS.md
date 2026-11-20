# Ventas: contraste en oscuro

Base: `origin/main` en `1231caa`. Rama: `codex/resultados-ocupacion-dia`.

Los bloques pequeños conservaban texto negro al cambiar su fondo a un violeta oscuro. Cada serie ahora tiene un par de colores de fondo/texto por tema. Las barras, la distribución y los indicadores del detalle usan acentos propios para seguir visibles sobre las tarjetas oscuras. Selección y foco tienen contornos reconocibles.

No cambian las consultas, importes, filtros ni permisos de Ventas.

## Validación

- Pruebas de contraste contra las variables CSS reales, incluido porcentaje y hover: texto mínimo 4,71:1 en claro y 7,95:1 en oscuro. Indicadores oscuros y selección: al menos 3:1.
- Pruebas DOM de Ventas y contraste: 17 correctas; incluidas en la suite completa de 1.920 unitarias correctas.
- 63 pruebas de autenticación correctas. Compilaciones worker y Next.js, TypeScript y ESLint de los archivos web modificados: correctos.
- Revisión en la aplicación completa con datos sintéticos, a 360 × 800, 1280 × 900 y 1440 × 1000. Comprobados Servicios, Productos, Por profesional, selección por teclado, foco visible y ausencia de desbordamiento horizontal de la página. Las pestañas/tablas conservan su desplazamiento interno existente.

## Capturas finales

Capturadas sobre `next start`, sin herramientas de desarrollo superpuestas:

- [Servicios, oscuro, escritorio](capturas/ventas-dark-desktop.jpg)
- [Servicios, claro, escritorio](capturas/ventas-light-desktop.jpg)
- [Productos, oscuro](capturas/ventas-productos-dark-desktop.jpg)
- [Por profesional, oscuro](capturas/ventas-profesional-dark-desktop.jpg)
- [Móvil, cabecera](capturas/ventas-dark-mobile.jpg)
- [Móvil, bloques y selección con teclado](capturas/ventas-dark-mobile-bloques.jpg)

Los nombres largos mantienen el recorte existente en bloques estrechos; el nombre completo sigue disponible mediante el nombre accesible y el panel de detalle.
