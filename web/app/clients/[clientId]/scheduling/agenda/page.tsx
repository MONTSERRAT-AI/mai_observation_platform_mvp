import { ModuleSurface, SurfaceHeader } from "@/components/ui/module/ModuleSurface";
import { personTitle } from "@/lib/ficha/rules";
import { NoSitesState } from "@/components/scheduling/NoSitesState";
import { connection } from "next/server";
import { requireClientModulePage } from "@/lib/clientModuleAccess";
import { can, canAccessSchedulingSite, canAccessSchedulingStaff, isSchedulingStaff } from "@/lib/access";
import { listSites } from "@worker/db/repositories/scheduling/sites.js";
import { effectiveMargin, listClosingMargins, listStaff } from "@worker/db/repositories/scheduling/staff.js";
import { listServices, listServicesForSite } from "@worker/db/repositories/scheduling/services.js";
import { serviceColorOf } from "@/lib/serviceColor";
import { listAgendaRange, getAppointmentById } from "@worker/db/repositories/scheduling/appointments.js";
import { cookies } from "next/headers";
import { agendaViewCookieName, monthWindow, resolveAgendaView, stepMonth } from "@/lib/agendaMonth";
import { listExceptions } from "@worker/db/repositories/scheduling/exceptions.js";
import { isClientModuleEnabled } from "@worker/db/repositories/clientModules.js";
import { getContactById } from "@worker/db/repositories/contacts.js";
import { isUuid } from "@/lib/clientModuleValidation";
import { utcToZonedParts, zonedPartsToUtc } from "@worker/scheduling/timezone.js";
import { AgendaView } from "@/components/scheduling/AgendaView";
import { loadOccurrences } from "@worker/db/repositories/scheduling/series.js";
import { reviewByAppointment, reviewLabels } from "@/lib/agendaReview";
import { paymentStatesForAppointments } from "@worker/db/repositories/scheduling/payments.js";

/**
 * Client-scoped Agenda (Phase 3A — the canonical route). Gated by the central
 * `scheduling` resolver (404 for foreign/default/disabled/missing). ALL data is
 * loaded with the VALIDATED client id — never scope.memberClientId — so
 * owner/admin get the same hard scoping as members. A `?site=` belonging to
 * another client can't match any loaded site, so it silently falls back to the
 * first valid one. Contact links only render when CRM is also enabled.
 */
