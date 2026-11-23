/**
 * OUTBOUND EVENT REGISTRY — the ONE list of what MAI can send out, per event type.
 *
 * PURE (no DB, no Next): the emitter, the fan-out, the payload builder, the API validation and the
 * hooks-2 UI all read this file. Adding an event type (contact.created, opportunity.stage_changed…)
 * = adding an entry here + emitting it at its domain chokepoint (src/outbound/emit.ts). The worker
 * never changes: it reads `type`, the trigger's `fields` and `filters`, and this registry.
 *
 * STABILITY: an event `type` and a field `key` are a public contract once shipped — never rename
 * or repurpose one; add a new one. Changing the ENVELOPE shape bumps OUTBOUND_API_VERSION.
 *
 * DATA MINIMIZATION: a trigger sends ONLY the fields in its `fields` array. `defaultFields` is the
 * minimum useful set and never includes a `personal` field — the client opts into names/phones.
 * Commissions are NOT in any catalog, on purpose: no field can ever expose them.
 */

export const OUTBOUND_API_VERSION = '2026-11-01';

export type OutboundEntity = 'appointment' | 'payment' | 'conversation';

export interface OutboundFieldDef {
  /** Dotted key, `<group>.<name>`; nests in `data` as data[group][name]. */
  key: string;
  /** Spanish label for the hooks-2 field picker. */
  label: string;
  /** Example value (documentation + UI hint). */
  example: string | number | null;
  /** Personal data (a name, a phone, free text a person wrote): offered, never a default. */
  personal?: true;
  /**
   * wa-2: raw / machine-format value (an id, an ISO timestamp, a code). The WhatsApp variable menu
   * lists these under «Técnico» — a customer should rarely read one.
   */
  technical?: true;
  /** wa-2: for a raw timestamp, the field a customer should read instead (the menu offers a switch). */
  human?: string;
}

export type OutboundFilterKey = 'booking_channel' | 'service_id' | 'staff_id' | 'site_id';

export interface OutboundEventDef {
  type: string;
  label: string;
  description: string;
  entity: OutboundEntity;
  fields: readonly OutboundFieldDef[];
  defaultFields: readonly string[];
  /** Filter keys a trigger of this type may use (AND between keys, OR within a key). */
  filterKeys: readonly OutboundFilterKey[];
}

/** booking_channel — how an appointment was booked (derived from appointments.origin, see snapshot.ts). */
export const BOOKING_CHANNELS = ['whatsapp', 'api', 'booking_page', 'agenda', 'walk_in'] as const;
export type BookingChannel = (typeof BOOKING_CHANNELS)[number];

/** Where an event came from (outbound_events.source). `import` is reserved for a future importer:
 *  the fan-out never delivers it (see fanout.ts). */
export const EVENT_SOURCES = ['bot', 'agenda', 'booking_page', 'import', 'system'] as const;
export type EventSource = (typeof EVENT_SOURCES)[number];

// ── Field groups ──────────────────────────────────────────────────────────────

