/**
 * hooks-2 — every owner-facing word for the outbound feature, in one pure module (no React, no
 * server imports) so components never invent copy and tests can pin it. Spanish (Colombia), plain,
 * written for a business owner. Stable internal keys → Spanish labels.
 */
import type { DeliveryStatus, DeliveryView, DestinationStatus, OutboundEntity, OutboundFilterKey } from "./types";

/** The nav item + page title. «Automatizaciones» is already the SECTION that holds Flujos (n8n),
 *  Costos de IA and Reuniones, so this page gets its own plain name inside it. */
export const PAGE_LABEL = "Envíos a otras apps";
export const PAGE_SUMMARY = "Cuando algo pase en MAI, avisamos a tu automatización (n8n, Make, Zapier…).";

export const TAB_LABEL = { triggers: "Disparadores", destinations: "Destinos", deliveries: "Entregas" } as const;
export type OutboundTab = keyof typeof TAB_LABEL;
export const TAB_PARAM: Record<OutboundTab, string> = { triggers: "disparadores", destinations: "destinos", deliveries: "entregas" };

/** Event groups in the stepper, in display order. */
export const ENTITY_GROUP_LABEL: Record<OutboundEntity, string> = {
  appointment: "Citas",
  payment: "Pagos",
  conversation: "Conversaciones",
};
export const ENTITY_ORDER: readonly OutboundEntity[] = ["appointment", "payment", "conversation"];
/** hooks-3: scheduled triggers («N minutos antes / después de …»). */
export const SCHEDULED_GROUP_LABEL = "Programados";
export const SCHEDULED_CARD = {
  label: "Un tiempo antes o después de una cita",
  description: "Recordatorios antes de la cita o seguimientos después de que se completa.",
} as const;

export const SCHEDULE_COPY = {
  howLong: "¿Cuánto tiempo?",
  amountLabel: "Cantidad",
  unitLabel: "Unidad",
  momentLabel: "Momento",
  moreOptions: "Más opciones",
  skipLate: "No enviar si la cita se reservó después de ese momento",
  skipLateHint: "Así, quien reserva 20 minutos antes no recibe «tu cita es en una hora».",
  quiet: "No enviar de noche (horario de silencio)",
  quietFrom: "Desde",
  quietTo: "Hasta",
  quietMode: "Si cae en ese horario",
  quietDefer: "Enviarlo cuando termine",
  quietSkip: "No enviarlo",
  quietHint: "En la zona horaria de tu sede.",
  nextSend: "próximo envío",
  noUpcoming: "sin envíos próximos",
} as const;

/** "60 min antes" / "2 h después" — the list row's short timing. */
export function shortOffset(offsetMinutes: number): string {
  const abs = Math.abs(offsetMinutes);
  const amount = abs % 1440 === 0 ? `${abs / 1440} ${abs === 1440 ? "día" : "días"}` : abs % 60 === 0 && abs >= 120 ? `${abs / 60} h` : `${abs} min`;
  return `${amount} ${offsetMinutes < 0 ? "antes" : "después"}`;
}

export const PRESETS_COPY = {
  entry: "Usar una plantilla",
  title: "Plantillas listas",
  summary: "Empieza con una automatización ya configurada. Solo eliges el destino y pegas tu plantilla de WhatsApp aprobada.",
  use: "Usar esta plantilla",
  back: "Volver",
  loadError: "No se pudieron cargar las plantillas.",
} as const;

