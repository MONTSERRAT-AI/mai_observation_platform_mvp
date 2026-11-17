# Pipeline compacto integrado en la aplicación real

Rama `codex/pipeline-compacto`, creada desde `origin/main` conocido `ab1cf8c` y continuada con los siete commits de Mensajes/COP hasta `c3dcc5d`. Main no cambió. Las entregas anteriores y la restauración visual de los botones de Inbox siguen conservadas.

## Resultado

El diseño compacto está implementado en `PipelinePanel` y en la página autenticada `/clients/[clientId]/pipeline`. Utiliza el layout, AppSidebar, permisos, acciones, Agenda, Inbox y detalle de oportunidades existentes. No utiliza HTML de la maqueta, iframe, mocks de navegación ni un bypass de autenticación en la aplicación.

- Una superficie continua contiene cabecera, periodo, conversión, cinco etapas, filtros y ventas.
- Lista predeterminada; una preferencia explícita de Tablero se conserva. Móvil presenta una columna aunque exista esa preferencia de escritorio; al regresar a escritorio vuelve la preferencia. Entre 768 y 1000 px también se utiliza la lista para que las acciones quepan.
- Etapas, búsqueda, estado, pestaña y motivos de pérdida filtran solamente las ventas de abajo. Periodo, origen, campaña, anuncio y exclusión de datos de prueba determinan los agregados globales.
- Los filtros viven en la URL y reinician la página. La elección anterior de periodo se restaura únicamente cuando la URL no especifica otro. Ninguna etapa ni mes del fixture se convirtió en valor predeterminado del producto.
- La paginación filtra y ordena en servidor, con desempate por ID. La franja, pestañas, importes y motivos de pérdida cuentan el conjunto completo; no se calculan desde las diez filas visibles ni desde los anteriores límites de 500/200 filas. El tablero muestra las ventas de la página; el pie muestra su rango y total, y las etapas superiores filtran todo el listado.
- Se unificó el inicio mediante `COALESCE(lead_at, created_at)` y ventanas de negocio `[from,to)`. El recorrido conserva los timestamps reales, incluidas pérdidas y cancelaciones; no infiere etapas alcanzadas a partir del índice actual.
- Asistió conserva su condición de venta ganada. La muestra actual tiene 45 abiertas, 30 ganadas y 25 perdidas. La conversión usa las ventas que llegaron a pago y no el número que está actualmente en esa etapa.
- Valor reservado, Sin cobro registrado y Cobrado registrado tienen significados distintos. Una visita histórica puede contar sin aportar importe. Los valores no afirman una deuda. `payments.view` sigue controlando los importes por fila y `analytics.view` los agregados, independientemente.
- Los enlaces `?opp=` cargan un detalle autorizado separado de la página y de los filtros visibles.
- Recordar usa el mismo almacén vivo de Composer: añade el recordatorio sin sobrescribir texto ni intentos recuperables y evita repetirlo en clics sucesivos. Abre Inbox; no envía. Citas vencidas, canceladas o confirmadas no ofrecen Recordar. La confirmación y el cobro siguen usando sus acciones y destinos existentes.

## Ajuste posterior: misma superficie que Servicios

Por indicación del usuario se sustituyó el contenedor de tarjeta de Pipeline por `ModuleSurface`, el mismo componente utilizado en Servicios. Se cancela el margen del área de contenido y se elimina la tarjeta interior (borde, radio y sombra), de modo que Pipeline ocupa todo el ancho y alto disponible. El único desplazamiento vive dentro del contenido, con `min-height: 0`, para mantener accesibles el listado y su pie. El título reutiliza la escala de Servicios en móvil y escritorio.

Se contrastaron ambas superficies en el mismo viewport: x=211, y=53, ancho=1323 y alto=922; ambas dieron esas dimensiones y título de 24 px. Después se respetó la preferencia de barra superior del usuario. La revisión móvil final confirmó ancho de 360 px sin desbordamiento horizontal y título de 19,8 px con la preferencia Compacto existente. También se verificaron paginación conservando el periodo y el diálogo de filtros íntegro dentro de 800 px de alto. No se modificaron consultas, cifras, permisos ni acciones.

