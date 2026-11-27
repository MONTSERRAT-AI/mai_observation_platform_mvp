import "server-only";
import { query } from "@worker/db/client.js";
import { listAppointments, type AppointmentListItem } from "@worker/db/repositories/scheduling/appointments.js";
import { paymentStatesForAppointments } from "@worker/db/repositories/scheduling/payments.js";
import { listSites } from "@worker/db/repositories/scheduling/sites.js";
import { listServicesForSite } from "@worker/db/repositories/scheduling/services.js";
import { listStaff } from "@worker/db/repositories/scheduling/staff.js";
import { listContacts } from "@worker/db/repositories/contacts.js";
import { formatInternational } from "@/lib/phone";
import { priceLabelCOP } from "@/lib/money";
import { timezoneLabel } from "@/lib/siteCalendar";
import { buildAppointmentFicha, buildPersonFicha, staffView, type FichaViewer, type PersonRaw } from "./build";
import { fichaDate, fichaDay, fichaDuration } from "./format";
import type { AppointmentFichaView, FichaContext, NewAppointmentView, PersonFichaView, PersonIdentity, TechItem } from "./model";
import { identityLine, personInitials, personTitle } from "./rules";
import { loadAppointmentRaw, loadModules, loadPersonRaw, loadStaffPhotos, unlinkedIdentity } from "./load";
import {
  AGENCY_VIEWER,
  forceLongText,
  forceNoConversation,
  forceNoOrigin,
  forceNoStaffPhotos,
  forceUsernameOnly,
  PROFESSIONAL_VIEWER,
  SETTER_NO_MONEY_VIEWER,
  SETTER_VIEWER,
} from "./reviewVariants";

/**
 * REVIEW ONLY — the cases /dev/fichas draws (agency users, staging/dev only; see the page).
 *
 * Each case is looked for in the client's REAL data with a read-only, client-scoped SELECT; when
 * the data has no example, a «Caso forzado» variant of a real person is drawn instead (changed in
 * memory only, lib/ficha/reviewVariants). The data is loaded with the agency's reach and then
 * BUILT with the case's viewer, so «Recepción sin cobros» shows exactly what that login would see.
 */

export type ReviewCase =
  | { id: string; group: string; title: string; look: string; forced: boolean; viewerLabel: string; kind: "person"; view: PersonFichaView }
  | { id: string; group: string; title: string; look: string; forced: boolean; viewerLabel: string; kind: "appointment"; view: AppointmentFichaView }
  | { id: string; group: string; title: string; look: string; forced: boolean; viewerLabel: string; kind: "new"; view: NewAppointmentView }
  | { id: string; group: string; title: string; look: string; forced: boolean; viewerLabel: string; kind: "unlinked"; view: { identity: PersonIdentity; technical: TechItem[] | null; canLink: boolean } }
  | { id: string; group: string; title: string; look: string; forced: boolean; viewerLabel: string; kind: "loading"; view: { error: boolean } }
  | { id: string; group: string; title: string; look: string; forced: boolean; viewerLabel: string; kind: "record"; view: PersonFichaView };

export interface ReviewData {
  clientId: string;
  clientName: string;
  cases: ReviewCase[];
  notes: string[];
}

async function pickContact(tenantId: string, clientId: string, where: string, order: string): Promise<string | null> {
  const r = await query<{ id: string }>(
    `SELECT c.id FROM contacts c WHERE c.tenant_id = $1 AND c.client_id = $2 AND (${where}) ORDER BY ${order} LIMIT 1`,
    [tenantId, clientId],
  );
  return r.rows[0]?.id ?? null;
}

async function pickOpportunityContact(tenantId: string, clientId: string, where: string, order: string): Promise<string | null> {
  const r = await query<{ contact_id: string }>(
    `SELECT o.contact_id FROM opportunities o WHERE o.tenant_id = $1 AND o.client_id = $2 AND (${where}) ORDER BY ${order} LIMIT 1`,
    [tenantId, clientId],
  );
  return r.rows[0]?.contact_id ?? null;
}

