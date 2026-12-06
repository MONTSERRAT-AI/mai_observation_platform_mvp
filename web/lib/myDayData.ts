import "server-only";
import { can, canAccessSchedulingSite, canAccessSchedulingStaff } from "./access";
import { resolveClientModuleContext } from "./clientModuleAccess";
import { performanceAccess } from "./performanceAccess";
import { apptClientLabel } from "./apptClientLabel";
import { apptFichaHref } from "./myDay";
import { serviceColorOf, type ServiceColor } from "./serviceColor";
import type { Appt } from "@/components/scheduling/AgendaView";
import { listSites } from "@worker/db/repositories/scheduling/sites.js";
import { listStaff } from "@worker/db/repositories/scheduling/staff.js";
import { listServices } from "@worker/db/repositories/scheduling/services.js";
import { listAgendaRange } from "@worker/db/repositories/scheduling/appointments.js";
import { myDayTotals } from "@worker/db/repositories/performance.js";
import { performanceTotals, type PerformanceTotals } from "@worker/metrics/performance.js";
import { myDayPeriod, type MetricsPeriod } from "@worker/metrics/period.js";

/**
 * fase-4b — the server loader of «Mi día», the professional's home (docs/ux/my-day.md). ALL
 * enforcement is here; the page and the refresh action only render what this returns:
 *   - gate: the scheduling module + performance.own + agenda.view, and THE rule
 *     (performanceAccess) must say «own»: «Mi día» exists only for a login bound to one staff
 *     record. Anyone else (Dueño, Recepción, agency) gets an indistinguishable 404 — their screens are
 *     the Agenda and «Rendimiento por profesional».
 *   - every read is filtered to his own staff id in SQL: the tiles (the metrics module) and today's
 *     appointments (the Agenda's own range read, `staffId`). Nothing about anyone else is read.
 *   - the appointments carry what the Agenda gives a professional login: the client's name, never a
 *     phone or an email.
 * Day: today in his site's timezone, compared with the same weekday last week (myDayPeriod).
 */

export interface MyDayAppt {
  /** The Agenda's appointment shape (the charge step takes it as is). */
  appt: Appt;
  person: string;
  colorKey: ServiceColor;
  /** Opens its ficha in the Agenda. */
  href: string;
}

export interface MyDayView {
  clientId: string;
  timezone: string;
  todayKey: string;
  asOf: string;
  period: MetricsPeriod;
  staffName: string;
  totals: PerformanceTotals | null;
  lastWeek: PerformanceTotals | null;
  /** Today's appointments, in time order (the client derives next / sin cerrar with its clock). */
  appointments: MyDayAppt[];
  /** agenda.book: he may close his appointments. */
  canClose: boolean;
  /** payments.record: «Completar y cobrar» opens the charge step; without it «Marcar completada». */
  canCharge: boolean;
  monthHref: string;
  agendaHref: string;
  state: "normal" | "error";
}

export type MyDayResult = ({ ok: true } & MyDayView) | { ok: false };

export async function loadMyDayView(clientId: string, now = new Date()): Promise<MyDayResult> {
  const res = await resolveClientModuleContext(clientId, "scheduling", ["performance.own"]);
  if (!res.ok) return { ok: false };
  const { scope, client } = res.context;
  const access = performanceAccess({
    boundStaffId: scope.schedulingStaffId,
    canOwn: can(scope, "performance.own", client.id),
    // «Mi día» is never a team screen: the owner's door is «Rendimiento por profesional».
    canTeam: false,
  });
  if (!access.ok || access.mode !== "own" || !can(scope, "agenda.view", client.id)) return { ok: false };
  const tenantId = scope.tenantId;
  const staffId = access.staffId;

  const allStaff = await listStaff(tenantId, { clientId: client.id, includeInactive: true });
  const me = allStaff.find((s) => s.id === staffId);
  if (!me) return { ok: false };
  const sites = await listSites(tenantId, { clientId: client.id, includeInactive: true });
  const site = sites.find((s) => s.id === me.site_id);
  if (!site) return { ok: false };
  const tz = site.timezone;
  const period = myDayPeriod(now, tz);
  const today = period.window!;
  const base = {
    clientId: client.id,
    timezone: tz,
    todayKey: today.fromDay,
    asOf: now.toISOString(),
    period,
    staffName: me.name,
    canClose: can(scope, "agenda.book", client.id),
    canCharge: can(scope, "payments.record", client.id),
    monthHref: `/clients/${client.id}/scheduling/rendimiento`,
    agendaHref: `/clients/${client.id}/scheduling/agenda`,
  };
  try {
    const win = (w: NonNullable<MetricsPeriod["window"]>) => ({ fromIso: w.fromIso, toIso: w.toIso, fromDay: w.fromDay, toDay: w.toDay });
    const [totals, rows, catalogue] = await Promise.all([
      myDayTotals({ tenantId, clientId: client.id, now, today: win(today), lastWeek: win(period.compare!), staffId }),
      // The Agenda's own range read, his column only (`staffId` in SQL), today in his site's day.
      listAgendaRange(tenantId, { siteId: site.id, clientId: client.id, staffId, from: new Date(today.fromIso), to: new Date(today.toIso) }),
      listServices(tenantId, client.id, true),
    ]);
    const colorById = new Map(catalogue.map((s) => [s.id, serviceColorOf(s)]));
    const categoryById = new Map(catalogue.map((s) => [s.id, s.category]));
    const appointments: MyDayAppt[] = rows
      .filter((a) => a.staff_id === staffId)
      .map((a) => {
        const colorKey = colorById.get(a.service_id) ?? serviceColorOf({ name: a.service_name_snapshot });
        const appt: Appt = {
          id: a.id,
          public_reference: a.public_reference,
          staff_id: a.staff_id,
          staff_name: a.staff_name,
          service_id: a.service_id,
          start_at: a.start_at.toISOString(),
          service_end_at: a.service_end_at.toISOString(),
          service_name: a.service_name_snapshot,
          service_category: categoryById.get(a.service_id) ?? null,
          service_color: colorKey,
          duration_min: a.duration_min_snapshot,
          price: a.price_snapshot,
          status: a.status,
          origin: a.origin,
          contact_id: a.contact_id,
          contact_name: a.contact_name,
          // A professional login: the name only — never a phone or an email (as the Agenda).
          primary_identity: null,
          guest_name: a.contact_id ? null : a.guest_name,
          guest_phone: null,
          guest_email: null,
          source_conversation_id: null,
          // The same checks every write re-runs on the server (gateAppointment).
          can_modify: base.canClose && canAccessSchedulingSite(scope, a.site_id) && canAccessSchedulingStaff(scope, a.staff_id),
          payment_state: null,
          review: [],
        };
        return { appt, person: apptClientLabel(appt), colorKey, href: apptFichaHref(client.id, appt, today.fromDay) };
      })
      .sort((x, y) => Date.parse(x.appt.start_at) - Date.parse(y.appt.start_at) || (x.appt.id < y.appt.id ? -1 : 1));
    return {
      ok: true,
      ...base,
      totals: performanceTotals(totals.today, undefined),
      lastWeek: performanceTotals(totals.lastWeek, undefined),
      appointments,
      state: "normal",
    };
  } catch {
    // Access already succeeded: say the day is unavailable, never show fabricated zeroes.
    return { ok: true, ...base, totals: null, lastWeek: null, appointments: [], state: "error" };
  }
}
