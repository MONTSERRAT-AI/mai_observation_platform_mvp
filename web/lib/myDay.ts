/**
 * fase-4b — «Mi día», the professional's home, as pure rules (docs/ux/my-day.md). No DB, no React,
 * no clock: the loader passes `nowMs`.
 *
 *   NEXT appointment   the earliest of today's LIVE appointments (Sin confirmar / Confirmada) that has
 *                      not ended yet (`service_end_at > now`, the dictionary's «próximas»). One that
 *                      already started is still the next one: he is with that client now.
 *   SIN CERRAR first   today's live appointments whose end already passed (D3, src/metrics/state.ts),
 *                      in time order, at the top of the list, each with its two closing actions.
 *   THE REST           every other appointment of today (completed, no-show, cancelled, the later
 *                      ones), in time order, the next one excluded (it has its own card).
 *
 * Ties at the same start fall back to the id, so the order never flickers between refreshes.
 */
import { isUnclosedAppointment } from "@worker/metrics/state.js";

export interface MyDayApptInput {
  id: string;
  status: string;
  start_at: string;
  service_end_at: string;
}

export type MyDayState = "scheduled" | "confirmed" | "completed" | "cancelled" | "no_show" | "unclosed";

const live = (status: string) => status === "scheduled" || status === "confirmed";
const byStart = <T extends MyDayApptInput>(a: T, b: T) => Date.parse(a.start_at) - Date.parse(b.start_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function myDayStateOf(a: Pick<MyDayApptInput, "status" | "service_end_at">, nowMs: number): MyDayState {
  return isUnclosedAppointment(a.status, a.service_end_at, nowMs) ? "unclosed" : (a.status as MyDayState);
}

/** The next appointment: live, not ended, earliest start. Null when none is left today. */
export function nextAppointment<T extends MyDayApptInput>(appts: readonly T[], nowMs: number): T | null {
  const ahead = appts.filter((a) => live(a.status) && Date.parse(a.service_end_at) > nowMs).sort(byStart);
  return ahead[0] ?? null;
}

/** The day's plan: the next card + the list (Sin cerrar first, then the rest, each in time order). */
export function planMyDay<T extends MyDayApptInput>(appts: readonly T[], nowMs: number): { next: T | null; unclosed: T[]; rest: T[] } {
  const next = nextAppointment(appts, nowMs);
  const unclosed = appts.filter((a) => isUnclosedAppointment(a.status, a.service_end_at, nowMs)).sort(byStart);
  const unclosedIds = new Set(unclosed.map((a) => a.id));
  const rest = appts.filter((a) => a.id !== next?.id && !unclosedIds.has(a.id)).sort(byStart);
  return { next, unclosed, rest };
}

/**
 * The completion action's NAME follows the ficha (docs/ux/ficha-system.md, Footer): with
 * `payments.record` it is «Completar y cobrar» (the charge step completes + records in one
 * transaction); without it the same button only completes and reads «Marcar completada».
 */
export function completeLabel(canCharge: boolean): string {
  return canCharge ? "Completar y cobrar" : "Marcar completada";
}

/**
 * What the next appointment's card offers. «Completar…» only once its time has come (it started);
 * before that, only opening it. Writes also need `agenda.book` and the appointment in his reach
 * (`canModify`, the same checks every write re-runs on the server).
 */
export function nextActions(a: Pick<MyDayApptInput, "status" | "start_at">, nowMs: number, can: { modify: boolean }): { complete: boolean } {
  return { complete: can.modify && live(a.status) && Date.parse(a.start_at) <= nowMs };
}

/** The Agenda deep link that opens this appointment's ficha (its own site and day). */
export function apptFichaHref(clientId: string, a: { id: string }, dayKey: string): string {
  return `/clients/${clientId}/scheduling/agenda?date=${dayKey}&appt=${a.id}`;
}