const VIEWER_LABEL = new Map<FichaViewer, string>([
  [AGENCY_VIEWER, "Agencia"],
  [SETTER_VIEWER, "Recepción"],
  [SETTER_NO_MONEY_VIEWER, "Recepción sin «Ver cobros»"],
  [PROFESSIONAL_VIEWER, "Profesional"],
]);

export async function loadFichaReview(tenantId: string, clientId: string, clientName: string, viewerUserId: string, now: Date): Promise<ReviewData> {
  const [modules, staff, sites] = await Promise.all([loadModules(tenantId, clientId), loadStaffPhotos(tenantId, clientId), listSites(tenantId, { clientId })]);
  const timezone = sites[0]?.timezone ?? "America/Bogota";
  // withDuplicates: the Contactos case shows «Más acciones» with the person's real open duplicates.
  const ctx = { modules, staff, timezone, withDuplicates: true, withProfile: true };
  const notes: string[] = [];
  const cases: ReviewCase[] = [];
  const rawCache = new Map<string, PersonRaw | null>();
  const raw = async (id: string | null) => {
    if (!id) return null;
    if (!rawCache.has(id)) rawCache.set(id, await loadPersonRaw(tenantId, clientId, id, AGENCY_VIEWER, ctx));
    return rawCache.get(id) ?? null;
  };
  const person = (id: string, group: string, title: string, look: string, r: PersonRaw, viewer: FichaViewer, context: FichaContext, forced = false) =>
    cases.push({ id, group, title, look, forced, viewerLabel: VIEWER_LABEL.get(viewer) ?? "", kind: "person", view: buildPersonFicha(r, viewer, context, now) });

  // ── People, one per context ──────────────────────────────────────────────────────
  const rich = await raw(
    await pickContact(
      tenantId,
      clientId,
      "true",
      "(SELECT count(*) FROM appointments a WHERE a.contact_id = c.id) + (SELECT count(*) FROM opportunities o WHERE o.contact_id = c.id) DESC, c.last_contact_at DESC",
    ),
  );
  if (!rich) {
    notes.push("Este negocio no tiene contactos: no hay fichas de persona que mostrar.");
  } else {
    cases.push({
      id: "ficha-completa",
      group: "Ficha completa",
      title: "Ficha completa del contacto",
      look: "La misma cabecera, los mismos chips y las mismas secciones, en dos columnas (una en el teléfono). La línea de tiempo va en «Actividad».",
      forced: false,
      viewerLabel: "Agencia",
      kind: "record",
      view: buildPersonFicha(rich, AGENCY_VIEWER, "record", now),
    });
    person("contactos", "La persona", "Desde Contactos", "Todas las secciones; Citas y Notas como secciones, sin pestañas. Compara su alto con el panel actual.", rich, AGENCY_VIEWER, "contactos");

    const inbox = await raw(
      await pickContact(tenantId, clientId, "EXISTS (SELECT 1 FROM conversations v WHERE v.tenant_id = c.tenant_id AND v.contact_id = c.id)", "c.last_contact_at DESC"),
    );
    if (inbox) person("inbox", "La persona", "Desde Inbox", "Solo Próxima cita, Venta, Notas y Etiquetas. Misma cabecera que en Contactos.", inbox, SETTER_VIEWER, "inbox");
    else notes.push("Ningún contacto tiene conversación: falta el caso «Desde Inbox».");

    const lead = await raw(
      (await pickOpportunityContact(tenantId, clientId, "o.status = 'open' AND o.stage = 'lead'", "o.lead_at DESC NULLS LAST")) ??
        (await pickOpportunityContact(tenantId, clientId, "o.status = 'open'", "o.updated_at DESC")),
    );
    // Inbox: a conversation nobody linked to a contact yet (ux-3 B).
    const loose = await query<{ id: string; conversation_ref: string }>(
      `SELECT v.id, v.conversation_ref FROM conversations v
         JOIN workflows w ON w.tenant_id = v.tenant_id AND w.n8n_workflow_id = v.n8n_workflow_id
        WHERE v.tenant_id = $1 AND w.client_id = $2 AND v.contact_id IS NULL
        ORDER BY v.last_message_at DESC NULLS LAST LIMIT 1`,
      [tenantId, clientId],
    );
    const lc = loose.rows[0] ?? { id: "review-unlinked", conversation_ref: "CO.STGC0000REVIEW" };
    cases.push({
      id: "inbox-sin-contacto",
      group: "La persona",
      title: "Desde Inbox, sin contacto",
      look: "La misma cabecera; nunca el id de canal como nombre ni como línea de identidad. «Vincular contacto» y, para la agencia, «Detalles técnicos».",
      forced: !loose.rows[0],
      viewerLabel: "Agencia",
      kind: "unlinked",
      view: { identity: unlinkedIdentity({ conversationId: lc.id, conversationRef: lc.conversation_ref }), technical: [{ label: "ID del canal", value: lc.conversation_ref }], canLink: true },
    });

    if (lead) person("pipeline", "La persona", "Desde Pipeline", "Venta primero, con Calificar y Marcar perdida en el pie; luego Últimos mensajes y Próxima cita.", lead, SETTER_VIEWER, "pipeline");
  }

  // ── Layout breakers ──────────────────────────────────────────────────────────────
  if (rich) {
    const realHandle = await raw(await pickContact(tenantId, clientId, "c.phone_e164 IS NULL AND c.whatsapp_username IS NOT NULL", "c.last_contact_at DESC"));
    person("sin-telefono", "Casos límite", "Sin teléfono, solo @usuario", "El título es el @usuario y no se repite abajo; nunca un id de canal.", realHandle ?? forceUsernameOnly(rich), AGENCY_VIEWER, "contactos", !realHandle);

    const realNoConversation = await raw(
      await pickContact(tenantId, clientId, "NOT EXISTS (SELECT 1 FROM conversations v WHERE v.tenant_id = c.tenant_id AND v.contact_id = c.id)", "c.last_contact_at DESC NULLS LAST"),
    );
    person("sin-conversacion", "Casos límite", "Sin conversación", "«Conversación» sigue primera, deshabilitada, con «Esta persona aún no ha escrito por WhatsApp» al pasar el cursor. Nunca «Llamar».", realNoConversation ?? forceNoConversation(rich), SETTER_VIEWER, "contactos", !realNoConversation);

    person("largos", "Casos límite", "Nombre y servicio muy largos", "Todo trunca en una línea con el texto completo al pasar el cursor; nada empuja el botón de cerrar.", forceLongText(rich), AGENCY_VIEWER, "contactos", true);

    const realNoOrigin = await raw(await pickContact(tenantId, clientId, "c.origin_kind IS NULL", "c.last_contact_at DESC"));
    person("sin-origen", "Casos límite", "Sin origen", "Sin chip de origen (no un «Desconocido» inventado); el resto de la cabecera no se mueve.", realNoOrigin ?? forceNoOrigin(rich), AGENCY_VIEWER, "inbox", !realNoOrigin);

    const hasPhotos = [...staff.values()].some((s) => s.public_photo_url);
    if (hasPhotos) person("sin-foto", "Casos límite", "Profesional sin foto", "Las iniciales ocupan el mismo disco que la foto, al mismo tamaño.", forceNoStaffPhotos(rich), AGENCY_VIEWER, "contactos", true);
    else notes.push("Ningún profesional de este negocio tiene foto: todas las fichas muestran sus iniciales (el caso con foto se ve en un negocio que las tenga).");
  }

  // ── While loading (Inbox and Pipeline fetch their ficha) ──
  cases.push({ id: "cargando", group: "Casos límite", title: "Cargando", look: "El mismo marco mientras llegan los datos: nada salta cuando aparece la persona.", forced: true, viewerLabel: "Agencia", kind: "loading", view: { error: false } });
  cases.push({ id: "error-carga", group: "Casos límite", title: "No se pudo cargar", look: "Una línea y «Reintentar», en el mismo marco.", forced: true, viewerLabel: "Agencia", kind: "loading", view: { error: true } });

  // ── Sales ────────────────────────────────────────────────────────────────────────
  const lost = await raw(await pickOpportunityContact(tenantId, clientId, "o.status = 'lost'", "o.closed_at DESC NULLS LAST"));
  if (lost) person("perdida", "Ventas", "Venta perdida", "La etapa donde se perdió en ámbar, el motivo y «Reabrir venta» en el menú de más acciones.", lost, SETTER_VIEWER, "pipeline");
  else notes.push("No hay ventas perdidas en este negocio.");
  const paid = await raw(await pickOpportunityContact(tenantId, clientId, "o.stage = 'paid'", "o.paid_at DESC NULLS LAST"));
  if (paid) {
    person("pagada", "Ventas", "Venta con pago", "Recepción ve el importe porque su rol trae «Ver cobros».", paid, SETTER_VIEWER, "pipeline");
    person("sin-dinero", "Ventas", "Recepción sin «Ver cobros»", "La misma venta sin importe: la fila «Pagó» no existe. Nada más cambia.", paid, SETTER_NO_MONEY_VIEWER, "pipeline");
  } else notes.push("No hay ventas pagadas en este negocio.");

  // ── Appointments ─────────────────────────────────────────────────────────────────
  if (modules.scheduling) {
    const appts = await listAppointments(tenantId, { clientId, from: new Date(now.getTime() - 120 * 864e5), to: new Date(now.getTime() + 60 * 864e5), limit: 2000 });
    const t = now.getTime();
    const future = (a: AppointmentListItem) => a.start_at.getTime() > t;
    const completed = appts.filter((a) => a.status === "completed");
    const states = await paymentStatesForAppointments(tenantId, clientId, completed.map((a) => a.id));
    const picks: Array<{ id: string; title: string; look: string; a: AppointmentListItem | undefined; viewer: FichaViewer }> = [
      { id: "cita-sin-confirmar", title: "Sin confirmar", look: "El estado es lo primero. «Cancelar cita» y «Marcar inasistencia» están en más acciones y piden confirmación.", a: appts.find((a) => a.status === "scheduled" && future(a)), viewer: AGENCY_VIEWER },
      { id: "cita-confirmada", title: "Confirmada", look: "Profesional con foto o iniciales; origen con el chip compartido; la conversación a un clic en la cabecera de la persona.", a: appts.find((a) => a.status === "confirmed" && future(a)) ?? [...appts].reverse().find((a) => a.status === "confirmed"), viewer: SETTER_VIEWER },
      { id: "cita-cobrada", title: "Completada con cobro", look: "Cobro compacto: estado, total y método en dos líneas. Servicio y profesional bloqueados por el cobro.", a: [...completed].reverse().find((a) => states.get(a.id) === "recorded"), viewer: AGENCY_VIEWER },
      { id: "cita-paso-la-hora", title: "Ya pasó la hora", look: "El aviso corto bajo el estado.", a: [...appts].reverse().find((a) => (a.status === "scheduled" || a.status === "confirmed") && a.service_end_at.getTime() < t), viewer: AGENCY_VIEWER },
    ];
    for (const p of picks) {
      if (!p.a) {
        notes.push(`No hay una cita «${p.title}» en este negocio (últimos 120 días / próximos 60).`);
        continue;
      }
      const r = await loadAppointmentRaw(tenantId, clientId, p.a, AGENCY_VIEWER, { ...ctx, viewerUserId });
      cases.push({ id: p.id, group: "La cita", title: p.title, look: p.look, forced: false, viewerLabel: VIEWER_LABEL.get(p.viewer) ?? "", kind: "appointment", view: buildAppointmentFicha(r, p.viewer, now) });
    }
    const paidAppt = picks[2].a;
    if (paidAppt) {
      const r = await loadAppointmentRaw(tenantId, clientId, paidAppt, AGENCY_VIEWER, { ...ctx, viewerUserId });
      cases.push({ id: "cita-sin-dinero", group: "La cita", title: "Completada, Recepción sin «Ver cobros»", look: "Sin sección Cobro; el precio de lista sigue como hoy (lo ve quien ve la agenda).", forced: false, viewerLabel: VIEWER_LABEL.get(SETTER_NO_MONEY_VIEWER)!, kind: "appointment", view: buildAppointmentFicha(r, SETTER_NO_MONEY_VIEWER, now) });
    }
    const forPro = picks[1].a ?? picks[0].a;
    if (forPro) {
      const r = await loadAppointmentRaw(tenantId, clientId, forPro, AGENCY_VIEWER, { ...ctx, viewerUserId });
      cases.push({ id: "cita-profesional", group: "La cita", title: "Vista de un profesional", look: "Sin teléfono, sin Conversación ni ficha completa (la regla de la Agenda para un profesional).", forced: false, viewerLabel: VIEWER_LABEL.get(PROFESSIONAL_VIEWER)!, kind: "appointment", view: buildAppointmentFicha(r, { ...PROFESSIONAL_VIEWER }, now) });
    }

    // ── Nueva cita ─────────────────────────────────────────────────────────────────
    const site = sites[0];
    if (site) {
      const [services, siteStaff, recent] = await Promise.all([
        listServicesForSite(tenantId, site.id),
        listStaff(tenantId, { siteId: site.id, bookableOnly: true }),
        modules.crm ? listContacts(tenantId, { clientId, limit: 6, includeTest: true }) : Promise.resolve({ items: [] }),
      ]);
      cases.push({
        id: "nueva-cita",
        group: "Nueva cita",
        title: "Nueva cita",
        look: "Servicios como lista compacta (nombre, duración y precio en una línea), clientes recientes con la línea de identidad compartida. Las horas libres son de ejemplo.",
        forced: false,
        viewerLabel: "Agencia",
        kind: "new",
        view: {
          clientId,
          siteName: site.name,
          dayLabel: fichaDay(now.toISOString(), site.timezone, now),
          services: services
            .filter((s) => s.active)
            .map((s) => ({ id: s.id, name: s.name, durationLabel: fichaDuration(s.effective_duration_min), price: priceLabelCOP(s.effective_price) })),
          recentClients: recent.items.map((c) => {
            const title = personTitle({ name: c.name, whatsappUsername: c.whatsapp_username });
            const hint = c.next_appointment_at
              ? `Cita el ${fichaDate(c.next_appointment_at.toISOString(), site.timezone, now)}`
              : c.last_visit_at
                ? `Vino el ${fichaDate(c.last_visit_at.toISOString(), site.timezone, now)}`
                : null;
            return {
              id: c.id,
              name: title.name,
              identityLine: identityLine({ phoneDisplay: c.phone_e164 ? formatInternational(c.phone_e164) : null, whatsappUsername: c.whatsapp_username, email: c.email, title: title.name }),
              initials: personInitials(title.name, title.placeholder, !!c.phone_e164),
              avatarSeed: c.id,
              hint,
            };
          }),
          staff: siteStaff.map((s) => ({ id: s.id, staff: staffView(s.name, s.public_photo_url)! })),
          slots: exampleSlots(),
          timezoneLabel: `Hora de ${timezoneLabel(site.timezone, now)}`,
        },
      });
    }
  } else notes.push("La agenda está apagada en este negocio: no hay fichas de cita ni «Nueva cita».");

  return { clientId, clientName, cases, notes };
}

/** Illustrative free times for the review (the real availability call stays in the Agenda). */
function exampleSlots(): string[] {
  return ["09:00", "09:45", "10:30", "11:15", "13:00", "13:45", "14:30", "15:15", "16:00", "16:45", "17:30"];
}