export const WHATSAPP_COPY = {
  intro: "Pega el texto tal como lo aprobó Meta. MAI llena las variables y tu automatización lo envía.",
  add: "Agregar mensaje de WhatsApp",
  addHint: "Tu automatización recibe el mensaje listo para enviar a WhatsApp, sin calcular nada.",
  remove: "Quitar mensaje",
  name: "Nombre de la plantilla",
  nameHint: "Exactamente como aparece en Meta (minúsculas y guiones bajos).",
  language: "Idioma",
  header: "Encabezado",
  headerHint: "Solo para la vista previa; no se envía.",
  body: "Texto aprobado",
  bodyHint: "Las variables se escriben {{1}}, {{2}}…",
  variables: "Variables",
  noVariables: "El texto no tiene variables.",
  field: "Dato",
  fallback: "Si está vacío",
  fallbackPlaceholder: "No enviar",
  fallbackHint: "Sin valor por defecto, el mensaje no se envía cuando el dato falta.",
  pickField: "Elige un dato",
  buttons: "Respuestas rápidas",
  buttonsHint: "Una por botón, en el orden de la plantilla. Puedes usar {appointment.id} y {contact.id}.",
  addButton: "Agregar botón",
  removeButton: "Quitar",
  buttonLabel: (n: number) => `Botón ${n}`,
  preview: "Vista previa",
  previewEmpty: "Pega el texto para ver cómo queda.",
  previewSample: "Con datos reales del próximo envío. No se envía nada.",
  previewNotSent: "Para este cliente no se enviaría:",
  testPhone: "Tu número de WhatsApp",
  testPhoneHint: "La prueba llega a este número con datos de ejemplo. Nunca uses el de un cliente.",
} as const;

/** WA-1 — the step with templates read from Meta, the settings card and the review state. */
export const WA_META_COPY = {
  // step
  connectTitle: "Conecta WhatsApp para elegir tus plantillas aprobadas",
  connectBody: "MAI lee tus plantillas aprobadas en Meta y llena el nombre, el idioma, el texto y los botones por ti.",
  connectCta: "Conectar WhatsApp",
  manualCta: "Configurar a mano",
  pickTitle: "Elige una plantilla aprobada",
  previewEmpty: "Elige una plantilla y completa los datos para ver cómo queda.",
  search: "Buscar plantilla",
  searchPlaceholder: "Nombre de la plantilla",
  refresh: "Actualizar desde Meta",
  refreshing: "Actualizando…",
  refreshedAt: "Actualizado",
  loading: "Cargando tus plantillas…",
  empty: "Tu cuenta de WhatsApp no tiene plantillas todavía. Créalas en Meta y vuelve a actualizar.",
  noMatch: "Ninguna plantilla coincide con la búsqueda.",
  loadError: "No pudimos cargar tus plantillas.",
  change: "Cambiar plantilla",
  chosen: "Plantilla",
  headerVariable: "Variable del encabezado",
  example: (v: string) => (v ? `ej. ${v}` : "sin ejemplo"),
  buttons: "Botones",
  buttonsHint: "Elige qué pasa cuando el cliente toca cada botón.",
  action: "Al tocarlo",
  pickAction: "Elige una acción",
  staticButton: { PHONE_NUMBER: "Llama al número", URL: "Abre el enlace" } as Record<string, string>,
  noButtons: "Esta plantilla no tiene botones de respuesta rápida.",
  footer: "Pie",
  technical: "Ver detalles técnicos",
  techName: "Nombre en Meta",
  techLanguage: "Idioma",
  techId: "ID de la plantilla",
  techPayloads: "Lo que se envía al tocar cada botón",
  techNoPayload: "Sin parámetro: Meta envía el texto del botón",
  advanced: "Avanzado",
  advancedHint: "Si tu plantilla no aparece o prefieres escribirla tú, configúrala a mano.",
  useMeta: "Elegir de mis plantillas de Meta",
  invalidConnection: "La conexión con WhatsApp dejó de funcionar.",
  invalidConnectionHint: "Las automatizaciones siguen enviando; si Meta rechaza un mensaje, lo verás en Entregas.",
  fixConnection: "Revisar la conexión",
  needsReview: "Necesita revisión",
  reviewBanner: "Revisa este mensaje de WhatsApp.",
  reviewNotPaused: "No la pausamos: si Meta rechaza el envío, lo verás en Entregas.",
  // settings
  settingsTitle: "Integraciones",
  settingsSummary: "Conecta las cuentas que MAI usa para preparar tus mensajes.",
  cardTitle: "WhatsApp (Meta)",
  cardBody: "MAI solo LEE tus plantillas aprobadas. No envía mensajes con este token: los envíos siguen saliendo por tu automatización.",
  wabaId: "ID de la cuenta de WhatsApp Business",
  wabaIdHint: "En Meta: Configuración del negocio → Cuentas → Cuentas de WhatsApp. Es un número largo; no es el ID del número de teléfono.",
  token: "Token de acceso",
  tokenHint: "Se guarda cifrado y nunca se vuelve a mostrar.",
  tokenSaved: (hint: string) => `Token guardado ${hint}. Pega uno nuevo para cambiarlo.`,
  test: "Probar conexión",
  testing: "Probando…",
  save: "Guardar y probar",
  saving: "Guardando…",
  remove: "Desconectar",
  removeConfirmTitle: "¿Desconectar WhatsApp?",
  removeConfirmBody: "MAI borra el token y la lista de plantillas. Tus automatizaciones siguen enviando como están.",
  statusOk: "Conectado",
  statusInvalid: "La conexión no funciona",
  statusUnchecked: "Sin revisar",
  // saas-4A-3: the catalog read through the client's WhatsApp connection (no token on this page)
  viaConnection: "Conectado por la conexión de WhatsApp",
  viaConnectionBody: "MAI lee tus plantillas aprobadas con tu conexión de WhatsApp. Aquí no hace falta un token.",
  viaConnectionLink: "Ver la conexión de WhatsApp",
  viaConnectionShort: "por la conexión de WhatsApp",
  wabaMismatch: "Tu conexión de WhatsApp está en otra cuenta de WhatsApp Business. MAI sigue leyendo las plantillas con este token para no romper tus automatizaciones; avisa al equipo de MAI.",
  approvedCount: (n: number) => `${n} ${n === 1 ? "plantilla aprobada" : "plantillas aprobadas"}`,
  checked: "revisado",
  never: "nunca",
  helpTitle: "Cómo crear el token (una sola vez)",
  helpSteps: [
    "En business.facebook.com abre Configuración del negocio → Usuarios → Usuarios del sistema y crea uno (rol Empleado).",
    "En «Asignar activos», elige tu cuenta de WhatsApp y dale el permiso «Administrar plantillas».",
    "Toca «Generar token», elige tu app y marca SOLO el permiso whatsapp_business_management. Caducidad: Nunca.",
    "Copia el token y pégalo aquí junto con el ID de la cuenta de WhatsApp Business.",
  ],
} as const;

