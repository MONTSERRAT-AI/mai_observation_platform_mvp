# Sidebar de MAI: categorías y nombres

Rama `codex/sidebar-categorias-mai`, cortada desde `codex/fidelidad-html-inbox`, que a su vez parte de `codex/inbox-canales-plantillas-mai` / `37ad771`. Solo cambian la navegación y los nombres. Las URLs, las comprobaciones de permisos y módulos (en el menú y en el servidor), el aislamiento entre negocios y los cálculos de cada pantalla siguen igual. Sin push, merge, despliegue ni migraciones.

## Estructura

| Bloque | Categoría | Páginas (ruta sin cambios) |
|---|---|---|
| TRABAJO DIARIO (rótulo) | Inbox | Conversaciones `/inbox` · Canales `/inbox/canales` · Plantillas `/inbox/plantillas` |
| | Clientes | Contactos `/contacts` · Pipeline `/pipeline` |
| | Agenda | Calendario `/scheduling/agenda` · Profesionales `/scheduling/staff` · Horarios y ausencias `/scheduling/hours` |
| GESTIÓN (rótulo) | Catálogo | Servicios · Productos · Promociones |
| | Marketing | Página de reservas · Reseñas · Resultados de campañas `/campaigns` |
| | Resultados | Valor de la automatización `/analytics` · Ocupación `/scheduling/ocupacion` · Ventas `/scheduling/ventas` · Costos `/costos-ia` del negocio |
| Parte inferior (sin rótulo) | Herramientas | Reuniones `/reuniones` · Actividad de automatizaciones `/workflows` · Envíos a otras apps `/webhooks` |
| | Ajustes | Sedes · Reglas de reserva · Métodos de pago · Campos personalizados · Usuarios y permisos `/team` |
| | Administración de MAI (solo agencia) | Módulos del negocio `/clients/…/modules` · Costos globales `/costos-ia` (vista de agencia, todos los negocios) |

Vista del profesional sin cambios: Agenda con Mi agenda, Mi ocupación y Mi actividad. «Lo que hago» pasó a llamarse «Mi actividad» y queda como alias.

## Nombres y páginas movidas

| Antes | Ahora | Notas |
|---|---|---|
| Operación / Negocio / Herramientas (bloques sin título) | Trabajo diario / Gestión (rótulos discretos) + parte inferior sin rótulo | «Herramientas» ya no es a la vez título de bloque y categoría |
| Contactos (categoría) | Clientes | Dentro siguen Contactos y Pipeline |
| Equipo | Profesionales | También en H1, migas y el enlace de Agenda |
| Presencia y marketing | Marketing | |
| Campañas | Resultados de campañas | También en H1, migas, error y «Volver a» |
| Dashboard de valor | Valor de la automatización, dentro de Resultados | Mismo alcance y mismos cálculos |
| Agenda › Ocupación, Qué se vende | Resultados › Ocupación, Ventas | «Qué se vende» queda como alias del buscador |
| Automatizaciones › Costos de IA | Resultados › Costos (del negocio) | Distinto de «Costos globales» de la agencia; «Costos de IA» queda como alias |
| Automatizaciones › Flujos | Herramientas › Actividad de automatizaciones | También en H1, migas y título de pestaña |
| Automatizaciones › Reuniones, Envíos a otras apps | Herramientas › … | |
| Configuración | Ajustes | |
| Usuarios y accesos | Usuarios y permisos | También en H1, error y «Volver a» |
| Módulos (AGENCIA) | Administración de MAI › Módulos del negocio | Solo agencia, nunca en el cliente por defecto |
| Costos de IA (AGENCIA, en la parte inferior) | Administración de MAI › Costos globales | |

El buscador del menú conserva los nombres anteriores como alias: Equipo, Campañas, Dashboard de valor, Usuarios y accesos, Configuración, Presencia y marketing, Automatizaciones, Flujos, Webhooks, Módulos y Lo que hago. Por ejemplo, «equipo» lleva a Profesionales.

## Reglas aplicadas

- Hay dos niveles como máximo. Las categorías vacías se ocultan.
- Una categoría con una sola página visible es un enlace directo que lleva el nombre de esa página («Productos», «Resultados de campañas»). Las excepciones son Inbox y Agenda, que conservan su nombre.
- Cada página tiene una sola ubicación (se comprueba por prueba). La categoría activa es la que contiene la página actual, así que un enlace directo abre y marca su categoría.
- Las etiquetas largas pasan a dos líneas en lugar de recortarse.
- No se creó ninguna página nueva y todos los enlaces apuntan a rutas existentes.

## Validaciones

| Comprobación | Resultado |
|---|---|
| Suite unitaria completa | 1.866 aprobadas. Se actualizaron los contratos que fijaban los nombres y el orden anteriores, y se añadió una prueba de alias. |
| Integración `navigationGates` (cada enlace del menú contra el control real de servidor), en base descartable | 2 aprobadas |
| TypeScript web · ESLint de los archivos tocados · `git diff --check` | Sin errores |
| App real, roles sintéticos en base descartable: agencia, recepción, profesional y rol personalizado «Marketing» | Cada uno ve solo sus páginas. Detalle en las capturas. |
| Módulos distintos | Con Reuniones apagado, Herramientas no muestra Reuniones. La matriz de módulos y roles está en `sectionNav.test.ts`. |
| Enlaces directos | `/inbox/plantillas` marca Inbox › Plantillas; `/scheduling/ocupacion` marca Resultados › Ocupación; `/workflows` marca Herramientas › Actividad de automatizaciones; Mi actividad marca Agenda (profesional) |
| Móvil a 360 y 390 px | Cajón sin desplazamiento horizontal; el foco entra en «Cerrar menú» |

| Captura | Archivo |
|---|---|
| Agencia: escritorio, 390 y 360 px | [sidebar-agencia.jpg](evidence/sidebar-categorias-mai/sidebar-agencia.jpg) |
| Recepción | [sidebar-recepcion.jpg](evidence/sidebar-categorias-mai/sidebar-recepcion.jpg) |
| Profesional | [sidebar-profesional.jpg](evidence/sidebar-categorias-mai/sidebar-profesional.jpg) |
| Rol personalizado | [sidebar-personalizado.jpg](evidence/sidebar-categorias-mai/sidebar-personalizado.jpg) |
| Enlace directo a Ocupación | [enlace-directo-ocupacion.png](evidence/sidebar-categorias-mai/enlace-directo-ocupacion.png) |

**No ejecutado:** la compilación optimizada de Next (el servidor de desarrollo ocupaba `.next`), la integración completa y una revisión visual del menú colapsado de iconos (xl).

## Dependencias pendientes

- Esta rama contiene la rama de fidelidad y la de Inbox (Canales, Plantillas y MAI). Hay que integrarlas en orden, primero Inbox y después fidelidad, o volver a basar esta rama sobre `main` cuando ellas entren. El contador de pendientes en la fila «Inbox» viene de la rama de fidelidad.
- El commit `224e99d` no pasa la suite por sí solo; la deja en verde el siguiente, `db134db`, que actualiza los títulos de página. Conviene revisar e integrar los dos juntos.
