# Guía del operador: rotar los secretos de n8n (2.8) y copiar las ejecuciones (2.9)

Para Juan Pablo. Se hace **en producción, después de la publicación** que lleva la migración
`1851600000000_handoff-webhook-rotation`. Nada de esto se hace desde un chat: los secretos se copian de
MAI a n8n con el portapapeles y no se pegan en ningún otro sitio.

Reglas que no cambian:
- En n8n solo se edita **un campo de un nodo de código** en cada workflow. No se activa ni se desactiva
  nada. Ninguno de los dos workflows tiene disparador de WhatsApp: su disparador es un nodo «Webhook»,
  así que guardarlos no toca la suscripción de Meta (comprobado en las exportaciones del 27 de noviembre).
- No se toca el workflow del bot («Gallery - Visto y escribiendo»).

---

## A. Secreto de respuestas humanas (Inbox → n8n)

**Dónde vive cada lado**

| | Dónde |
|---|---|
| MAI | Gallery → Configuración de flujos → «Gallery - Visto y escribiendo» → tarjeta **«Respuestas humanas»** (`/clients/<Gallery>/workflows/QgFYQ30VWaup56zH/conversations/settings`) |
| n8n | Workflow **«Gallery Handoff - (Exchange 4) Oficial»** (id `n8aWOcGitH4xWtHy`) → nodo de código **«Verificar firma HMAC»** → campo **JavaScript**, línea 6: `const SHARED_SECRET = 'whs_…';` |

**Por qué hay un hueco de segundos.** El nodo de n8n acepta una sola firma, así que no puede haber
24 horas en que valgan las dos claves, como en el recordatorio. Por eso la rotación va en dos pasos:
MAI prepara la clave nueva sin usarla, tú la dejas pegada en n8n sin guardar, y luego activas en MAI y
guardas en n8n uno detrás del otro.

### A1. Antes de empezar: un momento tranquilo

Rota solo si **no hubo respuestas humanas en los últimos 30 minutos** en el Inbox de Gallery.

1. Abre la tarjeta «Respuestas humanas». Debe decir **«Respuestas humanas en los últimos 30 minutos: 0»**.
2. Si prefieres comprobarlo en la base (solo lectura, solo conteos):

   ```sql
   BEGIN READ ONLY;
   SELECT count(*) FILTER (WHERE m.occurred_at > now() - interval '30 minutes') AS ultimos_30_min,
          max(m.occurred_at) AS la_ultima
     FROM handoff_messages m
     JOIN conversations c ON c.id = m.conversation_id AND c.tenant_id = m.tenant_id
    WHERE c.n8n_workflow_id = 'QgFYQ30VWaup56zH' AND m.sender = 'human_agent';
   SELECT count(*) AS en_modo_humano_ahora
     FROM conversations WHERE n8n_workflow_id = 'QgFYQ30VWaup56zH' AND mode = 'human';
   ROLLBACK;
   ```

   `ultimos_30_min` debe ser 0. Si `en_modo_humano_ahora` es mayor que 1 (tu propia conversación de la
   prueba cuenta), alguien del equipo podría estar a punto de escribir: espera o avísales.
3. Para la prueba del final, **escríbele tú a Gallery desde tu teléfono** («hola, prueba»). Así se abre
   la ventana de 24 horas de WhatsApp y podrás recibir la respuesta humana. El bot te contestará; no pasa
   nada.

### A2. Preparar la clave nueva (MAI sigue firmando con la actual)

1. En la tarjeta «Respuestas humanas», pulsa **«Preparar clave nueva»**.
2. Aparece la clave nueva (empieza por `whs_`) con el aviso «todavía NO está activa». Pulsa **«Copiar»**.
   Se muestra una sola vez; si la pierdes, pulsa «Preparar otra clave».
3. Deja esa pestaña abierta.

### A3. Dejarla pegada en n8n, sin guardar

1. En n8n abre **«Gallery Handoff - (Exchange 4) Oficial»**. No toques el interruptor de activo.
2. Abre el nodo **«Verificar firma HMAC»**.
3. En la línea 6, reemplaza **solo el texto entre las comillas** de `const SHARED_SECRET = '…';` por la
   clave copiada. Sin espacios. Las comillas se quedan.
4. Cierra el nodo. **Todavía no guardes.**

### A4. El cambio (unos segundos)

