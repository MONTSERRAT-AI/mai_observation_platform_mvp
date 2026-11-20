# Ocupación: calendario y horas comprensibles

Base: `origin/main` en `1231caa`. Rama: `codex/resultados-ocupacion-dia`.

## Cambios

- Navegación conectada **Meses → Semanas → Semana → Día** desde las columnas del gráfico y un selector compacto «Vista» junto a la fecha. A petición del usuario, se retiraron la fila de cuatro tarjetas y el enlace «Volver a…». Meses representa los doce meses del año elegido; Semanas muestra las semanas del mes elegido, recortadas a ese mes.
- Al seleccionar un mes, semana o día, el servidor actualiza juntos los totales y el gráfico del período. Un día muestra sus horas, el resumen por profesional y el acceso a esa fecha en la Agenda real.
- Las semanas que cruzan de mes excluyen los días externos; no aparecen como días cerrados ni como cero. Se validan fechas y contexto mensual residual en las URLs.
- **Horario sin citas** separa el valor completo de su etiqueta. La cuadrícula anterior recortaba las horas: `34 h 45 min` podía verse como `45 min`. Ahora se permite espacio suficiente en escritorio y se reorganizan barras y texto en móvil.
- La ayuda explica que es tiempo acumulado del período, posiblemente repartido en varios días/horas; no es un hueco continuo ni garantiza que un servicio se pueda reservar. El total de sede suma los horarios de los profesionales.
- Próximos 7 días conserva su ventana desde hoy aunque se cambie el período histórico. Tiene un rótulo separado y explica que la disponibilidad reservable se comprueba en Agenda.
- El mapa de día sólo incluye su fecha. Los mapas de mes/año se identifican como patrones por día de la semana. El filtro profesional indica que afecta al gráfico y al mapa; el resumen conserva toda la sede.
- Se mantienen los controles de sede, permisos propios de Staff, ausencia de importes para roles sin capacidad monetaria, error/reintento y distinción entre cero, cierre y cálculo ausente. Mes/año advierten cuando sólo hay cálculos guardados para parte de sus días.
- La UI respeta el contexto mensual validado por el servidor. Un `mes` obsoleto en la URL no cambia las leyendas ni reaparece al navegar con el selector o las columnas.

## Pruebas

Validación final del conjunto antes del PR: 1.922 unitarias y 1.013 integraciones completas correctas. La regresión adicional de contexto mensual obsoleto pasa junto a las 19 comprobaciones DOM/auditoría de Ocupación.

- **1.920 unitarias**, **63 de autenticación**, todas correctas. Incluyen navegación, sumas ponderadas por minutos, fechas inválidas/bisiestas, límite de mes/año, independencia de próximos siete días, texto completo `34 h 45 min`, URL y foco de teclado, mapa/tabla y estados de error/cierre/parcial.
- **7 integraciones de Ocupación**, correctas: `occupancyPermissions`, `occupancyReads`, `occupancyResultsFailure`. La regresión nueva usa reservas distintas en noviembre/diciembre y comprueba que cada nivel conserva su rango y sus permisos reales, incluido Staff propio y ausencia de dinero.
- Compilaciones worker y Next.js, TypeScript, ESLint de los ocho archivos web cambiados y `git diff --check`: correctos.
- Revisión visual en claro/oscuro, 360 × 800, 1280 × 900 y 1440 × 1000. Navegación con Enter; flechas del mapa; foco visible; etiquetas completas; horas sin recorte; sin desbordamiento horizontal de la página. Gráficos horarios y mapas anchos se desplazan dentro de su tarjeta.
- Comprobado en navegador que «Abrir este día en Agenda» abre la vista diaria y la fecha seleccionada. Ningún mensaje real enviado.

## Capturas

La versión actual con selector «Vista» está en [escritorio](capturas/ocupacion-selector-desktop.jpg) y [móvil](capturas/ocupacion-selector-mobile.jpg). Pasan 19 pruebas DOM/auditoría, TypeScript de la compilación Next.js y ESLint; se verificaron las cuatro opciones, la conservación de fecha/filtros y los cambios de nivel en navegador a 1280 × 720 y 360 × 800 sin desbordamiento de página.

El ajuste posterior sin fila de tarjetas se muestra en [escritorio](capturas/ocupacion-sin-tarjetas-desktop.jpg) y [móvil](capturas/ocupacion-sin-tarjetas-mobile.jpg). Se comprobaron 19 pruebas DOM/auditoría, compilación Next.js y ESLint, además del acceso diario y regreso con teclado en la aplicación a 1280 × 720 y 360 × 800. Las capturas siguientes documentan la entrega inicial, previa a ese ajuste visual.

- [Meses del año](capturas/ocupacion-meses-desktop.jpg)
- [Semanas del mes](capturas/ocupacion-semanas-desktop.jpg)
- [Semana](capturas/ocupacion-semana-desktop.jpg)
- [Semana al límite del mes](capturas/ocupacion-limite-mes-desktop.jpg)
- [Día, escritorio](capturas/ocupacion-dia-desktop.jpg)
- [Día, móvil](capturas/ocupacion-dia-mobile.jpg)
- [Horas completas, escritorio](capturas/ocupacion-horas-completas-desktop.jpg)
- [Horas completas, tamaño intermedio](capturas/ocupacion-horas-completas-1280.jpg)
- [Horas completas, oscuro](capturas/ocupacion-horas-completas-dark.jpg)
- [Horas completas, móvil](capturas/ocupacion-horas-completas-mobile.jpg)
- [Día cerrado, móvil](capturas/ocupacion-dia-cerrado-mobile.jpg)

## Entorno y límites

La aplicación completa queda en `http://127.0.0.1:3010`, usando exclusivamente la base local descartable autorizada. Las capturas usan el calendario sintético detrás del guard QA local existente; los permisos y consultas reales se verifican además con las integraciones. No se ejecutaron nuevas migraciones ni despliegues, ni se modificaron datos de producción o archivos de otros worktrees.

El histórico depende de los cálculos diarios que ya existan; esta entrega no los rellena. Los períodos incompletos se avisan. El mapa reutiliza el motor actual de horarios y citas; no introduce una nueva fuente histórica de horarios. El detalle diario resume horas/profesionales; las citas individuales y la comprobación de disponibilidad siguen en Agenda.
