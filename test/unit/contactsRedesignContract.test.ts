import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * SOURCE-LEVEL CONTRACT TESTS for the Contacts / Contact-record / Inbox VISUAL
 * redesign (no HTTP, no DB, no React render) — the same technique the existing
 * nav/workspace contracts use, and for the same reason: these surfaces are client
 * components + `server-only` pages that can't be invoked from the root runner.
 *
 * The point of THIS file is that the redesign was supposed to change how things
 * LOOK and nothing else. So it guards the behaviour a restyle can silently break:
 * the facets stay URL-driven, `from` survives, the keyset cursor is reset (not
 * carried) when filters change, Columns stays presentational, the inbox keeps
 * `?c=` + the workflow scope, and light/dark share one structure.
 */

const web = fileURLToPath(new URL('../../web/', import.meta.url));
const read = (rel: string): string => readFileSync(`${web}${rel}`, 'utf8');
/** Drop /* … *​/ and // comments, so "counts exactly once" assertions can't be
 *  satisfied (or broken) by prose that merely NAMES the thing. */
const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
/** Every .tsx under web/, so a "defined exactly once" assertion can look everywhere
 *  rather than at the handful of files someone remembered to list. */
const allTsx = (dir = ''): string[] =>
  readdirSync(`${web}${dir}`, { withFileTypes: true }).flatMap((e) => {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.name === 'node_modules' || e.name === '.next') return [];
    if (statSync(`${web}${rel}`).isDirectory()) return allTsx(rel);
    return rel.endsWith('.tsx') ? [rel] : [];
  });

const CONTACTS_PAGE = 'app/clients/[clientId]/contacts/page.tsx';
const TOOLBAR = 'components/contacts/ContactsToolbar.tsx';
const RECORD = 'components/contacts/ContactRecord.tsx';
const WORKSPACE = 'components/ClientInboxWorkspace.tsx';
const SIDEBAR = 'components/AppSidebar.tsx';

// ───────────────────────────── Shell / sidebar ──────────────────────────────

test('sidebar: exactly ONE active treatment, and it is the solid brand fill', () => {
  const src = read(SIDEBAR);
  // The current page is the single strongest mark in the shell: the production red pill.
  const rail = read('components/railRow.ts');
  assert.ok(rail.includes('export const RAIL_ACTIVE = "bg-nav-active font-semibold text-white";'), 'active row uses the fixed solid red');
  // An OPEN group is not a location: it only lifts to the rail foreground — never a pill.
  assert.ok(rail.includes('export const RAIL_OPEN = "font-medium text-sidebar-fg hover:bg-sidebar-hover";'), 'open group ≠ current page');
  // Activity is always derived from the pathname (via the one section model) — never from
  // a second source that could light up two rows at once.
  assert.ok(src.includes('const holds = (sec: ModelSection) => sec.pages.some((pg) => pg.id === here?.page);') && src.includes('active: holds(sec)'), 'active state derives from the pathname (the section listing the current page)');
  // A closed group that holds the current page carries the pill instead, so there is
  // always exactly one red mark.
  assert.ok(src.includes('const holdsPill = group.active && !open;'), 'the pill moves to the closed parent');
  // The badge-bearing Inbox item must use the SAME active treatment, or two rows
  // could render as "current" in different styles.
  const tab = read('components/InboxTabLink.tsx');
  assert.ok(tab.includes('RAIL_ACTIVE'), 'the Inbox item shares the active treatment');
  // …and the same GEOMETRY, from ONE constant rather than several class strings.
  assert.ok(src.includes('${RAIL_ROW}') && tab.includes('${RAIL_ROW}'), 'both read the shared row constant');
  assert.ok(src.includes('${RAIL_H}') && tab.includes('${RAIL_H}'), 'and the shared row height');
  assert.ok(rail.includes('export const RAIL_ROW'), 'which is declared in one place');
  // Its own module, because AppSidebar imports InboxTabLink — exporting it from there and
  // importing it back would be a cycle.
  assert.equal(/import .*InboxTabLink/.test(rail), false, 'and that place has no rail imports of its own');
  // Touch: every rail target is 44px in the drawer (below xl).
  assert.ok(rail.includes('"min-h-[34px] max-xl:min-h-[44px]"') && rail.includes('"min-h-[30px] max-xl:min-h-[44px]"'), 'compact 34/30px on the rail, 44px in the drawer');
});

test('sidebar: the Inbox badge is fed by the REAL pending-count endpoint', () => {
  const src = read(SIDEBAR);
  assert.ok(src.includes('countEndpoint: sec.id === "inbox" ? `/api/inbox/${clientId}/pending-count` : undefined'), 'real count endpoint');
  const tab = read('components/InboxTabLink.tsx');
  assert.ok(tab.includes('payload.pendingCount'), 'the badge renders the served count, not a placeholder');
});

test('sidebar: Contactos is its own module-gated section — NOT under Agenda', () => {
  const model = read('lib/sectionNav.ts');
  const contacts = model.indexOf('contacts: [');
  const agenda = model.indexOf('agenda: [');
  assert.ok(contacts > 0 && agenda > contacts, 'Contactos is a separate section, before Agenda');
  assert.ok(model.includes('p("contacts.view") && has("crm") && { id: "contacts"'), 'Contactos only renders when the crm module is enabled');
});

