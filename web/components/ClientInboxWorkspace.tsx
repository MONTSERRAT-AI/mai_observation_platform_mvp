"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ChannelBadge, ChannelMark, CHANNEL_LABEL } from "./inbox/ChannelBadge";
import type { ChannelAccountDTO, ChannelKind } from "@worker/inboxChannels/types.js";
import { InboxThread } from "./InboxThread";
import { CustomerDetailsPanel } from "./CustomerDetailsPanel";
import { PageShell } from "@/components/ui/PageShell";
import { OVERLAY_SCRIM, useTrappedPanel } from "@/components/ui/Overlay";
import { PageTitle } from "@/components/ui/PageTitle";
import { InboxAvatar, StateChip, IconBot, IconCheck, IconClockAlert, IconClose, IconFilter, IconLock, IconPerson, IconSearch } from "./inbox/InboxUi";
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
  conversationTitle,
  dayBuckets,
  DEFAULT_INBOX_TAB,
  INBOX_TABS,
  inTab,
  listStamp,
  matchesSearch,
  previewLines,
  responder,
  tabCounts,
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
  channelAccounts = [],
  canReply = true,
}: {
  clientId: string;
  channelAccounts?: ChannelAccountDTO[];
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
  const [channel,setChannel] = useState<"all"|"none"|ChannelKind>(()=>{const kind=searchParams.get("channel");return kind==="whatsapp"||kind==="instagram"||kind==="messenger"||kind==="none"?kind:"all";});
  const [account,setAccount] = useState("all");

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
  const all = useMemo(()=>unfiltered.filter(v=>(channel==="all"||(channel==="none"?!v.channelAccount:v.channelAccount?.kind===channel))&&(account==="all"||v.channelAccount?.accountId===account)),[unfiltered,channel,account]);
  // Workflow-scoped at the data layer; here only the search and the tab narrow it.
  const searched = useMemo(() => all.filter((v) => matchesSearch(v, search)), [all, search]);
  const counts = tabCounts(searched);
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
    const inChannel = (channel === "all" || (channel === "none" ? !selectedView.channelAccount : selectedView.channelAccount?.kind === channel)) && (account === "all" || selectedView.channelAccount?.accountId === account);
    /* eslint-disable react-hooks/set-state-in-effect -- one-off reveal of an externally opened conversation */
    if (!inChannel) { setChannel("all"); setAccount("all"); }
    if (!matchesSearch(selectedView, search)) setSearch("");
    if (!inTab(selectedView.mode, tab)) setTab("all");
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [selectedView, channel, account, search, tab]);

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

  // ── Ficha: inline (xl+), side panel (md–xl), full screen (phone) — opened on demand ──
  const [detailsInline, setDetailsInline] = useState(false);
  const [detailsDrawer, setDetailsDrawer] = useState(false);
  const customerDrawerRef = useTrappedPanel({ active: detailsDrawer, onClose: () => setDetailsDrawer(false) });
  useEffect(() => {
    if (!detailsDrawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDetailsDrawer(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [detailsDrawer]);
  const openDetails = () => {
    if (window.matchMedia("(min-width: 1280px)").matches) setDetailsInline((o) => !o);
    else setDetailsDrawer(true);
  };

  const clearFilters = () => {
    setSearch("");
    setTab("all");
  };
  const threadReady = thread && thread.header.id === selectedId ? thread : null;

  return (
    // Full-bleed at every width (like the module screens): the shell's panel IS the
    // surface, so there is no card inside the panel.
    <PageShell as="main" row ariaLabel="Inbox" className="u-ib -m-[var(--content-pad)] rounded-none border-0 shadow-none">
      {/* ── LIST ── */}
      <aside
        aria-label="Conversations"
        className={`min-h-0 w-full shrink-0 border-r border-line min-[820px]:flex min-[820px]:w-[324px] lg:w-[340px] xl:w-[360px] ${selectedId ? "hidden min-[820px]:flex" : "flex"}`}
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
              {workflows && workflows.length > 0 ? <WorkflowSelector clientId={clientId} scope={scope} workflows={workflows} /> : null}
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
            {/* Channel row, below the approved state row and independent of it: «Todos los canales N»
                plus one brand mark per channel; the chosen one shows its name and count. */}
            <div role="group" aria-label="Filtrar por canal" data-ib-channels="" className="flex w-full gap-1.5">
              {(["all","whatsapp","instagram","messenger","none"] as const).filter(kind=>kind!=="none"||channel==="none"||unfiltered.some(v=>!v.channelAccount)).map(kind=>{const on=channel===kind;const n=kind==="all"?unfiltered.length:kind==="none"?unfiltered.filter(v=>!v.channelAccount).length:unfiltered.filter(v=>v.channelAccount?.kind===kind).length;const label=kind==="all"?"Todos los canales":kind==="none"?"Otras":CHANNEL_LABEL[kind];return <button key={kind} type="button" aria-pressed={on} aria-label={kind==="none"?`Otras (sin cuenta de canal conectada), ${n}`:`${label}, ${n}`} title={kind==="none"?"Conversaciones del asistente sin una cuenta de canal conectada":label} onClick={()=>{setChannel(kind);setAccount("all");setTab("all");}} className={`u-focus inline-flex h-11 min-w-11 items-center justify-center gap-1.5 rounded-[10px] border px-2.5 text-[13px] transition-colors md:h-8 md:min-w-9 ${on?"min-w-0 flex-1 border-foreground font-semibold text-foreground":"shrink-0 border-line-strong text-muted hover:bg-subtle"}`}>
                {kind==="all"?<IconLayers/>:kind==="none"?<IconChat/>:<ChannelMark kind={kind}/>}{on?<><span className="truncate">{kind==="all"?"Todos":label}</span><span className="font-normal tabular-nums text-faint">{capCount(n)}</span></>:null}
              </button>;})}
            </div>
            {channel!=="all"&&channelAccounts.filter(a=>a.kind===channel).length>1?<label className="flex items-center gap-2 text-xs text-muted">Cuenta<select aria-label="Filtrar por cuenta" value={account} onChange={e=>{setAccount(e.target.value);setTab("all");}} className="u-focus min-h-9 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2"><option value="all">Todas las cuentas</option>{channelAccounts.filter(a=>a.kind===channel).map(a=><option key={a.id} value={a.id}>{a.label} · {a.address??"Sin dirección verificada"}</option>)}</select></label>:null}
            {scope !== "all" ? <ActiveWorkflowFilter clientId={clientId} name={workflows?.find((w) => w.id === scope)?.name ?? all.find((v) => v.workflowName)?.workflowName ?? null} /> : null}
            {stale && !threadReady ? (
              <p role="status" className="flex items-center justify-between gap-2 rounded-lg bg-chip px-2.5 py-1.5 text-xs text-muted">
                No pudimos actualizar la bandeja. La información puede estar desactualizada.
                <button type="button" onClick={() => void load()} className="u-focus shrink-0 font-semibold text-foreground underline underline-offset-2">
                  Reintentar
                </button>
              </p>
            ) : null}
          </div>

          {/* pb-20: the last row can scroll clear of the floating MAI button (bottom-right). */}
          <div className="min-h-0 flex-1 overflow-y-auto pb-20">
            {all.length === 0 ? (
              scope !== "all" && workflowHandoffActive === false ? (
                <WorkflowNotSetUp settingsHref={viewerIsFullAccess ? scopeHref(clientId, "settings", scope) : null} />
              ) : (
                <EmptyNote title={channel==="all"?"Todavía no hay conversaciones":channel==="none"?"Todas las conversaciones tienen un canal conectado":`Sin conversaciones de ${CHANNEL_LABEL[channel]}`} body={scope === "all" ? "Aparecen aquí cuando un flujo publica mensajes o una persona toma una." : "Este flujo todavía no tiene conversaciones."} />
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
            detailsOpen={detailsInline || detailsDrawer}
            onModeChanged={() => void load()}
          />
        ) : (
          <ThreadSkeleton />
        )}
      </section>

      {/* ── FICHA (inline from xl up) ── */}
      {selectedId && selectedView && detailsInline ? (
        <aside aria-label="Customer details" className="hidden w-[340px] shrink-0 flex-col border-l border-line xl:flex 2xl:w-[360px]">
          <CustomerDetailsPanel
            key={selectedView.id}
            clientId={clientId}
            conversationId={selectedView.id}
            conversationRef={selectedView.conversationRef}
            workflowName={selectedView.workflowName}
            viewerUserId={viewerUserId}
            viewerIsFullAccess={viewerIsFullAccess}
            onClose={() => setDetailsInline(false)}
          />
        </aside>
      ) : null}

      {/* ── FICHA (side panel md–xl, full screen on the phone) ── */}
      {selectedId && selectedView && detailsDrawer ? (
        <div className="xl:hidden">
          <button type="button" aria-label="Cerrar la ficha del cliente" onClick={() => setDetailsDrawer(false)} className={`${OVERLAY_SCRIM} max-md:hidden`} />
          <aside
            ref={customerDrawerRef as React.RefObject<HTMLElement>}
            aria-label="Customer details"
            role="dialog"
            aria-modal
            tabIndex={-1}
            className="fixed inset-0 z-50 flex flex-col bg-surface md:inset-y-0 md:left-auto md:right-0 md:w-[380px] md:border-l md:border-line-strong"
          >
            <CustomerDetailsPanel
              key={selectedView.id}
              clientId={clientId}
              conversationId={selectedView.id}
              conversationRef={selectedView.conversationRef}
              workflowName={selectedView.workflowName}
              viewerUserId={viewerUserId}
              viewerIsFullAccess={viewerIsFullAccess}
              onClose={() => setDetailsDrawer(false)}
            />
          </aside>
        </div>
      ) : null}
    </PageShell>
  );
}

/** Todas · Escalado · Persona · Bot — the same groups, with counts. */
export function InboxTabs({ tab, counts, onChange }: { tab: InboxTab; counts: Record<InboxTab, number>; onChange: (t: InboxTab) => void }) {
  return (
    // Always the full width of the column (each tab grows from its own content), a
    // little apart from the search field above.
    <div role="group" aria-label="Filtrar conversaciones" className="mt-1.5 flex w-full gap-1 md:mt-1">
      {INBOX_TABS.map((t) => {
        const on = t.key === tab;
        const icon = t.key === "pending" ? <IconClockAlert /> : t.key === "human" ? <IconPerson className="size-3.5" /> : t.key === "bot" ? <IconBot className="size-3.5" /> : null;
        return (
          <button
            key={t.key}
            type="button"
            aria-pressed={on}
            data-ib-tab=""
            title={t.name}
            aria-label={`${t.label && t.label !== t.name ? `${t.label}: ` : ""}${t.name}, ${counts[t.key]}`}
            onClick={() => onChange(t.key)}
            className={`u-focus inline-flex h-11 flex-auto items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border px-2 text-sm transition-colors min-[380px]:px-2.5 md:h-8 md:gap-1 md:px-2 md:text-[0.8125rem] ${on ? "border-ink bg-ink font-semibold text-ink-fg" : "border-line-strong text-foreground hover:bg-subtle"}`}
          >
            {icon}
            {t.label ? <span>{t.label}</span> : null}
            <span data-ib-count="" className={`tabular-nums ${on ? "" : "text-muted"}`}>{capCount(counts[t.key])}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * The in-list workflow selector (frames 1g / 2k). It is the header switcher's twin, not a
 * second filter: choosing writes the SAME scope (cookie + `?workflow=`), so the header, the
 * sidebar links and this list can never disagree.
 */
function WorkflowSelector({ clientId, scope, workflows }: { clientId: string; scope: "all" | string; workflows: InboxWorkflowOption[] }) {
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
        aria-label="Elegir flujo"
        data-ib-workflow=""
        data-on={scope !== "all" ? "" : undefined}
        onClick={toggle}
        className={`inline-flex size-11 items-center justify-center rounded-xl border transition-colors md:size-9 ${scope !== "all" ? "border-ink text-foreground" : "border-line-strong text-foreground hover:bg-subtle"}`}
      >
        <IconFilter />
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

function IconChat() {
  return <svg aria-hidden width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="shrink-0"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>;
}

function IconLayers() {
  return <svg aria-hidden width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="shrink-0"><path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/></svg>;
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

/** "Mostrando solo el flujo X · Quitar filtro" — the persisted scope, visible and clearable. */
function ActiveWorkflowFilter({ clientId, name }: { clientId: string; name: string | null }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { setScope } = useScope();
  const clear = () => {
    setScope(clientId, "all");
    const p = new URLSearchParams(searchParams.toString());
    p.delete("workflow");
    const qs = p.toString();
    router.push(`/clients/${encodeURIComponent(clientId)}/inbox${qs ? `?${qs}` : ""}`);
  };
  return (
    <p role="status" className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted">
      <span>
        Mostrando solo el flujo <strong className="font-medium text-foreground">{name ?? "seleccionado"}</strong>
      </span>
      <span aria-hidden>·</span>
      <button type="button" onClick={clear} className="u-focus inline-flex items-center rounded-md font-medium text-foreground underline-offset-2 hover:underline max-md:min-h-[44px]">
        Quitar filtro
      </button>
    </p>
  );
}