export default async function ClientAgendaPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string }>;
  searchParams: Promise<{
    site?: string;
    date?: string;
    view?: string;
    from?: string;
    book?: string;
    reschedule?: string;
    return?: string;
    /** Open the agenda filtered to one professional (from the Equipo screens). */
    staff?: string;
    /** Open one appointment's detail (from a professional's "Hoy" list). */
    appt?: string;
  }>;
}) {
  await connection();
  const { clientId } = await params;
  const { scope, client } = await requireClientModulePage(clientId, "scheduling", "agenda.view");
  const canBook = can(scope, "agenda.book", client.id);
  const sp = await searchParams;
  const tenantId = scope.tenantId;

  // The CANONICAL validated client id — the only client filter used below.
  const allSites = await listSites(tenantId, { clientId: client.id });
  const sites = allSites.filter((candidate) => canAccessSchedulingSite(scope, candidate.id));
  if (sites.length === 0) {
    return (
      // The shared «Aún no hay sedes» (NoSitesState) on the module surface, under the
      // screen's own title — not a dashed box in a narrow column (auditoría 2026-11-03, F04).
      <ModuleSurface label="Agenda">
        <SurfaceHeader title="Agenda" />
        <NoSitesState clientId={client.id} canManageSites={can(scope, "settings.sites", client.id)} reason="Las citas se agendan en una sede." />
      </ModuleSurface>
    );
  }

  // C-4.1 reschedule deep-link: resolve the appointment (tenant-scoped; re-check the
  // client + that it's still live) so we land on ITS site + day with the modal open —
  // one click from the contact record, no hunting. Its site/date override the params.
  let openReschedule: string | null = null;
  let forcedSiteId: string | undefined;
  let forcedDate: string | undefined;
  if (canBook && sp.reschedule && isUuid(sp.reschedule)) {
    const appt = await getAppointmentById(tenantId, sp.reschedule);
    if (appt && appt.client_id === client.id && (appt.status === "scheduled" || appt.status === "confirmed")) {
      openReschedule = appt.id;
      forcedSiteId = appt.site_id;
      const at = sites.find((s) => s.id === appt.site_id);
      if (at) {
        const p = utcToZonedParts(appt.start_at, at.timezone);
        forcedDate = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
      }
    }
  }

  // ux-3 «open THIS appointment» deep link (the fichas' Citas / Próxima cita): resolve the
  // appointment the same way (tenant-scoped, this client, a site this login may see) and land on
  // ITS site + day, so `?appt=` opens it even when it is at another site or the link's `date`
  // is stale. Anything else is ignored, exactly as before.
  if (!openReschedule && sp.appt && isUuid(sp.appt)) {
    const appt = await getAppointmentById(tenantId, sp.appt);
    const at = appt && appt.client_id === client.id ? sites.find((s) => s.id === appt.site_id) : undefined;
    if (appt && at) {
      forcedSiteId = appt.site_id;
      const p = utcToZonedParts(appt.start_at, at.timezone);
      forcedDate = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
    }
  }

  // A ?site= from another client never matches this client's sites → first valid.
  const site = sites.find((s) => s.id === (forcedSiteId ?? sp.site)) ?? sites[0];

  // Resolve the local day (site tz) → a UTC [dayStart, dayEnd) window.
  const todayParts = utcToZonedParts(new Date(), site.timezone);
  const dateStr = forcedDate
    ? forcedDate
    : sp.date && /^\d{4}-\d{2}-\d{2}$/.test(sp.date)
      ? sp.date
      : `${todayParts.year}-${String(todayParts.month).padStart(2, "0")}-${String(todayParts.day).padStart(2, "0")}`;
  const [y, m, d] = dateStr.split("-").map(Number);
  // The DAY window is what booking/availability always uses (the modal asks for slots
  // inside it), so it is computed unconditionally and passed through untouched.
  const dayStart = zonedPartsToUtc(y, m, d, 0, 0, site.timezone);
  const dayEnd = zonedPartsToUtc(y, m, d + 1, 0, 0, site.timezone);

  // View mode (fase-2 B): ?view= wins; without it, the view THIS user used last (a cookie
  // named after the user, written by the view switch); a deep link to one appointment or a
  // booking lands on Día. `week` / `month` widen ONLY the range handed to the one read below —
  // same query, same repository, same client scoping.
  const viewCookie = agendaViewCookieName(scope.userId);
  const view = resolveAgendaView({
    param: sp.view,
    remembered: (await cookies()).get(viewCookie)?.value,
    deepLink: Boolean(sp.appt || sp.reschedule || sp.book),
  });
  // Week starts Monday, in the SITE's timezone (never the server's).
  const weekdayOfDate = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun
  const mondayOffset = weekdayOfDate === 0 ? -6 : 1 - weekdayOfDate;
  const month = monthWindow(dateStr, site.timezone);
  const rangeStart = view === "month" ? month.from : view === "week" ? zonedPartsToUtc(y, m, d + mondayOffset, 0, 0, site.timezone) : dayStart;
  const rangeEnd = view === "month" ? month.to : view === "week" ? zonedPartsToUtc(y, m, d + mondayOffset + 7, 0, 0, site.timezone) : dayEnd;

  // PREVIOUS equivalent window, for the KPI deltas. Same query, same client scoping,
  // just shifted back by the range's own length — so "vs last week" compares like
  // with like (a 7-day week against the prior 7 days, a day against the day before);
  // a month against the previous CALENDAR month.
  // The phone agenda's day strip shows which days of THIS week have appointments, even
  // in the day view — so the week window is always known.
  const weekStart = zonedPartsToUtc(y, m, d + mondayOffset, 0, 0, site.timezone);
  const weekEnd = zonedPartsToUtc(y, m, d + mondayOffset + 7, 0, 0, site.timezone);

  const rangeMs = rangeEnd.getTime() - rangeStart.getTime();
  const prevStart = view === "month" ? monthWindow(stepMonth(dateStr, -1), site.timezone).from : new Date(rangeStart.getTime() - rangeMs);
  const prevEnd = new Date(rangeStart.getTime());

  // fase-2 B: a PROFESSIONAL login sees only its own appointments, in every view — filtered in
  // the query itself, so another professional's appointments never reach this login's browser.
  // Owner, Recepción and agency read the whole site (the professional filter narrows on screen).
  const isStaff = isSchedulingStaff(scope);
  const myStaffId = scope.schedulingStaffId;
  const ownOnly = isStaff && myStaffId ? { staffId: myStaffId } : {};

  const [allStaff, services, catalogue, appts, prevAppts, crmEnabled, inboxEnabled, exceptions, weekAppts, occurrences] = await Promise.all([
    // includeInactive: a deactivated barber must still get a lane IF they have
    // appointments in the VISIBLE RANGE — otherwise their (intact) appointments have
    // nowhere to render and disappear. Note the range is now day OR week, so this
    // covers a barber deactivated mid-week too. The booking form still offers ACTIVE
    // staff only (AgendaView).
    listStaff(tenantId, { siteId: site.id, clientId: client.id, includeInactive: true }),
    listServicesForSite(tenantId, site.id),
    // fase-2 A: the whole catalogue (archived too), only for the COLOUR of each appointment's
    // service — a service later archived or taken off this site keeps its colour on its history.
    listServices(tenantId, client.id, true),
    // ONE read of the visible window (a whole month included). A professional login reads only
    // its own column (`ownOnly`); the site is already pinned by canAccessSchedulingSite.
    listAgendaRange(tenantId, { siteId: site.id, from: rangeStart, to: rangeEnd, clientId: client.id, ...ownOnly }),
    listAgendaRange(tenantId, { siteId: site.id, from: prevStart, to: prevEnd, clientId: client.id, ...ownOnly }),
    // CRM/inbox drawer links are for owner/setter (they can open contacts/conversations);
    // a staff login never sees contacts or the inbox, so those links are withheld.
    isSchedulingStaff(scope) ? Promise.resolve(false) : isClientModuleEnabled(tenantId, client.id, "crm"),
    isSchedulingStaff(scope) ? Promise.resolve(false) : isClientModuleEnabled(tenantId, client.id, "inbox"),
    // BLOCKED time (schedule_exceptions) overlapping the visible range, for THIS site
    // only — drawn on the board so a blocked hour never reads as bookable whitespace.
    listExceptions(tenantId, { siteId: site.id, from: rangeStart, to: rangeEnd }),
    // Same query, same scoping, over the week — only COUNTED (per site-local day).
    view === "day" ? listAgendaRange(tenantId, { siteId: site.id, from: weekStart, to: weekEnd, clientId: client.id, ...ownOnly }) : Promise.resolve(null),
    // Usual breaks + recurring blocks (migration 1818) over the visible range — the same
    // read the availability engine uses, so the grid draws exactly what is not bookable.
    loadOccurrences({ tenantId, siteId: site.id, timeZone: site.timezone, from: rangeStart, to: rangeEnd, staffIds: null }),
  ]);
  const margins = await listClosingMargins(tenantId, allStaff.map((s) => s.id));
  const review = reviewByAppointment({
    timeZone: site.timezone,
    siteHours: site.opening_hours,
    staffHours: new Map(allStaff.map((s) => [s.id, s.working_hours])),
    closingMargins: new Map([...margins].map(([id, m]) => [id, effectiveMargin(m)] as const)),
    appointments: appts,
    blocks: exceptions,
    occurrences,
  });
  const weekCounts: Record<string, number> = {};
  for (const a of weekAppts ?? appts) {
    if (a.status === "cancelled") continue;
    // A staff login's phone agenda is "Mi agenda": count only its own appointments.
    if (isSchedulingStaff(scope) && a.staff_id !== scope.schedulingStaffId) continue;
    const p = utcToZonedParts(a.start_at, site.timezone);
    const key = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
    weekCounts[key] = (weekCounts[key] ?? 0) + 1;
  }
  // Lanes = every ACTIVE staff member + any INACTIVE one who still has an appointment in
  // this window. Deactivation is forward-looking: it stops new bookings, never hides the
  // history that already points at that resource.
  const apptStaffIds = new Set(appts.map((a) => a.staff_id));
  // Lanes = active staff + anyone with an appointment in range. fase-2 B: a professional
  // login sees only its OWN lane, in every view (it reads only its own appointments above).
  const staff = allStaff.filter((s) => (isStaff ? s.id === myStaffId : s.active || apptStaffIds.has(s.id)));

  /** The same four metrics the view shows, computed over an arbitrary window. */
  const summarise = (rows: typeof appts) => {
    const settled = rows.filter((a) => a.status !== "cancelled");
    const pct = (n: number) => (settled.length === 0 ? null : Math.round((n / settled.length) * 100));
    return {
      total: rows.length,
      completedPct: pct(rows.filter((a) => a.status === "completed").length),
      noShowPct: pct(rows.filter((a) => a.status === "no_show").length),
      revenue: settled.reduce((sum, a) => sum + (Number(a.price_snapshot) || 0), 0),
    };
  };

  // C-4.1 book-for-contact deep-link: prefill the "new appointment" modal with the
  // contact (locked, not typed) so staff never retype identity already on the record.
  // Only when CRM is on and the contact really belongs to this client.
  let prefillBook: { contactId: string; contactName: string } | null = null;
  if (canBook && sp.book && isUuid(sp.book) && crmEnabled && can(scope, "contacts.view", client.id)) {
    const c = await getContactById(tenantId, sp.book, client.id);
    // Never the raw channel id (a WhatsApp BSUID) as the name: the shared title rule.
    if (c) prefillBook = { contactId: c.id, contactName: personTitle({ name: c.name, whatsappUsername: c.whatsapp_username }).name };
  }

  // C-5 0b: after a deep-linked book/reschedule, return to the contact record the user
  // came from. `return` is a PLAIN contact id (UUID-validated), never an arbitrary URL —
  // used only to build the in-app /contacts/{id} path.
  const returnContactId = sp.return && isUuid(sp.return) ? sp.return : null;

  // Deep links from the Equipo screens: a ?staff= that is not one of THIS site's lanes,
  // or an ?appt= that is not in the loaded range, is ignored (never trusted, never fetched).
  const initialStaffId = sp.staff && isUuid(sp.staff) && staff.some((s) => s.id === sp.staff) ? sp.staff : null;
  const initialApptId = sp.appt && isUuid(sp.appt) && appts.some((a) => a.id === sp.appt) ? sp.appt : null;

  // serviceId → stored category and palette colour, built once for the whole board.
  const serviceCategoryById = new Map(catalogue.map((s) => [s.id, s.category]));
  const serviceColorById = new Map(catalogue.map((s) => [s.id, serviceColorOf(s)]));

  // TIME OFF blocks in the visible window (site-wide + per-staff). A STAFF login sees only
  // its OWN blocks and site closures (matrix: "own only"); everyone else sees them all. The
  // reason is internal — it's withheld from a staff login for anyone else's block (here, that
  // case is already filtered out, so every block it does see carries its reason).
  const rawBlocks = exceptions;
  const blocks = rawBlocks
    .filter((b) => !isStaff || b.staff_id === null || b.staff_id === myStaffId)
    .map((b) => ({
      id: b.id,
      staff_id: b.staff_id,
      starts_at: b.starts_at.toISOString(),
      ends_at: b.ends_at.toISOString(),
      reason: b.reason,
      public_reason: b.public_reason ?? null,
    }));
  // Who may create/edit blocks (the server re-enforces): staff time off → owner/setter/agency
  // (agenda.block); site closures → hours.manage. The time-off actions re-check both.
  const canBlockStaff = can(scope, "agenda.block", client.id);
  const canBlockSite = can(scope, "hours.manage", client.id);
  // A staff login sees its own and the site's breaks/blocks — never another
  // professional's internal reason (same rule as dated blocks above).
  const seriesOccurrences = occurrences
    .filter((o) => !isStaff || o.staff_id === null || o.staff_id === myStaffId)
    .map((o) => ({
      key: `${o.series_id}:${o.date}`,
      seriesId: o.series_id,
      kind: o.kind,
      staffId: o.staff_id,
      date: o.date,
      startsAt: o.from.toISOString(),
      endsAt: o.until.toISOString(),
      moved: o.moved,
      reason: o.reason,
      publicReason: o.public_reason,
    }));

  // PY-2 «Cobro pendiente»: only a login with payments.view receives payment states (and
  // only for appointments in its reach) — nobody else gets them, not even hidden.
  const canViewPayments = can(scope, "payments.view", client.id);
  const paymentStates = canViewPayments
    ? await paymentStatesForAppointments(scope.tenantId, client.id, appts.filter((a) => a.status === "completed" && canAccessSchedulingSite(scope, a.site_id) && canAccessSchedulingStaff(scope, a.staff_id)).map((a) => a.id))
    : new Map<string, "recorded" | "pending">();

  return (
    <AgendaView
      clientId={client.id}
      canViewPayments={canViewPayments}
      canRecordPayments={can(scope, "payments.record", client.id)}
      canVoidPayments={can(scope, "payments.void", client.id)}
      clientName={client.name}
      weekCounts={weekCounts}
      initialStaffId={initialStaffId}
      initialApptId={initialApptId}
      basePath={`/clients/${client.id}/scheduling/agenda`}
      contactsBase={crmEnabled && can(scope, "contacts.view", client.id) ? `/clients/${client.id}/contacts` : null}
      inboxBase={inboxEnabled && can(scope, "inbox.view", client.id) ? `/clients/${client.id}/inbox` : null}
      prefillBook={prefillBook}
      openReschedule={openReschedule}
      returnContactId={returnContactId}
      from={sp.from ?? null}
      canManage={can(scope, "team.manage", client.id)}
      canOperate={canBook}
      canBlockStaff={canBlockStaff}
      canBlockSite={canBlockSite}
      blocks={blocks}
      seriesOccurrences={seriesOccurrences}
      // Breaks are part of a schedule: a professional's needs team.manage, the site's
      // settings.sites or hours.manage (the server re-checks — scheduleSeriesActions).
      canEditStaffBreaks={can(scope, "team.manage", client.id)}
      canEditSiteBreaks={can(scope, "settings.sites", client.id) || can(scope, "hours.manage", client.id)}
      // A staff login books only into its OWN column — the modal locks the barber picker
      // to this id (the server enforces it regardless).
      lockStaffId={isSchedulingStaff(scope) ? scope.schedulingStaffId : null}
      timezone={site.timezone}
      date={dateStr}
      dayStartIso={dayStart.toISOString()}
      dayEndIso={dayEnd.toISOString()}
      sites={sites.map((s) => ({ id: s.id, name: s.name, timezone: s.timezone }))}
      currentSiteId={site.id}
      // Weekly hours come off the site/staff rows ALREADY loaded above — no extra
      // query. They only drive the "closed" hatching of a day / barber lane.
      openingHours={site.opening_hours}
      staff={staff.map((s) => ({ id: s.id, name: s.name, active: s.active, workingHours: s.working_hours, photoUrl: s.public_photo_url }))}
      services={services.map((s) => ({ id: s.id, name: s.name, duration_min: s.effective_duration_min, category: s.category, color: serviceColorOf(s), price: s.effective_price }))}
      view={view}
      viewCookie={viewCookie}
      kpis={summarise(appts)}
      previousKpis={summarise(prevAppts)}
      rangeStartIso={rangeStart.toISOString()}
      rangeEndIso={rangeEnd.toISOString()}
      appointments={appts.map((a) => ({
        id: a.id,
        public_reference: a.public_reference,
        staff_id: a.staff_id,
        staff_name: a.staff_name,
        service_id: a.service_id,
        start_at: a.start_at.toISOString(),
        service_end_at: a.service_end_at.toISOString(),
        service_name: a.service_name_snapshot,
        // The colour family the OPERATOR chose, resolved through the live catalogue
        // (the appointment stores only a name snapshot). A service that has since been
        // removed from the site yields undefined → the card falls back to inferring
        // the family from the snapshot name, exactly as before this column existed.
        service_category: serviceCategoryById.get(a.service_id) ?? null,
        // fase-2 A: the block's colour — the live service's palette colour; a service that no
        // longer exists falls back to the family its snapshot name suggests (as before).
        service_color: serviceColorById.get(a.service_id) ?? serviceColorOf({ name: a.service_name_snapshot }),
        duration_min: a.duration_min_snapshot,
        price: a.price_snapshot,
        status: a.status,
        origin: a.origin,
        contact_id: a.contact_id,
        contact_name: a.contact_name,
        // What was typed for a walk-in WITHOUT a contact (display only). A professional
        // login gets the name, never the phone/email (same rule as primary_identity).
        guest_name: a.contact_id ? null : a.guest_name,
        guest_phone: a.contact_id || isSchedulingStaff(scope) ? null : a.guest_phone,
        guest_email: a.contact_id || isSchedulingStaff(scope) ? null : a.guest_email,
        review: reviewLabels(review.get(a.id)),
        primary_identity: isSchedulingStaff(scope) ? null : a.primary_identity,
        // May THIS login act on THIS appointment — the exact checks gateAppointment
        // (lib/schedulingActions.ts) applies to every write and to the activity read.
        // Visibility is unchanged: a staff login still sees the whole site.
        can_modify:
          canBook && canAccessSchedulingSite(scope, a.site_id) && canAccessSchedulingStaff(scope, a.staff_id),
        source_conversation_id: a.source_conversation_id,
        payment_state: paymentStates.get(a.id) ?? null,
      }))}
    />
  );
}