const APPOINTMENT_CORE: readonly OutboundFieldDef[] = [
  { key: 'appointment.id', label: 'ID de la cita', example: '7c1e…', technical: true },
  { key: 'appointment.reference', label: 'Código de la cita', example: 'A7K2QF' },
  { key: 'appointment.status', label: 'Estado', example: 'scheduled', technical: true },
  { key: 'appointment.starts_at', label: 'Inicio (ISO 8601 con zona)', example: '2026-11-14T15:00:00-05:00', technical: true, human: 'appointment.starts_at_time_ampm' },
  { key: 'appointment.ends_at', label: 'Fin (ISO 8601 con zona)', example: '2026-11-14T16:00:00-05:00', technical: true },
  { key: 'appointment.duration_minutes', label: 'Duración (minutos)', example: 60 },
  // wa-2: the two a customer should read come first. starts_at_time_ampm is a NEW key ("3:30 p.m.");
  // starts_at_local_time keeps its "3:00 p. m." output so no saved trigger changes silently.
  { key: 'appointment.starts_at_time_ampm', label: 'Hora de la cita', example: '3:30 p.m.' },
  { key: 'appointment.starts_at_local_date', label: 'Fecha de la cita', example: 'lunes 23 de noviembre' },
  { key: 'appointment.starts_at_local_time', label: 'Hora (otro formato)', example: '3:00 p. m.' },
  { key: 'appointment.starts_at_local_text', label: 'Fecha y hora (texto)', example: 'viernes 14 de noviembre a las 3:00 p. m.' },
  { key: 'appointment.booking_channel', label: 'Canal de reserva', example: 'whatsapp', technical: true },
  { key: 'service.id', label: 'ID del servicio', example: '1f0a…', technical: true },
  { key: 'service.name', label: 'Servicio', example: 'Corte' },
  { key: 'service.price', label: 'Precio del servicio', example: 45000 },
  { key: 'staff.id', label: 'ID del profesional', example: '9b2d…', technical: true },
  { key: 'staff.name', label: 'Profesional', example: 'Paola' },
  { key: 'site.id', label: 'ID de la sede', example: '3e4f…', technical: true },
  { key: 'site.name', label: 'Sede', example: 'Sede Centro' },
  { key: 'site.address', label: 'Dirección de la sede', example: 'Cra. 7 # 12-34' },
  { key: 'site.timezone', label: 'Zona horaria de la sede', example: 'America/Bogota', technical: true },
];

const CONTACT: readonly OutboundFieldDef[] = [
  { key: 'contact.id', label: 'ID del contacto', example: '5a6b…', technical: true },
  { key: 'contact.name', label: 'Nombre del contacto', example: 'María Gómez', personal: true },
  { key: 'contact.first_name', label: 'Primer nombre', example: 'María', personal: true },
  { key: 'contact.phone', label: 'Teléfono (E.164)', example: '+573001234567', personal: true },
  { key: 'contact.whatsapp_id', label: 'ID de WhatsApp (si es distinto del teléfono)', example: '573001234567', personal: true, technical: true },
];

const RESCHEDULE: readonly OutboundFieldDef[] = [
  { key: 'appointment.previous_starts_at', label: 'Inicio anterior (ISO 8601)', example: '2026-11-13T10:00:00-05:00', technical: true, human: 'appointment.previous_starts_at_time_ampm' },
  { key: 'appointment.previous_starts_at_time_ampm', label: 'Hora anterior de la cita', example: '10:00 a.m.' },
  { key: 'appointment.previous_starts_at_local_date', label: 'Fecha anterior de la cita', example: 'jueves 13 de noviembre' },
  { key: 'appointment.previous_starts_at_local_time', label: 'Hora anterior (otro formato)', example: '10:00 a. m.' },
  { key: 'appointment.previous_starts_at_local_text', label: 'Fecha y hora anteriores (texto)', example: 'jueves 13 de noviembre a las 10:00 a. m.' },
];

const CANCEL: readonly OutboundFieldDef[] = [
  { key: 'appointment.cancelled_by', label: 'Quién canceló', example: 'business', technical: true },
  { key: 'appointment.cancellation_reason', label: 'Motivo de la cancelación', example: 'El cliente pidió cambiar', personal: true },
];

const PAYMENT: readonly OutboundFieldDef[] = [
  { key: 'payment.id', label: 'ID del cobro', example: '2c3d…', technical: true },
  { key: 'payment.amount', label: 'Monto cobrado', example: 80000 },
  { key: 'payment.currency', label: 'Moneda', example: 'COP' },
  { key: 'payment.method', label: 'Método de pago (clave)', example: 'nequi', technical: true },
  { key: 'payment.method_label', label: 'Método de pago', example: 'Nequi' },
  { key: 'payment.paid_at', label: 'Fecha del cobro (ISO 8601)', example: '2026-11-14T16:05:00-05:00', technical: true },
  { key: 'appointment.id', label: 'ID de la cita', example: '7c1e…', technical: true },
  { key: 'appointment.reference', label: 'Código de la cita', example: 'A7K2QF' },
  { key: 'appointment.starts_at', label: 'Inicio de la cita (ISO 8601)', example: '2026-11-14T15:00:00-05:00', technical: true },
  { key: 'appointment.starts_at_local_text', label: 'Fecha y hora de la cita (texto)', example: 'viernes 14 de noviembre a las 3:00 p. m.' },
  { key: 'service.name', label: 'Servicio', example: 'Corte' },
  { key: 'staff.name', label: 'Profesional', example: 'Paola' },
  { key: 'site.name', label: 'Sede', example: 'Sede Centro' },
];

