import type { AppointmentListItem, AppointmentStatus } from "../../db/repositories/scheduling/appointments.js";

/**
 * A contact's appointments, summarized (saas-3.1: moved from web/lib/contactPanel.ts +
 * web/lib/contactShared.ts so the CRM tools share it with the contact record; both re-export it).
 */
export interface AppointmentView {
  id: string;
  publicReference: string;
  serviceName: string;
  staffName: string | null;
  startAt: string; // ISO
  endAt: string; // ISO
  status: AppointmentStatus;
  /** The appointment's SITE timezone — so a machine caller can label start_at locally
   *  (an appointment happens at a physical place). */
  siteTimezone: string;
}

export interface AppointmentSummary {
  next: AppointmentView | null;
  upcoming: AppointmentView[];
  past: AppointmentView[];
  visitCount: number; // completed
  noShowCount: number;
  isCustomer: boolean; // ≥1 completed
}

export function toAppointmentView(a: AppointmentListItem): AppointmentView {
  return {
    id: a.id,
    publicReference: a.public_reference,
    serviceName: a.service_name_snapshot,
    staffName: a.staff_name,
    startAt: a.start_at.toISOString(),
    endAt: a.service_end_at.toISOString(),
    status: a.status,
    siteTimezone: a.site_timezone,
  };
}

/** Partition a contact's appointments (start_at ASC) into next/upcoming/past + counts. */
export function summarizeAppointments(appts: AppointmentListItem[], now: Date = new Date()): AppointmentSummary {
  const nowMs = now.getTime();
  const upcomingRows: AppointmentListItem[] = [];
  const pastRows: AppointmentListItem[] = [];
  for (const a of appts) {
    const live = a.status === "scheduled" || a.status === "confirmed";
    if (live && a.start_at.getTime() >= nowMs) upcomingRows.push(a);
    else pastRows.push(a);
  }
  pastRows.reverse(); // input is ASC → most recent past first
  const visitCount = appts.filter((a) => a.status === "completed").length;
  const noShowCount = appts.filter((a) => a.status === "no_show").length;
  const upcoming = upcomingRows.map(toAppointmentView);
  return {
    next: upcoming[0] ?? null,
    upcoming,
    past: pastRows.map(toAppointmentView),
    visitCount,
    noShowCount,
    isCustomer: visitCount > 0,
  };
}
