# Cierre de validación — Mensajes y precios COP

## Resultado final

**La validación pendiente quedó resuelta: 19/19 integraciones seleccionadas aprobadas, 0 fallidas, 0 omitidas.** Se ejecutaron sobre PostgreSQL **18.1**, en un cluster local nuevo y descartable autorizado expresamente por el usuario. También se repitieron **41/41 regresiones sin base**, aprobadas.

Código probado: `36e22ca3c9fec345f9858322e54147f928162ce3`, rama `codex/mensajes-confiables-cop`. No hicieron falta correcciones de producto ni de migraciones. Se mantiene la apariencia original de los botones de `a0d397e`.

La revisión independiente de `ab1cf8c..a0d397e`, comunicada por BGTR, terminó sin regresiones bloqueantes identificadas. La comprobación manual de resultado desconocido mostró solo Copiar texto, sin una acción de reenvío.

Evidencia del resultado:

- [Salida TAP de las 19 integraciones](evidence/mensajes-cop-integracion.tap).
- [Identidad, esquema y limpieza del entorno](evidence/mensajes-cop-integracion.json).

## Aislamiento verificado antes de migrar

El usuario autorizó crear una base PostgreSQL local descartable y aplicar migraciones **solo allí**. Se usaron los binarios oficiales ya instalados en `/Library/PostgreSQL/18/bin`, sin arrancar Docker ni cambiar el servicio nativo de 5432.

| Comprobación | Valor verificado |
| --- | --- |
| Host y direcciones de escucha | Solo `127.0.0.1` |
| Puerto libre asignado al nuevo cluster | `50696`, distinto de 5432 |
| Base nueva | `montserrat_uiux_test_e5bc2c35` |
| Directorio nuevo del cluster | `/private/tmp/montserrat-uiux-test-9mt5zhxa/data` |
| Identidad local | `current_database()`, puerto, `listen_addresses` y `data_directory` coincidieron con el destino recién creado |
| Tablas de usuario antes de migrar | `0` |
| Protección y autenticación | Directorio privado y credenciales efímeras; autenticación SCRAM. Sin imprimir credenciales |
| Configuración de la app | `.env` y demás archivos de configuración sin cambios; conexión y claves sintéticas solo en el entorno de los procesos hijos |

La comprobación de identidad se realizó después de crear la base y **antes** de ejecutar el migrador. No se reutilizaron directorios, volúmenes, bases ni roles de otro cluster. Ningún comando de este entorno apuntó a 5432 ni a una base remota.

## Aprovisionamiento y esquema

El ejecutor temporal seleccionó un puerto libre mediante un socket de loopback y creó un directorio con `mkdtemp`. Los siguientes comandos resumen la ejecución; las variables son las del ejecutor, sin valores secretos. `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `DATABASE_URL` y `TEST_DATABASE_URL` se transmitieron únicamente a los comandos hijos.

```sh
/Library/PostgreSQL/18/bin/initdb -D "$QA_DATA" -U "$QA_ROLE" \
  --pwfile "$QA_PASSWORD_FILE" \
  --auth-local=scram-sha-256 --auth-host=scram-sha-256 \
  --encoding=UTF8 --locale=C

/Library/PostgreSQL/18/bin/pg_ctl -D "$QA_DATA" -l "$QA_ROOT/postgres.log" \
  -o "-h 127.0.0.1 -p $QA_PORT -k $QA_SOCKET_DIR -c timezone=UTC" \
  -w -t 20 start

/Library/PostgreSQL/18/bin/createdb --maintenance-db=postgres "$QA_DATABASE"
```

Tras comprobar la identidad y la ausencia de tablas se aplicó el esquema de la rama, usando Node **22.23.1**, `NODE_ENV=test` y la conexión efímera del proceso:

```sh
~/.nvm/versions/node/v22.23.1/bin/node \
  node_modules/node-pg-migrate/bin/node-pg-migrate.js --tsx --no-verbose up
```

Resultado: **90 migraciones aplicadas**, última `1844000000000_outbound-scheduled`. Se verificó `pgmigrations` y la existencia de `products` y `conversations`. No se editaron migraciones ni fue necesario un arreglo del entorno o del esquema.

## Integraciones ejecutadas

```sh
NODE_ENV=test ~/.nvm/versions/node/v22.23.1/bin/node \
  --conditions=react-server \
  --experimental-test-module-mocks \
  --test-concurrency=1 \
  --import tsx \
  --import ./test/integration/env.ts \
  --test \
  test/integration/clientInbox.test.ts \
  test/integration/galleryIncidents.test.ts \
  test/integration/catalog.test.ts \
  test/integration/catalogCopInput.test.ts
