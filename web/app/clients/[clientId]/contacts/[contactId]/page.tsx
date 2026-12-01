import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { requireClientModulePage } from "@/lib/clientModuleAccess";
import { can } from "@/lib/access";
import { isUuid } from "@/lib/clientModuleValidation";
import { getContactById } from "@worker/db/repositories/contacts.js";
import { listCampaignsWithStats } from "@worker/db/repositories/attribution.js";
import { getContactTimeline } from "@worker/db/repositories/contactTimeline.js";
import { listAppointmentsForContact } from "@worker/db/repositories/scheduling/appointments.js";
import { loadContactEditPayload } from "@/lib/contactPanel";
import { loadModules, loadPersonFicha, timelineSourcesFor } from "@/lib/ficha/load";
import { fichaViewerFor } from "@/lib/ficha/viewer";
import { ContactRecordPage } from "@/components/contacts/ContactRecordPage";

/**
 * Client-scoped contact RECORD — the full contact page (ux-3 D). It is the person's ficha laid out
 * for a page (components/ficha/PersonRecord): the same identity header, chips, sections and actions
 * as Contactos, Inbox and Pipeline, two columns on desktop and one on a phone.
 *
 * Everything is BUILT ON THE SERVER for this viewer (lib/ficha/load loadPersonFicha), so what the
 * viewer may not see never leaves the server (ux-2 audit gap 1, full page):
 *   customer value («Ha gastado»)   payments.view (a sum of cobros)
 *   origin                          campaigns.view;   assigning one: campaigns.manage
 *   the sale                        pipeline.view;    its amount: payments.view
 *   timeline messages / appointments  inbox.view / agenda.view (timelineSourcesFor — the page and
 *                                   its «Cargar más» action read the same sources)
 * Gated by the `crm` module + contacts.view (404 for foreign/default/disabled).
 */
export default async function ClientContactDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string; contactId: string }>;
  searchParams: Promise<{ from?: string }>;
}) {
  await connection();
  const { clientId, contactId } = await params;
  if (!isUuid(contactId)) notFound();
  const { scope, client } = await requireClientModulePage(clientId, "crm", "contacts.view");
  const { from } = await searchParams;
  const tenantId = scope.tenantId;
  const viewer = fichaViewerFor(scope, client.id);

  const contact = await getContactById(tenantId, contactId, client.id);
  if (!contact) notFound();

  // Assigning an origin is only for an origin that was never captured (setContactOriginManualAction
  // refuses the rest) and only with campaigns.manage.
  const originAssignable =
    can(scope, "campaigns.manage", client.id) && (contact.origin_kind === null || contact.origin_kind === "unknown" || contact.origin_kind === "import");
  const modules = await loadModules(tenantId, client.id);
  const sources = timelineSourcesFor(modules, viewer);

  const [view, timeline, edit, campaigns, appts] = await Promise.all([
    loadPersonFicha(tenantId, client.id, contactId, viewer, "record"),
    getContactTimeline(tenantId, client.id, contactId, { kinds: sources }),
    can(scope, "contacts.edit", client.id)
      ? loadContactEditPayload(tenantId, client.id, contactId, {
          userId: scope.userId,
          canAssignOthers: can(scope, "contacts.manage_others", client.id),
          canDelete: can(scope, "contacts.delete", client.id),
          canManageTagCatalog: can(scope, "contacts.tags", client.id),
        })
      : Promise.resolve(null),
    originAssignable ? listCampaignsWithStats(tenantId, client.id) : Promise.resolve([]),
    // Each appointment's own site zone for the timeline (a contact can visit several sites).
    sources.includes("appointment") ? listAppointmentsForContact(tenantId, contactId, client.id) : Promise.resolve([]),
  ]);
  if (!view) notFound();

  const listHref = `/clients/${client.id}/contacts${from ? `?from=${encodeURIComponent(from)}` : ""}`;

  return (
    // `relative` makes this the record's PANEL REGION: the contact editor anchors to the content
    // column, exactly as it does on the list.
    <main className="relative flex w-full flex-1 flex-col gap-[var(--content-pad)]">
      <Link
        href={listHref}
        className="u-th inline-flex w-fit items-center gap-1.5 rounded-md py-1 transition-colors hover:text-foreground max-sm:min-h-[44px] max-sm:min-w-[44px]"
      >
        ← Contactos
      </Link>
      <ContactRecordPage
        view={view}
        edit={edit}
        listHref={listHref}
        timeline={{
          items: timeline.items.map((it) => ({ id: it.id, kind: it.kind, occurred_at: it.occurred_at, actor: it.actor, summary: it.summary, ref: it.ref, meta: it.meta })),
          cursor: timeline.nextCursor,
          appointmentTimezones: Object.fromEntries(appts.map((a) => [a.id, a.site_timezone])),
        }}
        origin={originAssignable ? { campaigns: campaigns.map((c) => ({ id: c.id, name: c.name })) } : null}
      />
    </main>
  );
}