/** Booking-channel keys come from the registry (BOOKING_CHANNELS); these are their names. */
export const BOOKING_CHANNEL_LABEL: Record<string, string> = {
  whatsapp: "WhatsApp",
  booking_page: "Página de reservas",
  agenda: "Agenda",
  walk_in: "Sin cita",
  api: "Otra app (API)",
};
export const bookingChannelLabel = (key: string) => BOOKING_CHANNEL_LABEL[key] ?? key;

export const FILTER_LABEL: Record<OutboundFilterKey, string> = {
  booking_channel: "Canal de reserva",
  service_id: "Servicio",
  staff_id: "Profesional",
  site_id: "Sede",
};

/** "Cuando …" — the trigger's moment in plain words (row sentence). */
export const EVENT_WHEN: Record<string, string> = {
  "appointment.created": "Cuando se crea una cita",
  "appointment.cancelled": "Cuando se cancela una cita",
  "appointment.rescheduled": "Cuando se reprograma una cita",
  "appointment.completed": "Cuando se completa una cita",
  "appointment.no_show": "Cuando un cliente no asiste",
  "payment.recorded": "Cuando se registra un cobro",
  "payment.voided": "Cuando se anula un cobro",
  "conversation.escalated": "Cuando el bot pasa una conversación a una persona",
  "appointment.reminder": "Antes de que empiece una cita",
  "appointment.after_completed": "Después de que una cita se completa",
};

