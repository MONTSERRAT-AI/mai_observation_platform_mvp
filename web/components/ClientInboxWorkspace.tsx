"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ChannelBadge, ChannelMark, CHANNEL_LABEL } from "./inbox/ChannelBadge";
import type { ChannelKind } from "@worker/inboxChannels/types.js";
import { activeInboxFilters, activeFiltersLabel, conversationChannelKind, flowFilterAvailable, type ActiveInboxFilter } from "@/lib/inboxFilters";
import { InboxThread } from "./InboxThread";
import { InboxFicha } from "./inbox/InboxFicha";
import { FichaDock } from "@/components/ficha/FichaDock";
import { PageShell } from "@/components/ui/PageShell";
import { PageTitle } from "@/components/ui/PageTitle";
import { InboxAvatar, StateChip, IconCheck, IconClose, IconFilter, IconLock, IconSearch } from "./inbox/InboxUi";
import {
  conversationPreview,
  type HistoryTurnView,
  type InboxConversationView,
  type InboxHeaderView,
  type InboxMessageView,
  type ThreadEventView,
} from "@/lib/inboxView";
import { groupConversations } from "@/lib/inboxGroups";
import {
  avatarText,
  capCount,
  tabShowsCount,
  tabBadgeCounts,
  tabCountLabel,
  conversationTitle,
  dayBuckets,
  DEFAULT_INBOX_TAB,
  INBOX_TABS,
  inTab,
  listStamp,
  matchesSearch,
  previewLines,
  responder,
  windowState,
  type InboxTab,
} from "@/lib/inboxPresent";
import { scopeHref } from "@/lib/scopeSurface";
import { useScope } from "@/components/ScopeProvider";

interface GridPayload {
  conversations: InboxConversationView[];
  activityWindowHours: number;
  asOf: string;
}
interface ThreadPayload {
  header: InboxHeaderView;
  messages: InboxMessageView[];
  events?: ThreadEventView[];
  history?: HistoryTurnView[];
  activityWindowHours: number;
  asOf: string;
}

export interface InboxWorkflowOption {
  id: string;
  name: string | null;
  active: boolean | null;
}

const POLL_MS = 5000;

/**
 * The unified client inbox — redesign "Inbox de Gallery": in seconds, know which
 * conversation needs attention, who answers, what happened and what to do next.
 *
 *   LIST   (left)   "Inbox" (the pending count lives on the «Escalado» button), the workflow selector, search,
 *                   tabs Todas · Escalado · Persona · Bot (with counts), and the three
 *                   groups — Necesitan una persona / Atiende una persona / Atiende el bot —
 *                   each split into Hoy · Ayer · Anteriores. Light-polls `endpoint`.
 *   THREAD (center) <InboxThread/> — header, take/return with confirmation, composer.
 *   FICHA  (right)  the customer card, opened on demand: an inline column from xl up, a
 *                   side panel from md, and its own full screen on the phone.
 *
 * Phone (< md): ONE view at a time — list → conversation → ficha. Going back keeps the
 * tab, the search and each conversation's draft.
 *
 * Selection is the EXISTING `?c=<id>` query param (deep links preserved). The workflow
 * SCOPE stays a single source of truth: the in-list selector writes the SAME scope as the
 * header switcher (setScope + `?workflow=`) — there is no second, client-side workflow
 * filter. All props are serializable — no function crosses from the server page.
 */
