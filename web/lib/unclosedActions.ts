"use server";

import { gateClientModule } from "./clientModuleAccess";
import { canAccessSchedulingSite, canAccessSchedulingStaff } from "./access";
import { listUnclosedAppointments } from "@worker/db/repositories/metrics.js";

const GENERIC = "No pudimos cargar las citas sin cerrar.";

export interface UnclosedAppointmentDTO {
  appointmentId: string;
  startAt: string;
  siteId: string;
  serviceName: string;
  /** The person's name, or the walk-in guest's; null when neither is known. */
  personName: string | null;
  staffName: string | null;
}

/**
 * D3 «Citas sin cerrar» — the past appointments still scheduled/confirmed after they ended, for
 * the Agenda's quiet daily reminder and its list. Only for whoever can CLOSE an appointment
 * (agenda.book: completar · inasistencia), and only inside that login's reach (site, and its own
 * column for a professional login). Read-only: nothing is closed for them, and nothing is sent.
 */
export async function listUnclosedAppointmentsAction(clientId: string): Promise<{ ok: true; items: UnclosedAppointmentDTO[] } | { ok: false; error: string }> {
  const g = await gateClientModule(clientId, "scheduling", "agenda.book", GENERIC);
  if (!g.ok) return { ok: false, error: g.error };
  const scope = g.context.scope;
  const rows = (await listUnclosedAppointments(scope.tenantId, g.context.client.id, new Date())).filter(
    (r) => canAccessSchedulingSite(scope, r.site_id) && canAccessSchedulingStaff(scope, r.staff_id),
  );
  return {
    ok: true,
    items: rows.map((r) => ({
      appointmentId: r.appointment_id,
      startAt: r.start_at.toISOString(),
      siteId: r.site_id,
      serviceName: r.service_name,
      personName: r.contact_name?.trim() || r.guest_name?.trim() || null,
      staffName: r.staff_name,
    })),
  };
}
