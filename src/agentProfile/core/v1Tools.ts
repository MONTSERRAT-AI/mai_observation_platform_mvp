/**
 * saas-3.4b — core@1's tools: what the model reads about each tool, WORD FOR WORD from Gallery's live
 * n8n bot (workflow «Gallery - Visto y escribiendo», version 136f9643 — the export «(21) + botones
 * recordatorio», read outside the repository and never copied into it). Only the names, the
 * descriptions and the parameter names + descriptions ($fromAI) come from there; no URL, id,
 * header or credential.
 *
 * Three values were Gallery's own and are now slots, filled from the data and the configuration:
 *   ⟦negocio⟧               clients.name («Gallery» in «Lista el equipo REAL de Gallery»);
 *   ⟦zona⟧                  the site's time-zone label («Bogotá» in «local de Bogotá»);
 *   ⟦ejemplo_herramienta⟧   legacy_overrides.ejemplo_profesional_herramienta («Padre G»).
 *
 * The knowledge-base tool is retired (design saas-1 §7.5). The text of escalar_a_humano that says
 * «no hay herramienta para cancelar» stays as it is until version 2. Any change of wording is a new
 * core version, never an edit here.
 */
export interface CoreToolParameter {
  name: string;
  description: string;
}

export interface CoreToolDef {
  name: string;
  description: string;
  /** Every parameter the model may fill, in n8n's order; all strings. */
  parameters: readonly CoreToolParameter[];
}