export function ClientInboxWorkspace({
  clientId,
  initial,
  scope,
  workflowHandoffActive,
  viewerUserId,
  viewerName,
  viewerIsFullAccess,
  workflows,
  canReply = true,
}: {
  clientId: string;
  canReply?: boolean;
  initial: GridPayload;
  /** The active workflow scope: 'all' or a workflow id (resolved by the page). */
  scope: "all" | string;
  /** Only meaningful when `scope` is a workflow AND the list is empty (H-6). */
  workflowHandoffActive: boolean | null;
  viewerUserId: string;
  viewerName: string | null;
  viewerIsFullAccess: boolean;
  /** This client's workflows for the in-list selector; null = this login has no workflow
   *  switcher (same rule as the header), so the selector is not shown. */
  workflows: InboxWorkflowOption[] | null;
}) {
  const searchHelpId = useId();
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const selectedId = searchParams.get("c");
  const requestedTab = searchParams.get("tab");

  const endpoint =
    scope === "all"
      ? `/api/inbox/${encodeURIComponent(clientId)}/conversations`
      : `/api/inbox/${encodeURIComponent(clientId)}/conversations?workflow=${encodeURIComponent(scope)}`;
  const [data, setData] = useState<GridPayload>(initial);
  const [stale, setStale] = useState(false);
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState<InboxTab>(() => INBOX_TABS.find((candidate) => candidate.key === requestedTab)?.key ?? DEFAULT_INBOX_TAB);
  const [channel, setChannel] = useState<"all" | ChannelKind>(() => {
    const kind = searchParams.get("channel");
    return kind === "whatsapp" || kind === "instagram" || kind === "messenger" ? kind : "all";
  });

  // MAI and other deep links may select a state without losing the saved drafts.
  useEffect(() => {
    const requested = INBOX_TABS.find((candidate) => candidate.key === requestedTab);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- synchronize an explicit navigation request from MAI with the local filter
    if (requested) setTab(requested.key);
  }, [requestedTab, selectedId, clientId]);

  const listLoading = useRef(false);
  const load = useCallback(async () => {
    if(listLoading.current)return;
    listLoading.current=true;
    try {
      const res = await fetch(endpoint, { cache: "no-store", signal:AbortSignal.timeout(15_000) });
      if (!res.ok) {
        setStale(true);
        return;
      }
      setData(await res.json());
      setStale(false);
    } catch {
      setStale(true);
    } finally {listLoading.current=false;}
  }, [endpoint]);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (!timer) timer = setInterval(() => void load(), POLL_MS);
    };
    const stop = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") stop();
      else {
        void load();
        start();
      }
    };
    if (document.visibilityState === "visible") start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [load]);

  const now = new Date(data.asOf);
  const unfiltered = data.conversations;
  // Workflow-scoped at the data layer; here the channel, the search and the tab narrow it.
  const all = useMemo(() => (channel === "all" ? unfiltered : unfiltered.filter((v) => conversationChannelKind(v) === channel)), [unfiltered, channel]);
  const searched = useMemo(() => all.filter((v) => matchesSearch(v, search)), [all, search]);
  const counts = tabBadgeCounts(searched, now);
  const inView = useMemo(() => searched.filter((v) => inTab(v.mode, tab)), [searched, tab]);
  const groups = useMemo(() => groupConversations(inView), [inView]);
  const selectedView = selectedId ? unfiltered.find((v) => v.id === selectedId) ?? null : null;

  // A conversation opened from outside the list (MAI, a link, «Ver historial») must be visible
  // in it: when it falls outside the current filters, widen ONLY the filters that hide it, once
  // per opened conversation — a later change (taking it leaves «Escalado») never moves the list.
  const revealedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedView || revealedFor.current === selectedView.id) return;
    revealedFor.current = selectedView.id;
    /* eslint-disable react-hooks/set-state-in-effect -- one-off reveal of an externally opened conversation */
    if (channel !== "all" && conversationChannelKind(selectedView) !== channel) setChannel("all");
    if (!matchesSearch(selectedView, search)) setSearch("");
    if (!inTab(selectedView.mode, tab)) setTab("all");
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [selectedView, channel, search, tab]);

  const hrefFor = useCallback(
    (id: string) => {
      const p = new URLSearchParams(searchParams.toString());
      p.set("c", id);
      return `${pathname}?${p.toString()}`;
    },
    [searchParams, pathname],
  );
  const close = useCallback(() => {
    const p = new URLSearchParams(searchParams.toString());
    p.delete("c");
    const qs = p.toString();
    router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [searchParams, pathname, router]);

  // W-2: an open conversation OUTSIDE the active workflow scope closes cleanly.
  useEffect(() => {
    if (scope === "all" || !selectedId) return;
    if (!all.some((v) => v.id === selectedId)) close();
  }, [scope, selectedId, all, close]);

  // ── Thread payload for the selected conversation ──
  const [thread, setThread] = useState<ThreadPayload | null>(null);
  const [threadError, setThreadError] = useState(false);
  const [threadAttempt, setThreadAttempt] = useState(0);
  useEffect(() => {
    if (!selectedId) {
      /* eslint-disable-next-line react-hooks/set-state-in-effect -- reset of this fetch effect's own state */
      setThread(null);
      setThreadError(false);
      return;
    }
    let cancelled = false;
    setThreadError(false);
    void (async () => {
      try {
        const res = await fetch(`/api/inbox/${clientId}/conversations/${selectedId}/messages?history=1`, { cache: "no-store" });
        if (!res.ok) {
          if (!cancelled) setThreadError(true);
          return;
        }
        const p = (await res.json()) as ThreadPayload;
        if (!cancelled) setThread(p);
      } catch {
        if (!cancelled) setThreadError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedId, clientId, threadAttempt]);

  // ── Ficha: docked beside the thread from md up, full screen on a phone — opened on demand ──
  // (components/ficha/FichaDock; ux-4 A). One state at every width: the dock decides how it looks.
  const [detailsOpen, setDetailsOpen] = useState(false);
  const openDetails = () => setDetailsOpen((o) => !o);

  const clearFilters = () => {
    setChannel("all");
    setSearch("");
    setTab("all");
  };

  // ── Extra filters (lib/inboxFilters.ts): today the workflow scope only ──
  const { setScope } = useScope();
  const filters = activeInboxFilters({ scope, workflows, fallbackName: all.find((v) => v.workflowName)?.workflowName ?? null });
  const clearScope = () => {
    setScope(clientId, "all");
    const p = new URLSearchParams(searchParams.toString());
    p.delete("workflow");
    const qs = p.toString();
    router.push(`/clients/${encodeURIComponent(clientId)}/inbox${qs ? `?${qs}` : ""}`);
  };
  const clearFilter = (key: ActiveInboxFilter["key"]) => {
    if (key === "flow") clearScope();
  };
  const clearAllFilters = () => {
    for (const f of filters) clearFilter(f.key);
  };
  const threadReady = thread && thread.header.id === selectedId ? thread : null;

  return (
    // Full-bleed at every width (like the module screens): the shell's panel IS the
    // surface, so there is no card inside the panel.
    <PageShell as="main" row ariaLabel="Inbox" className="u-ib -m-[var(--content-pad)] rounded-none border-0 shadow-none">
      {/* ── LIST ── */}
      <aside
        aria-label="Conversations"
        className={`min-h-0 w-full shrink-0 border-r border-line min-[820px]:w-[324px] lg:w-[340px] xl:w-[360px] ${selectedId ? (detailsOpen ? "hidden xl:flex" : "hidden min-[820px]:flex") : "flex"}`}
      >
        <div className="flex min-h-0 w-full flex-col overflow-hidden">
          <div data-ib-list-head="" className="flex flex-col gap-2.5 border-b border-line px-3 pb-3 pt-3 min-[380px]:px-3.5 md:gap-2 md:px-3 md:pb-2.5 md:pt-2">
            <div className="flex min-h-[var(--topbar-height)] items-center gap-2">
              {/* No pending chip beside the title: the «Escalado N» state button right below
                  already carries that count (the sidebar row and MAI repeat it elsewhere). */}
              <span className="shrink-0"><PageTitle title="Inbox" /></span>
              <span className="ml-auto" />
              {/* PHASE 2 §1 — the auditable escalation HISTORY (open + past). Named «Historial» and
                  drawn as a control so it is not read as plain text nor confused with the
                  «Escalado» state button, which filters the conversations waiting now. */}
              <Link
                href={`/clients/${clientId}/inbox/escalations`}
                title="Historial de escalados"
                aria-label="Historial de escalados"
                className="u-focus inline-flex h-9 items-center gap-1.5 rounded-lg border border-line-strong px-2.5 text-[13px] font-medium text-muted transition-colors hover:bg-subtle hover:text-foreground md:h-8"
              >
                <IconHistory />
                Historial
              </Link>
              {/* The in-list workflow selector writes the SAME scope as the header switcher. */}
              {workflows && flowFilterAvailable(workflows) ? <WorkflowSelector clientId={clientId} scope={scope} workflows={workflows} activeCount={filters.length} /> : null}
            </div>
            <div data-ib-search="" className="u-focus flex h-11 items-center gap-2 rounded-xl border border-transparent bg-chip px-3 md:h-9">
              <span className="text-faint">
                <IconSearch />
              </span>
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar contacto o último mensaje"
                aria-describedby={searchHelpId}
                aria-label="Buscar conversaciones"
                className="min-w-0 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-faint md:text-[0.8125rem]"
              />
              {search ? (
                <button type="button" onClick={() => setSearch("")} aria-label="Borrar búsqueda" className="inline-flex size-8 items-center justify-center rounded-full text-faint hover:text-foreground">
                  <IconClose />
                </button>
              ) : null}
            </div>
            <p id={searchHelpId} className="sr-only">Por nombre, número o último mensaje. No busca en todo el historial.</p>
            <InboxTabs tab={tab} counts={counts} onChange={setTab} />
            <ChannelFilter channel={channel} conversations={unfiltered} onChange={(kind) => { setChannel(kind); setTab("all"); }} />
            {/* Only when something beyond the default narrows the list: one compact line of
                removable chips and a single «Limpiar». No sentence, no empty line. */}
            {filters.length > 0 ? <ActiveFilters filters={filters} onRemove={clearFilter} onClear={clearAllFilters} /> : null}
            {stale && !threadReady ? (
              <p role="status" className="flex items-center justify-between gap-2 rounded-lg bg-chip px-2.5 py-1.5 text-xs text-muted">
                No pudimos actualizar la bandeja. La información puede estar desactualizada.
                <button type="button" onClick={() => void load()} className="u-focus shrink-0 font-semibold text-foreground underline underline-offset-2">
                  Reintentar
                </button>
              </p>
            ) : null}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto pb-4">
            {all.length === 0 ? (
              scope !== "all" && workflowHandoffActive === false ? (
                <WorkflowNotSetUp settingsHref={viewerIsFullAccess ? scopeHref(clientId, "settings", scope) : null} />
              ) : (
                <EmptyNote title={channel === "all" ? "Todavía no hay conversaciones" : `Sin conversaciones de ${CHANNEL_LABEL[channel]}`} body={scope === "all" ? "Aparecen aquí cuando un flujo publica mensajes o una persona toma una." : "Este flujo todavía no tiene conversaciones."} />
              )
            ) : search.trim() && searched.length === 0 ? (
              <div className="flex flex-col items-start gap-2 px-4 py-6">
                <p className="text-sm font-semibold text-foreground">Sin resultados para “{search.trim()}”</p>
                <p className="text-sm text-muted">Prueba con otro nombre, número o parte del último mensaje.</p>
                <button type="button" onClick={clearFilters} className="mt-1 inline-flex h-11 items-center rounded-xl border border-line-strong px-3.5 text-sm font-medium text-foreground hover:bg-subtle md:h-9">
                  Limpiar filtros
                </button>
              </div>
            ) : inView.length === 0 && search.trim() ? (
              <div className="flex flex-col items-start gap-2 px-4 py-6">
                <p className="text-sm font-semibold text-foreground">Sin coincidencias en {INBOX_TABS.find(t => t.key === tab)?.name}</p>
                <p className="text-sm text-muted">{searched.length === 1 ? "Hay 1 resultado en otras pestañas." : `Hay ${searched.length} resultados en otras pestañas.`}</p>
                <button type="button" onClick={() => setTab("all")} className="u-focus mt-1 inline-flex min-h-11 items-center rounded-xl border border-line-strong px-3.5 text-sm font-medium text-foreground hover:bg-subtle">
                  Ver resultados en todas
                </button>
              </div>
            ) : inView.length === 0 ? (
              tab === "pending" ? (
                <div className="flex flex-col items-start gap-2 px-4 py-6">
                  <p className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                    <IconCheck /> Estás al día
                  </p>
                  <p className="text-sm text-muted">Ninguna conversación necesita una persona ahora.</p>
                  <button type="button" onClick={() => setTab("all")} className="mt-1 inline-flex h-11 items-center rounded-xl border border-line-strong px-3.5 text-sm font-medium text-foreground hover:bg-subtle md:h-9">
                    Ver todas
                  </button>
                </div>
              ) : (
                <EmptyNote title="Nada en esta pestaña" body="Cambia de pestaña o de flujo para ver más conversaciones." />
              )
            ) : (
              groups.map((g) => (
                <div key={g.key} role="group" aria-label={g.meta.label}>
                  {tab === "all" ? (
                    <h2 className="sticky top-0 z-10 flex items-center gap-2 bg-surface px-3.5 pb-1.5 pt-3.5 text-xs font-semibold text-foreground md:px-3 md:pt-3">
                      <GroupDot tone={g.meta.tone} />
                      {g.meta.label}
                      <span className="ml-auto font-normal text-faint">{capCount(g.items.length)}</span>
                    </h2>
                  ) : null}
                  {dayBuckets(g.items, now).map((b) => (
                    <div key={b.key}>
                      <h3 className="px-3.5 pb-1 pt-2 text-[0.6875rem] font-medium text-faint md:px-3 md:pt-1.5">{b.label}</h3>
                      <ul>
                        {b.items.map((v) => (
                          <li key={v.id} className="u-inbox-row">
                            <ConversationRow view={v} href={hrefFor(v.id)} selected={v.id === selectedId} now={now} viewerUserId={viewerUserId} />
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              ))
            )}
          </div>
        </div>
      </aside>

      {/* ── THREAD ── */}
      <section aria-label="Conversation" className={`min-h-0 min-w-0 flex-1 flex-col ${selectedId ? "flex" : "hidden min-[820px]:flex"}`}>
        {!selectedId ? (
          <EmptyChat />
        ) : threadError ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm font-semibold text-foreground">No pudimos cargar la conversación</p>
            <p className="text-sm text-muted">Revisa tu conexión e inténtalo de nuevo.</p>
            <div className="flex gap-2">
              <button type="button" onClick={() => setThreadAttempt((n) => n + 1)} className="inline-flex h-11 items-center rounded-xl bg-ink px-4 text-sm font-semibold text-ink-fg md:h-9">
                Reintentar
              </button>
              <button type="button" onClick={close} className="inline-flex h-11 items-center rounded-xl border border-line-strong px-3.5 text-sm font-medium md:h-9">
                Volver a la bandeja
              </button>
            </div>
          </div>
        ) : threadReady ? (
          <InboxThread
            key={threadReady.header.id}
            clientId={clientId}
            initial={threadReady}
            viewerUserId={viewerUserId}
            viewerName={viewerName}
            viewerIsFullAccess={viewerIsFullAccess}
            canReply={canReply}
            inboxStale={stale}
            onRetryInbox={()=>void load()}
            onBack={close}
            onOpenDetails={selectedView ? openDetails : undefined}
            detailsOpen={detailsOpen}
            onModeChanged={() => void load()}
          />
        ) : (
          <ThreadSkeleton />
        )}
      </section>

      {/* ── FICHA: docked beside the thread (md+), full screen on a phone. Below xl the
          conversation list steps aside while it is open, so the thread keeps a readable width. ── */}
      {selectedId && selectedView && detailsOpen ? (
        <FichaDock label="Ficha del cliente" onClose={() => setDetailsOpen(false)} inset="surface">
          <InboxFicha key={selectedView.id} clientId={clientId} conversationId={selectedView.id} onClose={() => setDetailsOpen(false)} />
        </FichaDock>
      ) : null}
    </PageShell>
  );
}

/** The channel row: «Todos» plus one brand mark per channel with its count («Todos» carries none:
 *  it would only repeat the whole history). Four equal cells, aligned with the tabs above; the name is in the label. */
function ChannelFilter({ channel, conversations, onChange }: { channel: "all" | ChannelKind; conversations: ReadonlyArray<{ channelAccount?: { kind: ChannelKind } | null; channel?: string | null }>; onChange: (kind: "all" | ChannelKind) => void }) {
  return (
    <div role="group" aria-label="Filtrar por canal" data-ib-channels="" className="grid w-full grid-cols-4 gap-1.5">
      {(["all", "whatsapp", "instagram", "messenger"] as const).map((kind) => {
        const on = channel === kind;
        const n = kind === "all" ? conversations.length : conversations.filter((v) => conversationChannelKind(v) === kind).length;
        const label = kind === "all" ? "Todos los canales" : CHANNEL_LABEL[kind];
        return (
          <button key={kind} type="button" aria-pressed={on} aria-label={kind === "all" ? label : `${label}, ${n}`} title={label} onClick={() => onChange(kind)}
            className={`u-focus inline-flex h-11 min-w-0 items-center justify-center gap-1.5 rounded-[10px] border px-2 text-[13px] transition-colors md:h-8 ${on ? "border-line-strong bg-subtle font-semibold text-foreground" : "border-line text-muted hover:bg-subtle"}`}>
            {kind === "all" ? <span>Todos</span> : <ChannelMark kind={kind} />}
            {kind !== "all" ? <span className="font-normal tabular-nums text-faint">{capCount(n)}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The conversation state as ONE segmented control with words: Escaladas · Persona · Bot · Todas.
 * ONE line per segment at every width, the word and its count side by side on the same baseline,
 * the count smaller. The selected segment is a raised neutral surface with the word in the primary
 * text colour. Focus
 * shows only for the keyboard (:focus-visible) in the neutral focus colour, so a click leaves no
 * outline. The urgent colour is the «Escaladas» count, only while it has any.
 */
export function InboxTabs({ tab, counts, onChange }: { tab: InboxTab; counts: Record<InboxTab, number>; onChange: (t: InboxTab) => void }) {
  return (
    <div role="group" aria-label="Filtrar conversaciones" data-ib-segments="" className="mt-1.5 flex w-full gap-0.5 rounded-[10px] bg-chip p-[3px] md:mt-1">
      {INBOX_TABS.map((t) => {
        const on = t.key === tab;
        const urgent = t.key === "pending" && counts.pending > 0;
        return (
          <button
            key={t.key}
            type="button"
            aria-pressed={on}
            data-ib-segment=""
            data-urgent={urgent ? "" : undefined}
            aria-label={tabCountLabel(t.key, t.name, counts[t.key])}
            title={t.key === "bot" ? "Conversaciones con el bot y la ventana de 24 h de Meta abierta" : undefined}
            onClick={() => onChange(t.key)}
            className={`inline-flex h-9 min-w-0 flex-[1_1_auto] items-center justify-center whitespace-nowrap rounded-[8px] px-1.5 text-[0.8125rem] leading-none outline-none transition-[background-color,color,box-shadow] duration-150 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-focus-neutral motion-reduce:transition-none md:h-8 ${on ? "bg-surface-elevated font-semibold text-foreground shadow-[var(--shadow-card)]" : "font-medium text-muted hover:text-foreground"}`}
          >
            <span className="inline-flex items-baseline gap-1">
              <span>{t.label}</span>
              {tabShowsCount(t.key) ? (
                <span
                  data-ib-count=""
                  className={`text-[0.6875rem] tabular-nums ${urgent ? "font-semibold text-danger" : "font-normal text-faint"}`}
                >
                  {capCount(counts[t.key])}
                </span>
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** The active extra filters: small removable chips on one compact line, then «Limpiar». */
function ActiveFilters({ filters, onRemove, onClear }: { filters: ActiveInboxFilter[]; onRemove: (key: ActiveInboxFilter["key"]) => void; onClear: () => void }) {
  return (
    <div role="group" aria-label="Filtros activos" data-ib-active-filters="" className="flex min-w-0 items-center gap-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
        {filters.map((f) => (
          <span key={f.key} data-ib-filter-chip="" className="inline-flex h-7 min-w-0 max-w-full shrink-0 items-center gap-1 rounded-full border border-line-strong bg-surface pl-2.5 pr-0.5 text-xs text-foreground">
            <span className="shrink-0 text-muted">{f.label}:</span>
            <span className="min-w-0 max-w-[180px] truncate font-medium">{f.value}</span>
            <button type="button" onClick={() => onRemove(f.key)} aria-label={`Quitar filtro ${f.label}: ${f.value}`} className="u-focus inline-flex size-6 shrink-0 items-center justify-center rounded-full text-faint hover:bg-subtle hover:text-foreground">
              <IconClose />
            </button>
          </span>
        ))}
      </div>
      <button type="button" onClick={onClear} className="u-focus inline-flex h-7 shrink-0 items-center rounded-md px-1.5 text-xs font-medium text-foreground underline-offset-2 hover:underline">
        Limpiar
      </button>
    </div>
  );
}

/**
 * The in-list workflow selector (frames 1g / 2k). It is the header switcher's twin, not a
 * second filter: choosing writes the SAME scope (cookie + `?workflow=`), so the header, the
 * sidebar links and this list can never disagree.
 */
function WorkflowSelector({ clientId, scope, workflows, activeCount }: { clientId: string; scope: "all" | string; workflows: InboxWorkflowOption[]; activeCount: number }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { setScope } = useScope();
  const [open, setOpen] = useState(false);
  // FIXED position from the button's rect: the list column clips (overflow-hidden), so an
  // absolutely-positioned menu inside it would be cut off on a short screen.
  const [pos, setPos] = useState<{ top: number; right: number; maxHeight: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const toggle = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (open) return setOpen(false);
    const r = e.currentTarget.getBoundingClientRect();
    setPos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right), maxHeight: Math.max(200, window.innerHeight - r.bottom - 16) });
    setOpen(true);
  };
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open]);
  const choose = (id: "all" | string) => {
    setOpen(false);
    setScope(clientId, id);
    const p = new URLSearchParams(searchParams.toString());
    p.delete("c");
    if (id === "all") p.delete("workflow");
    else p.set("workflow", id);
    const qs = p.toString();
    router.push(`/clients/${encodeURIComponent(clientId)}/inbox${qs ? `?${qs}` : ""}`);
  };
  const active = workflows.filter((w) => w.active !== false);
  const inactive = workflows.filter((w) => w.active === false);
  const item = (id: "all" | string, label: string, status: "active" | "inactive" | null) => {
    const on = scope === id;
    return (
      <button
        key={id}
        type="button"
        role="menuitemradio"
        aria-checked={on}
        onClick={() => choose(id)}
        className="flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm text-foreground hover:bg-subtle md:min-h-9"
      >
        {status ? <span aria-hidden className={`size-2 shrink-0 rounded-full ${status === "active" ? "bg-success" : "border border-line-strong"}`} /> : null}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {status ? <span className="shrink-0 text-xs text-faint">{status === "active" ? "Activo" : "Inactivo"}</span> : null}
        {on ? <IconCheck /> : null}
      </button>
    );
  };
  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={activeFiltersLabel(activeCount)}
        title="Filtrar por flujo"
        data-ib-workflow=""
        data-on={activeCount > 0 ? "" : undefined}
        onClick={toggle}
        className={`relative inline-flex size-11 items-center justify-center rounded-xl border transition-colors md:size-9 ${activeCount > 0 ? "border-ink text-foreground" : "border-line-strong text-foreground hover:bg-subtle"}`}
      >
        <IconFilter />
        {activeCount > 0 ? (
          <span aria-hidden data-ib-filter-count="" className="absolute -right-1.5 -top-1.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-ink px-1 text-[0.6875rem] font-semibold tabular-nums text-ink-fg">
            {activeCount}
          </span>
        ) : null}
      </button>
      {open && pos ? (
        <div
          role="menu"
          aria-label="Flujos"
          style={{ top: pos.top, right: pos.right, maxHeight: pos.maxHeight }}
          className="fixed z-50 w-[min(300px,calc(100vw-1rem))] overflow-y-auto rounded-xl border border-line bg-popover p-1.5 text-popover-foreground shadow-[var(--shadow-float)]"
        >
          <p className="px-2.5 pb-1 pt-1.5 text-xs text-faint">Flujos</p>
          {item("all", "Todos los flujos", null)}
          {active.length ? <p className="px-2.5 pb-1 pt-2 text-[0.6875rem] font-semibold uppercase tracking-wide text-faint">Activos</p> : null}
          {active.map((w) => item(w.id, w.name ?? "Flujo sin nombre", "active"))}
          {inactive.length ? <p className="px-2.5 pb-1 pt-2 text-[0.6875rem] font-semibold uppercase tracking-wide text-faint">Inactivos</p> : null}
          {inactive.map((w) => item(w.id, w.name ?? "Flujo sin nombre", "inactive"))}
        </div>
      ) : null}
    </div>
  );
}

function IconHistory() {
  return <svg aria-hidden width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="shrink-0"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>;
}

function GroupDot({ tone }: { tone: "attention" | "human" | "bot" }) {
  if (tone === "bot") return <span aria-hidden className="size-2 shrink-0 rounded-full border border-line-strong" />;
  return <span aria-hidden className={`size-2 shrink-0 rounded-full ${tone === "attention" ? "bg-chip-pending-fg" : "bg-chip-you-fg"}`} />;
}

/**
 * One row: initials (no visit counter), name / known phone / "Contacto sin nombre", the
 * time, the preview (2 lines only where a person must act) and the state chips. Workflow and
 * channel left the row — they live in the conversation header and the ficha.
 */
function ConversationRow({
  view,
  href,
  selected,
  now,
  viewerUserId,
}: {
  view: InboxConversationView;
  href: string;
  selected: boolean;
  now: Date;
  viewerUserId: string;
}) {
  const title = conversationTitle(view.contactName, view.conversationRef);
  const who = responder(view.mode, view.assignedAgentUserId, view.assignedAgentName, viewerUserId);
  const expired = view.channelAccount?.kind === "whatsapp" && view.mode !== "bot" && windowState(view.lastUserMessageAt, now).state === "closed";
  const lines = previewLines(view.mode);
  return (
    <Link
      href={href}
      scroll={false}
      aria-current={selected ? "page" : undefined}
      data-ib-row=""
      aria-label={`${title.text}${view.channelAccount?` · ${CHANNEL_LABEL[view.channelAccount.kind]} · ${view.channelAccount.address??view.channelAccount.label}`:""} — ${who.label}${expired ? ", ventana vencida" : ""}`}
      className={`mx-1.5 my-px flex items-start gap-3 rounded-xl border px-2.5 py-2.5 transition-colors md:gap-2.5 md:py-2 ${
        selected ? "border-transparent bg-queue-row-active" : "border-transparent hover:bg-queue-row-active/50"
      }`}
    >
      <span className="relative shrink-0"><InboxAvatar text={avatarText(view.contactName, view.conversationRef)} toneKey={view.conversationRef} />{view.channelAccount?<ChannelBadge kind={view.channelAccount.kind}/>:null}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-baseline justify-between gap-2">
          <span data-ib-row-name="" className={`truncate text-[0.9375rem] font-semibold leading-snug text-foreground md:text-[0.875rem] ${title.kind === "phone" ? "tabular-nums" : ""}`}>{title.text}</span>
          {view.lastMessageAt ? <span className="shrink-0 text-xs tabular-nums text-faint">{listStamp(new Date(view.lastMessageAt), now)}</span> : null}
        </span>
        <span className={`text-[0.8125rem] leading-snug text-muted md:text-[0.78125rem] ${lines === 2 ? "line-clamp-2" : "truncate"}`}>{conversationPreview(view)}</span>
        {view.mode !== "bot" || expired || view.channelAccount ? (
          <span className={`mt-1 flex min-w-0 items-center gap-1.5 ${view.channelAccount ? "overflow-hidden [&>*:not([data-ib-row-channel]):not([data-ib-row-expired])]:shrink-0" : "flex-wrap"}`}>
            {view.channelAccount ? (
              <span data-ib-row-channel="" className="inline-flex h-[18px] min-w-[5.75rem] items-center gap-1 rounded-md border border-line px-1.5 text-[11px] text-muted">
                <ChannelMark kind={view.channelAccount.kind} size={12} />
                <span className="truncate">{CHANNEL_LABEL[view.channelAccount.kind]} · {view.channelAccount.address??view.channelAccount.label}{view.channelAccount.state!=="connected"?" · Desconectado":""}</span>
              </span>
            ) : null}
            {view.mode !== "bot" ? (
              <StateChip kind={who.kind} size="sm">
                {who.label}
              </StateChip>
            ) : null}
            {expired ? (
              <span data-ib-row-expired="" className="inline-flex min-w-0 items-center gap-1 whitespace-nowrap text-[0.6875rem] text-faint">
                <IconLock /> <span className="truncate">Ventana vencida</span>
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
    </Link>
  );
}

function EmptyNote({ title, body }: { title: string; body: string }) {
  return (
    <div className="flex flex-col gap-1 px-4 py-8">
      <p className="text-sm font-semibold text-foreground">{title}</p>
      <p className="text-sm text-muted">{body}</p>
    </div>
  );
}

/** Empty list when a scoped workflow isn't handoff-active yet (H-6). */
function WorkflowNotSetUp({ settingsHref }: { settingsHref: string | null }) {
  return (
    <div className="flex flex-col items-start gap-2 px-4 py-8">
      <p className="text-sm font-semibold text-foreground">Este flujo todavía no tiene handoff.</p>
      <p className="max-w-xs text-sm text-muted">Conéctalo para que tu equipo pueda ver y responder sus conversaciones aquí.</p>
      {settingsHref ? (
        <Link href={settingsHref} className="mt-1 inline-flex h-11 items-center rounded-xl border border-line-strong px-3.5 text-sm font-medium text-foreground hover:bg-subtle md:h-9">
          Abrir la configuración del flujo
        </Link>
      ) : null}
    </div>
  );
}

/** Frame 1b — nothing selected. */
function EmptyChat() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 bg-[var(--thread-bg)] p-6 text-center">
      <p className="text-sm font-semibold text-foreground">Elige una conversación</p>
      <p className="max-w-xs text-sm text-muted">Las que necesitan una persona están arriba. Abre una para leer el hilo y responder.</p>
    </div>
  );
}

/** Frame 1m — loading the thread. */
function ThreadSkeleton() {
  return (
    <div className="flex h-full flex-col" aria-busy="true" aria-label="Cargando la conversación">
      <div className="flex items-center gap-3 border-b border-line px-4 py-3">
        <span className="size-9 animate-pulse rounded-full bg-chip" />
        <span className="flex flex-col gap-1.5">
          <span className="h-3.5 w-36 animate-pulse rounded bg-chip" />
          <span className="h-3 w-52 animate-pulse rounded bg-chip" />
        </span>
      </div>
      <div className="flex flex-1 flex-col gap-3 bg-[var(--thread-bg)] p-5">
        {[60, 44, 70, 38].map((w, i) => (
          <span key={i} className={`h-12 animate-pulse rounded-2xl bg-chip ${i % 2 ? "self-end" : ""}`} style={{ width: `${w}%` }} />
        ))}
      </div>
    </div>
  );
}
