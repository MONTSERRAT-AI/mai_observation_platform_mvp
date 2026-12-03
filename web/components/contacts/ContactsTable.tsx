import Link from "next/link";
import { OriginChip } from "@/components/ui/OriginChip";
import type { CSSProperties } from "react";
import type { ContactListItem, PreferredChannel } from "@worker/db/repositories/contacts.js";
import { PersonAvatar, StaffLabel } from "@/components/ficha/Avatars";
import { ClientTypeChip } from "@/components/ficha/Chips";
import { clientTypeView, staffView } from "@/lib/ficha/build";
import { identityLine, personInitials, personTitle } from "@/lib/ficha/rules";
import { formatInternational } from "@/lib/phone";
import { Chip, ENTITY_ROW_CLS, StackedCell, StageChip, TABLE_HEADER_CLS } from "@/components/ui/primitives";
import { bookingChannelLabel, channelLabel, dataAuthorizationLabel, sourceLabel } from "@/lib/contactLabels";
import { originColumnChip, originColumnDetail } from "@/lib/originDisplay";
import { STAGE_LABEL } from "@/lib/pipelineBoard";
import type { ContactColumnKey } from "@/lib/contactColumns";
import { formatDayMonthEs, formatStampFull, formatStampShort, relativeAgeShort } from "@/lib/format";
import { CORE_TEMPLATE, TABLET_TEMPLATE, contactsTableMinWidth, mobileRowLines, withOptionalTracks } from "@/lib/contactListLayout";
import { displayContactName, isMeaningfulName } from "@/lib/contactName";

/**
 * THE contacts table, in the redesign's shape (docs/ui-redesign-crm-inbox.md §2.3).
 *
 * WHY THIS IS A GRID AND NOT A `<table>`. The design's row is not a row of single
 * values — three of its seven cells stack two lines (name over email, channel over
 * "hace 2 h"), and one is a meter. `<td>` can hold that, but the column WIDTHS then
 * depend on content: a table lays itself out from its cells, so one long email widens
 * the name column and every other row reflows around it. The design specifies fixed
 * proportions (`minmax(200px,1.7fr) …`), and a grid is the only way to actually honour
 * them. The head and the rows read the SAME template constant, which is what keeps them
 * aligned — two hand-written column lists is how a sticky head drifts one pixel off its
 * body.
 *
 * Semantics are preserved explicitly rather than inherited from the tag: the grid
 * carries `role="table"` / `role="row"` / `role="columnheader"` / `role="cell"`, so a
 * screen reader still announces "column 3 of 7, Origen" the way the `<table>` did.
 *
 * ONE REAL LINK PER ROW. The name is a link stretched over the whole row via
 * `after:absolute after:inset-0`, so the entire 54px band is clickable while the row
 * contributes exactly one tab stop and no JS click handler. Anything that must be
 * separately clickable inside the row (the "+ Agregar email" prompt, the → record link)
 * lifts above that overlay with `relative z-10`.
 */

/**
 * The optional columns keep working, appended after `Dueño`.
 *
 * The design has no `Columnas` control, and taking the default view to exactly seven
 * columns is the point of it. But the six optional columns were a real capability
 * (a shop that works by stage, or watches consent, filters on them), and a redesign
 * should not quietly delete function — so they still render, after the core seven,
 * each on a track whose minimum fits its own content (lib/contactListLayout OPTIONAL_TRACKS).
 * The DEFAULT is the artboard; the extras are opt-in.
 *
 * NO CELL PAINTS INTO ANOTHER: every track's minimum fits its column's content, the table's
 * min-width is the sum of those minimums (the scroll container scrolls past it), and anything
 * longer — a chip, a second line — ends in an ellipsis inside its own cell with the full text
 * on hover. test/unit/contactsTableOverflow.test.ts measures this in a real browser.
 */
const OPTIONAL_HEAD: Record<ContactColumnKey, string> = {
  channel: "Canal",
  stage: "Tipo de cliente", // §7 (G-01): the DERIVED type (column key kept as "stage" to avoid a config migration)
  preferredChannel: "Canal preferido", // §3: the DERIVED booking channel
  pipeline: "Pipeline",
  nextAppt: "Próxima cita",
  visits: "Visitas totales",
  barbero: "Profesional habitual", // ux-4 D: the ficha's wording
  autorizacion: "Autorización de datos", // §4 (B-02)
  lastInteraction: "Última interacción",
  consent: "Consentimiento",
  created: "Creado",
};

