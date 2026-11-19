"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { createPortal } from "react-dom";
import { useSidebar } from "@/components/SidebarContext";
import { useScope } from "@/components/ScopeProvider";
import { parseClientSurface } from "@/lib/clientSurface";
import { buildDocumentTitle, pageForTitle } from "@/lib/documentTitle";
import { parseScopeSurface, scopeHref } from "@/lib/scopeSurface";
import { WorkflowSwitcherPanel } from "@/components/WorkflowSwitcherPanel";

export interface HeaderClient {
  id: string;
  name: string;
  isDefault: boolean;
  logoUrl: string | null;
}
export interface HeaderWorkflow {
  /** n8n workflow id (the URL segment). */
  id: string;
  name: string | null;
  clientId: string;
  /** n8n active flag — drives the Active/Inactive grouping + status dot in the switcher. */
  active: boolean | null;
}

// ACCESO-1: /invite is an access screen too (its own full-screen frame).
const AUTH_PREFIXES = ["/login", "/signup", "/logout", "/forgot-password", "/reset-password", "/invite"];

/** Small client logo (uploaded image or monogram fallback) for breadcrumb + picker. */
function MiniLogo({ name, logoUrl, size = "size-5" }: { name: string; logoUrl: string | null; size?: string }) {
  if (logoUrl) {
    // eslint-disable-next-line @next/next/no-img-element -- tiny external logo from R2
    return <img src={logoUrl} alt="" aria-hidden className={`${size} shrink-0 rounded border border-line object-cover`} />;
  }
  return (
    <span
      aria-hidden
      className={`${size} flex shrink-0 items-center justify-center rounded border border-line bg-subtle text-[0.625rem] font-semibold text-foreground`}
    >
      {name.trim()[0]?.toUpperCase() ?? "?"}
    </span>
  );
}

/** Home/hub glyph in the same square slot as MiniLogo — for the default client,
 * which is presented as "Hub" (the lobby) rather than its stored name. */
