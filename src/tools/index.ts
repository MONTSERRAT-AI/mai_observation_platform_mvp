/**
 * saas-3.1 — the shared tools layer: one function per route behind the bot's 13 tools. The web routes
 * (n8n) and, later, the engine call these SAME functions — so there cannot be two versions of the
 * truth. See src/tools/outcome.ts for the scope / input / outcome contract.
 *
 *   tool (n8n)                   function                    route
 *   ver_servicios                servicesTool                GET  /api/scheduling/v1/services
 *   ver_barberos                 staffTool                   GET  /api/scheduling/v1/staff
 *   ver_estado_artista           staffStatusTool             GET  /api/scheduling/v1/staff/status
 *   ver_disponibilidad(_barbero) availabilityTool            GET  /api/scheduling/v1/availability
 *   ver_mis_citas                listAppointmentsTool        GET  /api/scheduling/v1/appointments
 *   agendar_cita                 createAppointmentTool       POST /api/scheduling/v1/appointments
 *   cancelar_cita                cancelAppointmentTool       POST /api/scheduling/v1/appointments/{id|by-time}/cancel
 *   reprogramar_cita             rescheduleAppointmentTool   POST /api/scheduling/v1/appointments/{id|by-time}/reschedule
 *   buscar_cliente               lookupContactTool           GET  /api/crm/v1/contacts/lookup
 *   guardar_datos_cliente        upsertContactTool           POST /api/crm/v1/contacts/upsert
 *   marcar_calificado            qualifyOpportunityTool      POST /api/crm/v1/opportunities/qualify
 *   escalar_a_humano             escalateToHumanTool         POST /api/handoff/v1/escalations
 *   (reminder «Confirmo»)        confirmAppointmentTool      POST /api/scheduling/v1/appointments/{id}/confirm
 *
 * NOT part of a tool: authentication and the module gates. The web routes resolve the scope from the
 * Bearer token + X-Workflow-Ref and refuse a client whose module (scheduling / crm / inbox) is off
 * BEFORE calling a tool; a separate caller must apply the same gates (resolveMachineSchedulingScope,
 * isClientModuleEnabled) when it derives its scope.
 */
export * from "./outcome.js";
export { BY_TIME } from "./scheduling/params.js";
export { servicesTool, type ServicesInput } from "./scheduling/services.js";
export { staffTool, type StaffInput } from "./scheduling/staff.js";
export { staffStatusTool, type StaffStatusInput } from "./scheduling/staffStatus.js";
export { availabilityTool, type AvailabilityInput } from "./scheduling/availability.js";
export {
  listAppointmentsTool,
  createAppointmentTool,
  type ListAppointmentsInput,
  type CreateAppointmentInput,
} from "./scheduling/appointments.js";
export {
  cancelAppointmentTool,
  rescheduleAppointmentTool,
  type CancelAppointmentInput,
  type RescheduleAppointmentInput,
} from "./scheduling/changes.js";
export { lookupContactTool, type LookupContactInput } from "./crm/lookup.js";
export { upsertContactTool, type UpsertContactInput } from "./crm/upsert.js";
export { qualifyOpportunityTool, type QualifyOpportunityInput } from "./crm/qualify.js";
export { escalateToHumanTool, type EscalateInput, type HandoffScope } from "./handoff/escalate.js";
export type { EscalationMailer } from "./handoff/escalationAlert.js";
export { confirmAppointmentTool, confirmFromN8nTool, DEFERRED_TO_ASSISTANT, REMINDER_CONFIRM_REASON, type ConfirmAppointmentInput } from "./scheduling/confirm.js";