/** The plural noun phrase for the stepper's live summary ("Citas creadas por WhatsApp…"). */
export const EVENT_NOUN: Record<string, string> = {
  "appointment.created": "Citas creadas",
  "appointment.cancelled": "Citas canceladas",
  "appointment.rescheduled": "Citas reprogramadas",
  "appointment.completed": "Citas completadas",
  "appointment.no_show": "Citas a las que el cliente no asistió",
  "payment.recorded": "Cobros registrados",
  "payment.voided": "Cobros anulados",
  "conversation.escalated": "Conversaciones que el bot pasó a una persona",
  "appointment.reminder": "Citas próximas",
  "appointment.after_completed": "Citas completadas",
};

/** Short name for the default trigger name ("Cita creada → n8n"). */
export const EVENT_SHORT: Record<string, string> = {
  "appointment.created": "Cita creada",
  "appointment.cancelled": "Cita cancelada",
  "appointment.rescheduled": "Cita reprogramada",
  "appointment.completed": "Cita completada",
  "appointment.no_show": "No asistió",
  "payment.recorded": "Cobro registrado",
  "payment.voided": "Cobro anulado",
  "conversation.escalated": "Conversación escalada",
  "appointment.reminder": "Recordatorio de cita",
  "appointment.after_completed": "Después de la cita",
};

export const eventShort = (type: string | null | undefined, registryLabel?: string) =>
  (type && EVENT_SHORT[type]) || registryLabel || type || "Evento";

// ── destination status ────────────────────────────────────────────────────────

export type ChipToneKey = "success" | "warn" | "error" | "muted" | "neutral";

export const DESTINATION_STATUS: Record<DestinationStatus, { label: string; tone: ChipToneKey }> = {
  active: { label: "Activo", tone: "success" },
  paused: { label: "Pausado", tone: "muted" },
  auto_paused: { label: "Pausado automáticamente", tone: "error" },
};

// ── delivery status ──────────────────────────────────────────────────────────

/** What the owner sees for a delivery. `pending` splits three ways: first try queued, waiting for a
 *  retry, or parked because its destination is paused (never sent until resumed, then expires). */
export type DeliveryDisplay = "succeeded" | "failed" | "expired" | "cancelled" | "unconfirmed" | "queued" | "retrying" | "sending" | "on_hold";

export const DELIVERY_DISPLAY: Record<DeliveryDisplay, { label: string; tone: ChipToneKey }> = {
  succeeded: { label: "Exitosa", tone: "success" },
  failed: { label: "Fallida", tone: "error" },
  expired: { label: "Vencida", tone: "error" },
  cancelled: { label: "Cancelada", tone: "muted" },
  // saas-4A-4: a direct reminder whose outcome Meta never confirmed (never resent automatically).
  unconfirmed: { label: "Sin confirmar", tone: "warn" },
  queued: { label: "En cola", tone: "neutral" },
  retrying: { label: "Reintentando", tone: "warn" },
  sending: { label: "Enviando", tone: "neutral" },
  on_hold: { label: "En espera", tone: "muted" },
};

export function deliveryDisplay(
  d: Pick<DeliveryView, "status" | "attempt_count">,
  destinationStatus?: DestinationStatus | null,
): DeliveryDisplay {
  switch (d.status) {
    case "succeeded":
    case "failed":
    case "expired":
    case "cancelled":
    case "unconfirmed":
      return d.status;
    case "sending":
      // The claim bumps attempt_count, so sending/1 is the first try; sending/2+ is a retry in flight
      // (same rule as the API's status=retrying).
      return d.attempt_count > 1 ? "retrying" : "sending";
    case "pending":
      if (destinationStatus && destinationStatus !== "active") return "on_hold";
      return d.attempt_count > 0 ? "retrying" : "queued";
  }
}