Para este ajuste visual se ejecutaron las 11 regresiones existentes de Pipeline/título, ESLint, tipos web incluidos en la compilación optimizada y `git diff --check`: todo aprobado. No fue necesario repetir integración de datos porque no cambió la lógica. La aplicación compilada quedó actualizada en el mismo localhost:3000 y con la misma base sintética.

Capturas vigentes de la superficie: [escritorio](pipeline-compacto/pipeline-superficie-completa-escritorio.jpg) y [móvil](pipeline-compacto/pipeline-superficie-completa-movil.jpg). Sustituyen a las capturas anteriores en cuanto al contenedor exterior; las anteriores conservan la evidencia funcional de la primera implementación.

La claridad operativa mejoró, pero no se afirma validación de usabilidad con recepción. La franja superior presenta estado actual y recorrido acumulado simultáneamente; esa lectura y los nombres Lead/Calificado siguen siendo puntos a contrastar con empleados poco técnicos antes de otro cambio de contenido.

## Cambios revisables

- `6b0223d`: consultas completas, fecha canónica, paginación y regresiones de base.
- `e37eec1`: interfaz compacta real, detalle, acciones y continuidad de borradores, con regresiones interactivas.
- El cierre añade el runner local, la siembra sintética, este informe y las capturas. No cambia los precios COP ni la visual restaurada del Inbox.

## Validación

- **1.830/1.830 unitarias** en el pase final de `npm run test:unit`.
- **58/58 integraciones seleccionadas**: `pipelineCompact`, `pipelineBoardReads`, `pipelinePaidStage`, `paymentsEngine`, `pipelineActions` y `pipelineRules`. La evidencia está en [integracion.tap](pipeline-compacto/integracion.tap).
- Tipos raíz y web, ESLint de los archivos web modificados, `git diff --check` y compilación optimizada aprobados. [Registro de compilación](pipeline-compacto/compilacion.txt).
- Las pruebas nuevas ejercitan 537 ventas, 237 pendientes, recorrido cancelado, límites de mes y zona horaria, páginas sin duplicados ni omisiones, valor reservado fuera de la primera página, detalle fuera de filtros, aislamiento, origen de la venta frente al del contacto y búsqueda por nombre/teléfono/usuario. También se verifican las cifras tras registrar y anular un cobro con el motor existente.
- Se sustituyeron las antiguas comprobaciones de texto fuente del layout por regresiones interactivas del componente real. Se conservan las pruebas puras del dominio. Las fechas fijas nuevas se comparan con ventanas explícitas o un reloj inyectado, con justificación en el guard existente.
- El pase inicial de unitarias bajo sandbox canceló 11 pruebas del transporte HTTP al no poder abrir sus servidores locales; el pase final autorizado con loopback aprobó todas. Se corrigieron los contratos de UI anteriores que ya no describían el diseño aprobado.

[Resumen JSON de verificaciones y dimensiones](pipeline-compacto/validacion.json).

## Capturas e interacción en la aplicación real

Las capturas se tomaron en Next con inicio de sesión normal y PostgreSQL local. Las dos vistas finales, general de escritorio y Reservó móvil, se capturaron después de arrancar la compilación optimizada; las demás documentan la revisión real previa con Next dev.