1. En MAI, pulsa **«Activar clave nueva»**. Vuelve a mostrar las respuestas humanas de los últimos
   30 minutos; si no es 0, cancela y espera. Pulsa **«Activar ahora»**.
2. **Enseguida**, en n8n, guarda el workflow (Save, o Ctrl/Cmd + S). Si tu n8n muestra «Publish» en vez
   de guardar, usa «Publish»: es lo que aplica el cambio a la versión activa.
3. La tarjeta en MAI muestra «clave rotada el …».

### A5. Comprobarlo con tu propia conversación

1. En el Inbox de Gallery abre **tu** conversación y tómala.
2. Escribe una respuesta corta («prueba de rotación») y envíala.
3. Debe quedar **enviada** y llegarte al teléfono. En n8n, la última ejecución de «Gallery Handoff» pasa
   por «WhatsApp Send» y «Responder: sent».
4. Devuelve la conversación al bot.

### A6. Si algo falla

- **El mensaje queda en «No se envió.» con el código `INVALID_SIGNATURE`**: la clave de n8n no coincide
  con la de MAI. Nada salió por WhatsApp. Revisa lo pegado en la línea 6 (sin espacios, comillas
  completas) y guarda otra vez; después pulsa **«Reintentar»** en el mensaje.
- **No logras que coincidan**: en MAI pulsa **«Mostrar clave actual»**, cópiala, pégala en la línea 6 y
  guarda. Eso siempre deja los dos lados iguales. La clave vieja ya no existe en MAI: no se puede volver
  a ella.
- **Una respuesta del equipo cayó en el hueco**: queda visible como «No se envió.» con «Reintentar».
  Se reenvía el mismo mensaje (misma clave de idempotencia), no uno nuevo.
- **Falla con otro código** (por ejemplo `CHANNEL_POLICY`): no tiene que ver con la rotación. Es la
  ventana de 24 horas o Meta.

**Cuánto dura el hueco:** solo los segundos entre «Activar ahora» en MAI y guardar en n8n. No hay
solapamiento de 24 horas en este secreto.

---

## B. Secreto del destino del recordatorio (MAI → n8n)

**Dónde vive cada lado**

| | Dónde |
|---|---|
| MAI | Gallery → **«Envíos a otras apps»** → destino **`n8n_reminder_1h_before_appt_final_V2`** (el único con automatización) → **«Rotar clave»** |
| n8n | Workflow **«MAI · Recordatorio de cita (Gallery)»** (id `YDiSB1UqC5h8OSnJ`) → nodo de código **«Verify signature»** → campo **JavaScript**, línea 2: `const MAI_SECRET = 'whsec_…';` |

Este sí tiene **24 horas de solapamiento**: durante un día MAI firma cada aviso con la clave nueva y con
la anterior, y n8n acepta cualquiera de las dos. No hace falta un momento tranquilo.

1. En MAI, en el destino `n8n_reminder_1h_before_appt_final_V2`, pulsa **«Rotar clave»** y confirma.
   Copia la clave nueva (empieza por `whsec_`). Se muestra una sola vez.
2. En n8n abre **«MAI · Recordatorio de cita (Gallery)»** → nodo **«Verify signature»** → línea 2:
   reemplaza solo el texto entre comillas de `const MAI_SECRET = '…';`. Guarda. Hazlo **dentro de las
   24 horas**.
3. **Comprobar.** Durante el solapamiento cualquier prueba pasa, aunque lo pegado esté mal (n8n acepta la
   firma vieja). La comprobación real es **después de las 24 horas**:
   - pulsa **«Probar»** en el destino, sin plantilla ni número: un resultado **HTTP 422** quiere decir que
     n8n aceptó la firma y no envió nada (la prueba no trae mensaje de WhatsApp); **HTTP 401** quiere decir
     que n8n no tiene la clave nueva;
   - o, si hay una cita con recordatorio en ese rato, su envío en MAI debe quedar con HTTP 200.
4. **Si da 401 después de las 24 horas**: vuelve a pulsar «Rotar clave», pega la clave nueva en la línea
   2 y guarda. Hasta corregirlo, los recordatorios quedan rechazados y MAI no los envía dos veces.

Los otros tres destinos de Gallery que apuntan al mismo webhook (`n8n_reminders_1hour_before`,
`n8n_reminder_1h_before_prod`, `n8n_reminder_1h_before_final_prod`) no tienen automatización y su clave
no está en n8n. No envían nada. Puedes borrarlos o dejarlos: es tu decisión.

---