/** The Entregas «Estado» filter: label → API query. `test` = only test deliveries. */
export const DELIVERY_FILTERS = [
  { value: "succeeded", label: "Exitosa" },
  { value: "failed", label: "Fallida" },
  { value: "retrying", label: "Reintentando" },
  { value: "expired", label: "Vencida" },
  { value: "cancelled", label: "Cancelada" },
  { value: "unconfirmed", label: "Sin confirmar" },
  { value: "test", label: "Prueba" },
] as const;
export type DeliveryFilterValue = (typeof DELIVERY_FILTERS)[number]["value"];

export const TEST_BADGE = "Prueba";

/** Short "last delivery" outcome next to a relative time: "hace 12 min · OK". */
export function lastStatusWord(s: DeliveryStatus | null): string | null {
  if (!s) return null;
  if (s === "succeeded") return "OK";
  if (s === "failed") return "Falló";
  if (s === "expired") return "Venció";
  if (s === "cancelled") return "Cancelada";
  if (s === "unconfirmed") return "Sin confirmar";
  return "En curso";
}

/** "93 %" or "—" when nothing real was sent in 7 days. */
export function successRateLabel(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return "—";
  return `${Math.round(rate * 100)} %`;
}

// ── fixed copy (one place, so each action keeps its name through the flow) ──

export const COPY = {
  emptyTriggersTitle: "Aún no hay automatizaciones",
  emptyTriggersBody: "Cuando algo pase en MAI, avisamos a tu automatización.",
  newTrigger: "Nueva automatización",
  emptyDestinationsTitle: "Aún no hay destinos",
  emptyDestinationsBody: "Un destino es la dirección de tu automatización (n8n, Make, Zapier…) a la que enviamos los datos.",
  newDestination: "Nuevo destino",
  emptyDeliveriesTitle: "Aún no hay entregas",
  emptyDeliveriesBody: "Aquí verás cada envío a tus destinos, con su resultado.",
  noDeliveryResults: "Ninguna entrega coincide con estos filtros.",
  secretTitle: "Clave para firmar",
  secretWarning: "Guárdala ahora. No la volveremos a mostrar.",
  secretSaved: "Ya la guardé",
  editNote: "Los cambios aplican a lo que pase desde ahora.",
  previewCaption: "Así se verá cada envío.",
  previewNote: "Ejemplo con tu registro más reciente. No se envía nada.",
  testSend: "Enviar prueba",
  activate: "Activar",
  activateUntested: "Activar sin probar",
  saveChanges: "Guardar cambios",
  resend: "Reenviar",
  resendTitle: "¿Reenviar esta entrega?",
  resendBody: (destination: string) =>
    `Esto envía de nuevo los mismos datos a ${destination}. Si tu automatización envía mensajes, el cliente puede recibirlo otra vez.`,
  rotateTitle: "¿Rotar la clave?",
  rotateBody:
    "Creamos una clave nueva. Durante 24 horas firmamos con las dos, para que alcances a cambiarla en tu automatización. Después, la anterior deja de funcionar.",
  rotate: "Rotar clave",
  resume: "Reanudar",
  pause: "Pausar",
  deleteDestination: "Eliminar",
  deleteDestinationTitle: "¿Eliminar este destino?",
  deleteDestinationBody: "Dejamos de enviarle datos. Las entregas anteriores siguen en el registro.",
  deleteTriggerTitle: "¿Eliminar esta automatización?",
  deleteTriggerBody: "Dejamos de enviar estos avisos. Las entregas anteriores siguen en el registro.",
  pausedNoBackfill: "Mientras esté pausado no se envía nada, y lo que pase en ese tiempo no se enviará después.",
  networkError: "No hay conexión. Revisa tu internet e inténtalo de nuevo.",
  genericError: "Algo salió mal. Inténtalo de nuevo.",
  loadError: "No se pudo cargar",
  retry: "Reintentar",
} as const;

export const deleteBlockedReason = (n: number) =>
  `No se puede eliminar: lo usa${n === 1 ? "" : "n"} ${n} automatizaci${n === 1 ? "ón activa" : "ones activas"}. Desactívala${n === 1 ? "" : "s"} o cámbiala${n === 1 ? "" : "s"} de destino primero.`;
