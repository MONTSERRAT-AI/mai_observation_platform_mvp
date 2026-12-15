/**
 * saas-3.3 — the closed list of escalation reasons (design saas-1 §8.4, decision D5, appendix H).
 *
 * DEFINED ONLY. Gallery v1 keeps today's behavior: core@1 does not put this list in the prompt and
 * the escalation tool keeps accepting the codes it accepts today. The engine (3.4) and core@2 use it:
 * the model picks one of these and writes a free detail. Pure, no I/O.
 */

/** The reasons the model may choose. */
export const ESCALATION_REASONS = [
  'persona_solicitada', 'queja', 'negociacion_precio', 'grupo', 'peticion_especial', 'domicilio',
  'incidencia_llegada', 'politica_no_confirmada', 'problema_con_cita', 'agenda_no_verificable',
  'fecha_fuera_de_rango', 'asesoria_estilo', 'archivo_recibido', 'otro',
] as const;
export type EscalationReason = (typeof ESCALATION_REASONS)[number];

/** Reasons only the system raises; the model can never choose them. */
export const SYSTEM_ESCALATION_REASONS = ['error_tecnico', 'respuesta_tardia', 'tope_de_uso', 'promesa_de_paso'] as const;
export type SystemEscalationReason = (typeof SYSTEM_ESCALATION_REASONS)[number];

/** Readable label (the Inbox shows it with the detail underneath) and when it applies. */
export const ESCALATION_REASON_INFO: Record<EscalationReason | SystemEscalationReason, { label: string; when: string }> = {
  persona_solicitada: { label: 'Pidió una persona', when: 'Pide hablar con una persona.' },
  queja: { label: 'Queja', when: 'Reclamo o queja.' },
  negociacion_precio: { label: 'Precio especial', when: 'Pide descuento, precio especial o eventos.' },
  grupo: { label: 'Grupo', when: 'Dos o más personas.' },
  peticion_especial: { label: 'Petición especial', when: 'Algo fuera de lo normal que el bot no resuelve.' },
  domicilio: { label: 'Domicilio', when: 'Servicio a domicilio.' },
  incidencia_llegada: { label: 'Problema al llegar', when: 'Problema al llegar o llegada tarde.' },
  politica_no_confirmada: { label: 'Política sin confirmar', when: 'Una condición comercial que no está en los datos ni en «Sobre el negocio».' },
  problema_con_cita: { label: 'Problema con una cita', when: 'Cita no encontrada, ambigua o que no se puede mover.' },
  agenda_no_verificable: { label: 'Agenda sin verificar', when: 'Error de herramienta, o servicio o profesional no reconocido.' },
  fecha_fuera_de_rango: { label: 'Fecha fuera de rango', when: 'Fecha fuera del calendario o de la ventana de reservas.' },
  asesoria_estilo: { label: 'Asesoría de estilo', when: 'Insiste en asesoría antes de reservar.' },
  archivo_recibido: { label: 'Envió un archivo', when: 'Envió una imagen (con los archivos encendidos).' },
  otro: { label: 'Otro', when: 'Ninguno de los anteriores; el detalle es obligatorio.' },
  error_tecnico: { label: 'Error técnico', when: 'El motor no pudo responder.' },
  respuesta_tardia: { label: 'Respuesta tardía', when: 'El mensaje llegó demasiado tarde para responderlo.' },
  tope_de_uso: { label: 'Tope de uso', when: 'El cliente llegó a su tope de uso.' },
  promesa_de_paso: { label: 'El bot prometió una persona', when: 'El bot le dijo al cliente que una persona seguía sin escalar; el motor escaló por él (saas-3.6).' },
};

/** Appendix H: the 29 codes the model invented under n8n, for history and reports. */
export const LEGACY_REASON_CODES: Readonly<Record<string, EscalationReason>> = {
  user_requested: 'persona_solicitada',
  special_request: 'peticion_especial',
  arrival_issue: 'incidencia_llegada',
  arrival_incident: 'incidencia_llegada',
  incidencia_al_llegar: 'incidencia_llegada',
  late_arrival: 'incidencia_llegada',
  commercial_condition_unconfirmed: 'politica_no_confirmada',
  commercial_policy_unconfirmed: 'politica_no_confirmada',
  commercial_info_unconfirmed: 'politica_no_confirmada',
  unverified_policy: 'politica_no_confirmada',
  policy_confirmation: 'politica_no_confirmada',
  parking_policy_unconfirmed: 'politica_no_confirmada',
  promotion_verification: 'politica_no_confirmada',
  complaint: 'queja',
  group_booking: 'grupo',
  multiple_people: 'grupo',
  price_negotiation: 'negociacion_precio',
  price_confirmation: 'negociacion_precio',
  appointment_not_found: 'problema_con_cita',
  booking_not_found: 'problema_con_cita',
  appointment_issue: 'problema_con_cita',
  appointment_verification: 'problema_con_cita',
  availability_unverified: 'agenda_no_verificable',
  service_not_confirmed: 'agenda_no_verificable',
  service_not_listed: 'agenda_no_verificable',
  date_outside_booking_window: 'fecha_fuera_de_rango',
  date_outside_calendar: 'fecha_fuera_de_rango',
  contact_info_unverified: 'otro',
  service_question: 'otro',
};

/** A historical code mapped to the closed list; anything unknown is «otro». */
export function reasonForLegacyCode(code: string): EscalationReason {
  return LEGACY_REASON_CODES[code] ?? 'otro';
}
