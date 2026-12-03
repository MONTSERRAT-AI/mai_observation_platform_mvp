/**
 * Appointment STATUS vocabulary for the agenda's preview and detail — labels, the
 * header tone of each state, and the transitions an operator may pick.
 *
 * NEXT_STATUSES mirrors the booking engine's LEGAL_STATUS (src/scheduling/booking.ts)
 * so the selector never OFFERS a change the server would refuse; the server still
 * validates every transition (this list is UX, not the gate).
 */

import { isUnclosedAppointment, UNCLOSED_LABEL } from "@worker/metrics/state.js";

export type AppointmentStatus ="scheduled" | "confirmed" | "completed" | "cancelled" | "no_show";

export const STATUS_NAME: Record<string, string> = {
  scheduled: "Sin confirmar",
  confirmed: "Confirmada",
  completed: "Completada",
  cancelled: "Cancelada",
  no_show: "Inasistencia",
};

/** The colour of a STATE (preview header, status chip) — `.u-status-*` in globals.css.
 * Deliberately not the card's service pastel, so the two can never be confused. */
export function statusToneClass(status: string): string {
  return `u-status-${status in STATUS_NAME ? status : "scheduled"}`;
}

export const NEXT_STATUSES: Record<string, AppointmentStatus[]> = {
  scheduled: ["confirmed", "completed", "no_show", "cancelled"],
  confirmed: ["completed", "no_show", "cancelled"],
  completed: [],
  cancelled: [],
  no_show: [],
};

/** «Cancelar cita»: the optional reasons offered in its confirmation (stored with the event). */
export const CANCEL_REASONS = ["Cliente canceló", "Reprogramará", "Profesional no disponible", "Otro"] as const;

/** Transitions that can't be undone from the agenda — they ask for confirmation first. */
export const DESTRUCTIVE: ReadonlySet<string> = new Set(["cancelled", "no_show"]);

export const isLive = (status: string) => status === "scheduled" || status === "confirmed";

/** D3 «Sin cerrar»: a live appointment whose service already ended and nobody closed. The state
 *  the Agenda SHOWS (glyph, words, accessible name) — the row keeps its real status, and it is
 *  never closed by itself. Same rule as every metric (src/metrics/state.ts). */
export { UNCLOSED_LABEL };
export type AgendaState = AppointmentStatus | "unclosed";
export function agendaStateOf(appt: { status: string; service_end_at: string }, nowMs: number): AgendaState {
  return isUnclosedAppointment(appt.status, appt.service_end_at, nowMs) ? "unclosed" : (appt.status as AppointmentStatus);
}
