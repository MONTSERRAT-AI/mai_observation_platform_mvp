# Revisión visual local · 20 de noviembre de 2026

Aplicación real Next.js, con sidebar y autenticación normal mediante una cuenta sintética `montserrat.test`. Se usó una segunda base PostgreSQL nueva y descartable, distinta de la base de integración y de la app local de Resultados. La ejecución temporal aisló los artefactos `.next` para no interferir con el build. No se configuraron Meta, n8n ni IA; no se enviaron mensajes ni se usaron datos reales.

Las cuentas, conexiones, historial, identificadores de proveedor y consumos visibles son fixtures. El nombre del negocio es **MAI Piloto · Prueba local**. `test/dev/seedNativeAssistant.ts` exige tanto el nombre de base local de este runner como su directorio de datos privado antes de permitir cualquier escritura. El asistente quedó apagado.

## Resultado observado

- Canales en escritorio: etiquetas completas, sidebar real, autorización/recepción y sincronización diferenciadas, explicación del alcance del historial y panel de piloto separado de la conexión. Activar permanece deshabilitado sin el motor preparado. La aprobación requiere el checkbox explícito y nunca se activa por guardar.
- Teclado: desde el panel se alcanzaron el campo de destinatarios y el límite numérico mediante Tab; la captura de escritorio conserva el foco visible del límite. Las etiquetas accesibles nombran los campos y los controles; el panel desplegable mantiene un resumen reconocible.
- Costos en escritorio: aparecen las cantidades del piloto dentro del dashboard existente; importe estimado parcial, modelo sin precio, condición de cobro desconocida, conciliación pendiente y ausencia de regla compartida se expresan con texto. La trazabilidad despliega trabajo, intento, versión, cuenta, mensaje, ejecución y solicitud de prueba.
- Móvil exacto **360 × 900**, Chrome headless con perfil temporal independiente: las rutas reales de Canales y Costos del negocio conservan `innerWidth=360` y `documentElement.scrollWidth=360`. No hay desbordamiento horizontal de la página. La sesión se creó mediante el endpoint normal de autenticación y las credenciales sintéticas del seed; no hay bypass de permisos.
- En el panel del piloto a 360 px, Tab alcanza destinatarios → límite numérico → checkbox. Los tres controles tienen `:focus-visible` y contorno de 2 px. Las etiquetas y las acciones permanecen completas.
- El nuevo resumen del piloto en Costos apila concepto, «Uso del periodo» e «Importe y cobertura» a menos de 640 px. Cantidades e importes se leen completos sin desplazar horizontalmente la tabla; escritorio conserva su tabla. Los encabezados permanecen accesibles. No se cambió la disposición de las tablas legacy.
- También se conserva una captura suplementaria del preset nativo de Chrome **440 × 956**; la aceptación de 360 px corresponde al navegador temporal medido, no a ese preset.

## Correcciones aplicadas durante la revisión

El contenedor de cuentas usa flex. El panel tenía `grid-column`, que no lo hacía ocupar su propia fila en escritorio. Se corrigió con wrap y una base de 100 %, manteniendo el resumen compacto y el formulario debajo de la cuenta. También se corrigió la etiqueta del checkbox, que heredaba una cuadrícula vertical, y se reutilizaron las variables reales de bordes/texto de la app para conservar contraste e identidad en modo oscuro. A menos de 700 px, el panel usa todo el ancho disponible.

## Capturas

- [Canales de escritorio y foco](channels-desktop.png).
- [Costos de escritorio](costs-desktop.png).
- [Trazabilidad de escritorio](costs-trace-desktop.png).
- [Canales a 360 px](channels-mobile-360.png).
- [Costos del negocio a 360 px](costs-mobile-360.png).
- [Resumen completo del piloto a 360 px](costs-pilot-mobile-360.png).
- [Canales en preset móvil 440 px](channels-mobile-440.png).

## Navegadores y aislamiento

La revisión automática rechazó activar **Show features for web developers** de Safari por ser una preferencia persistente no solicitada; no se modificó. El control nativo de dimensiones de Chrome no resultó fiable. Se completó la verificación exacta de 360 px con otra alternativa: Chrome headless, perfil desechable, CDP loopback y autenticación normal contra la app local. No se tocaron los perfiles/preferencias del usuario, no se eliminó ninguna protección y no se exportaron cookies, contraseñas ni tokens. Las capturas contienen únicamente fixtures locales.

La aplicación temporal, su base descartable, las credenciales sintéticas y el perfil del navegador se eliminaron tras la revisión. La app local anterior de Resultados en 3010 se conservó intacta.