- [Escritorio final, 1440×900](pipeline-compacto/pipeline-1440-final.jpg).
- [Reservó escritorio](pipeline-compacto/pipeline-1440-reservo.jpg) y [Tablero](pipeline-compacto/pipeline-1440-tablero.jpg).
- [Reservó, 360×800](pipeline-compacto/pipeline-360-reservo.jpg).
- [Búsqueda móvil](pipeline-compacto/pipeline-360-busqueda.jpg), [Asistió móvil](pipeline-compacto/pipeline-360-asistio.jpg) y [foco en filtros](pipeline-compacto/pipeline-360-filtros-teclado.jpg).
- [390 px](pipeline-compacto/pipeline-390-asistio.jpg), [320 px](pipeline-compacto/pipeline-320-asistio.jpg) y [768 px](pipeline-compacto/pipeline-768-asistio.jpg).
- [Recordar en el Inbox real](pipeline-compacto/inbox-recordar-sin-sobrescribir.jpg): después de añadir texto nuevo y volver a pulsar Recordar, se conservó el texto y hubo exactamente un recordatorio. No se pulsó Enviar.

Se comprobó el alcance estable del resumen al buscar y cambiar de etapa, la búsqueda sin coincidencias, la retirada de chips y el foco del diálogo con Tab/Escape. También se recorrieron Agenda y Productos desde el sidebar real. Se verificó ausencia de desbordamiento horizontal a 320, 360, 390 y 768 px. No se probó un teclado físico móvil ni lector de pantalla real.

## Aplicación local disponible

[Pipeline del negocio sintético](http://localhost:3000/clients/5d070288-298e-40d0-88bb-5b278e06bb9b/pipeline?period=2026-11).

Cuenta **exclusiva de este entorno descartable**: `demo@montserrat.test`, contraseña `MontseLocal2026!`. No es una cuenta de producción. El navegador de la revisión ya inició sesión. Los puertos 4601 y 4603 siguen siendo las vistas aisladas anteriores; el puerto **3000** es ahora la aplicación completa.

Se creó un cluster nuevo con PostgreSQL 18.1 instalado en este Mac, en un directorio privado bajo `/private/tmp/montserrat-local-ui-*`, con rol, contraseña, puerto y base únicos. Se verificaron la base, el directorio y la escucha exclusiva en loopback. Se aplicaron las 90 migraciones existentes solamente allí; no hay migraciones nuevas ni modificaciones de esquema de producción.

El cluster permanece activo deliberadamente para que la aplicación siga disponible. Sus credenciales están únicamente en un archivo privado de modo 600 dentro de un directorio 700. `.env` no se modificó. El runner limita las variables heredadas, anula los conectores configurados en los archivos de entorno y utiliza únicamente los valores locales generados. No se inicia el worker. El conector sintético apunta a loopback deshabilitado y no hay webhooks reales. El correo queda en modo de prueba.

Reproducción desde la raíz, sin utilizar la base configurada del proyecto:

```sh
python3 scripts/local-ui.py prepare
# Usar la ruta state.json que imprime el comando, nunca copiar su contenido.
UI_STATE=/private/tmp/montserrat-local-ui-.../state.json
python3 scripts/local-ui.py run "$UI_STATE" node --import tsx test/dev/seedLocalApp.ts
python3 scripts/local-ui.py run "$UI_STATE" env NODE_ENV=production npm run web:build
python3 scripts/local-ui.py run "$UI_STATE" env NODE_ENV=production npm --prefix web run start -- --hostname 127.0.0.1 --port 3000
```

El runner actual requiere PostgreSQL en `/Library/PostgreSQL/18/bin` y Node 22.23.1 instalado con nvm en este Mac. La siembra rechaza una base ajena al cluster descartable y una segunda creación de la misma cuenta para evitar duplicados. Para reiniciar el entorno existente se ejecuta solo el último comando con su state.json. Para eliminarlo, primero detener el servidor web y luego ejecutar `python3 scripts/local-ui.py stop "$UI_STATE"`; el runner valida su marcador y su identidad antes de eliminar únicamente ese cluster.

No se enviaron mensajes ni correos reales, ni se registraron reservas o pagos de producción. La prueba de cobros es exclusivamente sintética. No hubo push, PR, merge remoto ni despliegue. `.claude/`, sus worktrees, `.design-preview/` y `AUDITORIA-DATOS-GALLERY.md` se conservaron.