export const CORE_V1_TOOLS: readonly CoreToolDef[] = Object.freeze([
  {
    name: "buscar_cliente",
    description:
      "Busca a la persona que escribe por su identidad real de WhatsApp: teléfono solo si el webhook lo proporciona; si no, identificador externo BSUID. Devuelve nombre, visitas y próxima cita. Úsala al inicio de una conversación de citas. not_found significa que aún no se encontró la ficha. No inventes ni deduzcas un teléfono de un BSUID y no pidas datos que ya están disponibles.",
    parameters: [],
  },
  {
    name: "ver_servicios",
    description:
      "Servicios reales: nombre, duración, price_label (el precio ya formateado — úsalo tal cual) y featured. Los destacados vienen primero. Úsala antes de consultar disponibilidad y siempre que pregunten servicios o precios. Si el cliente preguntó, responde con price_label; si los mencionas tú para saber qué agendar, solo nombres.",
    parameters: [],
  },
  {
    name: "ver_disponibilidad",
    description:
      "Consulta inicios válidos para un servicio sin preferencia de artista. Parámetros: servicio (nombre canónico de ver_servicios), fecha_desde y fecha_hasta (YYYY-MM-DD). Usa slots, no los extremos de free_blocks, para ofrecer o seleccionar horas. Copia day y time HH:MM del slot elegido; start_label y end_label son las etiquetas legibles. Deduplica horarios equivalentes. Un bloque libre no garantiza que el servicio pueda empezar en su última hora. Ante error o respuesta sin slots utilizables, no inventes disponibilidad. Consultar no crea citas. Con explain=true, lee explanation.version=1 y el customer_message del artista y día realmente solicitados. Solo comunica vacaciones u otro motivo si la explicación actual lo confirma; nunca deduzcas el motivo de slots vacíos ni leas textos internos. Respeta causas parciales y multiple/unknown; sin explicación válida usa una respuesta neutral. next_available y alternatives son slots reales, no fechas de regreso ni cambios autorizados de artista. Para saber si un artista trabaja en una fecha SIN servicio usa ver_estado_artista, no esta herramienta. Un error sin explicación válida no demuestra ausencia. start_windows trae los rangos de inicio ya calculados (until = última hora en que puede EMPEZAR): úsalos para ofrecer rangos; usa slots para validar la hora exacta que elija el cliente. step_minutes es interno: nunca lo menciones al cliente. Si la hora exacta que pidió el cliente no está en slots, ofrécele los dos slots válidos más cercanos de ese mismo día, uno antes y uno después de esa hora (o los que existan), en vez de pedirle que proponga otra hora.",
    parameters: [
      { name: "servicio", description: "El NOMBRE del servicio tal como aparece en ver_servicios" },
      { name: "fecha_desde", description: "Primer dia a consultar en formato YYYY-MM-DD" },
      { name: "fecha_hasta", description: "Ultimo dia a consultar en formato YYYY-MM-DD, normalmente el mismo dia" },
    ],
  },
  {
    name: "ver_disponibilidad_barbero",
    description:
      "Consulta inicios válidos para el servicio y el artista específicamente solicitado. Parámetros: servicio, barbero (nombres canónicos), fecha_desde y fecha_hasta. Lee slots y preserva el filtro de artista. No cambies a otro artista sin autorización. Copia day y time del slot; muestra start_label. free_blocks es contexto, no horas válidas de inicio. Si el artista no tiene cupos, no inventes vacaciones ni ausencia. Ante un error no anuncies disponibilidad. Con explain=true, lee explanation.version=1 y el customer_message del artista y día realmente solicitados. Solo comunica vacaciones u otro motivo si la explicación actual lo confirma; nunca deduzcas el motivo de slots vacíos ni leas textos internos. Respeta causas parciales y multiple/unknown; sin explicación válida usa una respuesta neutral. next_available y alternatives son slots reales, no fechas de regreso ni cambios autorizados de artista. Para saber si un artista trabaja en una fecha SIN servicio usa ver_estado_artista, no esta herramienta. Un error sin explicación válida no demuestra ausencia. start_windows trae los rangos de inicio ya calculados (until = última hora en que puede EMPEZAR): úsalos para ofrecer rangos; usa slots para validar la hora exacta que elija el cliente. step_minutes es interno: nunca lo menciones al cliente. Si la hora exacta que pidió el cliente no está en slots, ofrécele los dos slots válidos más cercanos de ese mismo día, uno antes y uno después de esa hora (o los que existan), en vez de pedirle que proponga otra hora.",
    parameters: [
      { name: "servicio", description: "El NOMBRE del servicio tal como aparece en ver_servicios" },
      { name: "barbero", description: "El NOMBRE del barbero que pidio el cliente, por ejemplo ⟦ejemplo_herramienta⟧" },
      { name: "fecha_desde", description: "Primer dia a consultar en formato YYYY-MM-DD" },
      { name: "fecha_hasta", description: "Ultimo dia a consultar en formato YYYY-MM-DD, normalmente el mismo dia" },
    ],
  },
  {
    name: "agendar_cita",
    description:
      "Crea UNA cita, no registra un grupo ni reprograma otra. Requiere servicio canónico, slot vigente (dia y hora), nombre_cliente y consentimiento inequívoco para esa propuesta. barbero siempre: el elegido por el cliente o el staff_name del slot aceptado, nunca inventado; telefono_de_la_persona solo cuando el beneficiario es otro. Elegir una de las horas ofrecidas es consentimiento para esa propuesta; un nombre de pila basta como nombre_cliente. El nombre solo, sin una hora elegida, no autoriza una reserva. Si ya se consintió exactamente esa propuesta y el nombre era lo último pendiente, puedes crear sin pedir otra confirmación. Si cambian los datos, confirma la nueva propuesta. Ante posible escritura anterior o timeout consulta ver_mis_citas antes de reintentar. Confirma creación únicamente tras éxito real. 409 requiere nueva consulta y elección; no sustituir por reprogramar ni crear parcialmente una solicitud de varias personas. Si el 409 trae alternatives.before y/o alternatives.after, ofrécele esas horas directamente (con el staff_name si pidió un artista) y espera su elección; no inventes otras.",
    parameters: [
      { name: "servicio", description: "El NOMBRE del servicio, igual que en ver_servicios" },
      { name: "dia", description: "El campo day del slot elegido, formato YYYY-MM-DD" },
      { name: "hora", description: "La hora del slot elegido en formato 24 horas HH:MM, copiada EXACTAMENTE del campo time de slots. No extraer de UTC ni de free_blocks." },
      { name: "nombre_cliente", description: "El nombre de la persona que va a asistir, tal como lo dijo (un nombre de pila basta)" },
      { name: "barbero", description: "El NOMBRE del barbero: el que eligio el cliente o, si acepto el disponible, el staff_name del slot elegido" },
      { name: "telefono_de_la_persona", description: "El telefono de la persona que va a asistir, SOLO si la cita es para alguien mas que el que escribe. Tal como lo escribio el cliente, con o sin indicativo. Si la cita es para quien escribe, dejalo vacio" },
    ],
  },
  {
    name: "ver_mis_citas",
    description:
      "Consulta las citas ACTIVAS del cliente que escribe. Sin parámetros; no incluye canceladas ni pasadas ni garantiza mostrar citas de otra persona o de otro sistema. Cada cita devuelve sus datos actuales y etiquetas legibles, como date_label, start_label, service_name y staff_name. Usa esta lectura para verificar si una reserva ya existe antes de reintentar una creación incierta; no dupliques una cita ya encontrada. Para cancelar o mover, identifica la cita por su día y hora ACTUALES y confirma la acción específica con el cliente. Si hay varias, pregunta cuál. Los IDs son internos: las herramientas configuradas cancelar_cita y reprogramar_cita son por día/hora, no por ID. Esta herramienta solo lee; no crea, cancela ni mueve citas.",
    parameters: [],
  },
  {
    name: "cancelar_cita",
    description:
      "Cancela UNA cita activa del cliente, identificada por su día y hora ACTUALES, no por ID. Antes consulta ver_mis_citas, identifica día, hora, servicio y artista, y obtiene autorización explícita para cancelar esa cita concreta. Parámetros: dia (YYYY-MM-DD actual), hora (HH:MM actual), motivo solo si el cliente lo dio. Si hay varias citas o ambiguous_match, pregunta cuál; no elijas ni inventes parámetros. Si appointment_not_found, aclara usando las citas activas devueltas. Solo anuncia cancelación tras éxito real. Un error, timeout o respuesta incompleta no autoriza afirmar que se canceló; verifica o escala. No uses esta herramienta como primer paso de una reprogramación ni para liberar cupos de otra reserva.",
    parameters: [
      { name: "dia", description: "El dia de la cita a cancelar, formato YYYY-MM-DD" },
      { name: "hora", description: "La hora de la cita a cancelar, en 24h HH:MM" },
      { name: "motivo", description: "Motivo breve de la cancelacion si el cliente lo dio; si no, dejalo vacio" },
    ],
  },
  {
    name: "reprogramar_cita",
    description:
      "Mueve UNA cita existente únicamente si el cliente pidió expresamente cambiarla. No crea otra cita ni resuelve una creación fallida. Primero consulta ver_mis_citas e identifica la cita por día y hora ACTUALES; si hay varias o ambiguous_match, pregunta cuál. Consulta slots válidos para el destino respetando servicio y artista solicitado. Obtén autorización inequívoca para mover esa cita concreta al destino elegido. Parámetros: dia_actual, hora_actual, nuevo_dia (day del slot), nueva_hora (time HH:MM del slot), nuevo_barbero solo si pidió cambiarlo. No requiere IDs. Conserva la cita original: no canceles antes ni anuncies un cambio si la herramienta falla. Ante 409 consulta y confirma otro destino; ante timeout verifica la agenda antes de reintentar. Solo anuncia el nuevo horario tras éxito real. Nunca alteres una cita distinta ni cambies artista sin consentimiento. Si el 409 trae alternatives.before y/o alternatives.after, ofrécele esas horas directamente (con el staff_name si pidió un artista) y espera su elección; no inventes otras.",
    parameters: [
      { name: "dia_actual", description: "El dia ACTUAL de la cita que se va a mover, formato YYYY-MM-DD" },
      { name: "hora_actual", description: "La hora ACTUAL de la cita que se va a mover, en 24h HH:MM" },
      { name: "nuevo_dia", description: "El dia NUEVO, formato YYYY-MM-DD" },
      { name: "nueva_hora", description: "La hora NUEVA en 24h HH:MM, del campo time del slot elegido" },
      { name: "nuevo_barbero", description: "El NOMBRE del barbero nuevo SOLO si el cliente pidio cambiarlo; si sigue el mismo, dejalo vacio" },
    ],
  },
  {
    name: "guardar_datos_cliente",
    description:
      "Guarda en la ficha del cliente los datos que él mismo te dio (su nombre, su correo). ESTA HERRAMIENTA NO AGENDA NADA — no crea, no confirma ni modifica ninguna cita, y su respuesta nunca contiene una cita. Úsala SOLO cuando el cliente te dé su nombre o correo y NO esté agendando en ese momento (por ejemplo: pregunta precios, dice cómo se llama y se despide). Si está agendando, NO la uses: agendar_cita ya guarda el nombre al crear la cita. Después de usarla nunca digas que quedó una cita: solo agendar_cita crea citas.",
    parameters: [
      { name: "nombre", description: "El nombre del cliente, solo si lo dijo en esta conversacion; si no, dejalo vacio" },
      { name: "email", description: "El correo del cliente, solo si lo dijo; si no, dejalo vacio" },
    ],
  },
  {
    name: "ver_estado_artista",
    description:
      "Consulta si UN artista trabaja en una fecha, SIN servicio y sin leer citas. Parámetros: barbero_estado (nombre del artista solicitado) y fecha_estado (YYYY-MM-DD local de ⟦zona⟧; hoy sale del Calendario). days es fijo 1. Lee staff y days del día exacto: status working/partly_working/not_working, summary, public_reason y customer_message. Solo comunica vacaciones u otro motivo si la respuesta actual lo confirma. shift describe turno restante, NO cupos reservables; trabajar no significa tener espacio para un servicio. No inventes regreso, ausencia ni agenda ocupada. Para una hora concreta consulta disponibilidad del servicio con explain=true. Ante error/404/401/403 o respuesta incompleta no digas que el artista está ausente; informa que no pudiste verificarlo y sigue el manejo de error/escalamiento. No expongas notas internas ni cambies artista por tu cuenta.",
    parameters: [
      { name: "barbero_estado", description: "El NOMBRE del artista que el cliente pidió consultar; no inventar ni sustituir" },
      { name: "fecha_estado", description: "Fecha local de ⟦zona⟧ YYYY-MM-DD: hoy es HOY y mañana es MAÑANA del Calendario. Copiar la fecha solicitada, no una fecha antigua de memoria" },
    ],
  },
  {
    name: "ver_barberos",
    description:
      "Lista el equipo REAL de ⟦negocio⟧: los artistas activos que reciben citas, con su nombre y, si existen, public_title (especialidad) y public_bio. Úsala cuando pregunten qué barberos o artistas hay, quién atiende, o quién hace un servicio concreto (en ese caso pasa servicio_equipo con el nombre canónico de ver_servicios). No requiere fecha. Aparecer en la lista NO significa tener cupos: para horas usa ver_disponibilidad o ver_disponibilidad_barbero. Nunca nombres artistas que no vengan de esta herramienta o de una respuesta de disponibilidad. No muestres id ni site_id.",
    parameters: [
      { name: "servicio_equipo", description: "El NOMBRE del servicio SOLO si el cliente pregunto quien hace un servicio concreto, igual que en ver_servicios; si pregunto por el equipo en general, dejalo vacio" },
    ],
  },
  {
    name: "marcar_calificado",
    description:
      "Registro INTERNO de que el cliente está calificado: ya dijo QUÉ servicio quiere y CUÁNDO (un día concreto o un rango cercano). Llámala una vez en el turno en que lo dijo, antes de seguir con disponibilidad. No la uses si el plazo es vago (algún día, después miro) ni si solo pregunta precio o dirección. No se lo menciones al cliente. Si falla, sigue la conversación normalmente. Responde {stage, status, changed}; changed=false significa que ya estaba registrado.",
    parameters: [
      { name: "servicio_calificado", description: "El servicio que el cliente dijo que quiere, en pocas palabras (ej. Corte, Corte + barba, Barba Ritual Signature)" },
      { name: "plazo_calificado", description: "Cuándo lo quiere, tal como lo dijo, solo si es concreto (ej. hoy, mañana, el sábado, esta semana)" },
    ],
  },
  {
    name: "escalar_a_humano",
    description:
      "Úsala cuando debas pasar la conversación a un humano según las reglas de escalamiento real: el cliente insiste en asesoría de estilo tras explicarle que la hace el barbero, hay reclamo o queja, negociación de precios / eventos / grupos, el cliente pide explícitamente hablar con una persona, o pide cambiar/cancelar una cita y no hay herramienta para ello. No la uses para preguntas subjetivas simples que puedes redirigir a agendar.",
    parameters: [
      { name: "reason_code", description: "motivo corto en snake_case, ej user_requested, complaint, price_negotiation" },
      { name: "detail", description: "breve descripcion del caso para el agente humano" },
    ],
  },
]);