/**
 * The Origen cell: the AT-1 attribution origin as a chip (Anuncio accent, the rest neutral) over a
 * quiet detail line (ad name · campaign; "Anuncio de prueba" for a test ad; "WhatsApp" / "Reservado
 * por otra persona"; etc.). When the viewer can't see origin (staff), it falls back to the channel.
 */
function OriginCell({ c, canSeeOrigin }: { c: ContactListItem; canSeeOrigin: boolean }) {
  if (!canSeeOrigin) {
    return <span className="truncate text-[0.8125rem] text-muted">{sourceLabel(c.channel)}</span>;
  }
  const chip = originColumnChip(c.origin_kind);
  const detail = originColumnDetail({
    originKind: c.origin_kind,
    adName: c.origin_ad_name,
    adHeadline: c.origin_ad_headline,
    adIsTest: c.origin_ad_is_test,
    campaignName: c.origin_campaign_name,
  });
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <OriginChip chip={chip} />
      {detail ? (
        <span className="truncate text-[0.6875rem] text-faint" title={detail}>{detail}</span>
      ) : null}
    </span>
  );
}

export function ContactsTable({
  clientId,
  contacts,
  selectedId,
  optionalColumns,
  hrefWith,
  now,
  canSeeOrigin,
  canEdit = true,
  sort,
}: {
  /** The VALIDATED client the page resolved — every link out of a row stays inside it. */
  clientId: string;
  contacts: ContactListItem[];
  selectedId: string | null;
  optionalColumns: ContactColumnKey[];
  /** Builds a link that preserves the whole facet set — the page owns this. */
  hrefWith: (patch: Record<string, string | undefined>) => string;
  now: Date;
  /** Same visibility as the contact's Origen card: agency/owner/setter yes, staff no. When false
   *  the column falls back to the free-text channel (staff never reach this list in practice). */
  canSeeOrigin: boolean;
  /** contacts.edit — without it the «+ Agregar» prompts (which open the edit dialog) are not offered. */
  canEdit?: boolean;
  /** Active sort — drives the Origen and "Visitas atendidas" column aria-sort + the latter's toggle. */
  sort: "recent" | "origin" | "visits";
}) {
  // The record-link (→) column sits LAST in the core template, so the extras have to be spliced
  // in before it rather than appended — otherwise the row menu drifts into the middle
  // of the table the moment one optional column is on.
  // Desktop and tablet templates as CSS variables, picked by breakpoint (see
  // lib/contactListLayout): an inline `gridTemplateColumns` cannot be responsive.
  const gridVars = {
    "--contacts-tpl": withOptionalTracks(CORE_TEMPLATE, optionalColumns),
    "--contacts-tpl-md": withOptionalTracks(TABLET_TEMPLATE, optionalColumns),
    // The table is never narrower than the sum of its tracks' minimums (each sized to fit its
    // column's content): below that the scroll container scrolls sideways, rather than the tracks
    // spilling past a row — or a chip spilling into the next column.
    "--contacts-min": `${contactsTableMinWidth(optionalColumns, "desktop")}px`,
    "--contacts-min-md": `${contactsTableMinWidth(optionalColumns, "tablet")}px`,
  } as CSSProperties;
  const GRID = "grid [grid-template-columns:var(--contacts-tpl-md)] lg:[grid-template-columns:var(--contacts-tpl)]";

  return (
    <>
    {/* ── PHONE (< md): one compact row per contact. The table below is hidden here —
           it measured 860px inside a 345px card at 390. Same links as the table: the row
           opens the quick view (`?c=`), the arrow opens the full record. ── */}
    <ul aria-label="Contactos" className="md:hidden">
      {contacts.map((c) => {
        const selected = c.id === selectedId;
        const base = mobileRowLines(c);
        // ux-4 D: the shared identity rule — the name (or «@usuario»), then ONE line: the phone
        // formatted for reading, else «@usuario», else the email; never a raw channel id.
        const title = displayContactName({ name: c.name, whatsappUsername: c.whatsapp_username, phoneE164: c.phone_e164, channelUserId: c.channel_user_id });
        const identity = identityLine({ phoneDisplay: c.phone_e164 ? formatInternational(c.phone_e164) || null : null, whatsappUsername: c.whatsapp_username, email: c.email, title });
        const lines = { ...base, title, identity: identity ?? base.identity, identityKind: identity ? (c.phone_e164 ? "phone" : "other") : "none" };
        return (
          <li
            key={c.id}
            className={`relative flex min-h-[72px] items-center gap-3 border-b border-line-soft py-2.5 pl-4 pr-1 last:border-b-0 ${selected ? "bg-chip" : ""}`}
          >
            <PersonAvatar initials={avatarInitials(c)} seed={c.id} size="md" />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-1.5">
                <Link
                  href={hrefWith({ c: c.id })}
                  scroll={false}
                  aria-current={selected ? "true" : undefined}
                  title={lines.title}
                  className={`u-focus truncate text-[15px] font-medium tracking-[-0.01em] text-foreground no-underline after:absolute after:inset-0 after:content-[''] ${
                    lines.titleIsId ? "u-mono" : ""
                  }`}
                >
                  {lines.title}
                </Link>
                {c.messaging_consent === "opted_out" ? (
                  <Chip tone="muted" title="Este contacto rechazó la mensajería">
                    no contactar
                  </Chip>
                ) : null}
              </span>
              <span className={`truncate text-[13px] ${lines.identityKind === "none" ? "text-faint" : "tabular-nums text-muted"}`} title={lines.identity}>
                {lines.identity}
              </span>
              <span
                className="truncate text-xs text-faint"
                title={`${canSeeOrigin ? originColumnChip(c.origin_kind).label : sourceLabel(c.channel)} · ${relativeAgeShort(c.last_contact_at, now)}`}
              >
                {canSeeOrigin ? originColumnChip(c.origin_kind).label : sourceLabel(c.channel)} ·{" "}
                <span title={formatStampFull(c.last_contact_at)}>{relativeAgeShort(c.last_contact_at, now)}</span>
              </span>
            </span>
            <Link
              href={`/clients/${clientId}/contacts/${c.id}`}
              aria-label={`Abrir la ficha de ${lines.title}`}
              title="Abrir la ficha"
              className="u-focus relative z-10 inline-flex size-[44px] shrink-0 items-center justify-center rounded-sch-control text-base text-faint no-underline transition-colors hover:bg-subtle hover:text-foreground"
            >
              <span aria-hidden>→</span>
            </Link>
          </li>
        );
      })}
    </ul>

    <div role="table" aria-label="Contactos" style={gridVars} className="hidden md:block md:[min-width:var(--contacts-min-md)] lg:[min-width:var(--contacts-min)]">
      <div
        role="row"
        className={`sticky top-0 z-10 ${GRID} bg-surface ${TABLE_HEADER_CLS}`}
      >
        {/* Sentence-case sans at 590 — NOT the app's older mono-uppercase `u-th`. The
            design moved the table head to the same voice as the panel section headings,
            which is what stops a dense table from reading as a log file. */}
        <span role="columnheader" className={HEAD_CELL}>Nombre</span>
        <span role="columnheader" className={HEAD_CELL}>Teléfono</span>
        <span role="columnheader" className={HEAD_CELL} aria-sort={sort === "origin" ? "ascending" : undefined}>Origen</span>
        {/* §2: "Visitas atendidas" — a sortable header. Clicking toggles sort=visits (most-attended
            first); clicking again clears it back to recency. The figure itself carries no meter. */}
        <span role="columnheader" className="max-lg:hidden" aria-sort={sort === "visits" ? "descending" : undefined}>
          <Link
            href={hrefWith({ sort: sort === "visits" ? undefined : "visits", page: undefined })}
            scroll={false}
            className="relative z-10 inline-flex items-center gap-1 text-inherit no-underline hover:text-foreground"
            title={sort === "visits" ? "Quitar el orden por visitas" : "Ordenar por visitas atendidas"}
          >
            Visitas atendidas
            {sort === "visits" ? <span aria-hidden>↓</span> : null}
          </Link>
        </span>
        {optionalColumns.map((k) => (
          <span key={k} role="columnheader" className={HEAD_CELL} title={OPTIONAL_HEAD[k]}>
            {OPTIONAL_HEAD[k]}
          </span>
        ))}
        {/* The row-menu column has no label; it is announced by its buttons. */}
        <span role="columnheader">
          <span className="sr-only">Acciones</span>
        </span>
      </div>

      {contacts.map((c) => {
        const selected = c.id === selectedId;
        const named = isMeaningfulName(c.name);
        // The shared display name (real name → @username → masked phone → "Sin nombre"), same as the board.
        const display = displayContactName({ name: c.name, whatsappUsername: c.whatsapp_username, phoneE164: c.phone_e164, channelUserId: c.channel_user_id });
        return (
          <div
            role="row"
            key={c.id}
            className={`relative ${GRID} ${ENTITY_ROW_CLS} ${
              // SELECTION IS THE ONLY THING THAT CHANGES A ROW'S GROUND — one step
              // darker, no tint, no left rule. The panel that opens beside it is already
              // the loud signal; a coloured bar as well read as an alert.
              //
              // An overdue task used to paint the row too (`.u-row-overdue`: an amber
              // wash + a 2px amber rule). Two different meanings were competing for the
              // same channel, and the wash lost: a tinted row with a left bar reads as
              // "you are hovering this" or "this one is open", not as "this person has a
              // late task". It moved to a chip on the name — see below.
              selected ? "bg-chip" : "hover:bg-subtle"
            }`}
          >
            {/* ── Nombre: sphere + name over email ── */}
            <span role="cell" className="flex min-w-0 items-center gap-2.5">
              <PersonAvatar initials={avatarInitials(c)} seed={c.id} size="sm" />
              <span className="flex min-w-0 flex-col gap-px">
                <span className="flex min-w-0 items-center gap-1.5">
                  <Link
                    href={hrefWith({ c: c.id })}
                    scroll={false}
                    aria-current={selected ? "true" : undefined}
                    title={display}
                    className={`min-w-0 truncate text-[0.8125rem] tracking-[-0.01em] text-foreground no-underline after:absolute after:inset-0 after:content-[''] hover:underline focus-visible:underline ${
                      named ? "" : "u-mono"
                    }`}
                  >
                    {display}
                  </Link>
                  {/* A contact who opted out must be visible as such ANYWHERE someone
                      might decide to message them — so this rides the name, not an
                      optional column that can be switched off. */}
                  {c.messaging_consent === "opted_out" ? (
                    <span className="shrink-0">
                      <Chip tone="muted" title="Este contacto rechazó la mensajería">
                        no contactar
                      </Chip>
                    </span>
                  ) : null}
                </span>
                {/* The email is the second line. An EMPTY one is a prompt that does the
                    thing — it opens this contact's panel with the edit dialog already
                    up — so it lifts above the row's stretched link. */}
                {c.email ? (
                  <span className="truncate text-[0.6875rem] text-faint" title={c.email}>{c.email}</span>
                ) : !canEdit ? null : (
                  <Link
                    href={hrefWith({ c: c.id, edit: "1" })}
                    scroll={false}
                    className="relative z-10 w-fit text-[0.6875rem] text-faint hover:text-foreground hover:underline"
                  >
                    + Agregar email
                  </Link>
                )}
              </span>
            </span>

            {/* ── Teléfono (+ JP-3 WhatsApp username as a secondary line) ── */}
            <span role="cell" className="flex min-w-0 flex-col gap-px">
              {/* ux-4 D: the shared formatter — the phone formatted for reading (on the server),
                  else «@usuario» on its own; never a raw channel id. */}
              {c.phone_e164 ? (
                <span className="block truncate text-[0.8125rem] tabular-nums text-muted" title={c.phone_e164}>
                  {formatInternational(c.phone_e164) || c.phone_e164}
                </span>
              ) : c.whatsapp_username ? null : !canEdit ? (
                <span className="text-[0.75rem] text-faint">—</span>
              ) : (
                <Link
                  href={hrefWith({ c: c.id, edit: "1" })}
                  scroll={false}
                  className="relative z-10 text-[0.75rem] text-faint hover:text-foreground hover:underline"
                >
                  + Agregar número
                </Link>
              )}
              {c.whatsapp_username ? (
                <span className={`truncate ${c.phone_e164 ? "text-[0.75rem] text-faint" : "text-[0.8125rem] text-muted"}`} title={`Usuario de WhatsApp · @${c.whatsapp_username}`}>
                  @{c.whatsapp_username}
                </span>
              ) : null}
            </span>

            {/* ── Origen: the AT-1 attribution origin (a chip + a quiet detail line), gated like
                   the contact's Origen card. Falls back to the free-text channel when not visible. ── */}
            <span role="cell" className="min-w-0">
              <OriginCell c={c} canSeeOrigin={canSeeOrigin} />
            </span>

            {/* ── Visitas atendidas (desktop only; the record keeps the figure). The COMPLETED-visit
                   count over the date of the last visit — no meter: a visit count is a magnitude a
                   shop reads as a number, and the bar only ever said "busy relative to this page". ── */}
            <span role="cell" className="min-w-0 max-lg:hidden" title={visitsTitle(c)}>
              {/* ux-4 D: the ficha's «Asistencia» wording — «Aún sin visitas», «3 veces», the
                  no-shows in warn, then the last visit. */}
              <StackedCell
                primary={<span className="tabular-nums">{c.visit_count === 0 ? "Aún sin visitas" : `${c.visit_count} ${c.visit_count === 1 ? "vez" : "veces"}`}</span>}
                secondary={
                  c.last_visit_at || c.no_show_count > 0 ? (
                    <>
                      {c.last_visit_at ? <span title={formatStampFull(c.last_visit_at)}>Última visita {formatDayMonthEs(c.last_visit_at)}</span> : null}
                      {c.last_visit_at && c.no_show_count > 0 ? " · " : null}
                      {c.no_show_count > 0 ? <span className="text-warn">{c.no_show_count} {c.no_show_count === 1 ? "inasistencia" : "inasistencias"}</span> : null}
                    </>
                  ) : undefined
                }
              />
            </span>

            {/* ── The opt-in extras (§6: Tipo de cliente · Canal preferido · Barbero · Autorización ·
                   Pipeline are the default set; Última interacción is now one of these). ── */}
            {optionalColumns.map((k) => (
              <span key={k} role="cell" className="min-w-0 truncate text-[0.8125rem] text-muted" title={optionalCellTitle(k, c, now)}>
                <OptionalCell column={k} contact={c} clientId={clientId} now={now} />
              </span>
            ))}

            {/* ── Open the record. A LINK to the contact's full record rather than a
                   popover: every action (edit, book, note, merge) already lives on the
                   record and the panel, so a third copy of a menu would be a third place
                   to keep in sync. It used to wear `···`, which promises a menu it never
                   opened, and pointed at the legacy /contacts/{id} — a detour through
                   the no-client shell ("Elige un cliente") before the redirect landed.
                   The arrow is the app's "go to" mark ("Ver en la agenda →"). ── */}
            <span role="cell" className="text-right">
              <Link
                href={`/clients/${clientId}/contacts/${c.id}`}
                aria-label={`Abrir la ficha de ${display}`}
                title="Abrir la ficha"
                className="relative z-10 inline-flex size-6 items-center justify-center rounded-sm text-xs text-faint no-underline transition-colors hover:bg-subtle hover:text-foreground max-lg:size-[44px] max-lg:text-sm"
              >
                <span aria-hidden>→</span>
              </Link>
            </span>
          </div>
        );
      })}
    </div>
    </>
  );
}