function HubBadge({ size = "size-5" }: { size?: string }) {
  return (
    <span
      aria-hidden
      className={`${size} flex shrink-0 items-center justify-center rounded border border-line bg-subtle text-faint`}
    >
      <svg viewBox="0 0 16 16" className="size-3" fill="none">
        <path
          d="M2.5 7.5 8 3l5.5 4.5M4 6.5V13h8V6.5"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

/** Stacked up/down chevron — the "this is a dropdown" affordance on the breadcrumb
 * picker segments (small + muted, both themes). */
function ChevronUpDown() {
  return (
    <svg viewBox="0 0 16 16" className="size-3.5 shrink-0 text-faint" aria-hidden fill="none">
      <path d="M5.5 7L8 4.5 10.5 7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M5.5 9L8 11.5 10.5 9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Panel-left icon for the sidebar show/hide toggle. */
function PanelIcon() {
  return (
    <svg viewBox="0 0 16 16" className="size-4" aria-hidden fill="none">
      <rect x="2" y="3" width="12" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <line x1="6.25" y1="3.4" x2="6.25" y2="12.6" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

/** Hamburger icon for the mobile drawer trigger. */
function MenuIcon() {
  return (
    <svg viewBox="0 0 16 16" className="size-4" aria-hidden fill="none">
      <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Dropdown panel portaled to <body> so it escapes any overflow/stacking context
 * and sits above the page (z-[60]). Positioned in page coordinates anchored under
 * the trigger (the header is non-sticky, so it scrolls naturally with content —
 * same approach as the clients ⋯ menus).
 */
function PortalPanel({
  anchorRef,
  align = "left",
  width = 256,
  children,
}: {
  anchorRef: React.RefObject<HTMLElement | null>;
  align?: "left" | "right";
  width?: number;
  children: React.ReactNode;
}) {
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const compute = () => {
      const r = anchor.getBoundingClientRect();
      let left = align === "right" ? r.right - width : r.left;
      left = Math.min(Math.max(8, left), window.innerWidth - width - 8);
      // position:fixed → VIEWPORT coordinates (no scrollY/X). Under the fixed shell
      // the body doesn't scroll, so fixed avoids clipping by body overflow-hidden,
      // and recomputing on scroll (capture — catches the content region / inner
      // columns) keeps the panel glued to a trigger inside a scrolling region.
      setPos({ top: r.bottom + 6, left });
    };
    compute();
    window.addEventListener("resize", compute);
    window.addEventListener("scroll", compute, true);
    return () => {
      window.removeEventListener("resize", compute);
      window.removeEventListener("scroll", compute, true);
    };
  }, [anchorRef, align, width]);

  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      data-menu-portal
      style={{
        position: "fixed",
        top: pos?.top ?? 0,
        left: pos?.left ?? 0,
        width,
        visibility: pos ? "visible" : "hidden",
      }}
      className="z-[60] overflow-hidden rounded-xl border border-black/10 bg-white shadow-xl dark:border-line-strong dark:bg-neutral-900"
    >
      {children}
    </div>,
    document.body,
  );
}

export function HeaderBar({
  clients,
  workflows,
  canSwitchClients,
}: {
  clients: HeaderClient[];
  workflows: HeaderWorkflow[];
  /** false for a member (one client, no switcher) — also hides tenant-wide settings. */
  canSwitchClients: boolean;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { toggle: toggleSidebar, setMobileOpen } = useSidebar();
  const { scopeFor, setScope } = useScope();
  const [openMenu, setOpenMenu] = useState<null | "client" | "workflow">(null);

  const clientBtn = useRef<HTMLButtonElement>(null);
  const workflowBtn = useRef<HTMLButtonElement>(null);

  // Close on outside-click (sparing the trigger + the portaled panel) or Escape.
  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest("[data-menu-root]") && !t.closest("[data-menu-portal]")) setOpenMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, []);
  // A navigation closes any open menu. Adjust state DURING render when the route
  // changes (React's documented alternative to a setState-in-effect): compare against
  // the tracked path in state so it runs once per change and never loops.
  const [lastPath, setLastPath] = useState(pathname);
  if (lastPath !== pathname) {
    setLastPath(pathname);
    if (openMenu !== null) setOpenMenu(null);
  }

  // The tab title, «Pantalla · Negocio · M_AI», from the same route and client list the
  // breadcrumb reads (lib/documentTitle.ts). Here because the header is mounted on every
  // internal screen — also while the bar is hidden, which only hides it with CSS.
  // Next re-applies the layout's static title («M_AI») AFTER this effect on a client-side
  // navigation, so the head is watched and the title put back whenever it is replaced.
  useEffect(() => {
    const { label, clientId } = pageForTitle(pathname);
    const business = clientId ? clients.find((c) => c.id === clientId) ?? null : null;
    const wanted = buildDocumentTitle(label, business ? (business.isDefault ? "Hub" : business.name) : null);
    const apply = () => {
      if (document.title !== wanted) document.title = wanted;
    };
    apply();
    const watcher = new MutationObserver(apply);
    watcher.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => watcher.disconnect();
  }, [pathname, clients]);

  // Auth screens stay clean (also covers a client-side nav to /logout).
  if (AUTH_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return null;
  }

  // The scope-bearing surface (Executions / Analytics / Inbox) drives the workflow
  // switcher; parseClientSurface labels the module pages (Team / Modules / Contacts / …).
  const surface = parseScopeSurface(pathname);
  const clientSurface = parseClientSurface(pathname);
  const pathClientId = surface?.clientId ?? clientSurface?.clientId ?? null;
  const currentClient = pathClientId ? clients.find((c) => c.id === pathClientId) ?? null : null;
  // The member breadcrumb (no client switcher) shows their ONE client — fall back to
  // the only client the scope-narrowed header was given.
  const soleClient = currentClient ?? clients[0] ?? null;

  // The remembered workflow SCOPE for this client (from context) — the switcher's
  // label + ✓, kept URL-accurate by ScopeSync so the header never shows a scope the
  // content doesn't. "All workflows" when scope is 'all'.
  const currentScope: "all" | string = pathClientId ? scopeFor(pathClientId) : "all";
  const scopeWorkflow =
    currentScope !== "all"
      ? workflows.find((w) => w.id === currentScope && w.clientId === pathClientId) ?? null
      : null;
  const scopeLabel = currentScope === "all" ? "Todos los flujos" : scopeWorkflow?.name ?? currentScope;

  const byName = (a: HeaderWorkflow, b: HeaderWorkflow) =>
    (a.name ?? a.id).localeCompare(b.name ?? b.id);

  // Selecting a client goes to its Executions entry (the workflows list route), which
  // server-resolves THAT client's own remembered scope — redirecting to its workflow
  // when it has one, else rendering the list. So switching clients respects per-client
  // memory (and defaults to 'all') without the header guessing a target.
  const clientTarget = (clientId: string): string => `/clients/${clientId}/workflows`;

  const go = (href: string) => {
    setOpenMenu(null);
    router.push(href);
  };

  // Switcher select: remember the scope for this client (cookie + context), then
  // navigate keeping the current section (Executions / Analytics / Inbox).
  const onSelectScope = (scope: "all" | string) => {
    if (!surface) return;
    setOpenMenu(null);
    setScope(surface.clientId, scope);
    if (surface.section === "inbox") {
      // Inbox scope rides in ?workflow=; preserve the open conversation (?c=) — the
      // workspace closes it if it falls outside the new scope, and keeps it on 'all'.
      const p = new URLSearchParams(searchParams.toString());
      if (scope === "all") p.delete("workflow");
      else p.set("workflow", scope);
      const qs = p.toString();
      router.push(`/clients/${encodeURIComponent(surface.clientId)}/inbox${qs ? `?${qs}` : ""}`);
    } else {
      router.push(scopeHref(surface.clientId, surface.section, scope));
    }
  };

  const clientWorkflows = currentClient
    ? workflows.filter((w) => w.clientId === currentClient.id).sort(byName)
    : [];

  if (/^\/clients\/[^/]+\/inbox(?:\/|$)/.test(pathname)) return null;

  return (
    // The header now starts AFTER the sidebar and spans only the content column;
    // the brand moved into the rail, so this bar carries navigation state only.
    // h-14 matches the rail's brand block, so the two line up across the seam.
    // `u-topbar`: hidden from xl up when the person turned the bar off (lib/topbarPref.ts).
    <header className="u-topbar flex h-[var(--topbar-height)] shrink-0 items-center justify-between gap-3 border-b border-line px-[14px]">
      {/* LEFT — sidebar controls */}
      <div className="flex shrink-0 items-center gap-2">
        {/* Mobile: opens the sidebar as a drawer. */}
        <button
          type="button"
          onClick={() => setMobileOpen(true)}
          aria-label="Abrir menú"
          title="Abrir menú"
          className="u-tap inline-flex rounded-lg p-1.5 text-muted transition-colors hover:bg-black/[0.05] hover:text-foreground xl:hidden dark:hover:bg-subtle"
        >
          <MenuIcon />
        </button>
        {/* Desktop: collapse / expand the sidebar rail. */}
        <button
          type="button"
          onClick={toggleSidebar}
          aria-label="Mostrar u ocultar el menú lateral"
          title="Mostrar u ocultar el menú lateral"
          className="hidden rounded-lg p-1.5 text-muted transition-colors hover:bg-black/[0.05] hover:text-foreground xl:inline-flex dark:hover:bg-subtle"
        >
          <PanelIcon />
        </button>
      </div>

      {/* CENTER — route-aware breadcrumb (left-aligned beside the rail, as in the
          reference; the brand no longer competes with it for the leading slot). */}
      <nav className="flex min-w-0 flex-1 items-center gap-1 text-sm">
        {/* Client segment — a picker for owner/admin; static text for a member */}
        {canSwitchClients ? (
        <div className="contents">
          <button
            ref={clientBtn}
            type="button"
            data-menu-root
            onClick={() => setOpenMenu(openMenu === "client" ? null : "client")}
            aria-expanded={openMenu === "client"}
            // A FILLED chip, so the client scope reads as a real selector rather than
            // loose breadcrumb text. It was a 1px-outlined 28px control, which at that
            // height read as an empty input sitting in the trail; a soft `--chip` fill
            // with no border says "object" without spending a line on it.
            className="inline-flex h-7 min-w-0 max-w-[240px] items-center gap-1.5 rounded-md bg-chip px-2 text-foreground transition-colors hover:bg-subtle"
          >
            {currentClient ? (
              currentClient.isDefault ? (
                <>
                  <HubBadge />
                  <span className="truncate font-medium">Hub</span>
                </>
              ) : (
                <>
                  <MiniLogo name={currentClient.name} logoUrl={currentClient.logoUrl} />
                  <span className="truncate text-sm font-medium">{currentClient.name}</span>
                </>
              )
            ) : (
              <span className="text-muted">Elige un negocio</span>
            )}
            <ChevronUpDown />
          </button>
          {openMenu === "client" ? (
            <PortalPanel anchorRef={clientBtn} align="left" width={264}>
              <p className="px-3 pb-1 pt-2 text-[0.6875rem] font-semibold text-faint">Clientes</p>
              <div className="max-h-72 overflow-y-auto pb-1">
                {clients.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => go(c.isDefault ? "/" : clientTarget(c.id))}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors hover:bg-black/[0.04] dark:hover:bg-subtle"
                  >
                    {c.isDefault ? (
                      <HubBadge size="size-6" />
                    ) : (
                      <MiniLogo name={c.name} logoUrl={c.logoUrl} size="size-6" />
                    )}
                    <span className="truncate">{c.isDefault ? "Hub" : c.name}</span>
                    {c.id === currentClient?.id ? (
                      <span aria-hidden className="ml-auto text-xs text-accent">✓</span>
                    ) : null}
                  </button>
                ))}
              </div>
            </PortalPanel>
          ) : null}
        </div>
        ) : soleClient ? (
          // Member: their single client, shown as static text (no switcher).
          <span className="inline-flex min-w-0 items-center gap-1.5 px-2 py-1 text-foreground">
            <MiniLogo name={soleClient.name} logoUrl={soleClient.logoUrl} />
            <span className="truncate font-medium">{soleClient.name}</span>
          </span>
        ) : null}

        {/* Client-surface segment ("Client / Team", "Client / Modules", "Client / Inbox").
            Shown for the module pages, and kept alongside the switcher on Inbox; it's
            suppressed on the workflow scope surfaces (Executions/Analytics + the list)
            since the switcher itself carries that identity. */}
        {clientSurface && (!surface || surface.section === "inbox") ? (
          <>
            {/* NO module GROUP segment. The trail is "Client / Page": the rail already
                groups these pages under CRM / SCHEDULING headings a few hundred pixels
                to the left, and "CRM" was not clickable — a segment that restates
                visible context and navigates nowhere. */}
            <span aria-hidden className="text-faintest">/</span>
            <span className="inline-flex items-center px-2 py-1 font-medium text-foreground">
              {clientSurface.label}
            </span>
          </>
        ) : null}

        {/* Workflow SCOPE switcher — on every scope surface (Executions / Analytics /
            Inbox). Shows the remembered scope; selecting one remembers it + navigates
            keeping the section. Hidden on the module pages (no scope surface). */}
        {surface ? (
          <>
            <span aria-hidden className="text-faint">/</span>
            <div className="contents">
              <button
                ref={workflowBtn}
                type="button"
                data-menu-root
                onClick={() => setOpenMenu(openMenu === "workflow" ? null : "workflow")}
                aria-haspopup="listbox"
                aria-expanded={openMenu === "workflow"}
                className="inline-flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-foreground transition-colors hover:bg-black/[0.05] dark:hover:bg-subtle"
              >
                <span className="truncate font-medium">{scopeLabel}</span>
                <ChevronUpDown />
              </button>
              {openMenu === "workflow" ? (
                <PortalPanel anchorRef={workflowBtn} align="left" width={280}>
                  <WorkflowSwitcherPanel
                    clientName={currentClient?.name ?? null}
                    workflows={clientWorkflows.map((w) => ({ id: w.id, name: w.name, active: w.active }))}
                    currentScope={currentScope}
                    onSelect={onSelectScope}
                  />
                </PortalPanel>
              ) : null}
            </div>
          </>
        ) : null}
      </nav>

      {/* The account lives ONCE, in the sidebar footer. The header used to repeat it
          as an initial-only disc up here, which said less (an initial, not the name)
          and said it twice. */}
    </header>
  );
}