```

`TEST_DATABASE_URL` fue sobreescrito únicamente para este proceso con el destino nuevo de loopback. El preloader volvió a verificar que el host fuera local. La ejecución tardó **1.886,161167 ms**: **19 pruebas, 19 aprobadas, 0 fallidas, 0 canceladas, 0 omitidas**.

La cobertura aprobada incluye aislamiento y conteos de Inbox, reclamación atómica del mismo mensaje fallido para reintento y exclusión de mensajes ya enviados, operaciones y API de Productos, y persistencia/lectura real de COP:

- `12000`, `12.000` y `$12.000` se normalizan como entrada humana y se guardan y leen como `12000.00`.
- La edición a `12.000,50` persiste `12000.50` y se presenta como `$12.000,50`.
- Los números y cadenas decimales del contrato de API mantienen su valor. Una edición sin precio o una ida/vuelta por el formulario no lo reinterpreta, incluidos los centavos.
- El catálogo mantiene su aislamiento por negocio, disponibilidad, búsqueda y gates de capacidad/módulo.

Las pruebas usan únicamente escenarios sintéticos y llamadas directas al código/API local. No se enviaron mensajes reales ni se hicieron reservas o cobros en servicios reales.

## Regresiones independientes

```sh
NODE_ENV=test node --import tsx --test \
  test/unit/inboxReliability.test.ts \
  test/unit/inboxPresent.test.ts \
  test/unit/inboxRedesignContract.test.ts \
  test/unit/inboxGrafitoContract.test.ts \
  test/unit/catalogCopActions.test.ts \
  test/unit/catalogCopInput.test.ts
```

Resultado: **41/41 aprobadas**, 0 fallidas u omitidas. Mantienen la cobertura de recuperación, aislamiento de borradores, resultado desconocido, búsqueda y flujo, y acciones COP con persistencia simulada. Esta vez esa cobertura está complementada por las 19 integraciones reales anteriores. La nueva prueba de integración también había aprobado tipos con las opciones de `web/tsconfig.json`.

## Parada y limpieza comprobadas

Al terminar las pruebas se verificaron **0 productos y 0 conversaciones** restantes. Solo quedaba el tenant base que crea la migración `1780900000000_tenant-aware-remodel`; el cluster completo se eliminó después.

```sh
/Library/PostgreSQL/18/bin/pg_ctl -D "$QA_DATA" -m fast -w -t 20 stop
/Library/PostgreSQL/18/bin/pg_ctl -D "$QA_DATA" status
```

La parada terminó correctamente; `status` devolvió **3**, sin servidor ejecutándose. Una conexión nueva al puerto 50696 devolvió `ECONNREFUSED`, confirmando que estaba cerrado. Tras verificar el marcador exclusivo del directorio temporal, se eliminaron **todo el cluster, sus datos, sus logs temporales y las credenciales efímeras**. También se eliminó el ejecutor temporal. No quedó un servicio de base de datos de esta validación funcionando.

Solo se conserva en el repositorio la evidencia sin secretos enlazada al principio y esta documentación. El PostgreSQL nativo, sus datos y los archivos `.env` no se modificaron. `.claude/`, sus worktrees, `.design-preview/` y `AUDITORIA-DATOS-GALLERY.md` siguen intactos.

## Antecedente del bloqueo — resuelto

La configuración previa apuntaba a `127.0.0.1:5599/current_test`, sin un servicio activo. Docker no estaba disponible y las credenciales de prueba no permitían identificar una base utilizable en el servicio nativo 5432 (`28P01` en un sondeo de solo lectura). El intento anterior de 19 pruebas falló al conectar, antes de preparar escenarios; no fue un fallo del producto.

Con la autorización posterior del usuario se preparó el entorno nuevo descrito arriba. Por tanto, el diagnóstico anterior ya **no** es un bloqueo pendiente de esta validación. Los resultados corresponden a las integraciones seleccionadas; no se afirma haber vuelto a ejecutar toda la suite del repositorio. No hubo push, PR, merge ni despliegue.
