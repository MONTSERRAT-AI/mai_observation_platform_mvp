import { connection } from "next/server";
import { requireClientModulePage } from "@/lib/clientModuleAccess";
import { can } from "@/lib/access";
import {
  listContacts,
  summarizeContacts,
  UNASSIGNED_OWNER,
  type ContactStage,
  type ContactTaskFilter,
} from "@worker/db/repositories/contacts.js";
import { listOpenCandidates } from "@worker/db/repositories/contactIdentities.js";
import { listCampaignsWithStats } from "@worker/db/repositories/attribution.js";
import { isOriginGroupKey, kindsForGroup } from "@/lib/originDisplay";
import { listMembersForTenant } from "@worker/db/repositories/tenantMembers.js";
import { DuplicateCandidates } from "@/components/contacts/DuplicateCandidates";
import { ContactsFilterMenu, ContactsOverflowMenu, ContactsSearch } from "@/components/contacts/ContactsToolbar";
import { ContactsTable } from "@/components/contacts/ContactsTable";
import { parseColumns } from "@/lib/contactColumns";
import { Pagination } from "@/components/ui/primitives";
import { ContactsEmptyState } from "@/components/contacts/ContactsEmptyState";
import { PAGE_SIZE } from "@/lib/contactColumns";
import { PageShell } from "@/components/ui/PageShell";
import { ModuleHeader } from "@/components/ui/ModuleHeader";
import { loadContactEditPayload, loadContactPanel } from "@/lib/contactPanel";
import { isClientModuleEnabled } from "@worker/db/repositories/clientModules.js";
import { isUuid } from "@/lib/clientModuleValidation";
import { ContactSidePanel } from "@/components/contacts/ContactSidePanel";
import { ContactsPanelLane } from "@/components/contacts/ContactsPanelLane";
import { listFieldDefinitions } from "@worker/db/repositories/clientFieldDefinitions.js";
import { NewContactButton } from "@/components/contacts/form/NewContactButton";

const STAGES = new Set<string>(["new", "active", "customer", "archived"]);
const TASK_FILTERS = new Set<string>(["open", "overdue"]);

/**
 * Client-scoped Contacts (Phase 3A — the canonical CRM list), in the final visual
 * language. Gated by the central resolver: session + canAccessClient + real
 * non-default client of the tenant + `crm` module enabled — any failure is a 404.
 * Every query passes the VALIDATED clientId explicitly (also for owner/admin), so
 * the list, the facets and the summary can only ever see this client's people.
 * `from` (the origin workflow) is preserved on every control and detail link.
 *
 * The redesign added the Owner + Tasks facets and the summary strip. Both are
 * SERVER-SIDE and bounded: the facets are predicates on the same client-scoped
 * query, the open-task counts come from ONE grouped aggregate on the list query,
 * and the strip is ONE extra grouped query — never a per-row lookup.
 */
