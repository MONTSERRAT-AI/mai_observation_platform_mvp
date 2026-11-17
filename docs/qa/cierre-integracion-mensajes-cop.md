# Cierre de validación — Mensajes y precios COP

## Estado

La revisión independiente de `ab1cf8c..a0d397e`, comunicada por BGTR, terminó sin regresiones bloqueantes identificadas. La comprobación manual de resultado desconocido mostró solo Copiar texto, sin una acción de reenvío. Se mantiene la decisión visual de restaurar los botones originales. Este seguimiento no modifica la implementación ni el diseño.

**La validación contra PostgreSQL permanece bloqueada.** No se debe presentar este lote como validado de extremo a extremo ni como listo para merge por CI: falta ejecutar las integraciones en una base local de pruebas existente y con el esquema adecuado.

## Diagnóstico del entorno existente

Se revisaron `README.md`, `docs/LOCAL_DEV.md`, `docker-compose.yml`, `test/integration/env.ts`, los procesos PostgreSQL y las ubicaciones temporales habituales, sin imprimir credenciales.

| Comprobación | Resultado |
| --- | --- |
| `TEST_DATABASE_URL`, solo metadatos no secretos | `127.0.0.1:5599/current_test` |
| Conexión a ese destino | `ECONNREFUSED`: no servicio escuchando |
| Docker: `docker ps -a --format '{{.Names}}\t{{.Status}}\t{{.Ports}}'` | Daemon/socket no disponible; no se pudo identificar un contenedor de pruebas |
| Servicio declarado por `docker-compose.yml` | PostgreSQL 16 en 5432; no declara el servicio de pruebas 5599 |
| `docs/LOCAL_DEV.md` | Describe `observability_dev` y menciona `observability_test`; no documenta el aprovisionamiento de `current_test` en 5599 |
| Procesos PostgreSQL y LaunchDaemons | Solo se identificó el servicio nativo `postgresql-18`, `/Library/PostgreSQL/18/data`, en 5432; no se encontró un servicio de pruebas 5599 |
| Sondeo de 5432 con las credenciales de prueba y `default_transaction_read_only=on` | Rechazo de autenticación, código `28P01`; no se llegó a consultar ni cambiar datos |
| Cluster temporal reutilizable | No encontrado en el repositorio ni en las ubicaciones temporales habituales inspeccionadas |

No se arrancó ni reconfiguró el servicio 5432, no se cambió `.env` ni `TEST_DATABASE_URL`, y no se usó una base remota. No se creó, restauró, borró ni migró ninguna base.

Para desbloquear hace falta identificar y recuperar el servicio/volumen de pruebas que contenía `current_test` en 5599, con el esquema de la rama. Si ya no existe, se requiere autorización específica para crear y migrar una nueva base local de pruebas. Cambiar simplemente el puerto a 5432 no identifica una base de pruebas ni resuelve el rechazo de autenticación. BGTR ya solicitó autorización específica al usuario para una base local descartable y sus migraciones; la respuesta está pendiente. No debe prepararse esa base hasta recibirla.

## Integraciones intentadas

Se ejecutó con Node **22.23.1**, `NODE_ENV=test` y el preloader que restringe `TEST_DATABASE_URL` a un host local. El comando no contiene credenciales:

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

Resultado: **19 pruebas intentadas, 0 aprobadas, 19 fallidas**, todas por `connect ECONNREFUSED 127.0.0.1:5599` al iniciar sus escenarios. No se alcanzaron las aserciones de base de datos. Esto confirma el bloqueo de infraestructura y no demuestra un fallo o un acierto del comportamiento de producto.

La cobertura seleccionada incluye aislamiento y conteos de Inbox, reclamación atómica del mismo mensaje fallido para reintento y exclusión de mensajes ya enviados, operaciones y API de Productos, y los siguientes casos nuevos de persistencia/lectura real:

- `12000`, `12.000` y `$12.000`, normalizados con el formato humano, deben guardarse y volver como `12000.00`.
- Editar a `12.000,50` debe persistir `12000.50` y mostrarse como `$12.000,50`.
- Números/cadenas decimales del contrato de API mantienen su valor; una edición sin precio o una ida/vuelta por el formulario no debe reinterpretarlo, incluidos centavos.

Las dos pruebas nuevas están en `test/integration/catalogCopInput.test.ts`; quedan preparadas pero **no aprobadas contra PostgreSQL**. Usan únicamente tenants sintéticos propios y los repositorios reales. No envían mensajes ni ejecutan migraciones.

## Verificaciones independientes

Se repitieron los casos de regresión sin base:

```sh
NODE_ENV=test node --import tsx --test \
  test/unit/inboxReliability.test.ts \
  test/unit/inboxPresent.test.ts \
  test/unit/inboxRedesignContract.test.ts \
  test/unit/inboxGrafitoContract.test.ts \
  test/unit/catalogCopActions.test.ts \
  test/unit/catalogCopInput.test.ts
```

Resultado: **41/41 aprobadas**. Mantienen cobertura de recuperación, aislamiento de borradores, resultado desconocido, búsqueda y flujo, y las acciones de creación/edición COP con persistencia simulada. Esa simulación no sustituye a las pruebas reales anteriores.

La comprobación de tipos de la nueva integración quedó aprobada con `tsc --noEmit`, usando una configuración temporal que extiende `web/tsconfig.json` e incluye exclusivamente ese archivo de prueba. Los controles originales y la implementación funcional permanecen sin cambios durante este seguimiento. No hubo push, PR, merge ni despliegue.