const PAYMENT_VOID: readonly OutboundFieldDef[] = [
  { key: 'payment.voided_at', label: 'Fecha de la anulación (ISO 8601)', example: '2026-11-14T17:00:00-05:00', technical: true },
  { key: 'payment.void_reason', label: 'Motivo de la anulación', example: 'Método equivocado', personal: true },
];

const CONVERSATION: readonly OutboundFieldDef[] = [
  { key: 'conversation.id', label: 'ID de la conversación', example: '8d9e…', technical: true },
  { key: 'conversation.escalated_at', label: 'Escalada en (ISO 8601)', example: '2026-11-14T15:00:00-05:00', technical: true },
  { key: 'conversation.escalation_reason', label: 'Motivo (código)', example: 'customer_request', technical: true },
  { key: 'conversation.escalation_summary', label: 'Resumen de la escalación', example: 'Pide hablar con una persona', personal: true },
  { key: 'conversation.url', label: 'Enlace a la conversación en MAI', example: 'https://app…/clients/…/inbox/…' },
];

const APPT_FILTERS: readonly OutboundFilterKey[] = ['booking_channel', 'service_id', 'staff_id', 'site_id'];

const APPT_DEFAULTS = [
  'appointment.id',
  'appointment.status',
  'appointment.starts_at',
  'appointment.starts_at_local_text',
  'appointment.booking_channel',
  'service.name',
  'staff.name',
  'site.name',
  'contact.id',
] as const;

// ── The catalog ───────────────────────────────────────────────────────────────

export const OUTBOUND_EVENTS = [
  {
    type: 'appointment.created',
    label: 'Cita creada',
    description: 'Se reservó una cita nueva (bot, agenda, página de reservas o atención sin cita).',
    entity: 'appointment',
    fields: [...APPOINTMENT_CORE, ...CONTACT],
    defaultFields: APPT_DEFAULTS,
    filterKeys: APPT_FILTERS,
  },
  {
    type: 'appointment.cancelled',
    label: 'Cita cancelada',
    description: 'Una cita se canceló.',
    entity: 'appointment',
    fields: [...APPOINTMENT_CORE, ...CANCEL, ...CONTACT],
    defaultFields: [...APPT_DEFAULTS, 'appointment.cancelled_by'],
    filterKeys: APPT_FILTERS,
  },
  {
    type: 'appointment.rescheduled',
    label: 'Cita reprogramada',
    description: 'Una cita cambió de fecha, hora o profesional.',
    entity: 'appointment',
    fields: [...APPOINTMENT_CORE, ...RESCHEDULE, ...CONTACT],
    defaultFields: [...APPT_DEFAULTS, 'appointment.previous_starts_at', 'appointment.previous_starts_at_local_text'],
    filterKeys: APPT_FILTERS,
  },
  {
    type: 'appointment.completed',
    label: 'Cita completada',
    description: 'Una cita se marcó como atendida.',
    entity: 'appointment',
    fields: [...APPOINTMENT_CORE, ...CONTACT],
    defaultFields: APPT_DEFAULTS,
    filterKeys: APPT_FILTERS,
  },
  {
    type: 'appointment.no_show',
    label: 'Cliente no asistió',
    description: 'Una cita se marcó como inasistencia.',
    entity: 'appointment',
    fields: [...APPOINTMENT_CORE, ...CONTACT],
    defaultFields: APPT_DEFAULTS,
    filterKeys: APPT_FILTERS,
  },
  {
    type: 'payment.recorded',
    label: 'Cobro registrado',
    description: 'Se registró el cobro de una cita.',
    entity: 'payment',
    fields: [...PAYMENT, ...CONTACT],
    defaultFields: ['payment.id', 'payment.amount', 'payment.currency', 'payment.method', 'appointment.id', 'service.name', 'staff.name'],
    filterKeys: [],
  },
  {
    type: 'payment.voided',
    label: 'Cobro anulado',
    description: 'Se anuló un cobro registrado.',
    entity: 'payment',
    fields: [...PAYMENT, ...PAYMENT_VOID, ...CONTACT],
    defaultFields: ['payment.id', 'payment.amount', 'payment.currency', 'payment.voided_at', 'appointment.id'],
    filterKeys: [],
  },
  {
    type: 'conversation.escalated',
    label: 'Conversación escalada a una persona',
    description: 'El bot pasó una conversación a una persona del negocio.',
    entity: 'conversation',
    fields: [...CONVERSATION, ...CONTACT],
    defaultFields: ['conversation.id', 'conversation.escalated_at', 'conversation.escalation_reason', 'conversation.url', 'contact.id'],
    filterKeys: [],
  },
] as const satisfies readonly OutboundEventDef[];