export default async function ClientContactsPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string }>;
  searchParams: Promise<{
    q?: string;
    from?: string;
    /** 1-based page number — the redesign's numbered pagination (§2.4). */
    page?: string;
    stage?: string;
    owner?: string;
    tasks?: string;
    /** AT-2 lead-origin facets: an origin GROUP key, and a campaign id. */
    origin?: string;
    campaign?: string;
    /** Sort order for the list: `origin` groups by lead origin; `visits` orders by Visitas
     *  atendidas (§2); anything else = recency (default). */
    sort?: string;
    cols?: string;
    /** The contact whose panel is open, mirroring the inbox's `?c=`. */
    c?: string;
    /** `1` opens that panel with the edit dialog already up — what the row's
     *  "+ Agregar email" / "+ Agregar número" placeholders link to. */
    edit?: string;
    /** §4: `1` shows test data (contacts named "TEST" or with a test-ad origin), hidden by default. */
    test?: string;
  }>;
}) {
  await connection();
  const { clientId } = await params;
  const { scope, client } = await requireClientModulePage(clientId, "crm", "contacts.view");
  const { q, from, page: pageRaw, stage, owner, tasks, origin, campaign, sort, cols, c: selectedId, edit, test } = await searchParams;
  const includeTest = test === "1" || test === "true";

  // Validate every facet before it reaches SQL — an unknown value is simply no
  // filter (never an error page, never an unfiltered tenant-wide read).
  const stageFilter = stage && STAGES.has(stage) ? (stage as ContactStage) : undefined;
  const taskFilter = tasks && TASK_FILTERS.has(tasks) ? (tasks as ContactTaskFilter) : undefined;
  const search = q?.trim() || undefined;

  // AT-2 lead-origin facets. The origin GROUP expands to its kinds; "Desconocido" also
  // matches a NULL (never-classified) origin. The campaign facet is validated against this
  // client's real campaigns below (so a forged id is simply no filter).
  const originGroup = isOriginGroupKey(origin) ? origin : undefined;
  const originKinds = originGroup ? kindsForGroup(originGroup) : undefined;
  const includeNullOrigin = originGroup === "desconocido";
  // The attribution Origen column + sort have the SAME visibility as the contact's Origen card.
  const canSeeOrigin = can(scope, "campaigns.view", client.id);
  // §2: "Visitas atendidas" is sortable by anyone; origin sort stays gated on seeing origin.
  const sortBy: "recent" | "origin" | "visits" =
    sort === "visits" ? "visits" : canSeeOrigin && sort === "origin" ? "origin" : "recent";

  // Owner names: ONE members query + an in-memory map (never a per-row lookup). Campaigns
  // feed the "Campaña" facet (and validate the campaign filter) — a small bounded query.
  const [members, campaigns] = await Promise.all([
    listMembersForTenant(scope.tenantId),
    listCampaignsWithStats(scope.tenantId, client.id),
  ]);
  const ownerName = new Map(members.map((m) => [m.user_id, m.name ?? m.email]));
  // Only a real member of this tenant (or the "unassigned" sentinel) is a valid owner.
  const ownerFilter =
    owner === UNASSIGNED_OWNER ? UNASSIGNED_OWNER : owner && ownerName.has(owner) ? owner : undefined;
  const campaignFilter = campaign && campaigns.some((c) => c.id === campaign) ? campaign : undefined;

  const filters = {
    search,
    stage: stageFilter,
    owner: ownerFilter,
    tasks: taskFilter,
    clientId: client.id, // ALWAYS the validated client — the list stays inside it
  };

  // PAGE NUMBER. Clamped to >= 1 here; the upper bound needs the total, which arrives
  // with the query below, so an out-of-range page is corrected AFTER the read rather
  // than guessed at before it.
  const requestedPage = Math.max(1, Math.trunc(Number(pageRaw)) || 1);

  // Duplicate merge + custom-field management are owner/admin only (server-gated too).
  // What this viewer may do here — from its permissions; the actions re-check each one.
  const manageOthers = can(scope, "contacts.manage_others", client.id);
  const canDeleteContacts = can(scope, "contacts.delete", client.id);
  const canTags = can(scope, "contacts.tags", client.id);
  const canFields = can(scope, "contacts.fields", client.id);
  const canEdit = can(scope, "contacts.edit", client.id);
  const canExport = can(scope, "contacts.export", client.id);
  const [{ items: contacts, total: matched }, summary, candidates, formFieldDefs] = await Promise.all([
    listContacts(scope.tenantId, {
      ...filters,
      // AT-2 facets go to the LIST (and its withTotal count) only — the summary strip keeps
      // describing the whole book under the base filters, so its stage/owner counts stay a
      // drill-in target rather than collapsing to the origin slice.
      originKinds,
      includeNullOrigin,
      includeTest, // §4: hide test data unless ?test=1
      campaignId: campaignFilter,
      sort: sortBy,
      limit: PAGE_SIZE,
      offset: (requestedPage - 1) * PAGE_SIZE,
      withTotal: true,
    }),
    summarizeContacts(scope.tenantId, filters),
    canDeleteContacts ? listOpenCandidates(scope.tenantId, client.id) : Promise.resolve([]),
    // The create drawer's "configured by the business" block. Loaded with the list (one
    // small bounded query) rather than on open, so the form has no loading state.
    listFieldDefinitions(scope.tenantId, client.id, { enabledOnly: true }),
  ]);

  // Who this user may assign a contact to — the SAME rule the record page applies:
  // owner/admin may pick anyone with access to this client, a member only themselves.
  // The server action re-checks it; this only shapes the picker.
  const assignableOwners = members
    .filter((m) => (manageOthers ? m.member_client_id === null || m.member_client_id === client.id : m.user_id === scope.userId))
    .map((m) => ({ userId: m.user_id, label: m.name ?? m.email }));

  // The SELECTED contact's panel. Loaded server-side alongside the list — the panel
  // is `?c=`, so a selection is a normal navigation and its data arrives with the
  // page instead of a second client round-trip. An id from another client resolves to
  // null (loadContactPanel re-scopes it), so a forged `?c=` opens nothing.
  const panelId = selectedId && isUuid(selectedId) ? selectedId : null;
  // NO TIMELINE QUERY. The panel used to open an `Actividad` tab, so this page fetched a
  // page of the unified timeline on every selection. That tab is gone (three tabs now,
  // matching the artboard), and with it the query — the timeline is the record's centre
  // column, one click away, and paying for it here on every row click bought nothing.
  const [panel, schedulingEnabled, panelEdit] = panelId
    ? await Promise.all([
        loadContactPanel(scope.tenantId, client.id, panelId),
        isClientModuleEnabled(scope.tenantId, client.id, "scheduling"),
        // The whole-contact edit payload, from the SAME loader the record header uses,
        // so the two doors into editing cannot disagree. Client-scoped: a `?c=` from
        // another client resolves to null and no Edit button is offered.
        // No contacts.edit → no Edit button at all (the action would refuse it).
        canEdit
          ? loadContactEditPayload(scope.tenantId, client.id, panelId, {
              userId: scope.userId,
              canAssignOthers: manageOthers,
              canDelete: canDeleteContacts,
              canManageTagCatalog: canTags,
            })
          : Promise.resolve(null),
      ])
    : ([null, false, null] as const);

  // `matched` is the count for THESE filters; summary.total is the client's whole book.
  // The footer and the pager both read `matched`, so "Mostrando 1–15 de 312" and the
  // number of pages can never describe two different sets.
  const total = matched ?? contacts.length;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(requestedPage, pageCount);
  const firstShown = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const lastShown = (page - 1) * PAGE_SIZE + contacts.length;

  // JP-7: the "Pipeline" column is visible BY DEFAULT. Absent ?cols ⇒ show pipeline; the toolbar
  // writes the "none" sentinel when the user clears every optional column, so it stays hidden.
  const visibleColumns = cols == null ? parseColumns("pipeline") : parseColumns(cols);
  const base = `/clients/${client.id}/contacts`;
  const fromQS = from ? `?from=${encodeURIComponent(from)}` : "";
  const filtered = Boolean(search || stageFilter || ownerFilter || taskFilter || originGroup || campaignFilter);

  /** Any page link keeps the whole facet set (and `from`) intact. */
  const hrefWith = (patch: Record<string, string | undefined>): string => {
    const p = new URLSearchParams();
    const merged: Record<string, string | undefined> = {
      q,
      from,
      stage,
      owner,
      tasks,
      origin,
      campaign,
      sort,
      cols,
      // Page 1 is the default and stays out of the URL, so a fresh list has a clean
      // link and `?page=1` never shows up in someone's address bar.
      page: page > 1 ? String(page) : undefined,
      c: selectedId,
      ...patch,
    };
    // `edit` is a one-shot: it must never ride along on the next link the user clicks.
    for (const [k, v] of Object.entries(merged)) if (v) p.set(k, v);
    const qs = p.toString();
    return qs ? `${base}?${qs}` : base;
  };

  const now = new Date();
  const ownerOptions = members
    .filter((m) => m.member_client_id === null || m.member_client_id === client.id)
    .map((m) => ({ userId: m.user_id, label: m.name ?? m.email }));

  return (
    // THE GUTTER comes from the shell's scroll container (see app/layout.tsx), so this
    // page only owns the rhythm BETWEEN its own blocks.
    //
    // TWO COLUMNS AT THE TOP LEVEL — list on the left, ficha on the right — and the
    // ficha is a sibling of the HEADER, not of the table. It used to live inside the
    // table's row, so it started below the header card and lost ~100px of the page it
    // needed most: the notes composer and the notes themselves fell off the bottom on a
    // laptop. Now the panel spans the full content height (its wrapper is self-stretch)
    // and the header + table collapse into the remaining width, which is also why the
    // search bar no longer has to share its row with the panel's 380px.
    <main className="flex min-h-0 w-full flex-1 gap-3">
      {/* THE LANE owns the right column and decides who is in it — the ficha while a row
          is selected, `Nuevo contacto` while the form is open. Both are the same box at
          the same width, so both narrow the list instead of covering it. */}
      <ContactsPanelLane
        create={{
          clientId: client.id,
          owners: assignableOwners,
          fieldDefs: formFieldDefs.map((d) => ({ id: d.id, key: d.key, label: d.label, type: d.type, options: d.options })),
          defaultOwnerId: assignableOwners.some((o) => o.userId === scope.userId) ? scope.userId : null,
          canManageTagCatalog: canTags,
        }}
        ficha={
          panel && panelId ? (
            /* Sibling of the list column, so it stretches over the header's height too.
               flex-col (not block) inside: as a block child it sized to its own content,
               which is why every tab left the panel a different height and the page
               jumped on each switch. */
            <ContactSidePanel
              key={panelId}
              clientId={client.id}
              contactId={panelId}
              data={panel}
              viewerUserId={scope.userId}
              viewerIsFullAccess={manageOthers}
              schedulingEnabled={schedulingEnabled}
              openEdit={edit === "1"}
              closeHref={hrefWith({ c: undefined, edit: undefined })}
              recordHref={`${base}/${panelId}${fromQS}`}
              edit={panelEdit}
            />
          ) : null
        }
      >
      {/* THE LIST COLUMN: everything that describes the whole book — the duplicate
          callout, the header card, the table card — stacked with the page's own rhythm. */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-[var(--content-pad)]">
      {canDeleteContacts ? <DuplicateCandidates clientId={client.id} candidates={candidates} /> : null}

      {/* HEADER CARD (design image 23, the Equipo layout): the title + count, a WIDE
          search, and the primary — its own card, SEPARATE from the table. It spans the
          LIST COLUMN's width, so it narrows with the table when the ficha is open. */}
      <ModuleHeader
        title="Contactos"
        count={summary.total}
        center={<ContactsSearch />}
        // The PRIMARY rides its own slot so the phone header can give it the title row
        // (see ModuleHeader): Filtrar used to sit on top of "Contactos" at 360–390px.
        primary={canEdit ? <NewContactButton /> : undefined}
        actions={
          <>
          {/* ONE ROW, ACTIONS FOLDED (design 27a). Only Buscar, Filtrar and the
              primary stay visible; Columnas, Orden, Exportar and Campos del
              negocio live in `···`. Six controls in a row stopped being a
              hierarchy and became a wall, and with the detail panel open the row
              wrapped — which moved the primary and made the header's height
              depend on the viewport. */}
          <ContactsFilterMenu owners={ownerOptions} campaigns={campaigns.map((c) => ({ id: c.id, name: c.name }))} />
          <ContactsOverflowMenu
            clientId={client.id}
            visibleColumns={visibleColumns}
            fieldsHref={canFields ? `${base}/fields` : undefined}
            canExport={canExport}
          />
          </>
        }
      />

      {/* THE TABLE CARD: just the table and the pager now — the controls moved up into
          the header card, and the rest into `···`.

          CLIPS (the PageShell default). It used to opt out, which is why its corners
          read as square next to the header card's rounded ones: a full-bleed table
          with a sticky head paints straight over the radius unless the card clips.
          Opting out was only ever needed for a card hosting a popover, and this one
          no longer has any — the row menu is a Link, not a dropdown. */}
      <PageShell>
        {contacts.length === 0 ? (
          <ContactsEmptyState
            filtered={filtered}
            clearHref={hrefWith({ q: undefined, stage: undefined, owner: undefined, tasks: undefined, origin: undefined, campaign: undefined, page: undefined })}
          />
        ) : (
          <>
            {/* flex-1 so the white surface continues below the last row instead of
                stopping at the table and exposing the canvas. */}
            <div className="min-h-0 flex-1 overflow-auto">
              <ContactsTable
                clientId={client.id}
                contacts={contacts}
                selectedId={panelId}
                ownerName={ownerName}
                optionalColumns={visibleColumns}
                hrefWith={hrefWith}
                now={now}
                canSeeOrigin={canSeeOrigin}
                canEdit={canEdit}
                sort={sortBy}
              />
            </div>

            {/* ── The pager (§2.4) ── */}
            <div className="flex shrink-0 items-center gap-3 border-t border-line-row px-4 py-2.5">
              <span className="text-[0.71875rem] text-faint">
                Mostrando {firstShown}–{lastShown} de {total}
                {total === 1 ? " contacto" : " contactos"}
              </span>
              <span className="ml-auto">
                <Pagination
                  page={page}
                  pageCount={pageCount}
                  hrefForPage={(n) => hrefWith({ page: n > 1 ? String(n) : undefined })}
                />
              </span>
            </div>
          </>
        )}
      </PageShell>
      </div>

      </ContactsPanelLane>
    </main>
  );
}
