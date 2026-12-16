# saas-C1: crear un cliente sin n8n

Estado: **plan aprobado 2026-12-15; código en la PR (punto B).** §1–§3 son el punto A tal como se presentó; §4–§6, lo decidido y lo hecho. Rama `saas/c1-client-without-n8n` desde staging `3d05391`. Solo staging.

## 1. Hechos

- **El único bloqueo duro está en la página de inicio.** `web/app/page.tsx` muestra «Conecta tu n8n para empezar» cuando el tenant no tiene ninguna conexión n8n activa. La creación de negocios (`createClientAction`) y sus menús (módulos, equipo, logo) solo existen en esa página. `createClient` en sí solo inserta `clients(tenant_id, name)`: no pide n8n.
- **En staging la conexión n8n de la agencia está inactiva** (el saneado la apaga). Por eso hoy no se puede crear un negocio en staging, y eso bloquea las pruebas del alta de WhatsApp (ES).
- **Al crear un negocio no se crea nada desde n8n.** Las sedes se crean a mano (`createSiteAction`). Sin una fila en `client_modules`, el módulo está apagado. La invitación con «Copiar enlace» ya existe (INV-1). `client_assistant_settings` nunca se siembra.
- **Lo que hoy solo nace de n8n:**
  - filas de `workflows` (sincronización);
  - `executions`, `conversation_turns` y `execution_llm_usage` (Costos IA);
  - conversaciones con clave de workflow, desde las APIs de máquina;
  - webhooks de handoff y mapeos por workflow;
  - tokens de máquina (`handoff_tokens.n8n_connection_id` es NOT NULL).
- **Un negocio sin n8n recibe sus conversaciones por la entrada nativa** (`inbox-channel:<cuenta>`). Para ese caso, el resolvedor de dueño, el Inbox, las tareas, la ficha y la respuesta directa (4A-2) ya funcionan.
- **Producción (solo lectura, 2026-12-15):** en el tenant de la agencia hay 1 conexión n8n activa. Gallery tiene 7 workflows, 1 sede y 5 miembros; Demos 1/1/2; MONTSERRAT_AI 2/1/1. No hay cuentas nativas.

## 2. Dónde el pedido no encaja

1. **«Su tenant».** Un negocio no tiene tenant propio: vive en el tenant de la agencia, como Gallery. El Dueño es un miembro con `member_client_id`, y en eso se apoya todo el modelo de acceso. Los tenants «X's workspace» son los espacios personales que se crean al registrarse. **Propuesta:** el negocio nuevo va en el tenant de la agencia. Un tenant por negocio sería otra pieza.
2. **«Los valores por defecto que necesita el motor».** El motor no puede responder a un cliente nuevo: en producción `engineAvailability` siempre dice que no (solo existe la sombra de Gallery), y en staging solo responde a los ids de `MAI_ENGINE_TEST_CLIENT_IDS`. Un negocio sin n8n queda con el interruptor en `'n8n'` por defecto: sus mensajes entran al Inbox, pero no responde ningún bot. **Propuesta:** sin migración, para un negocio sin n8n esto se muestra como «Responde tu equipo». Se crea un borrador de configuración (`core@1` + `barberia@1`, con el nombre del negocio), sin publicar. Publicarlo y encender el motor siguen siendo pasos del operador (fases 6 y 8).
3. **Los tokens de máquina** (Make, Zapier, integraciones externas) siguen necesitando una conexión n8n. Hacerlos independientes pide una migración. Queda fuera: el motor llama a sus herramientas por dentro, sin token.
4. **Los recordatorios de un contacto que todavía no tiene conversación** devuelven `no_workflow` y no quedan en el Inbox (`src/outbound/conversationRecord.ts:146`). Es el terreno de la 4A (recordatorio directo), que se trabaja en paralelo. No lo toco: se lo dejo anotado a la 4A.

## 3. Plan (una PR, sin migración)

**Crear el negocio** (`createClientAction` y un diálogo nuevo en el inicio):
1. Un nombre, y opcionalmente el correo del Dueño.
2. En una transacción:
   - el cliente;
   - los módulos `crm`, `inbox` y `scheduling` (sin `inbox`, la entrada nativa descarta los mensajes);
   - una sede **inactiva** con el nombre del negocio, `America/Bogota`, sin horario y una dirección de página derivada del nombre (con sufijo si ya existe). El Dueño completa los horarios y la activa: mientras está inactiva, no hay página pública ni citas;
   - el borrador de configuración del motor.
3. Si hay correo: la invitación del Dueño (`client_role` owner), con el enlace para copiar siempre visible. En staging no se envía correo.

**Pantallas** (un negocio es «con n8n» cuando tiene workflows; el dato se calcula, no se guarda):
- **Inicio:** sin conexión n8n se ve igual que con ella, sin «Conecta tu n8n». La tarjeta de n8n pasa a ser opcional: «Conectar n8n (solo para bots en n8n)».
- **Filas del inicio:** «Sin flujos asignados» se reemplaza por el estado de WhatsApp.
- **Navegación:**
  - el selector del encabezado y «Abrir espacio del negocio» llevan a su Inbox (o a sus módulos) cuando no tiene workflows;
  - el ítem de flujos se oculta para ese negocio;
  - `…/workflows/all/executions` sin workflows deja de redirigir a «Conecta tu n8n».