export type OutboundEventType = (typeof OUTBOUND_EVENTS)[number]['type'];

// ── Scheduled payload types (hooks-3) ─────────────────────────────────────────

/**
 * The envelope `type` of a SCHEDULED delivery, one per anchor (src/outbound/schedule.ts). Not events:
 * nothing "happened" — a moment relative to the data arrived. They reuse the appointment catalog, so
 * a trigger picks its fields, filters and WhatsApp params from the same list as hooks-1.
 */
export const OUTBOUND_SCHEDULED_TYPES = [
  {
    type: 'appointment.reminder',
    label: 'Recordatorio de cita',
    description: 'Un tiempo antes de que empiece cada cita.',
    entity: 'appointment',
    fields: [...APPOINTMENT_CORE, ...CONTACT],
    defaultFields: APPT_DEFAULTS,
    filterKeys: APPT_FILTERS,
  },
  {
    type: 'appointment.after_completed',
    label: 'Después de una cita completada',
    description: 'Un tiempo después de que la cita se marca como completada.',
    entity: 'appointment',
    fields: [...APPOINTMENT_CORE, ...CONTACT],
    defaultFields: APPT_DEFAULTS,
    filterKeys: APPT_FILTERS,
  },
] as const satisfies readonly OutboundEventDef[];

export type OutboundScheduledType = (typeof OUTBOUND_SCHEDULED_TYPES)[number]['type'];

const BY_TYPE: ReadonlyMap<string, OutboundEventDef> = new Map(OUTBOUND_EVENTS.map((e) => [e.type, e as OutboundEventDef]));
const BY_PAYLOAD_TYPE: ReadonlyMap<string, OutboundEventDef> = new Map(
  [...OUTBOUND_EVENTS, ...OUTBOUND_SCHEDULED_TYPES].map((e) => [e.type, e as OutboundEventDef]),
);

/** Any payload type — an event or a scheduled type. Fields, filters and WhatsApp params validate
 *  against this; only events are valid `event_type`s of an event trigger (isOutboundEventType). */
export function payloadTypeDef(type: string): OutboundEventDef | null {
  return BY_PAYLOAD_TYPE.get(type) ?? null;
}

export function isOutboundEventType(value: unknown): value is OutboundEventType {
  return typeof value === 'string' && BY_TYPE.has(value);
}

export function outboundEventDef(type: string): OutboundEventDef | null {
  return BY_TYPE.get(type) ?? null;
}

/** The field keys an event type offers (its whole catalog). */
export function fieldKeysOf(type: string): readonly string[] {
  return payloadTypeDef(type)?.fields.map((f) => f.key) ?? [];
}

/** Validate a trigger's `fields` against its event type: every key known, no duplicates, ≥ 1. */
export function validateFields(type: string, fields: unknown): { ok: true; fields: string[] } | { ok: false; error: string } {
  const def = payloadTypeDef(type);
  if (!def) return { ok: false, error: 'Tipo de evento desconocido.' };
  if (!Array.isArray(fields) || fields.length === 0) return { ok: false, error: 'Elige al menos un dato para enviar.' };
  const known = new Set(def.fields.map((f) => f.key));
  const out: string[] = [];
  for (const f of fields) {
    if (typeof f !== 'string' || !known.has(f)) return { ok: false, error: `Dato desconocido para este evento: ${String(f).slice(0, 80)}` };
    if (!out.includes(f)) out.push(f);
  }
  return { ok: true, fields: out };
}