/** One optional cell's content. Kept beside the head map so the two cannot drift. */
function OptionalCell({
  column,
  contact: c,
  clientId,
  now,
}: {
  column: ContactColumnKey;
  contact: ContactListItem;
  /** The validated client — the pipeline deep-link stays inside it. */
  clientId: string;
  now: Date;
}) {
  switch (column) {
    case "channel":
      return <>{sourceLabel(c.channel)}</>;
    case "stage":
      // §7 (G-01): the derived "Tipo de cliente"; archived (an action, not a type) keeps its own badge.
      return c.stage === "archived" ? <StageChip stage="archived" /> : <ClientTypeChip clientType={clientTypeView(c.customer_type)} />;
    case "preferredChannel":
      // §3: the DERIVED booking channel (most-booked over the last 10, ties → most recent); when the
      // contact has no bookings it falls back to the first-contact channel, flagged "(primer contacto)".
      return c.preferred_booking_channel ? (
        <>{bookingChannelLabel(c.preferred_booking_channel, c.preferred_booking_channel_is_first_contact)}</>
      ) : (
        <span className="text-faint">—</span>
      );
    case "autorizacion":
      // §4 (B-02): data-authorization status (date + source, "(reconstruida)" when inferred) or "No aplica".
      return <>{dataAuthorizationLabel(c)}</>;
    case "pipeline":
      // §6: the ONE pipeline signal — the stage of their OPEN sale, a link to that sale's drawer; a
      // contact with no open opportunity reads "Sin venta abierta" (a closed sale is not an open one).
      return c.pipeline_status === "open" && c.pipeline_opportunity_id && c.pipeline_stage ? (
        <Link
          href={`/clients/${clientId}/pipeline?opp=${c.pipeline_opportunity_id}`}
          title={`Ver la venta en el pipeline · ${STAGE_LABEL[c.pipeline_stage]}`}
          className="relative z-10 inline-flex w-fit min-w-0 max-w-full items-center rounded-full bg-chip px-2 py-0.5 text-[0.625rem] font-medium text-foreground no-underline hover:bg-subtle"
        >
          <span className="min-w-0 truncate">{STAGE_LABEL[c.pipeline_stage]}</span>
        </Link>
      ) : (
        <span className="text-faint">Sin venta abierta</span>
      );
    case "lastInteraction":
      // §6: demoted from the spine — the channel we'd reach them on, over how long ago we last heard.
      return (
        <StackedCell
          primary={c.last_channel ? channelLabel(c.last_channel as PreferredChannel) : <span className="text-faint">—</span>}
          secondary={<span title={formatStampFull(c.last_contact_at)}>{relativeAgeShort(c.last_contact_at, now)}</span>}
        />
      );
    case "nextAppt":
      return c.next_appointment_at ? (
        <span className="u-mono text-foreground" title={formatStampFull(c.next_appointment_at)}>
          {formatStampShort(c.next_appointment_at)}
        </span>
      ) : (
        <span className="text-faint">—</span>
      );
    case "visits":
      return <span className="u-mono">{c.appointment_count}</span>;
    case "barbero":
      // §4: the usual barber — most completed visits, ties → most recent; "—" when no visits.
      // ux-4 D: the shared professional label (photo, else initials), as in the ficha.
      return c.usual_staff_name ? <StaffLabel staff={staffView(c.usual_staff_name, c.usual_staff_photo_url, c.usual_staff_id)!} /> : <span className="text-faint">—</span>;
    case "consent":
      return <>{c.messaging_consent.replace("_", " ")}</>;
    case "created":
      return (
        <span title={formatStampFull(c.created_at)}>{relativeAgeShort(c.created_at, now)}</span>
      );
  }
}