## C. Las exportaciones locales de n8n

En `n8n/exports/` (fuera de git, nunca se subió) hay tres exportaciones. Dos tienen el valor **viejo**
escrito en claro:
- «Gallery Handoff - (Exchange 4) Oficial (3).json» → el secreto viejo de respuestas humanas;
- «MAI · Recordatorio de cita (Gallery) (4).json» → el secreto viejo del recordatorio.

La del bot («Gallery - Visto y escribiendo (21).json») no tiene secretos en claro: solo nombra
credenciales que viven en n8n.

Después de que **las dos** rotaciones estén comprobadas:
1. Borra esas dos exportaciones (y cualquier copia en el Escritorio, Descargas o la papelera).
2. Si necesitas tener los workflows a mano, vuelve a exportarlos: tendrán el valor **nuevo**, así que
   trátalos igual que una contraseña y no los compartas.
3. Hasta la fase 7 (cuando esos dos receptores dejan de usarse), cada exportación nueva lleva un secreto
   vivo.

---

## D. Copia cifrada de las ejecuciones (2.9)

Es la copia del material de la repetición: las 7.029 ejecuciones de producción (143 MB), con cada
herramienta que llamó el bot. Se cifra dentro del proceso antes de escribir nada, y se guarda en R2.

**Variables**

| Variable | Qué es | Dónde |
|---|---|---|
| `EXECUTIONS_BACKUP_KEY` | Clave de la copia: 64 caracteres hexadecimales. **Sin ella la copia no se puede abrir.** | Railway → production → **Worker** |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` | Ya existen en el Worker de producción | — |
| `EXECUTIONS_BACKUP_BUCKET` (opcional) | Otro bucket, por ejemplo uno privado | Railway → production → Worker |
| `EXECUTIONS_BACKUP_R2_ACCESS_KEY_ID` / `EXECUTIONS_BACKUP_R2_SECRET_ACCESS_KEY` (opcionales) | Llaves de ese otro bucket, si son solo suyas | Railway → production → Worker |

**Pasos**
1. Genera la clave en tu computador y guárdala en tu gestor de contraseñas como «MAI · clave de la copia
   de ejecuciones»:
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
2. Pégala en Railway como `EXECUTIONS_BACKUP_KEY` en el Worker de producción. Guardar una variable
   reinicia el Worker unos segundos: hazlo en una hora tranquila.
3. Registra tu llave SSH en Railway, una sola vez: `railway ssh keys add` (o `railway ssh keys github`).
   Así la copia corre **dentro** del Worker y los datos sin cifrar nunca salen de la red de Railway.
4. Ensayo (no lee filas ni escribe nada):
   `railway ssh -e production -s Worker -- node dist/scripts/executionsBackup.js backup`
   Debe decir el número de filas, «key EXECUTIONS_BACKUP_KEY: ok (fingerprint xxxxxxxx)» y el destino.
5. Copia real:
   `railway ssh -e production -s Worker -- node dist/scripts/executionsBackup.js backup --execute`
   Guarda en tus notas la carpeta y las dos sumas sha256 que imprime. Al final lee la copia guardada otra
   vez y comprueba que es idéntica.
6. Verificación completa (descifra todo y cuenta filas, sin escribir nada):
   `railway ssh -e production -s Worker -- node dist/scripts/executionsBackup.js verify --from <carpeta>`

La herramienta nunca imprime filas, mensajes ni secretos: solo conteos, fechas, tamaños y sumas.

**Restaurar** (solo si hace falta): `restore --from <carpeta> --target-url <base> --execute`. Crea una
tabla nueva (`executions_restored` por defecto) en la base que digas, inserta todo en una sola
transacción y solo confirma si lo restaurado reproduce exactamente la suma de la copia. Nunca escribe en
`executions` ni sobre una tabla que ya existe.

**Ojo con el bucket.** `R2_BUCKET_NAME` es hoy el bucket de los logos, que se lee sin contraseña por su
dirección `r2.dev`. Ahí la copia queda protegida por el cifrado y por un nombre de carpeta aleatorio
imposible de adivinar (128 bits), no por el bucket. El `manifest.json` de al lado (conteos, fechas,
sumas, sin datos de clientes) también es legible para quien conozca la carpeta. Si prefieres un bucket
privado, créalo en R2 y pon `EXECUTIONS_BACKUP_BUCKET` (y sus llaves, si son solo suyas): no hace falta
cambiar código.