test('shell: chrome geometry is fixed px, so it does not ride the 90% rem scale', () => {
  const css = read('app/globals.css');
  // These are chrome dimensions, not content. Expressed in rem they would silently
  // shrink with the global scale (a 236px rail rendering at ~212px).
  for (const [token, value] of [
    ['--sidebar-width', '210px'],
    ['--topbar-height', '44px'],
    ['--content-pad', '16px'],
    ['--panel-pad', '16px'],
    ['--control-h', '38px'],
    ['--row-h', '41px'],
  ] as const) {
    assert.ok(css.includes(`${token}: ${value}`), `${token} is ${value}`);
  }
  // The root scale is a PREFERENCE now (lib/textScale.ts), not a constant: 100% by
  // default, with the original 90% kept as "Compact". The point of the assertion
  // stands — chrome is px and does not ride it, content is rem and does.
  assert.ok(/html\s*{\s*font-size:\s*100%/.test(css), 'content scales from the root…');
  assert.ok(/html\[data-text-scale='compact'\]\s*{\s*font-size:\s*90%/.test(css), '…and Compact is the old density');
  // Radius is retuned once, at the scale — not with per-component overrides.
  //
  // Re-tuned again by the CRM/Inbox rework (docs/ui-redesign-crm-inbox.md §1): the
  // artboard is deliberately NOT on one radius, it steps by the SIZE of the object —
  // a 14px card, an 11px control, a 9px chip, a 7px badge. The assertion that matters
  // is that the steps are ordered and declared here rather than sprinkled per
  // component, so this checks the ladder, not one value.
  const radius = (name: string): number => {
    const m = new RegExp(`--radius-${name}:\\s*(\\d+)px`).exec(css);
    assert.ok(m, `--radius-${name} is declared at the scale`);
    return Number(m![1]);
  };
  const [sm, md, lg, xl] = [radius('sm'), radius('md'), radius('lg'), radius('xl')];
  assert.ok(sm < md && md < lg && lg < xl, `the ladder ascends: ${sm} < ${md} < ${lg} < ${xl}`);
  assert.equal(xl, 14, 'THE card radius is the artboard\'s 14px');
  assert.equal(lg, 11, 'a control is 11px');
  assert.equal(md, 9, 'a chip is 9px');
});

test('shell: the four header strips all resolve to the SAME height token', () => {
  const strips = [
    ['components/HeaderBar.tsx', 'the app topbar'],
    ['components/AppSidebar.tsx', "the rail's brand block"],
    ['components/ui/ModuleHeader.tsx', 'the shared module header'],
    ['components/CustomerDetailsPanel.tsx', 'the customer panel header'],
  ] as const;
  for (const [rel, what] of strips) {
    assert.ok(read(rel).includes('h-[var(--topbar-height)]'), `${what} uses the shared height`);
  }
  // The thread header is min-height (its content can wrap) but shares the token.
  assert.ok(read('components/InboxThread.tsx').includes('min-h-[var(--topbar-height)]'), 'the thread header too');
  // The operative screens use one real header component; that component owns the shared
  // heading and the title / flexible centre / actions geometry.
  const moduleHeader = read('components/ui/ModuleHeader.tsx');
  assert.ok(moduleHeader.includes('<PageHeading'), 'the module header owns the shared heading');
  const contactsPage = read('app/clients/[clientId]/contacts/page.tsx');
  assert.ok(contactsPage.includes('<ModuleHeader'), 'contacts uses the shared module header');
  assert.ok(read('components/ClientInboxWorkspace.tsx').includes('<PageTitle'), 'inbox keeps its compact queue header');
  assert.ok(!read('components/ClientInboxWorkspace.tsx').includes('<ModuleHeader'), 'inbox does not gain a second page-wide header');
  assert.ok(read('components/scheduling/staff/StaffHeaderCard.tsx').includes('<ModuleHeader'), 'staff too');
  assert.ok(read('app/clients/[clientId]/reuniones/page.tsx').includes('<ModuleHeader'), 'meetings too');
  // Agenda (Calendario · Equipo · Horarios) follows its approved reference: ONE header
  // shared by its three screens (AgPageHeader / AG_HEAD + AG_H1), same place and size.
  const chrome = read('components/scheduling/agenda/AgendaChrome.tsx');
  assert.ok(chrome.includes('export const AG_HEAD =') && chrome.includes('export const AG_H1 ='), 'the agenda header is one definition');
  assert.ok(read('components/scheduling/AgendaView.tsx').includes('AG_HEAD'), 'the calendar uses it');
  assert.ok(read('components/scheduling/staff/StaffTab.tsx').includes('<AgPageHeader title="Profesionales"'), 'Profesionales uses it');
  assert.ok(read('components/scheduling/schedule/HoursScreen.tsx').includes('<AgPageHeader'), 'Horarios uses it');
  assert.ok(
    read('components/ui/PageTitle.tsx').includes('export function PageHeading('),
    'and PageHeading is exported from PageTitle — one definition, not three hand-styled titles',
  );
});

test('sidebar: the footer row is a GRID, so the label cannot overlap the avatar', () => {
  const src = read('components/AppSidebar.tsx');
  // Grid tracks cannot overlap: track 2 begins after the avatar's track plus the gap.
  assert.ok(src.includes('grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5'), 'three real tracks with a gap (avatar · label · caret)');
  assert.ok(src.includes('minmax(0,1fr)'), 'the label track can shrink below its content');
  assert.ok(src.includes('truncate text-[13px] font-medium leading-tight text-sidebar-fg'), 'long names still truncate on the right');
  // The avatar must not pick up the hover token as its fill.
  assert.ok(!/bg-sidebar-hover text-xs font-semibold/.test(src), 'the avatar is not filled with the hover');
  // The proposal's footer: a NEUTRAL round tile with the initials (the rail tile token),
  // NOT an identity-coloured disc — the person is named in words right beside it.
  assert.ok(src.includes('rounded-full bg-sidebar-tile text-[11px] font-semibold text-sidebar-fg'), 'the rail disc is a neutral tile');
  assert.ok(!src.includes('avatarColor(seed)'), 'and is not hashed from an identity colour');
  // Its second line says who this is in the business's words (Agencia / Dueño / Recepción / Profesional · cliente).
  // The role name comes from the scope (system label or a custom role's name).
  assert.ok(src.includes('const AGENCY_LABEL = "Agencia";'), 'agency in Spanish');
  assert.ok(src.includes('{[account.accessLabel ?? AGENCY_LABEL, account.clientLabel]'), 'role name · client');
});

test('contacts: the panel gutter is actually VISIBLE against the canvas', () => {
  const css = read('app/globals.css');
  // The margin existed before but #f8f9fb vs #ffffff is ~2.7%/channel — invisible,
  // so the card read as full-bleed. The canvas is now a genuinely distinguishable grey.
  assert.ok(css.includes('--background: #eff0f3'), 'the canvas is distinguishable from the panel');
  assert.ok(css.includes('--surface: #ffffff'), 'the panel stays white');
  assert.ok(css.includes('--content-pad: 16px'), 'and the gutter is wide enough to read');
  // The gutter is the LAYOUT's (see the dedicated test); the page only supplies the
  // card's own radius + hairline.
  assert.ok(
    read('app/layout.tsx').includes('overflow-y-auto p-[var(--content-pad)]'),
    'the shell pads on all four sides',
  );
  // The card's radius + hairline now come from the SHARED page shell, not from a
  // class string copied into this page (that duplication is exactly why the
  // floating-card look kept landing on some screens and not others).
  assert.ok(/<PageShell\b/.test(read(CONTACTS_PAGE)), 'the page renders the shared shell');
  assert.ok(
    read('components/ui/PageShell.tsx').includes('rounded-xl border border-line bg-surface'),
    'the shell has the radius + hairline + fill',
  );
});

test('page shell: ONE component owns the floating card, and all three screens use it', () => {
  const shell = read('components/ui/PageShell.tsx');
  // The full contract, in two halves.
  // REGION (both surfaces): the height chain that lets it grow to the bottom of the
  // scrolling region. Screens that float several cards of their own opt out of the
  // card chrome with surface="canvas", but never out of this.
  assert.ok(shell.includes('flex min-h-0 min-w-0'), 'it is a flex column that can shrink');
  assert.ok(shell.includes('grow ? "flex-1" : "shrink-0"'), 'and fills the region unless the page stacks several cards');
  // CARD (the default surface): fill + hairline + radius, clipping children to the
  // rounded corners.
  // The clip is now conditional (a card hosting a dropdown opts out), so the assertion
  // is on the pieces plus the fact that clipping is still what you get by default.
  assert.ok(shell.includes('rounded-xl border border-line bg-surface'), 'the default surface is a card: fill + hairline + radius');
  assert.ok(shell.includes('clip = true') && /clip \? "overflow-hidden"/.test(shell), 'and it clips its children unless told not to');
  assert.ok(shell.includes('surface === "card"'), 'the card chrome is what the surface prop switches');
  // Agenda is one surface flush to the shell frame (its approved reference), not a card.
  for (const f of [CONTACTS_PAGE, 'components/ClientInboxWorkspace.tsx']) {
    assert.ok(read(f).includes('from "@/components/ui/PageShell"'), `${f} imports the shared shell`);
    assert.ok(read(f).includes('<PageShell'), `${f} renders it`);
  }
  // And nobody hand-rolls the old string any more.
  for (const f of [CONTACTS_PAGE, 'components/scheduling/AgendaView.tsx', 'components/ClientInboxWorkspace.tsx']) {
    assert.ok(
      !read(f).includes('flex-col overflow-hidden rounded-lg border border-line bg-surface'),
      `${f} no longer copies the panel classes`,
    );
  }
});

test('sidebar: the footer labels the person, not a truncated email', () => {
  const src = read('components/AppSidebar.tsx');
  assert.ok(src.includes('const label = account.name?.trim() || account.email;'), 'name is the primary label…');
  assert.ok(src.includes('{label}</span>'), '…and it is what renders');
  assert.ok(src.includes('title={account.email}'), 'the email survives as the tooltip');
  // The server actually supplies it.
  assert.ok(read('components/AppSidebarServer.tsx').includes('name={name}'), 'the server passes the display name');
});

/** The table's own component. The rework moved the rows out of the page (§2.3) — the
 *  design's row is a 7-track GRID with three two-line cells, which a `<table>` cannot
 *  lay out to fixed proportions. */
const CONTACTS_TABLE = 'components/contacts/ContactsTable.tsx';

// ──────────────────────────── Contacts list ─────────────────────────────────

test('shell: the GUTTER is owned by the layout, not by each page', () => {
  // Three rounds of "the card looks full-bleed" traced back to the gutter being a
  // per-page responsibility: any page that set its own width/height could cancel it
  // and every new page had to remember it. The scroll container owns it now.
  const layout = read('app/layout.tsx');
  assert.ok(
    layout.includes('flex min-w-0 min-h-0 flex-1 flex-col overflow-y-auto p-[var(--content-pad)]'),
    'the shell scroll container pads the content on all four sides',
  );
  // …and the pages must NOT pad again, or the gutter doubles.
  // NB: a plain substring test would also match the "p-" inside
  // "gap-[var(--content-pad)]", so anchor on a class boundary.
  const padsItself = /(^|[\s"'`])p-\[var\(--content-pad\)\]/;
  for (const rel of [CONTACTS_PAGE, 'app/clients/[clientId]/contacts/[contactId]/page.tsx', 'components/scheduling/AgendaView.tsx']) {
    assert.ok(!padsItself.test(read(rel)), `${rel} does not re-pad`);
  }
});

test('contacts: ONE card holds the screen, with the table recessed inside it', () => {
  const src = read(CONTACTS_PAGE);
  // The shared module header is the content-sized title card; only the table absorbs
  // the leftover height.
  assert.ok(src.includes('<ModuleHeader'), 'the shared header supplies the title card');
  assert.ok(read('components/ui/ModuleHeader.tsx').includes('<PageShell grow={false} clip={false}'), 'the title card sizes to its content');
  // The header card holds the title, the search and ALL the controls + the primary (image
  // 25). The facet-pill row was later dropped: stage/owner filtering lives in the Filtrar
  // menu now, so the header is one clean band rather than a title row over a pill row.
  assert.ok(src.includes('<ContactsSearch'), 'the search renders in the header card');
  assert.ok(!src.includes('<FacetPills'), 'the facet-pill row is gone — filtering is the Filtrar menu');
  // AT-2 added the `campaigns` facet (origin + campaign filters), so the control now takes a
  // second prop — match the opening tag + owners rather than the exact closing.
  assert.ok(src.includes('<ContactsFilterMenu campaigns={'), 'the filter control renders');
  assert.ok(
    src.indexOf('<ModuleHeader') < src.indexOf('<ContactsSearch />'),
    'and the search is a slot of that header, not floating above it',
  );
  assert.equal((src.match(/<PageShell/g) ?? []).length, 1, 'the page directly owns only the table card');
  // The table is its own card DIRECTLY on the canvas — no card-inside-a-card, which is
  // what the three-box layout replaced (a recessed grey ground inside a white shell).
  assert.equal(/bg-background p-3/.test(src), false, 'the table is not recessed inside another card');
  assert.ok(src.includes('min-h-0 flex-1 overflow-auto'), 'the table region grows inside its card');
  // The end-of-list marker became a PAGER (§2.4): page numbers instead of "load more",
  // and a range line that names the whole filtered set.
  assert.ok(src.includes('Mostrando {firstShown}'), 'the range line lives in that same surface');
  assert.ok(src.includes('<Pagination'), 'and the pager sits beside it');
  assert.ok(src.includes('gap-[var(--content-pad)]'), 'block rhythm is the token');
});

test('contacts: the controls are ONE row each, and share one height', () => {
  const toolbar = read(TOOLBAR);
  // The old single wrapping toolbar became two rows by design (§2.1–2.2), so "it stops
  // wrapping at lg" no longer describes anything. What still has to hold — and is what
  // that assertion was really protecting — is that every control in the band is the same
  // height, so the row cannot look ragged.
  // The height now comes from the SHARED shell + the shared primary rather than being
  // re-typed in the toolbar, which is what the assertion was protecting: three screens
  // used to draw three search boxes at three heights.
  const primitives = read('components/ui/primitives.tsx');
  for (const cls of ['TOOLBAR_PRIMARY_CLS', 'GHOST_ACTION_CLS']) {
    const decl = primitives.slice(primitives.indexOf(`export const ${cls} =`), primitives.indexOf(`export const ${cls} =`) + 400);
    assert.ok(decl.includes('h-[var(--control-h)]'), `${cls} is control height`);
  }
  const moduleSearch = primitives.slice(primitives.indexOf('export const MODULE_SEARCH_CLS ='), primitives.indexOf('export const MODULE_SEARCH_CLS =') + 400);
  assert.ok(moduleSearch.includes('h-[34px]') && moduleSearch.includes('rounded-[9px]'), 'module search matches Agenda geometry');
  assert.ok(toolbar.includes('MODULE_SEARCH_CLS'), 'and the toolbar reads the module-header search rather than re-typing a box');
  const page = read(CONTACTS_PAGE);
  // The header card is one BAND — title, search, controls, primary — that wraps DELIBERATELY
  // (flex-wrap) to a second line when it can't fit, rather than squeezing the search. The
  // search never drops below 240px (min-w-[15rem]), so it can't compress to just its icon
  // (the reported ~917px-content bug).
  const moduleHeader = read('components/ui/ModuleHeader.tsx');
  assert.ok(moduleHeader.includes('grid-cols-[minmax(0,1fr)_auto]'), 'the header keeps title and actions aligned');
  assert.ok(moduleHeader.includes('md:grid-cols-[auto_minmax(15rem,1fr)_auto]'), 'desktop has title, flexible centre and actions');
  // The 420px cap is GONE. It existed while the header held six controls; with the
  // actions folded into `···` the search takes all the slack, because it is the
  // screen's primary verb. The floor is what still matters.
  // PHONE (< md): the header's opt-in two-row layout puts the search beside Filtrar and
  // `···` (at 360px a 15rem floor pushed them over the title), so the floor there is 8rem
  // — still never just its icon. From md up the 15rem floor holds.
  assert.ok(toolbar.includes('min-w-[8rem] flex-1') && toolbar.includes('md:min-w-[min(15rem,100%)]'), 'the search has a floor at every width (8rem on phones, 15rem from md — never wider than its slot) and takes the slack');
  assert.ok(!/max-w-\[420px\]/.test(toolbar), 'and it is no longer capped at 420px');
  // The COMPACT form (detail panel open) keeps its cap, or the row cannot fit.
  assert.ok(toolbar.includes('compact ? "max-w-[240px]" : ""'), 'only the compact form is capped');
});

test('contacts: "Nuevo contacto" is LIVE, and creation goes through the identity chokepoint', () => {
  const src = read(CONTACTS_PAGE);
  // This button was disabled for as long as there was no creation path that went
  // through C-2's spine. It is enabled now, so the contract flips: the assertion that
  // matters is no longer "it is inert" but "the thing behind it cannot INSERT".
  assert.ok(src.includes('<NewContactButton'), 'the button occupies its designed slot');
  assert.ok(!src.includes('aria-disabled="true"'), 'it is no longer inert');
  assert.ok(!src.includes('TODO(crm)'), 'and the TODO that tracked this is gone');
  // IMPORT is still deliberately absent. The artboard draws it (and so does the
  // later `···` sketch), but it is a FEATURE (file upload, column mapping, dedup
  // against the identity spine), not a restyle, and a button that opens nothing is
  // worse than one that is not there.
  const toolbarSrc = read(TOOLBAR);
  assert.ok(!src.includes('Import contacts'), 'import stays out entirely');
  assert.ok(!/>\s*Importar\s*</.test(src), 'and it is absent under its Spanish label too');
  // The `···` menu DOES reserve the slot (the header's shape is part of the spec),
  // but it must never be a live control while there is no import behind it.
  assert.ok(/>\s*Importar contactos\s*</.test(toolbarSrc), 'the overflow menu reserves the slot');
  assert.ok(
    /aria-disabled="true"[\s\S]{0,400}Importar contactos/.test(toolbarSrc),
    'and it is inert — aria-disabled, never a link',
  );
  assert.ok(
    !/<(a|Link)[^>]*>[\s\S]{0,200}Importar contactos/.test(toolbarSrc),
    'nothing navigates from it',
  );
  // EXPORT is the one that shipped. It now lives inside `···` (the header folded to
  // one row), and it still exports the FILTERED view rather than "everything", which
  // is the classic export bug.
  assert.ok(src.includes('<ContactsOverflowMenu'), 'the overflow menu is rendered');
  assert.ok(toolbarSrc.includes('Exportar CSV'), 'export is offered inside it');
  assert.ok(
    toolbarSrc.includes("for (const k of [...PAGING_PARAMS, \"c\", \"edit\", \"cols\"]) exportParams.delete(k)"),
    'and the export URL still describes the filtered SET, not the current page',
  );

  // The real guarantee, checked at the source: the create action resolves through the
  // spine and never issues its own INSERT.
  const actions = read('lib/contactActions.ts');
  assert.ok(actions.includes('export async function createContactAction'), 'a create action exists');
  assert.ok(actions.includes('resolveContactByIdentity'), 'it goes through the C-2 chokepoint');
  assert.ok(
    !/INSERT\s+INTO\s+contacts/i.test(actions),
    'and it never inserts a contact directly — that is the duplicate the chokepoint prevents',
  );
});

test('contacts: the create form cannot be submitted without a phone or an email', () => {
  // The identity rule is enforced in THREE places and all three must hold: the pure
  // helper (unit-tested in contactForm.test.ts), the server validator, and the button.
  const validation = read('lib/contactActionValidation.ts');
  assert.ok(validation.includes('NEEDS_IDENTITY'), 'the server states the rule');
  assert.ok(
    validation.includes('if (phones.length === 0 && emails.length === 0)'),
    'and enforces it on the PAIR, not per field',
  );
  const form = read('components/contacts/form/ContactCreateForm.tsx');
  assert.ok(form.includes('disabled={pending || !identity.canSubmit}'), 'the button reflects it');
  // Name must never gate the save.
  assert.ok(!/required/.test(form), 'nothing in the create form is marked required');
});

test('contacts: there is exactly ONE contact editor, and the old modal is gone', () => {
  // A second editor is not a cosmetic duplication. The deleted modal ("Edit client
  // details") held ONE email and ONE phone, so on a contact with two addresses it
  // could not see the second and saving silently overwrote whichever one it held —
  // and it reached updateContact without the "at least one identity" rule, without the
  // duplicate check and without E.164 normalisation. It was a back door around the very
  // spine this feature exists to protect. If it ever comes back, this fails.
  assert.equal(
    existsSync(`${web}components/contacts/ContactEditDialog.tsx`),
    false,
    'the old one-email/one-phone modal must stay deleted',
  );
  for (const rel of [
    CONTACTS_PAGE,
    'components/contacts/ContactSidePanel.tsx',
    'components/contacts/ContactRecord.tsx',
    'components/contacts/ContactProperties.tsx',
  ]) {
    assert.equal(read(rel).includes('ContactEditDialog'), false, `${rel} no longer references it`);
    assert.equal(read(rel).includes('Edit client details'), false, `${rel} drops its title too`);
  }
});

test('contacts: EVERY door into editing opens the same drawer', () => {
  // Two doors exist: the record header and the list's customer panel (which the row's
  // "+ Add email" / "+ Add number" links also open via ?edit=1). Both must mount
  // ContactEditForm — the point of removing the modal was to end up with one editor,
  // not with a newer second one.
  const panel = read('components/contacts/ContactSidePanel.tsx');
  assert.ok(panel.includes('<ContactEditForm'), 'the customer panel opens the drawer');
  assert.ok(panel.includes('openEdit'), 'and still honours ?edit=1 from the row prompts');

  const button = read('components/contacts/form/EditContactButton.tsx');
  assert.ok(button.includes('<ContactEditForm'), 'the record header opens the same drawer');

  // The row prompts still route through the panel's ?edit=1 one-shot.
  const list = read(CONTACTS_TABLE);
  assert.ok(list.includes('hrefWith({ c: c.id, edit: "1" })'), 'the empty-cell prompts still open editing');
});

test('contacts: both doors build their payload from ONE server loader', () => {
  // The modal took a hand-rolled four-field snapshot while the record built something
  // else. That divergence is what let the two surfaces disagree about the same person,
  // so the shape and the query now live in one place.
  for (const rel of [CONTACTS_PAGE, 'app/clients/[clientId]/contacts/[contactId]/page.tsx']) {
    assert.ok(read(rel).includes('loadContactEditPayload('), `${rel} uses the shared loader`);
  }
  const loader = read('lib/contactPanel.ts');
  assert.ok(loader.includes('export async function loadContactEditPayload'), 'the loader is the single source');
  // It must read identities from BOTH surfaces: most rows predate the spine and carry
  // only the scalar column, and an identities-only read makes them look unreachable.
  assert.ok(loader.includes('contact.phone_e164') && loader.includes('contact.email'), 'scalar columns included');
  // And no page may reconstruct the shape itself any more.
  assert.equal(
    read('app/clients/[clientId]/contacts/[contactId]/page.tsx').includes('const editInitial ='),
    false,
    'the record page no longer hand-builds the payload',
  );
});

test('contacts: the surviving editor keeps the guarantees the modal lacked', () => {
  const form = read('components/contacts/form/ContactEditForm.tsx');
  // Multiple identities, not one email and one phone.
  assert.ok(form.includes('initial.phones') && form.includes('initial.emails'), 'identities are LISTS');
  // checkAddedIdentities wraps checkIdentity (and adds the email-validity stop).
  assert.ok(form.includes('checkAddedIdentities('), 'the "at least one" rule is enforced');
  assert.ok(/export function checkAddedIdentities[\s\S]*?checkIdentity\(/.test(read('lib/contactForm.ts')), 'through the one identity rule');
  // New identities go through the spine-backed section, which runs the duplicate check.
  // It now lives in the shared two-mode body, so follow the chain: the form renders
  // ContactSections in edit mode, and THAT mounts IdentitySection.
  assert.ok(form.includes('mode="edit"') && form.includes('<ContactSections'), 'the form renders the shared body');
  assert.ok(form.includes('excludeContactId: initial.contactId'), 'and the contact never flags itself');
  const body = read('components/contacts/form/ContactSections.tsx');
  assert.ok(body.includes('<IdentitySection'), 'new identities use the deduplicating section');
  // Only-what-changed, so an unrelated save cannot re-stamp consent or custom fields.
  assert.ok(form.includes('buildEditPatch('), 'the patch is minimised');
});

test('contacts: a duplicate WARNS and never blocks', () => {
  const identity = read('components/contacts/form/IdentitySection.tsx');
  // Warning tone, not error tone: amber, and an explicit way forward.
  assert.ok(identity.includes('border-warn/35 bg-warn-soft'), 'the match panel is amber, not red');
  assert.ok(identity.includes('COPY.continueAnyway'), 'there is a "continue anyway" escape');
  assert.ok(identity.includes('Abrir'), 'and a way to open the contact found');
  // The check is read-only — it must not be able to create what it is warning about.
  const actions = read('lib/contactActions.ts');
  const lookup = actions.slice(actions.indexOf('export async function lookupIdentityAction'));
  assert.ok(!lookup.includes('resolveContactByIdentity'), 'the live check never resolves (which would create)');
});

test('contacts: every facet is validated server-side before it reaches SQL', () => {
  const src = read(CONTACTS_PAGE);
  assert.ok(src.includes('STAGES.has(stage)'), 'stage is whitelisted');
  // §5 retired the Dueño + Tareas facets; the surviving origin/campaign facets are validated below.
  assert.ok(src.includes('isOriginGroupKey(origin)'), 'the origin group is whitelisted');
  assert.ok(src.includes('campaigns.some((c) => c.id === campaign)'), 'the campaign must be a real campaign');
});

test('contacts: the list, the summary and the facets all carry the VALIDATED clientId', () => {
  const src = read(CONTACTS_PAGE);
  assert.ok(src.includes('requireClientModulePage(clientId, "crm", "contacts.view")'), 'the crm module gate still guards the page');
  assert.ok(src.includes('clientId: client.id'), 'queries pass the validated client explicitly');
  assert.ok(src.includes('summarizeContacts(scope.tenantId, filters)'), 'the summary uses the SAME filter set as the list');
});

test('contacts: summary counters come from ONE grouped query — never an N+1', () => {
  const src = read(CONTACTS_PAGE);
  // One members query + one list query + one summary query, issued together.
  assert.ok(src.includes('Promise.all(['), 'the reads are issued as one batch');
  assert.ok(!/contacts\.map\([^)]*await/s.test(src), 'no awaited work inside the row map');
  const repo = readFileSync(fileURLToPath(new URL('../../src/db/repositories/contacts.ts', import.meta.url)), 'utf8');
  assert.ok(repo.includes('export async function summarizeContacts'), 'the summary is a repository query');
  // The open-task counts are a grouped aggregate joined once, not a per-row lookup.
  assert.ok(repo.includes('GROUP BY contact_id, client_id'), 'task counts are aggregated, then joined');
});

test('contacts: the list is OFFSET-paged with page numbers, and the keyset still exists', () => {
  // THE CONTRACT INVERTED, deliberately (docs/ui-redesign-crm-inbox.md §2.4). The design
  // paginates by NUMBER, which needs a total COUNT and an OFFSET read. The trade is real:
  // offset paging can skip or repeat a row if the set changes while someone is on page 3.
  // For a contacts book that changes a few times an hour that is acceptable and page
  // numbers are worth more; for the executions log it is not, which is why the keyset
  // codec below must SURVIVE rather than be deleted.
  const src = read(CONTACTS_PAGE);
  assert.ok(src.includes('offset: (requestedPage - 1) * PAGE_SIZE'), 'the page number becomes an offset');
  assert.ok(src.includes('withTotal: true'), 'and the read asks for the count the pager needs');
  assert.ok(src.includes('const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))'), 'the page count is derived from that total');
  // ONE page size, read by the query, the offset arithmetic and the range line.
  assert.ok(read('lib/contactColumns.ts').includes('export const PAGE_SIZE'), 'the page size is a single constant');

  const repo = readFileSync(fileURLToPath(new URL('../../src/db/repositories/contacts.ts', import.meta.url)), 'utf8');
  assert.ok(repo.includes('ORDER BY c.last_contact_at DESC, c.id DESC'), 'the ordering is unchanged');
  assert.ok(repo.includes('encodeContactCursor'), 'the keyset codec still exists for the callers that need it');
  // Both may not apply at once, or a keyset caller would be silently re-paged.
  assert.ok(repo.includes('const offset = cursor ? 0 : Math.max(0'), 'a cursor wins over an offset');
  // The offset is BOUND, never interpolated.
  assert.ok(repo.includes('LIMIT $${limitIdx} OFFSET $${offsetIdx}'), 'the offset is a bound parameter');
});

test('contacts: `from` (the origin workflow) survives search, facets, paging and row clicks', () => {
  const src = read(CONTACTS_PAGE);
  // Every generated href merges the CURRENT params, `from` included.
  assert.ok(
    /const merged: Record<string, string \| undefined> = \{\s*q,\s*from,/.test(src),
    'hrefWith merges from (and the open panel)',
  );
  assert.ok(src.includes('page: page > 1 ? String(page) : undefined'), 'and the page number rides along');
  assert.ok(src.includes('const fromQS = from ? `?from=${encodeURIComponent(from)}` : ""'), 'from is preserved…');
  // The row now SELECTS (?c=) rather than navigating away, so `from` rides hrefWith;
  // the link on into the full record lives in the panel and still carries fromQS.
  assert.ok(read(CONTACTS_TABLE).includes('href={hrefWith({ c: c.id })}'), '…on the row link, which opens the panel');
  assert.ok(src.includes('recordHref={`${base}/${panelId}${fromQS}`}'), '…and on the panel link into the record');
  // The toolbar preserves whatever is in the URL rather than rebuilding it.
  const toolbar = read(TOOLBAR);
  assert.ok(toolbar.includes('new URLSearchParams(searchParams.toString())'), 'the toolbar preserves existing params');
});

test('contacts: changing a facet RESETS paging (a stale page would show different people)', () => {
  const toolbar = read(TOOLBAR);
  // Both pagers are dropped, not just the one this screen uses: `page` because page 3 of
  // the previous filter set points at different people, and `cursor` because a keyset
  // cursor from it is meaningless.
  assert.ok(toolbar.includes('const PAGING_PARAMS = ["page", "cursor"] as const'), 'both pagers are named in one place');
  assert.ok(toolbar.includes('for (const k of PAGING_PARAMS) p.delete(k)'), 'every facet write drops them');
  // …except the COLUMNS control, which cannot change which rows match.
  assert.ok(toolbar.includes('{ keepPaging: true }'), 'a purely presentational write keeps the page');
});

test('contacts: Enter runs the search (a real form submit)', () => {
  const toolbar = read(TOOLBAR);
  assert.ok(toolbar.includes('onSubmit={'), 'the search is a form, so Enter submits');
  assert.ok(toolbar.includes('apply({ q: draft.trim() })'), 'submitting writes ?q=');
});

test('contacts: Columns is presentational — it writes ?cols= and touches nothing else', () => {
  const toolbar = read(TOOLBAR);
  // It now lives INSIDE the `···` overflow menu: the header folded to one row, so
  // only Buscar, Filtrar and the primary stayed visible. The URL contract is
  // unchanged — that is the part that matters.
  assert.ok(toolbar.includes('export function ContactsOverflowMenu'), 'the overflow menu is the control that hosts Columns');
  // JP-7: still writes ONLY ?cols= — now with a "none" sentinel when the user clears every optional
  // column, so "cleared" stays distinct from "never chosen" (which defaults to the Pipeline column).
  assert.ok(toolbar.includes('apply({ cols: next.length ? next.join(",") : "none" }, { keepPaging: true })'), 'Columns only writes ?cols= (with a none sentinel)');
  assert.ok(
    read(CONTACTS_PAGE).includes('visibleColumns={visibleColumns}'),
    'and the page still hands it the parsed columns',
  );
  const page = read(CONTACTS_PAGE);
  // `cols` must never be forwarded into a query — it is parsed for rendering only.
  // §6: absent ?cols defaults to the customer-profile set (Tipo de cliente · Canal preferido ·
  // Barbero habitual · Autorización · the single Pipeline signal) — still parsed, never a filter.
  assert.ok(
    page.includes('parseColumns(cols)') &&
      page.includes('parseColumns("stage,preferredChannel,barbero,autorizacion,pipeline")'),
    'cols is parsed for rendering, with the §6 profile set as the default',
  );
  assert.ok(!/filters\s*=\s*{[^}]*cols/s.test(page), 'cols never enters the filter set');
});

test('contacts: the row is fully clickable via ONE real link (no duplicate tab stops)', () => {
  const src = read(CONTACTS_TABLE);
  assert.ok(src.includes('after:absolute after:inset-0'), 'the name link stretches over the row');
  // The row height is the SHARED entity-row token (--entity-row-h, 56px) so Contacts and
  // Staff read as one list. Still not the dense --row-h: this is a customer list, not a log.
  assert.ok(src.includes('${ENTITY_ROW_CLS}'), 'the row uses the shared entity-row geometry');
  assert.ok(src.includes('className={`relative ${GRID} ${ENTITY_ROW_CLS}'), 'the row is the positioning context');
  assert.ok(read('components/ui/primitives.tsx').includes('--entity-row-h'), 'and the shared token is defined');
  // A grid, not a table — and the head and the rows read the SAME template, which is
  // what keeps the sticky head aligned with its body.
  // (The template is a CSS variable pair — desktop + tablet, see lib/contactListLayout —
  // because an inline gridTemplateColumns cannot change at a breakpoint.)
  assert.ok((src.match(/\$\{GRID\}/g) ?? []).length === 2, 'head and rows share one template');
  assert.ok(src.includes('style={gridVars}') && (src.match(/--contacts-tpl-md/g) ?? []).length >= 2, 'declared once, on the table');
  // Semantics are preserved explicitly rather than inherited from the tag.
  for (const role of ['role="table"', 'role="row"', 'role="columnheader"', 'role="cell"']) {
    assert.ok(src.includes(role), `the grid still announces ${role}`);
  }
  // Underline is a hover/focus affordance only — never a permanent decoration.
  assert.ok(src.includes('no-underline'), 'the name link is not permanently underlined');
  assert.ok(src.includes('hover:underline focus-visible:underline'), '…but underlines on hover AND focus');
});

test('contacts: a number without a name shows the masked phone, in mono so it reads as an id', () => {
  const src = read(CONTACTS_TABLE);
  // The name falls back through the SHARED helper (real name → masked phone → "Sin nombre"), the
  // same one the pipeline board + queue use, so a junk name like "." never shows (PL-2b §3).
  assert.ok(src.includes('displayContactName('), 'uses the shared display-name helper');
  // The "no name" chip is gone: the design's name cell is two lines, and the fallback
  // rendering in MONO where every other row shows a proper name in sans already says
  // "this is an id, not a person's name" — without spending a chip on it. The mono
  // fallback is the assertion that replaces it.
  assert.ok(src.includes('named ? "" : "u-mono"'), 'an unnamed contact renders its fallback in mono');
});

test('contacts: the row ground stays neutral — only selection changes it', () => {
  const src = read(CONTACTS_TABLE);
  // Comments stripped for the "is gone" half: the file's own note NAMES the class it
  // dropped, to explain why, and prose must not satisfy or break a "does not contain".
  const code = stripComments(src);
  // A row's GROUND already means something in this table — `bg-chip` is selection, `bg-subtle`
  // is hover — so no third tinted state ever paints a row. (§5 retired Tareas, so the old
  // overdue-task wash AND its "N vencidas" chip are both gone.)
  assert.equal(code.includes('u-row-overdue'), false, 'the row itself stays neutral');
  assert.equal(read('app/globals.css').includes('.u-row-overdue {'), false, 'and the rule is gone, not just unused');
  assert.equal(code.includes('overdue_task_count'), false, 'the retired task count no longer reaches the row');
  // Selection stays the ONE thing that changes a row's ground, hover the one grey.
  assert.ok(src.includes('selected ? "bg-chip" : "hover:bg-subtle"'), 'selection is the ground change; hover is the grey');
});

test('contacts: loading / empty / error states exist and the empty state can clear filters', () => {
  // The approved module states (ui/module/States), not the old dashed hairline — auditoría
  // UI 2026-11-03, F04. Filtered-empty and genuinely-empty stay two different objects.
  const src = read(CONTACTS_PAGE);
  assert.ok(src.includes('<ContactsEmptyState') && src.includes('filtered={filtered}'), 'the page hands the state the filter flag');
  const empty = read('components/contacts/ContactsEmptyState.tsx');
  assert.ok(empty.includes('<NoResults body="Ningún contacto coincide con la búsqueda o los filtros.">'), 'filtered-empty is «Sin resultados»…');
  assert.ok(empty.includes('title="Todavía no hay contactos"'), '…distinct from genuinely-empty');
  assert.ok(empty.includes('Limpiar búsqueda y filtros'), 'the filtered-empty state offers a way out');
  assert.ok(!src.includes('border-dashed') && !empty.includes('border-dashed'), 'no dashed frame');
});

// ─────────────────────────── Contact record ─────────────────────────────────

test('record: the three-region model survives the restyle', () => {
  const src = read(RECORD);
  assert.ok(src.includes('<ContactProperties'), 'left: identity + properties + custom fields');
  assert.ok(src.includes('<ContactTimeline'), 'center: the timeline');
  assert.ok(src.includes('<ContactAssociations'), 'right: appointments + tags');
  assert.ok(src.includes('xl:grid-cols-['), 'three columns at wide viewports, stacked below');
});

test('record + drawer: ONE component declares the sections, their order and their fields', () => {
  // Viewing and editing had drifted into two products. The fix is structural, not
  // cosmetic: both surfaces render the SAME component, so a field added to one is
  // necessarily in the other. If either stops doing that, they can diverge again.
  const body = read('components/contacts/form/ContactSections.tsx');
  // Sentence case, per the rework — `SectionHeading` moved to sans/590 and the labels
  // stopped shouting (§2.5). "COMUNICACIÓN" also became "Mensajería", matching the
  // artboard's own word for that group.
  // §5 retired Dueño, so the "Asignación" section is now just the derived "Tipo de cliente".
  const order = ['Contacto', 'Tipo de cliente', 'Mensajería', 'Interno'].map((t) => body.indexOf(`title="${t}"`));
  assert.ok(order.every((i) => i > 0), 'all four sections are declared in one place');
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'and in a fixed order');
  // The optional divider and the tenant-configured block come last, in both modes.
  assert.ok(body.indexOf('<OptionalDivider') > order[3], 'the optional divider follows INTERNO');
  assert.ok(body.indexOf('COPY.businessConfigured') > body.indexOf('<OptionalDivider'), 'client fields come last');

  assert.ok(read('components/contacts/ContactProperties.tsx').includes('mode="read"'), 'the record reads it');
  assert.ok(read('components/contacts/form/ContactEditForm.tsx').includes('mode="edit"'), 'the drawer edits it');
  // CREATING is the third mode, not a fourth product. `Nuevo contacto` used to declare
  // its own five sections in shouting caps (`IDENTIDAD`, `COMUNICACIÓN`) with its own
  // optional divider, so the one surface where a contact is BORN looked unlike every
  // surface that shows it afterwards.
  const create = read('components/contacts/form/ContactCreateForm.tsx');
  assert.ok(create.includes('mode="edit"'), 'and the create drawer renders the same set');
  assert.equal(/<FormSection/.test(create), false, 'it declares no sections of its own');
  assert.equal(/title="[A-ZÁÉÍÓÚÑ]{2,}"/.test(create), false, 'and no shouting-caps headings');
});

test('record: the left column is READ-ONLY — there is one place a contact is written', () => {
  // Comments stripped: the file's own doc comment NAMES updateContactAction to explain
  // why it survives, and prose must not satisfy or break a "does not contain" check.
  const col = stripComments(read('components/contacts/ContactProperties.tsx'));
  // Field-by-field editing was a second editor competing with the drawer.
  for (const gone of ['updateContactAction', 'useTransition', '<input', '<select', 'onCommit', 'EditableRow']) {
    assert.equal(col.includes(gone), false, `the record column no longer contains ${gone}`);
  }
  // In read mode the shared body must not mount controls either.
  const body = read('components/contacts/form/ContactSections.tsx');
  const readBranches = body.match(/mode === "read" \? \(([\s\S]*?)\) : \(/g) ?? [];
  assert.ok(readBranches.length >= 4, 'every section has an explicit read branch');
  // …but the action itself must SURVIVE: the drawer is its caller.
  assert.ok(
    read('lib/contactActions.ts').includes('export async function updateContactAction'),
    'updateContactAction stays — the drawer uses it',
  );
  assert.ok(read('components/contacts/form/ContactEditForm.tsx').includes('updateContactAction('), 'and calls it');
});

test('contacts: stored enums are never printed raw', () => {
  // "new", "manual" and "unknown" are storage. An operator reading "unknown" next to
  // Consent cannot tell "nobody asked" from "they said no". PHASE 2 §4: messaging_consent 'unknown'
  // now reads "Sin registro" (the data-processing authorization moved to its own field), so it no
  // longer reads as an unmet compliance gap.
  const labels = read('lib/contactLabels.ts');
  for (const [stored, human] of [
    ['new', 'Nuevo'],
    ['active', 'Activo'],
    ['customer', 'Cliente'],
    ['unknown', 'Sin registro'],
    ['opted_in', 'Aceptado'],
    ['opted_out', 'Rechazado'],
    ['manual', 'Manual'],
  ] as const) {
    assert.ok(new RegExp(`${stored}:\\s*"${human}"`).test(labels), `${stored} → ${human}`);
  }
  // The chip every surface uses prints the label, not the value — so the list, the
  // record and the drawer cannot disagree.
  assert.ok(read('components/ui/primitives.tsx').includes('{stageLabel(stage)}'), 'StageChip humanises');
  // And nothing renders the raw value inline instead of going through the helper.
  const body = stripComments(read('components/contacts/form/ContactSections.tsx'));
  assert.equal(/>\s*\{?\s*props\.read\.stage\s*\}?\s*</.test(body), false, 'stage is never printed bare');
  // §3: Canal preferido is the derived booking channel (bookingChannelLabel), not the old channelLabel.
  assert.ok(body.includes('consentLabel(') && body.includes('bookingChannelLabel('), 'consent + canal preferido go through the helper');
});

test('contacts: no out-of-palette green survives in the CRM surfaces', () => {
  // --accent is emerald and means links / success ticks. A composer's submit button is
  // neither, and it read as "already saved". Same correction as Inbox and Staff.
  for (const rel of [
    'components/contacts/shared/NotesSection.tsx',
    'components/contacts/ContactTimeline.tsx',
    'components/contacts/DuplicateCandidates.tsx',
    'components/contacts/FieldDefinitions.tsx',
  ]) {
    assert.equal(read(rel).includes('bg-accent'), false, `${rel} is off the emerald accent`);
  }
  assert.ok(read('components/contacts/shared/NotesSection.tsx').includes('bg-brand'), 'Add note uses the brand token');
  // No raw hex anywhere in these files — colour comes from tokens.
  for (const rel of ['components/contacts/shared/NotesSection.tsx', 'components/contacts/form/ContactSections.tsx']) {
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(stripComments(read(rel))), false, `${rel} has no hard-coded colour`);
  }
});

test('panel + rail + drawer: section headings share ONE component', () => {
  // The panel's headings used to be a bare <p className="u-th">, the rail's a
  // PanelHeader, the drawer's an icon + rule. Three near-misses read as three products.
  // It now lives in the NEUTRAL primitives, because the staff roster's panel draws it
  // too and scheduling must not import from contacts to get a heading.
  const heading = read('components/ui/primitives.tsx');
  assert.ok(heading.includes('export function SectionHeading'), 'the heading is its own component');
  assert.ok(heading.includes('<SectionHeading title={title}'), 'PanelSection composes it, rather than duplicating it');
  assert.ok(
    read('components/contacts/form/formPrimitives.tsx').includes("export { SectionHeading } from \"@/components/ui/primitives\""),
    'the contact form re-exports the one definition instead of keeping a copy',
  );
  // EXACTLY ONE definition in the whole app — a second `function SectionHeading` is the
  // drift this test exists to catch, wherever it appears.
  const defs = allTsx().filter((rel) => /(export )?function SectionHeading\(/.test(read(rel)));
  assert.deepEqual(defs, ['components/ui/primitives.tsx'], `one definition only, found: ${defs.join(', ')}`);
  for (const rel of ['components/contacts/ContactSidePanel.tsx', 'components/contacts/ContactAssociations.tsx']) {
    const src = read(rel);
    // Either the heading alone or the whole section card — both route through
    // SectionHeading, which is the point.
    assert.ok(/<(SectionHeading|FormSection)\b/.test(src), `${rel} uses the shared heading`);
    assert.equal(/<p className="u-th">/.test(src), false, `${rel} no longer hand-rolls one`);
    assert.equal(src.includes('<PanelHeader'), false, `${rel} no longer uses the older bar`);
  }
  // Icons on all of them or none — never half and half.
  for (const rel of [
    'components/contacts/ContactSidePanel.tsx',
    'components/contacts/ContactAssociations.tsx',
    'components/contacts/form/ContactSections.tsx',
  ]) {
    const src = read(rel);
    const headings = src.match(/<(SectionHeading|FormSection)\b/g)?.length ?? 0;
    const icons = src.match(/icon=\{</g)?.length ?? 0;
    assert.equal(icons, headings, `${rel}: every section heading carries an icon (${icons}/${headings})`);
  }
});

test('quick view + drawer: same components, deliberately different geometry', () => {
  const panel = read('components/contacts/ContactSidePanel.tsx');
  const drawer = read('components/contacts/form/ContactFormDrawer.tsx');
  const editForm = read('components/contacts/form/ContactEditForm.tsx');

  // SAME COMPONENTS — sections, heading, identity block, metric tiles.
  assert.ok(panel.includes('<FormSection'), 'the quick view uses the drawer section card');
  assert.equal(/className="flex flex-col gap-2 border-t border-line pt-3"/.test(panel), false, 'no flat divided blocks left');
  for (const src of [panel, editForm]) {
    // Both compose the header through the shared helper, so neither can restate the
    // identity differently from the other.
    assert.ok(src.includes('<ContactPanelHeader'), 'both use the shared header');
  }
  const shell = read('components/contacts/shared/ContactPanelShell.tsx');
  assert.ok(shell.includes('<ContactHeaderBlock'), 'which composes the identity block');
  // THE METRIC STRIP IS GONE, and with it ContactMetrics. It was a CITAS / ÚLTIMA / CANAL
  // band that the artboard (22a) does not draw, and every one of the three was restated
  // within 200px: CITAS is now "· 14 citas" on the name line, CANAL is "Canal preferido"
  // in Mensajería, ÚLTIMA is derivable from the appointments one tab away. It spent ~56px
  // of a 380px panel repeating the panel.
  assert.equal(/<ContactMetrics/.test(shell), false, 'and no longer a metric strip');
  assert.equal(
    /export function ContactMetrics/.test(read('components/contacts/shared/ContactHeaderBlock.tsx')),
    false,
    'the component went with it rather than being kept unused',
  );

  // DIFFERENT BEHAVIOUR, on purpose: looking must not interrupt, changing must.
  // The drawer no longer DIMS (it opens on the quick view's own box, so a scrim was a
  // jolt for a panel that does not move) — but it still intercepts clicks, or a stray
  // tap on a table row would navigate away from unsaved edits.
  assert.ok(/fixed inset-0 z-40/.test(drawer), 'the drawer still catches outside clicks');
  assert.equal(/bg-black\/\d+/.test(drawer), false, 'without darkening the window');
  assert.ok(drawer.includes('u-panel-in'), 'motion announces the swap instead');
  assert.ok(drawer.includes('useTrappedPanel'), 'and it traps focus while there are unsaved changes');
  assert.equal(/fixed inset-0/.test(panel), false, 'the quick view intercepts nothing');
  assert.equal(panel.includes('role="dialog"'), false, 'it is a card beside the table, not a dialog');
  assert.ok(panel.includes('aria-label="Detalles del contacto"'), 'it stays an aside');
  // The quick view saves nothing, so it must not grow a save bar.
  for (const bar of ['unsavedLabel(', 'Guardar cambios', '<footer']) {
    assert.equal(panel.includes(bar), false, `the quick view has no ${bar}`);
  }
  // …and its actions stay at the TOP, above the tab strip.
  assert.ok(
    panel.indexOf('CRM_COPY.actions.openRecord') < panel.indexOf('role="tablist"'),
    'the actions sit above the tabs, not in a footer',
  );
});

test('panel header: the wash is the CONTACT\'S OWN tone, from the avatar hash', () => {
  // A header tinted from a second derivation would put a teal disc on a purple header.
  const block = read('components/contacts/shared/ContactHeaderBlock.tsx');
  assert.ok(block.includes('export function contactToneSeed'), 'one seed rule');
  // The discs became two-tone gradient SPHERES, so the wash fades the same PAIR rather
  // than a single hex — otherwise the header and the avatar 40px above it disagree.
  assert.ok(block.includes('avatarToneStyle(contactToneSeed('), 'and the tone comes from the avatar hash');
  const avatar = read('lib/avatarColor.ts');
  assert.ok(avatar.includes('export function avatarToneIndex'), 'the index is shared');
  assert.ok(/avatarColor\(id: string\): string \{\s*return `u-avatar-\$\{avatarToneIndex\(id\)\}`/.test(avatar),
    'the disc class derives from that same index, not a second hash');
  // The var, never a hex: the eight tones stay defined in globals.css alone.
  assert.ok(/return `var\(--avatar-\$\{avatarToneIndex\(id\)\}\)`/.test(avatar), 'the tone is a var, not a literal');
  // The discs became two-tone gradient SPHERES ("avatares esfera"), so a wash needs BOTH
  // stops of the pair or the header disagrees with the avatar above it.
  assert.ok(avatar.includes('export function avatarToneStyle'), 'a pair-aware helper exists');
  assert.ok(/"--tone-a": `var\(--avatar-\$\{i\}-a\)`/.test(avatar), 'it emits the first stop');
  assert.ok(/"--tone-b": `var\(--avatar-\$\{i\}-b\)`/.test(avatar), '…and the second');

  // The RAMP lives in one place so the two panels cannot drift.
  const css = read('app/globals.css');
  assert.ok(/\.u-contact-wash \{[\s\S]*?linear-gradient\(/.test(css), 'the wash recipe is a single class');
  // The ramp now fades the PAIR — 10% of the first stop into 3.5% of the second, which
  // is the artboard's own recipe (§2.5).
  assert.ok(/--tone-a[\s\S]*?10%[\s\S]*?--tone-b[\s\S]*?3\.5%/.test(css), '10% of A → 3.5% of B, as the artboard');
  // ONE gradient recipe for all eight discs, keyed off the pair each class declares.
  assert.ok(/\[class\*='u-avatar-'\] \{[\s\S]*?linear-gradient\(\s*135deg/.test(css), 'and one disc recipe for all eight tones');

  // Both panels feed it; the create form does NOT — there is no contact to be the
  // colour of yet.
  assert.ok(read('components/contacts/ContactSidePanel.tsx').includes('headerToneStyle={contactToneStyle('), 'the quick view tints');
  assert.ok(read('components/contacts/form/ContactEditForm.tsx').includes('headerToneStyle={contactToneStyle('), 'the drawer tints');
  assert.equal(read('components/contacts/form/ContactCreateForm.tsx').includes('headerTone'), false, 'creating tints nothing');
  // And the wash only ever paints the header, never the scrolling body.
  const shell = read('components/contacts/shared/ContactPanelShell.tsx');
  const body = shell.slice(shell.indexOf('ref={bodyRef}'));
  assert.equal(body.includes('u-contact-wash'), false, 'the body stays a neutral reading surface');
});

test('quick view: the contact READS without opening the editor, now inside Resumen', () => {
  const panel = read('components/contacts/ContactSidePanel.tsx');
  // The gap this closes is unchanged: owner, consent and "no contactar" were readable
  // only by opening the edit drawer — reading through an editing surface, which is
  // exactly the pattern the record page dropped when its left column went read-only.
  //
  // What changed is WHERE. The separate `Datos` tab folded into `Resumen` (§2.5): "the
  // contact's fields" and "a summary of this contact" were never two different
  // questions, and splitting them cost two clicks in a panel with room for neither tab.
  assert.equal(panel.includes('"data"'), false, 'the separate Datos tab is gone');
  assert.ok(/tab === "summary" \?/.test(panel), 'Resumen is what renders');
  // It must still be the SHARED read-mode body, not a second spelling of what a contact is.
  assert.ok(/<ContactSections\s+mode="read"/.test(panel), 'it renders the shared sections in read mode');
  // …fed by the payload the panel ALREADY loaded for the Editar button: no new query.
  assert.ok(panel.includes('edit.initial.consent'), 'from the existing payload');
  // No new query: the panel takes the loader's payload as a PROP and only imports its
  // type (a value import of a `server-only` loader into this client component would
  // not even build).
  assert.ok(/import type \{[^}]*ContactEditPayload/.test(panel), 'the payload arrives as a prop, type-only');
  assert.equal(/loadContactEditPayload\s*\(/.test(panel), false, 'the panel never calls the loader itself');
  // Read mode only: the facts block must not smuggle an editing control back in.
  const facts = panel.slice(panel.indexOf('<ContactSections'), panel.indexOf('<FormSection'));
  assert.equal(/mode="edit"|<input/.test(facts), false, 'the facts block writes nothing');
  // ONE column at the panel's 380px — two would leave ~70px for a phone number.
  assert.ok(facts.includes('columns={1}'), 'and it is a single column of fact rows');
});

test('quick view + drawer: ONE panel interior — no double frame, one fill, one width', () => {
  const shell = read('components/contacts/shared/ContactPanelShell.tsx');
  const panel = read('components/contacts/ContactSidePanel.tsx');
  const drawer = read('components/contacts/form/ContactFormDrawer.tsx');

  // Both render the same interior; neither hand-rolls header/body chrome.
  for (const [rel, src] of [['panel', panel], ['drawer', drawer]] as const) {
    assert.ok(src.includes('<ContactPanelShell'), `the ${rel} renders the shared interior`);
    assert.equal(/overflow-y-auto[^"]*bg-background/.test(src), false, `the ${rel} has no grey interior`);
  }

  // TWO TONES, ONE FRAME: `--surface` chrome, `--subtle` body. Never the canvas grey —
  // that is what read as a card inside a card. And never all-white either, which left
  // the section cards (also `--surface`) defined by a hairline alone.
  assert.equal(shell.includes('bg-background'), false, 'the interior is never the canvas grey');
  // ONE surface, divided by hairlines: each section brings its own padding and closes
  // with a rule, so the body adds neither padding nor gaps of its own.
  assert.ok(/overflow-y-auto bg-surface/.test(shell), 'the scrolling body is the plain surface');
  assert.equal(/overflow-y-auto[^"]*\bp-3\b/.test(shell), false, 'and adds no padding of its own');
  assert.ok(
    read('components/ui/primitives.tsx').includes('border-b border-line px-4 py-4 last:border-b-0'),
    'sections are hairline-separated blocks, not bordered cards',
  );

  // ONE width, exported so neither can drift.
  assert.ok(shell.includes('export const CONTACT_PANEL_WIDTH'), 'the width is a shared constant');
  for (const src of [panel, drawer]) assert.ok(src.includes('CONTACT_PANEL_WIDTH'), 'both use it');
  assert.equal(/w-\[3[0-9]{2}px\]|2xl:w-\[/.test(panel), false, 'the quick view no longer hard-codes its own width');

  // The body is declared once, in the shell, and pads nothing: sections bring their own.
  assert.ok(/flex min-h-0 flex-1 flex-col overflow-y-auto bg-surface/.test(shell), 'one body rhythm');
  for (const src of [panel, drawer]) {
    assert.equal(/<div className="p-3">/.test(src), false, 'no surface re-declares the body padding');
  }
});

test('both panels are THREE zones — fixed header, one scrolling body, fixed footer', () => {
  const shell = read('components/contacts/shared/ContactPanelShell.tsx');
  // Exactly one scrolling region. Two would mean nested scrollbars; zero would mean the
  // panel grows with its content, which is what made every tab a different height.
  assert.equal((shell.match(/overflow-y-auto/g) ?? []).length, 1, 'exactly one scrolling zone');
  assert.ok(/min-h-0 flex-1[^"]*overflow-y-auto/.test(shell), 'the body is min-h-0 + flex-1, so it scrolls instead of stretching');
  // Header, subheader, banner and footer are all shrink-0: none of them may scroll away.
  // Header, subheader, banner and footer must all be shrink-0 — none of them may
  // scroll away or be squeezed by a long body. (Matched on the zone divs themselves,
  // not on their fill, so re-toning a zone cannot silently drop the assertion.)
  const zoneDivs = (shell.match(/<div className="shrink-0[^"]*"/g) ?? []).length;
  assert.ok(zoneDivs >= 3, `the fixed zones are shrink-0 (found ${zoneDivs})`);
  assert.ok(/\{footer \? <div className="shrink-0/.test(shell), 'including the footer');
  // Short content stays at the TOP — no centring, no artificial filler.
  assert.equal(/justify-center|items-center/.test(shell), false, 'the body never centres short content');
  assert.equal(/min-h-\[|h-\[\d+px\]/.test(shell), false, 'and never pads to a fixed pixel height');

  // The quick view takes its height from the ROW, not from the active tab.
  const panel = read('components/contacts/ContactSidePanel.tsx');
  assert.ok(/min-h-0 flex-1 \$\{CONTACT_PANEL_FRAME\}/.test(panel), 'the panel stretches to its container');
  // The frame now comes from the neutral chrome (the staff panel draws the same card),
  // so the clip is asserted where it is actually defined.
  assert.ok(read('components/ui/panelChrome.tsx').includes('overflow-hidden'),
    'and the shared frame clips the body scrollbar to its radius');
  assert.ok(read('components/contacts/shared/ContactPanelShell.tsx').includes('CONTACT_PANEL_FRAME = PANEL_FRAME'),
    'the contact frame IS the shared one, not a copy of its classes');
  assert.ok(panel.includes('scrollResetKey={tab}'), 'switching tabs returns the body to the top');
  // Its wrapper must be a flex column, or the aside sizes to content again.
  const page = read(CONTACTS_PAGE);
  // TWO TOP-LEVEL COLUMNS. The ficha is a sibling of the LIST COLUMN (duplicates +
  // header card + table card), not of the table alone: nested inside the table's row it
  // started a header's height below the top of the page and lost the ~100px the notes
  // composer needs. `main` is therefore the row, and the list stacks inside one column.
  assert.ok(/<main className="flex min-h-0 w-full flex-1 gap-3">/.test(page), 'main IS the row: list column + ficha');
  assert.ok(/<div className="flex min-h-0 min-w-0 flex-1 flex-col gap-\[var\(--content-pad\)\]">/.test(page),
    'the list column stacks the header card over the table card');
  // The table card CLIPS again (the PageShell default). Its opt-out existed because
  // the facet row beside it hosted the Filtrar / Orden / Columnas popovers; those
  // now live in the header card, so the table card holds no dropdown and the
  // clipping is what keeps its radius from being squared off by the sticky head.
  assert.ok(page.indexOf('<PageShell>') > page.indexOf('flex min-h-0 min-w-0 flex-1 flex-col'), 'the table card is inside that column');
  // ONE LANE, ONE OCCUPANT. The right column is shared: the ficha holds it while a row is
  // selected, `Nuevo contacto` takes it over while the form is open. Both are the same box
  // at the same width, so both NARROW the list — the create drawer used to be mounted from
  // the header card's button and, with no positioned ancestor up that subtree, floated over
  // the header and the table instead.
  const lane = page.indexOf('<ContactsPanelLane');
  assert.ok(lane > 0, 'the lane owns the right column');
  assert.ok(lane < page.indexOf('flex min-h-0 min-w-0 flex-1 flex-col'), 'and wraps the list column');
  assert.ok(page.indexOf('<ContactSidePanel') < page.indexOf('<PageShell>'), 'the ficha is handed to the lane, never nested in the table card');
  const laneSrc = read('components/contacts/ContactsPanelLane.tsx');
  assert.ok(laneSrc.includes('<ContactCreateForm'), 'and the create drawer is the lane\'s other occupant');
  assert.ok(laneSrc.includes('placement="lane"'), 'in the ficha\'s geometry, not floating over the page');
  assert.equal(
    read('components/contacts/form/NewContactButton.tsx').includes('ContactCreateForm'),
    false,
    'the header button only ASKS for the drawer — mounting it there is what made it float',
  );
  // The two geometries are the SAME wrapper, or "same lane" is a claim the code does not keep.
  const drawer = read('components/contacts/form/ContactFormDrawer.tsx');
  for (const shape of ['fixed inset-y-0 right-0 z-50 flex xl:contents', 'shrink-0 self-stretch']) {
    assert.ok(drawer.includes(shape), `the lane placement reuses the ficha's wrapper: ${shape}`);
    assert.ok(read('components/contacts/ContactSidePanel.tsx').includes(shape), `and the ficha still defines it: ${shape}`);
  }
  assert.equal(/xl:block/.test(page), false, 'the panel column is never a block');
  // The panel must not GROW on the row axis: `flex-1` there swallowed its own width and
  // took half the screen from the table.
  const shellSrc = read('components/contacts/shared/ContactPanelShell.tsx');
  const regionVal = shellSrc.slice(shellSrc.indexOf('CONTACT_PANEL_REGION =')).match(/"([^"]*)"/)?.[1] ?? '';
  assert.equal(/flex-1/.test(regionVal), false, `the region never grows on its own: "${regionVal}"`);
  assert.ok(panel.includes('shrink-0'), 'the panel holds its width in the row');
});

test('quick view and drawer are the SAME box — one geometry, one anchor', () => {
  const shell = read('components/contacts/shared/ContactPanelShell.tsx');
  const panel = read('components/contacts/ContactSidePanel.tsx');
  const drawer = read('components/contacts/form/ContactFormDrawer.tsx');

  // Width, radius, hairline and fill are declared ONCE.
  assert.ok(shell.includes('export const CONTACT_PANEL_FRAME'), 'the box is a shared constant');
  for (const [rel, src] of [['quick view', panel], ['drawer', drawer]] as const) {
    assert.ok(src.includes('CONTACT_PANEL_FRAME'), `the ${rel} uses the shared frame`);
    assert.ok(src.includes('CONTACT_PANEL_WIDTH'), `the ${rel} uses the shared width`);
    // Neither may re-declare the box's own look.
    assert.equal(/rounded-xl border border-line bg-surface/.test(src), false, `the ${rel} does not re-spell the frame`);
  }

  // ONE ANCHOR. The drawer is absolute inside the page's panel region — NOT fixed to
  // the window, which is what made it span the whole viewport while the quick view
  // stopped at the table card. `fixed` here would silently break the alignment again.
  assert.ok(drawer.includes('absolute inset-y-0 right-0'), 'the drawer anchors to the region');
  assert.equal(/className=\{?`?[^`"]*\bfixed inset-y-0/.test(drawer), false, 'the drawer is never window-fixed');
  assert.ok(shell.includes('export const CONTACT_PANEL_REGION'), 'the region is a shared constant');
  assert.ok(panel.includes('CONTACT_PANEL_REGION'), 'the list wraps its panel column in one');
  assert.ok(
    read('app/clients/[clientId]/contacts/[contactId]/page.tsx').includes('relative flex w-full flex-1 flex-col'),
    'and the record makes its content column one too',
  );

  // The click-catcher stays window-wide; it is about protecting unsaved edits, not
  // about geometry, so it does not follow the panel's box.
  assert.ok(/fixed inset-0 z-40/.test(drawer), 'the catcher spans the window');

  // The region must not ship a display utility: it is composed with `hidden xl:flex`,
  // and two display utilities of equal specificity resolve by stylesheet order.
  const regionValue = shell.slice(shell.indexOf('CONTACT_PANEL_REGION =')).match(/"([^"]*)"/)?.[1] ?? '';
  // The bare `flex` utility, not `flex-1` / `flex-col`.
  assert.equal(/(^|\s)flex(\s|$)/.test(regionValue), false, `the region declares no display: "${regionValue}"`);
  assert.ok(regionValue.includes('relative'), 'but it does establish the positioning context');
});

test('M-4: the customer panel is reachable at EVERY width — a sheet below xl, not display:none', () => {
  // The bug: the region was `hidden ... xl:flex`, so below 1280px a row click selected the
  // row and rendered NOTHING, with no sheet and no explanation. The fix is the shared
  // overlay contract (the same one the staff drawer and inbox details use): a scrim + a
  // fixed sheet below the beside-breakpoint, a focus trap while it covers the table, and
  // Esc / scrim close by navigating ?c= away. At xl+ the layer is display:contents, so the
  // beside-card row is byte-identical to before.
  const panel = stripComments(read('components/contacts/ContactSidePanel.tsx')); // a comment may quote the old class
  assert.equal(/hidden[^"'`]*\bxl:flex\b/.test(panel), false, 'the region no longer hides itself below xl with no fallback');
  assert.ok(panel.includes('OVERLAY_SCRIM'), 'it renders the shared scrim below the breakpoint');
  assert.ok(panel.includes('useIsOverlayWidth(1279.98)'), 'it knows when it is an overlay (below xl, matching xl:contents)');
  assert.ok(panel.includes('useTrappedPanel'), 'the overlay traps focus + closes on Esc');
  assert.ok(/role=\{overlaying \? "dialog"/.test(panel), 'dialog semantics only while it covers the table');
  assert.ok(panel.includes('xl:contents'), 'the positioning layer vanishes at xl+, leaving the beside-card row untouched');
});

test('panel widths are inline styles, not scanner-invisible Tailwind classes', () => {
  // The hazard is interpolating a VALUE inside an arbitrary-value bracket —
  // `max-w-[min(${CONST},100vw)]` is not an extractable candidate, so the utility only
  // exists while some earlier build happens to have emitted it. (Interpolating a
  // variable that itself holds literal class strings, as the tab strip does, is fine:
  // the scanner sees those literals.)
  const interpolatedArbitrary = /\[[^\]\n]*\$\{[^}\n]*\}[^\]\n]*\]/;
  for (const rel of ['components/contacts/form/ContactFormDrawer.tsx', 'components/contacts/ContactSidePanel.tsx']) {
    const src = stripComments(read(rel));
    assert.equal(interpolatedArbitrary.test(src), false, `${rel} interpolates nothing into an arbitrary value`);
    assert.ok(src.includes('CONTACT_PANEL_WIDTH'), `${rel} takes its width from the shared constant`);
  }
});

test('quick view: the header facts come from the same payload the drawer opens with', () => {
  const panel = read('components/contacts/ContactSidePanel.tsx');
  // A second source for a header fact is how the two surfaces start quoting different
  // numbers for one contact.
  assert.ok(panel.includes('edit?.initial.activityCount'), 'activity count comes from the shared payload');
  // The visit count on the name line comes from the panel payload's own summary, which is
  // the SAME derivation the list and the record read (summarizeAppointments) — not a
  // second count computed here.
  assert.ok(panel.includes('visitCount: data.summary.visitCount'), 'and the visit count from the summary');
  // `lastContactAt` / `sourceChannel` were the metric strip's inputs. That strip is gone
  // (see the case above), so requiring them here would be requiring dead plumbing.
  assert.equal(panel.includes('edit.initial.sourceChannel'), false, 'the metric inputs are no longer threaded');
  const loader = read('lib/contactPanel.ts');
  assert.ok(loader.includes('isCustomer: appts.some('), 'the customer flag is derived once, in the loader');
});

test('panel: the CRM surfaces speak Spanish, from the shared helper', () => {
  const labels = read('lib/contactLabels.ts');
  assert.ok(labels.includes('export const CRM_COPY'), 'the copy is centralised');
  // No inline English left on the surfaces that compose the panel and the rail.
  const surfaces = [
    'components/contacts/ContactSidePanel.tsx',
    'components/contacts/ContactAssociations.tsx',
    'components/contacts/shared/AppointmentsSection.tsx',
    'components/contacts/shared/TagsSection.tsx',
    'components/contacts/shared/NotesSection.tsx',
  ];
  const banned = [
    'Next appointment', 'Open tasks', '>Tags<', 'No upcoming appointment', 'No open tasks',
    'No tags.', 'No notes yet', 'Add task', 'New tag', 'Book appointment', 'Open record',
    'Add a note', 'Task title', '>Complete<', '>Delete<', '>Cancel<', '>Create<',
  ];
  for (const rel of surfaces) {
    const src = stripComments(read(rel));
    for (const phrase of banned) {
      assert.equal(src.includes(phrase), false, `${rel} still renders "${phrase}"`);
    }
  }
});

test('panel: appointment status is humanised and tinted from tokens', () => {
  const appts = read('components/contacts/shared/AppointmentsSection.tsx');
  assert.ok(appts.includes('appointmentStatusLabel(status)'), 'the badge prints the label, not the enum');
  assert.equal(/STATUS_LABEL/.test(stripComments(appts)), false, 'no local English label map survives');
  // The STATE words are the agenda's (audit V6/D3): the ficha no longer says
  // "Agendada" / "No asistió" for "Sin confirmar" / "Inasistencia". Behaviour is pinned
  // in appointmentStatusVocabulary.test.ts; here, that the map reads the agenda's source.
  const labels = read('lib/contactLabels.ts');
  for (const stored of ['scheduled', 'confirmed', 'completed', 'cancelled', 'no_show']) {
    assert.ok(new RegExp(`${stored}:\\s*STATUS_NAME\\.${stored}`).test(labels), `${stored} → the agenda's label`);
  }
  // Tones come from --success/--warn, which flip with the theme; raw Tailwind does not.
  assert.ok(appts.includes('bg-success/10 text-success') && appts.includes('bg-warn-soft text-warn'), 'token tones');
});

test('CRM surfaces carry no raw palette colour', () => {
  for (const rel of [
    'components/contacts/ContactSidePanel.tsx',
    'components/contacts/ContactAssociations.tsx',
    'components/contacts/DuplicateBanner.tsx',
    'components/contacts/DuplicateCandidates.tsx',
    'components/contacts/shared/AppointmentsSection.tsx',
    'components/contacts/shared/TagsSection.tsx',
    'components/contacts/shared/NotesSection.tsx',
    'components/contacts/ContactTimeline.tsx',
  ]) {
    const src = stripComments(read(rel));
    assert.equal(/\b(emerald|amber|green|red|blue)-[0-9]{3}\b/.test(src), false, `${rel} uses tokens, not raw Tailwind`);
    assert.equal(src.includes('bg-accent'), false, `${rel} is off the emerald accent`);
    assert.equal(/#[0-9a-fA-F]{6}\b/.test(src), false, `${rel} has no hard-coded hex`);
  }
});

test('record: the compact header carries identity + the operative facts + both actions', () => {
  const src = read(RECORD);
  // §5 retired Dueño from the record header.
  for (const needle of ['summary.displayName', '<StageChip', 'Origen', 'Visitas', 'No-shows']) {
    assert.ok(src.includes(needle), `header shows ${needle}`);
  }
  assert.ok(src.includes('Ver conversación'), 'the conversation action is present');
  assert.ok(src.includes('Agendar cita'), 'the booking action is present');
  // The origin channel is a stored machine string; the header must not print it raw.
  assert.ok(src.includes('sourceLabel(source)'), 'the source is humanised, never the raw column');
});

test('record: the primary actions exist EXACTLY once (they moved out of the rail)', () => {
  const rail = read('components/contacts/ContactAssociations.tsx');
  for (const label of ['Open conversation', 'Book appointment', 'Ver conversación', 'Agendar cita']) {
    assert.ok(!rail.includes(label), `the rail no longer duplicates ${label}`);
  }
  // Count RENDERED occurrences only — the file's own doc comment names both actions.
  const record = stripComments(read(RECORD));
  assert.equal(record.match(/Ver conversación/g)?.length, 1, 'exactly one conversation action');
  assert.equal(record.match(/Agendar cita/g)?.length, 1, 'exactly one booking action');
});

test('record: scheduling actions stay behind the module gate', () => {
  const src = read(RECORD);
  assert.ok(src.includes('schedulingEnabled ? ('), 'Book appointment renders only when scheduling is enabled');
});

// ───────────────────────────────── Inbox ────────────────────────────────────

test('inbox: the restyle preserved ?c=, the workflow scope, search and polling', () => {
  const src = read(WORKSPACE);
  assert.ok(src.includes('searchParams.get("c")'), 'selection still reads ?c=');
  assert.ok(src.includes('p.set("c", id)'), 'selecting still sets ?c= …');
  assert.ok(src.includes('searchParams.toString()'), '… preserving the other params');
  // Inbox redesign (1g): the list gained a workflow selector, but it is the header
  // switcher's TWIN — it writes the SAME scope (cookie + ?workflow=), never a second,
  // client-side filter, so the header, the sidebar links and the list cannot disagree.
  assert.ok(src.includes('writes the SAME scope as the header switcher'), 'one scope, two entry points');
  assert.ok(src.includes('setScope(clientId, id)') && src.includes('p.set("workflow", id)'), 'the selector writes the shared scope');
  assert.equal(/\.filter\(\(v\) => v\.workflowId/.test(src), false, 'and the list is never filtered by workflow on the client');
  assert.ok(src.includes('POLL_MS'), 'polling is intact');
  assert.ok(src.includes('No pudimos actualizar la bandeja.'), 'the stale state is intact (in Spanish, with Reintentar)');
});

test('inbox: three columns + the details collapse and drawer are intact', () => {
  const src = read(WORKSPACE);
  assert.ok(src.includes('aria-label="Conversations"'), 'left list column');
  assert.ok(src.includes('aria-label="Conversation"'), 'center chat column');
  assert.ok(src.includes('aria-label="Customer details"'), 'right details column/drawer');
  assert.ok(src.includes('setDetailsInline'), 'desktop collapse');
  assert.ok(src.includes('setDetailsDrawer'), 'tablet/mobile drawer');
});

test('inbox: the real groups and the real pending count still drive the queue', () => {
  const src = read(WORKSPACE);
  assert.ok(src.includes('groupConversations('), 'grouping comes from the pure state mapping');
  assert.ok(src.includes('pendingCount('), 'the counter is computed from the real list');
  // Spanish, and sentence case (§3.1): it was a mono uppercase badge, which on the pane's
  // own title read as a status chip rather than as a count.
  assert.ok(src.includes('{pending === 1 ? "necesita una persona" : "necesitan una persona"}'), 'and is rendered, pluralised');
});

test('inbox: the selected row is marked by a fill AND a shape, and never shifts', () => {
  const src = read(WORKSPACE);
  // The queue row is a ROUNDED inset card, so its mark is a fill + a 1px BORDER —
  // an inset 2px left rule cannot follow a 15px radius and read as a dark sliver
  // clipped against the lane header. The red .u-row-selected stays in use on the
  // surfaces where selection really is urgency; the inbox is not one of them.
  // The queue column is WHITE (the reference's), so selection is the GREY CARD on
  // it — the inverse of tinting the whole column and darkening one row.
  assert.ok(src.includes('border-transparent bg-queue-row-active'), 'selected = the grey card on the white queue');
  assert.ok(!src.includes('u-row-selected'), 'the inbox no longer paints selection brand-red');
  // EVERY state carries a border (transparent when idle) so selecting a row cannot
  // move its neighbours by a pixel.
  assert.ok(src.includes('border-transparent hover:bg-queue-row-active/50'), 'the idle row reserves the same border');
  // A pending row is marked by its "Necesita una persona" chip (text + icon), not by a
  // tinted card — the redesign keeps one fill for selection only.
  assert.ok(src.includes('<StateChip kind={who.kind} size="sm">'), 'a pending row carries its own chip');
});

test('inbox: customer / bot / human-agent are THREE distinct bubble treatments', () => {
  const src = read('components/MessageTranscript.tsx');
  assert.ok(src.includes('const isUser = msg.sender === "user"'), 'customer is identified');
  assert.ok(src.includes('const isAgent = msg.sender === "human_agent"'), 'the human agent is identified');
  // Customer = neutral LIGHT bubble (left) — the quietest.
  assert.ok(src.includes('border border-bubble-in-border bg-bubble-in text-bubble-in-fg'), 'customer bubble (light, left)');
  // Bot = low-key neutral DARK bubble (right).
  assert.ok(src.includes('bg-bubble-bot text-bubble-bot-fg rounded-br-bubble-tail'), 'bot bubble (neutral dark, right)');
  // Human agent = the BRAND TINT (right) — the ONE coloured bubble, the most distinct, so a
  // supervisor finds a person's reply at a glance. Backed by side + the EQUIPO signature.
  assert.ok(
    src.includes('border border-bubble-agent-border bg-bubble-agent text-bubble-agent-fg'),
    'human-agent bubble carries the brand tint (distinct from the bot)',
  );
  // The redesign's "Equipo · azul claro + autor": a person's run is signed with WHO —
  // "Tú (Laura)" for you (read from the agent id), the colleague's first name otherwise.
  assert.ok(src.includes('first.agentUserId === viewerUserId'), "your own replies are recognised by id, not name");
  assert.ok(src.includes('`Tú${agentFirst ? ` (${agentFirst})` : ""}`'), 'a human agent\'s run is signed with its author');
  assert.ok(src.includes('rounded-bl-bubble-tail'), 'the customer\'s tail points bottom-left');
  assert.ok(src.includes('rounded-br-bubble-tail'), 'the business side points bottom-right');
  // A FAILED agent send is OUTLINED danger — distinct from the normal brand-tint fill.
  assert.ok(src.includes('border border-danger bg-danger/12 text-danger'), 'failed is outlined danger, not solid');
});

test('inbox: the timestamp sits OUTSIDE the bubble, so it steals width from no line', () => {
  const src = stripComments(read('components/MessageTranscript.tsx'));
  // THE CONTRACT INVERTED — and the regression it was written for is now impossible
  // rather than merely guarded.
  //
  // The old arrangement tucked the stamp into the bubble's last line, which needed an
  // INVISIBLE copy of it to reserve room: making the stamp a flex sibling of the text
  // subtracted its width from EVERY line, so a two-line message wrapped into three and
  // the bubble read as crushed. The design (§3.3) puts the stamp below the bubble,
  // outside it, which deletes the whole mechanism: the text flows at the full bubble
  // width with nothing to route around, and there is no width to steal.
  assert.equal(/className="invisible ml-2/.test(src), false, 'no invisible spacer is needed any more');
  assert.equal(src.includes('absolute bottom-0 right-0'), false, 'nor an absolutely-positioned stamp');
  assert.equal(src.includes('const tucked ='), false, 'nor a tucked/untucked split');
  // The stamp is a SIBLING OF THE BUBBLE, in the column that wraps it.
  assert.ok(/flex min-w-0 max-w-full flex-col gap-1/.test(src), 'the bubble and its stamp are a column');
  // `sending` / `failed` replace the stamp with a status and a Retry, on the same line.
  assert.ok(src.includes('Reintentar'), 'a failed send still offers a retry');
  // And the text still wraps on its own terms.
  assert.ok(src.includes('whitespace-pre-wrap break-words'), 'the body keeps its own wrapping');
});

test('inbox: the three voices are distinct by FILL (side + signature back it)', () => {
  const css = read('app/globals.css');
  // The transcript now has its OWN grey ground, which is what lets the customer bubble
  // be white. Before, the transcript was white and the customer was grey — the two
  // swapped together, because a #eef0f3 bubble on a #eff1f5 ground is a 1% difference.
  assert.ok(/--thread-bg:\s*#edeef1/.test(css), 'light transcript is the grey ground');
  assert.ok(/--thread-bg:\s*#101012/.test(css), 'dark transcript too');
  assert.ok(
    read('components/InboxThread.tsx').includes('bg-[var(--thread-bg)]'),
    'and the thread actually paints it (not bg-surface)',
  );

  // Resolve the tokens PER THEME down to a literal colour and compare THOSE. Two of the
  // light fills are `var()` aliases (--surface, --brand-soft), so comparing the declared
  // text would compare "var(--surface)" against "#22262e" and pass no matter what those
  // aliases point at — the collision this guards against is exactly an alias quietly
  // resolving onto another bubble's colour.
  const themeVars = (theme: 'light' | 'dark') => {
    const map = new Map<string, string>();
    // Dark INHERITS light and overrides it, so the dark map is light + every .dark block.
    const outside: string[] = [];
    const inside: string[] = [];
    // Depth-count braces so a nested at-rule cannot end a block early.
    for (let i = 0; i < css.length; ) {
      const at = css.indexOf('.dark {', i);
      if (at === -1) {
        outside.push(css.slice(i));
        break;
      }
      outside.push(css.slice(i, at));
      let depth = 0;
      let j = css.indexOf('{', at);
      const bodyStart = j + 1;
      for (; j < css.length; j += 1) {
        if (css[j] === '{') depth += 1;
        else if (css[j] === '}') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      inside.push(css.slice(bodyStart, j));
      i = j + 1;
    }
    const declare = (text: string) => {
      for (const m of text.matchAll(/(--[a-z0-9-]+):\s*([^;{}]+);/gi)) map.set(m[1], m[2].trim());
    };
    outside.forEach(declare);
    if (theme === 'dark') inside.forEach(declare);
    return map;
  };
  const resolve = (map: Map<string, string>, name: string): string | undefined => {
    let v = map.get(`--${name}`);
    for (let hops = 0; v && hops < 8; hops += 1) {
      const alias = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(v);
      if (!alias) return v;
      v = map.get(alias[1]);
    }
    return v;
  };
  for (const theme of ['light', 'dark'] as const) {
    const map = themeVars(theme);
    const inbound = resolve(map, 'bubble-in');
    const bot = resolve(map, 'bubble-bot');
    const agent = resolve(map, 'bubble-agent');
    assert.ok(inbound && bot && agent, `${theme}: customer + bot + agent fills are defined`);
    // THREE distinct fills now: customer (neutral light), bot (neutral dark), human agent
    // (brand tint). bot ≠ agent is the WHOLE POINT — a human reply must not read as the bot.
    assert.notEqual(inbound, bot, `${theme}: the customer's fill is not the bot's`);
    assert.notEqual(agent, bot, `${theme}: the human-agent fill is not the bot's`);
    assert.notEqual(agent, inbound, `${theme}: the human-agent fill is not the customer's`);
    // None may BE the ground itself, or the bubble has no edge against it.
    assert.notEqual(inbound, resolve(map, 'thread-bg'), `${theme}: inbound is not the ground`);
    assert.notEqual(bot, resolve(map, 'thread-bg'), `${theme}: the bot bubble is not the ground`);
    assert.notEqual(agent, resolve(map, 'thread-bg'), `${theme}: the agent bubble is not the ground`);
  }
  assert.ok(css.includes('--color-bubble-bot: var(--bubble-bot)'), 'bot exposed as a utility');
  assert.ok(css.includes('--color-bubble-agent: var(--bubble-agent)'), 'agent exposed as a utility');

  const transcript = read('components/MessageTranscript.tsx');
  // The brand-tint fill is the primary cue; the SIDE + the "· equipo" signature + the disc
  // back it (so the distinction survives greyscale / colour-blindness).
  assert.ok(transcript.includes('agentFirst ?? "Equipo"'), 'the agent run carries its author (Equipo when unknown)');
  assert.ok(transcript.includes('rounded-bl-bubble-tail'), 'the customer sits left');
  assert.ok(transcript.includes('rounded-br-bubble-tail'), 'the business sits right');
  // The bot bubble is a solid dark fill (a border there is invisible); the AGENT bubble is a
  // light tint and DOES carry a brand hairline.
  assert.equal(/border border-bubble-bot-border/.test(transcript), false, 'the bot bubble is unbordered');
  assert.ok(transcript.includes('border border-bubble-agent-border'), 'the agent bubble carries a brand hairline');
});

test('inbox: no function crosses the server→client boundary', () => {
  const page = read('app/clients/[clientId]/inbox/page.tsx');
  // The server page passes data + scalars only; callbacks are created INSIDE the
  // client component. A function prop here would break serialization at runtime.
  assert.ok(!/\bon[A-Z]\w*=\{/.test(page), 'the server page passes no function props');
  assert.ok(page.includes('viewerIsFullAccess={hasFullAccess(scope)}'), 'permissions cross as a boolean');
});

// ───────────────────────── Light / dark parity ──────────────────────────────

test('theme: light and dark are the SAME structure — tokens flip, markup does not', () => {
  const css = read('app/globals.css');
  // Every color the redesign uses is a semantic token defined in BOTH themes.
  const root = css.slice(css.indexOf(':root {'), css.indexOf('.dark {'));
  const dark = css.slice(css.indexOf('.dark {'), css.indexOf('@theme inline {'));
  for (const token of ['--background', '--surface', '--sidebar', '--brand', '--brand-soft', '--warn', '--foreground', '--muted', '--faint']) {
    assert.ok(root.includes(`${token}:`), `${token} has a light value`);
    assert.ok(dark.includes(`${token}:`), `${token} has a dark value`);
  }
  // The redesigned surfaces must not branch their LAYOUT on the theme.
  for (const rel of [CONTACTS_PAGE, RECORD, WORKSPACE, TOOLBAR]) {
    const src = read(rel);
    const structural = src.match(/dark:(?:flex|grid|hidden|block|w-|h-|p-|m-|gap-|col-|order-)/g);
    assert.equal(structural, null, `${rel} has no dark-only structural classes`);
  }
});

test('theme: the dark sidebar is layered against the content canvas, not lighter than it', () => {
  const css = read('app/globals.css');
  const dark = css.slice(css.indexOf('.dark {'), css.indexOf('@theme inline {'));
  // Spec: sidebar slightly DARKER than the content; surfaces raised by contrast.
  assert.ok(/--sidebar:\s*#0a0a0b/.test(dark), 'the dark sidebar is the darkest layer');
  assert.ok(/--background:\s*#101012/.test(dark), 'the content canvas sits above it');
  assert.ok(/--surface:\s*#171719/.test(dark), 'panels are raised above the canvas');
});

test('theme: no gradients, no glassmorphism, and every shadow from a token', () => {
  // The rule moved from "no shadows at all" to "one shadow, from one token", and the
  // rework widened it to THREE tokens — still not to ad-hoc values, which is the thing
  // this test actually protects:
  //   --shadow-card   the 1px lift that separates a card from the canvas
  //   --shadow-float  something that floats OVER content: a dropdown, the composer
  //   --shadow-book   the one red-tinted lift, on `Agendar cita`
  // Three because the three say different things; declared in globals.css because
  // "elevation is a system decision, not a value re-typed per screen" is the rule.
  const SHADOW_TOKENS = ['--shadow-card', '--shadow-float', '--shadow-book'];
  const css = read('app/globals.css');
  for (const t of SHADOW_TOKENS) {
    assert.ok(css.includes(`${t}:`), `${t} is declared at the theme`);
  }
  // GRADIENTS are still banned as a FILL — with one carved-out exception, the avatar
  // spheres, whose whole point is a two-tone gradient (see `[class*='u-avatar-']`). That
  // exception lives in CSS, on one class, which is why the per-component ban below is
  // unchanged: no COMPONENT may reach for `bg-gradient`.
  for (const rel of [CONTACTS_PAGE, RECORD, WORKSPACE, TOOLBAR, 'components/ui/primitives.tsx']) {
    const src = read(rel);
    assert.ok(!src.includes('bg-gradient'), `${rel} uses no gradient`);
    assert.ok(!/backdrop-blur-(?!none)/.test(src), `${rel} uses no glassmorphism`);
    // Tailwind's shadow scale is still banned: it is a value nobody chose.
    assert.ok(!/\bshadow-(sm|md|lg|xl|2xl)\b/.test(src), `${rel} uses no off-the-shelf shadow scale`);
    // …and so is a hand-rolled one. `shadow-[inset_…]` is exempt: an inset rule is a
    // SHAPE (a left marker), not elevation — the same thing `.u-row-selected` does.
    const adHoc = new RegExp(
      `shadow-\\[(?!inset_)(?!var\\((?:${SHADOW_TOKENS.map((t) => t.replace('--', '--')).join('|')})\\))`,
    );
    assert.equal(adHoc.test(src), false, `${rel} rolls no shadow of its own`);
  }

  // The card surfaces DO carry it, and both take the same token.
  for (const rel of ['components/ui/PageShell.tsx', 'components/ui/panelChrome.tsx']) {
    assert.ok(read(rel).includes('shadow-[var(--shadow-card)]'), `${rel} lifts its card with the shared token`);
  }
  assert.ok(/--shadow-card:\s*0 1px 2px/.test(css), 'the token is defined for light');
  // Dark needs its own value: 4% black over a #101012 canvas is a no-op.
  const dark = css.slice(css.indexOf('.dark {'));
  assert.ok(/--shadow-card:/.test(dark), 'and re-defined for dark rather than inherited');
});

test('focus: ONE treatment app-wide, and it does not deform the control', () => {
  const css = read('app/globals.css');
  // The ring is derived from --brand but is NOT --brand: a full-saturation #e60a2f edge
  // fires on every click and was the loudest thing on the screen.
  assert.ok(/--focus-edge:\s*color-mix\(in srgb, var\(--brand\) \d+%, var\(--line-strong\)\)/.test(css), 'the edge is a brand mix');
  // ONE ring, entirely OUTSIDE the control: the border does not change. Tinting it as
  // well drew a second, inner edge, and two concentric red lines around one field read as
  // a slab rather than a highlight.
  assert.equal(/--focus-halo/.test(css), false, 'no inner halo token left behind');
  // IN @layer base, so a utility can override it. Unlayered CSS beats every layer
  // regardless of specificity, which is why `outline-none` on an input never worked and
  // every field drew its own ring INSIDE its wrapper's.
  const layered = css.slice(css.indexOf('App-wide visible focus'));
  assert.ok(/@layer base \{\s*:where\(a, button, input/.test(layered), 'the base focus rule is layered');
  const rule = layered.slice(layered.indexOf(':focus-visible {'));
  const block = rule.slice(0, rule.indexOf('}'));
  assert.ok(block.includes('outline: 2px solid var(--focus-edge)'), 'still a 2px SHAPE, so not colour alone');
  assert.equal(block.includes('var(--brand)'), false, 'and no longer the raw brand');
  // THE BUG. The rule used to set `border-radius: 4px` on the focused element, so any
  // control with a bigger radius snapped its corners the moment it took focus. An outline
  // already follows the element's own radius — there is nothing to set.
  assert.equal(/border-radius/.test(block), false, 'focus never rewrites the control\'s radius');

  // The shared treatment for a control that owns its border, wrapper case included.
  assert.ok(css.includes('.u-focus:focus-visible'), 'u-focus exists');
  assert.ok(css.includes('.u-focus:has(:focus-visible)'), 'and lights a wrapper for the input inside it');
  const uf = css.slice(css.indexOf('.u-focus:focus-visible'), css.indexOf('}', css.indexOf('.u-focus:has(:focus-visible)')));
  assert.ok(uf.includes('outline: 2px solid var(--focus-edge)'), 'the outer ring IS the whole indicator');
  assert.ok(uf.includes('outline-offset: 2px'), 'and it sits clear of the control');
  assert.equal(/border-color/.test(uf), false, 'the control\'s own border is untouched — no inner line');
  assert.equal(/box-shadow/.test(uf), false, 'and no second ring inside it');
  // ONLY THE OUTSIDE, everywhere: a control inside such a wrapper draws nothing at all.
  const inner = css.slice(css.indexOf('.u-focus :focus-visible'));
  assert.ok(inner.slice(0, 60).includes('outline: none'), 'the wrapper\'s ring is the whole indicator');

  // NOTHING is left with an invisible focus. Every control that suppresses its own
  // outline must sit inside a `u-focus` wrapper, or carry a focus style of its own —
  // layering the base rule means `outline-none` now really does suppress the ring, so a
  // field that opted out and had no wrapper would take focus showing nothing at all.
  // A wrapper's `u-focus` often arrives through a shared class constant, so resolve
  // those first rather than only looking for the literal in each file.
  const primitivesSrc = read('components/ui/primitives.tsx');
  const carriers = [...primitivesSrc.matchAll(/export const (\w+) =\s*\n?\s*"([^"]*)"/g)]
    .filter((m) => m[2].includes('u-focus'))
    .map((m) => m[1]);
  assert.ok(carriers.includes('SEARCH_SHELL_CLS'), 'the search shell is one of them');
  for (const rel of allTsx()) {
    const src = read(rel);
    if (!/outline-none/.test(src)) continue;
    const covered =
      /u-focus/.test(src) ||
      carriers.some((c) => src.includes(c)) ||
      /focus:bg-|focus-within:bg-|focus:border|focus-visible/.test(src);
    assert.ok(covered, `${rel} suppresses its outline, so something there must still show focus`);
  }

  // NO second or third vocabulary anywhere. Before this there were three: the global
  // brand outline, `focus:border-brand` on assorted inputs, and a near-black
  // `focus:ring-foreground` in the contact form — so clicking into a field looked
  // different depending on which screen you were on.
  for (const rel of allTsx()) {
    const src = read(rel);
    assert.equal(/focus(-within)?:border-brand/.test(src), false, `${rel} rolls no brand focus border`);
    assert.equal(/focus(-within)?:ring-(foreground|brand)/.test(src), false, `${rel} rolls no focus ring`);
  }
});

test('a card that hosts a dropdown does not clip it away', () => {
  const shell = read('components/ui/PageShell.tsx');
  // The clip is still the DEFAULT — it is what makes the radius survive a full-bleed
  // table — but it is now opt-out, because `overflow-hidden` on an ancestor clips
  // absolutely-positioned descendants too.
  assert.ok(shell.includes('clip = true'), 'clipping stays the default');
  assert.ok(/clip \? "overflow-hidden" : ""/.test(shell), 'and can be turned off per card');

  // The COLUMNAS menu is absolute inside the toolbar card, so that card must opt out.
  // Without this the menu was cut off a few px below the button and looked like it
  // never opened.
  const page = read(CONTACTS_PAGE);
  // ONLY the title card opts out now — it is the one that hosts the popovers
  // (Filtrar and `···`) and the search field's focus ring.
  assert.ok(page.includes('<ModuleHeader'), 'the page uses the shared title card');
  assert.ok(read('components/ui/ModuleHeader.tsx').includes('<PageShell grow={false} clip={false}'), 'the shared title card opts out');
  // The TABLE card must CLIP: it holds a full-bleed table with a sticky head, which
  // paints straight over the 12px radius unless the card clips, and its corners then
  // read as square beside the header card's rounded ones. It hosts no dropdown (the
  // row menu is a Link), so there is nothing for the clip to cut off.
  assert.ok(!/<PageShell clip=\{false\}>/.test(page), 'the table card no longer opts out');
  assert.ok(/\n      <PageShell>\n/.test(page), 'it takes the clipping default, so its radius survives the table');
  const toolbarSrc = read('components/contacts/ContactsToolbar.tsx');
  // The three menus (Filtrar / Orden / Columnas) share ONE popover, so the positioning is
  // interpolated (`right-0` or `left-0`) rather than a fixed literal. What must hold is
  // that it is absolutely positioned inside the card at all.
  assert.ok(/absolute \$\{align === "right" \? "right-0" : "left-0"\} top-full z-50/.test(toolbarSrc),
    'because the menu it holds is positioned inside it');
  // ONE popover for all three, so they cannot drift into three dismissal behaviours.
  assert.equal((toolbarSrc.match(/top-full z-50/g) ?? []).length, 1, 'and there is exactly one such popover');
  // A card that opts out must have nothing full-bleed to clip — the toolbar card's rows
  // are padded, so there is no radius to protect.
  const header = read('components/ui/ModuleHeader.tsx');
  assert.equal(/className="[^"]*\b(-mx-|w-screen)/.test(header), false, 'and nothing in it bleeds to the edge');

  // Any OTHER card holding a top-full menu would need the same opt-out; assert there is
  // no second one silently clipped.
  const offenders = allTsx().filter(
    (rel) => /absolute[^"]*top-full/.test(read(rel)) && rel !== 'components/contacts/ContactsToolbar.tsx',
  );
  assert.deepEqual(offenders, [], `every top-full menu is accounted for, found: ${offenders.join(', ')}`);
});

// ── The consistency grammar: Contacts + Staff share one visual system ────────────────
// A single case that pins the consolidation so a future page cannot reintroduce a
// 27px secondary button, a 36px header, a 54px row or a hand-copied title.
test('grammar: toolbar controls, search and list rows are consolidated across Contacts + Staff', () => {
  const primitives = read('components/ui/primitives.tsx');
  const declOf = (name: string) =>
    primitives.slice(primitives.indexOf(`export const ${name} =`), primitives.indexOf(`export const ${name} =`) + 400);

  // Every FREE-STANDING toolbar control resolves to the ONE height token — search, select,
  // primary, ghost, and the outlined secondary that used to be a shorter, smaller odd one.
  for (const cls of ['CONTROL_CLS', 'SEARCH_SHELL_CLS', 'TOOLBAR_PRIMARY_CLS', 'GHOST_ACTION_CLS', 'OUTLINE_CLS']) {
    assert.ok(declOf(cls).includes('h-[var(--control-h)]'), `${cls} is --control-h tall`);
  }
  // The outlined secondary shares the CONTROL radius (11px / rounded-lg) and text-sm — it is
  // a control, not a chip. This is the specific regression the task called out.
  const outline = declOf('OUTLINE_CLS');
  assert.ok(outline.includes('rounded-lg'), 'OUTLINE_CLS is 11px (rounded-lg), a control not a 9px chip');
  assert.ok(!outline.includes('rounded-md'), 'and not the chip radius it used to have');
  assert.ok(!outline.includes('text-xs'), 'nor the smaller text a toolbar control must not use');

  // Contacts and Staff search through the SAME compact module-header primitive. The shared header's desktop
  // centre track owns the 240px floor, so individual modules cannot drift.
  const contactsToolbar = read('components/contacts/ContactsToolbar.tsx');
  const staff = read('components/scheduling/staff/StaffTab.tsx');
  assert.ok(contactsToolbar.includes('MODULE_SEARCH_CLS'), 'Contacts search is the shared module-header shell');
  // Equipo's search is its reference's (40px soft field, full width beside «Opciones»).
  assert.ok(staff.includes('aria-label="Buscar profesional"'), 'Equipo keeps a search');
  assert.ok(declOf('MODULE_SEARCH_CLS').includes('h-[34px]'), 'module search matches Agenda at 34px');
  assert.ok(read('components/ui/ModuleHeader.tsx').includes('minmax(15rem,1fr)'), 'the shared centre never drops below 240px on desktop');

  // Contacts remains a dense table; Staff is a table too since the Agenda redesign (E1).
  const contactsTable = read('components/contacts/ContactsTable.tsx');
  assert.ok(contactsTable.includes('ENTITY_ROW_CLS'), 'Contacts rows use the shared entity-row height');
  assert.ok(contactsTable.includes('TABLE_HEADER_CLS'), 'Contacts header uses the shared table-header height');
  assert.ok(staff.includes('role="table" aria-label="Profesionales de la sede"'), 'Staff is one table of professionals (redesign E1)');
  assert.ok(primitives.includes('h-[var(--entity-row-h)]'), 'the entity row is the 56px token');
  assert.ok(
    declOf('TABLE_HEADER_CLS').includes('h-[var(--control-h)]'),
    'the table header shares the 38px control height',
  );

  // Titles are the ONE shared heading, never hand-styled per page.
  assert.ok(read('components/ui/PageTitle.tsx').includes('export function PageHeading('), 'PageHeading is the shared title');
  assert.ok(read('components/ui/ModuleHeader.tsx').includes('<PageHeading'), 'the shared module header renders it');
  assert.ok(read('app/clients/[clientId]/contacts/page.tsx').includes('<ModuleHeader'), 'Contacts titles through the shared header');
  assert.ok(read('components/scheduling/staff/StaffHeaderCard.tsx').includes('<ModuleHeader'), 'Staff titles through the shared header');

  // The Staff surface is in Spanish, like the rest of the CRM.
  for (const es of ['Servicio', 'Sede', 'Ningún profesional coincide con la búsqueda o el filtro.']) {
    assert.ok(staff.includes(es), `Staff copy is Spanish: ${es}`);
  }
});