/** A header label never runs into the next column: it truncates inside its own track. */
const HEAD_CELL = "min-w-0 truncate";

/** The «Visitas atendidas» cell's full text, for when its second line ends in an ellipsis. */
function visitsTitle(c: ContactListItem): string {
  const count = c.visit_count === 0 ? "Aún sin visitas" : `${c.visit_count} ${c.visit_count === 1 ? "vez" : "veces"}`;
  const last = c.last_visit_at ? `Última visita ${formatDayMonthEs(c.last_visit_at)}` : null;
  const noShows = c.no_show_count > 0 ? `${c.no_show_count} ${c.no_show_count === 1 ? "inasistencia" : "inasistencias"}` : null;
  const secondary = [last, noShows].filter(Boolean).join(" · ");
  return secondary ? `${count} · ${secondary}` : count;
}

/** An optional text cell's full text (hover), for values that can end in an ellipsis. Chips and
 *  stamps that already carry their own title return undefined. */
function optionalCellTitle(column: ContactColumnKey, c: ContactListItem, now: Date): string | undefined {
  switch (column) {
    case "channel":
      return sourceLabel(c.channel);
    case "preferredChannel":
      return c.preferred_booking_channel ? bookingChannelLabel(c.preferred_booking_channel, c.preferred_booking_channel_is_first_contact) : undefined;
    case "autorizacion":
      return dataAuthorizationLabel(c);
    case "lastInteraction":
      return `${c.last_channel ? channelLabel(c.last_channel as PreferredChannel) : "—"} · ${relativeAgeShort(c.last_contact_at, now)}`;
    case "consent":
      return c.messaging_consent.replace("_", " ");
    default:
      return undefined;
  }
}

/** The shared avatar's letters: from the shared title rule (real name, else «@usuario»); «#» for
 *  someone known only by a number, «?» for nobody at all — the same as every ficha. */
function avatarInitials(c: ContactListItem): string {
  const t = personTitle({ name: c.name, whatsappUsername: c.whatsapp_username });
  return personInitials(t.name, t.placeholder, Boolean(c.phone_e164));
}