- **Textos:** se reescriben los que suponen un flujo:
  - estado vacío del Inbox;
  - tarjeta de salud del tablero de valor y su «revisa tus workflows»;
  - textos del interruptor del asistente («Volver a n8n», «el valor de siempre») cuando el negocio no tiene n8n.
- **Tablero de valor:** hoy cuenta solo las conversaciones que pertenecen al negocio por un workflow, así que uno nativo siempre muestra 0. Propuesta: contar también las de su propia cuenta nativa, que no tienen ambigüedad. Gallery no cambia hoy (0 cuentas nativas). **Es un cambio de regla de una métrica: pide tu OK.**

**Pruebas:**
- integración: crear con y sin correo (cliente, módulos, sede inactiva, borrador, invitación con enlace, sin correo en staging); un cliente con n8n sigue igual;
- happy-dom: inicio sin conexión n8n, filas, navegación y textos;
- tablero de valor: un negocio nativo cuenta sus conversaciones y uno con workflow da las mismas cifras.

**Producción, solo lectura:** un script que, para cada cliente de producción, ejecuta las consultas del tablero y del inicio con la regla vieja y con la nueva, y exige cifras idénticas (Gallery, Demos, MONTSERRAT_AI y el cliente por defecto). Se ejecuta con `default_transaction_read_only`.

**Fuera:** tokens de máquina sin n8n, registro de recordatorios (4A), Costos IA del motor, un tenant por negocio, publicar o encender el motor.

## 4. Decisiones del operador (2026-12-15)

1. Sí: el negocio nuevo va en el tenant de la agencia.
2. Sí: sede inactiva sin horario, y módulos CRM, Inbox y Agenda.
3. Sí: el tablero de valor cuenta las conversaciones de la cuenta nativa del negocio, con la prueba
   de cifras idénticas en producción (§6).
4. Sí al borrador del motor, pero sobre `core@2` y `barberia@2`, con «siempre tú» y la confirmación
   apagada, no sobre @1: ese es el estándar para todo negocio nuevo.

## 5. Tal como quedó (una PR, sin migración)

- **Crear negocio** (`src/saas/newBusiness.ts`, una transacción): cliente, módulos `crm` / `inbox` /
  `scheduling`, sede inactiva sin horario (dirección pública sacada del nombre, sin tildes, única
  también contra direcciones retiradas: `-2`, `-3`… si ya existe) y borrador del motor sin publicar
  (`core@2` + `barberia@2`, «tú», sin confirmación previa, saludo «Soy Mai, de {negocio}»). El borrador
  queda con dos avisos de validación esperados (textos propios y sede única de núcleo@2): se completan
  antes de publicar, en la fase 6.
- **Invitación del Dueño**: correo opcional en el mismo diálogo; usa la invitación de siempre
  (rol Dueño del negocio) y muestra el enlace copiable; si el correo no sale (staging), el enlace basta.
  Si la invitación falla, el negocio queda creado y el diálogo lo dice.
- **Inicio** (`web/app/page.tsx`): ya no exige n8n. Sin n8n en el tenant, la línea de n8n dice
  «Opcional: solo para bots que corren en n8n»; un negocio sin flujos muestra el estado de su WhatsApp
  en vez de «0 flujos», no se despliega, y su menú ofrece «Costos» en vez de flujos y ejecuciones.
- **Menú del negocio**: «Actividad de automatizaciones» se oculta si el negocio no tiene flujos; la
  página de flujos redirige al Inbox del negocio (o a Resultados si no tiene Inbox).
- **Tablero de valor**: cuenta la cuenta nativa (owner.ts `ownedUnambiguouslyBy`, que usa también el
  reconteo independiente); la tarjeta de salud de n8n no aparece si el negocio no tiene flujos.
- **Interruptor del asistente**: sin flujos, la opción «n8n» se llama «Sin bot: responde el equipo»
  (es lo que pasa de verdad: nadie responde por el negocio hasta que el motor esté disponible).
- **Textos**: Inbox, Contactos, Reseñas y el tablero ya no mencionan n8n.
- **Fuera de alcance, sin cambios**: tokens de máquina (necesitan una conexión de n8n), el motor en
  producción, los recordatorios por envío directo (4A) y el costo del motor en «Costos IA».

## 6. Pruebas

- Unitarias: direcciones, borrador `core@2`, menú, textos sin n8n, diálogo (happy-dom).
- Integración: creación completa en un tenant sin n8n, invitación (correo registrado, nunca enviado),
  inicio con y sin n8n, tablero con conversaciones nativas (cifras y reconteo coinciden), interruptor,
  redirección de flujos. Los clientes con n8n siguen igual en las mismas pruebas.
- Producción, solo lectura (2026-12-15, `scripts/saas/run-check.sh production c1-dashboard-parity`):
  0 conversaciones por cuenta nativa y 20/20 combinaciones negocio × ventana (todo, últimos 30 días)
  con Q3 y Q2d idénticas antes y después; Gallery 3253 turnos (todo) y 1678 (30 días). En staging la
  misma prueba marca distinto solo MONTSERRAT_AI, por sus 5 conversaciones del número de prueba 2.4:
  ese es el cambio buscado y demuestra que la prueba detecta diferencias.
- Producción: ningún negocio existente queda sin flujos (Demos 1, Gallery 7, MONTSERRAT_AI 2), así
  que ninguno ve las pantallas nuevas; solo los espacios personales sin n8n pierden «Conecta tu n8n».
