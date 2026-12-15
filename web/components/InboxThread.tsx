"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { TemplateSelector } from "./inbox/TemplateSelector";
import { ChannelBadge,CHANNEL_LABEL,CHANNEL_TEXT } from "./inbox/ChannelBadge";
import { channelSendPolicy } from "@worker/inboxChannels/policy.js";
import { ThreadActions } from "./ThreadActions";
import { HandoffBar, ReturnToast } from "./inbox/HandoffBar";
import { Composer } from "./Composer";
import { MessageTranscript } from "./MessageTranscript";
import { InboxAvatar, InboxConfirm, StateChip, IconArrowDown, IconBack, IconPerson } from "./inbox/InboxUi";
import { ResponderIndicator, responderIndicatorState } from "./inbox/ResponderIndicator";
import { OriginChip } from "@/components/ui/OriginChip";
import {
  formatConversationRef,
  type ThreadEventView,
  type ThreadSchedulingEventView,
  type HistoryTurnView,
  type InboxHeaderView,
  type InboxMessageView,
} from "@/lib/inboxView";
import {
  avatarText,
  confirmCopy,
  conversationTitle,
  firstName,
  isPhoneRef,
  threadActionPlan,
  windowChip,
  windowState,
  type ThreadActionKind,
} from "@/lib/inboxPresent";
import {
  dismissConversationAction,
  returnConversationToBotAction,
  takeConversationAction,
  type InboxActionResult,
} from "@/lib/inboxActions";
import { REPLY_WAIT_MS, replyWithDeadline, type ReplyOutcome } from "@/lib/inboxDrafts";
import { sendMessageAction, retrySendAction } from "@/lib/sendActions";

interface ThreadPayload {
  header: InboxHeaderView;
  /** PL-2 §6 — read-only origin + opportunity-stage context for the header. */
  pipeline?: { contactId: string | null; origin: { label: string; tone: string; detail: string | null } | null; oppStage: string | null };
  messages: InboxMessageView[];
  events?: ThreadEventView[];
  /** Scheduling turning points — see MessageTranscript. Polled alongside the messages. */
  schedulingEvents?: ThreadSchedulingEventView[];
  history?: HistoryTurnView[];
  activityWindowHours: number;
  asOf: string;
}

interface PendingSend {
  tempId: string;
  realId: string | null;
  view: InboxMessageView;
}

const POLL_MS = 4000;
const NEAR_BOTTOM_PX = 90;

/**
 * The live conversation (inbox redesign, frames 1c–1l / 2c–2j).
 *
 *   HEADER   identity (avatar, name or phone or "Contacto sin nombre", phone · workflow),
 *            the ONE possible action (Tomar / Devolver al bot, with a confirmation) and
 *            "Ficha"; a second row with WHO ANSWERS and the 24 h WINDOW. On the phone the
 *            first row is only back · identity · ficha — the state and the action move to
 *            the second row, so nothing is clipped at 360 px.
 *   THREAD   opens at the last message with the WHOLE conversation above it — nothing is
 *            folded behind a button (on request, 2026-10-23); the pre-handoff history, when
 *            there is one, reads inline at the top. "Ir al último mensaje" appears when you
 *            scroll up — it never forces the scroll.
 *   COMPOSER in flow, with a draft per conversation (see Composer).
 *
 * Optimistic sends + the ~4 s poll (paused while the tab is hidden) are unchanged. Take /
 * return go through the SAME server actions, which re-check every permission. Outcomes are
 * announced in a permanent aria-live region.
 */
export function InboxThread({
  clientId,
  initial,
  viewerUserId,
  viewerName,
  viewerIsFullAccess,
  onBack,
  onOpenDetails,
  detailsOpen = false,
  canReply = true,
  inboxStale = false,
  onRetryInbox,
  onModeChanged,
}: {
  clientId: string;
  canReply?: boolean;
  inboxStale?: boolean;
  onRetryInbox?: () => void;
  initial: ThreadPayload;
  viewerUserId: string;
  viewerName: string | null;
  viewerIsFullAccess: boolean;
  /** Phone/tablet: back to the list (client→client callback). */
  onBack?: () => void;
  /** Opens the customer's ficha. */
  onOpenDetails?: () => void;
  detailsOpen?: boolean;
  /** Take / return changed who answers — the list refreshes now, not on its next poll. */
  onModeChanged?: () => void;
}) {
  const [templateOpen,setTemplateOpen]=useState(false);
  const [header, setHeader] = useState(initial.header);
  const [serverMessages, setServerMessages] = useState(initial.messages);
  const [events, setEvents] = useState<ThreadEventView[]>(initial.events ?? []);
  const [schedulingEvents, setSchedulingEvents] = useState<ThreadSchedulingEventView[]>(initial.schedulingEvents ?? []);
  const [pending, setPending] = useState<PendingSend[]>([]);
  const [unconfirmedIds, setUnconfirmedIds] = useState<Set<string>>(new Set());
  const [retrying, setRetrying] = useState<Set<string>>(new Set());
  const [now, setNow] = useState(() => new Date(initial.asOf));
  const [notice, setNotice] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [stale, setStale] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const loading = useRef(false);
  const [announce, setAnnounce] = useState("");
  const [confirm, setConfirm] = useState<ThreadActionKind | null>(null);
  const [busy, startTransition] = useTransition();
  // «El bot volvió a atender · Deshacer», after a return. `focus`: the bar's button had focus
  // and is gone, so focus moves into the toast (or to the composer when there is no undo).
  const [returned, setReturned] = useState<{ text: string; undo: boolean; focus: boolean } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // The editor when there is one (yours again), else the composer's first action (Tomar).
  const focusComposer = () => requestAnimationFrame(() => {
    const band = rootRef.current?.querySelector("[data-ib-composer-band]");
    (band?.querySelector<HTMLElement>("textarea:not([readonly])") ?? band?.querySelector<HTMLElement>("button:not(:disabled)"))?.focus();
  });
  // Set inside an action: the composer's buttons are disabled until the transition settles.
  const composerFocusAfterAction = useRef(false);
  useEffect(() => {
    if (busy || !composerFocusAfterAction.current) return;
    composerFocusAfterAction.current = false;
    focusComposer();
  }, [busy]);
  const [showJump, setShowJump] = useState(false);
  const history = initial.history ?? [];
  const scrollRef = useRef<HTMLDivElement>(null);
  const tempCounter = useRef(0);
  const wasNearBottom = useRef(true);
  const forceScroll = useRef(true); // open at the last message

  const nearBottom = () => {
    const el = scrollRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
  };

  const load = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    setRefreshing(true);
    wasNearBottom.current = nearBottom(); // capture BEFORE the DOM grows
    try {
      const res = await fetch(`/api/inbox/${clientId}/conversations/${header.id}/messages`, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error("thread_refresh_failed");
      const p: ThreadPayload = await res.json();
      setHeader(p.header);
      setServerMessages(p.messages);
      setEvents(p.events ?? []);
      setSchedulingEvents(p.schedulingEvents ?? []);
      setNow(new Date(p.asOf));
      setStale(false);
    } catch {
      setStale(true); // Keep messages, mode and drafts at their last-known state.
    } finally {
      loading.current = false;
      setRefreshing(false);
    }
  }, [clientId, header.id]);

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

  // A persisted row may also be stranded in `sending` if the server stopped mid-request.
  // Bound its presentation even while polling is offline. Only server reconciliation can
  // call it sent/failed; an old pending row is never a fresh-send/retry affordance.
  useEffect(() => {
    const timers = serverMessages.filter(m => m.status === "sending").map(m => setTimeout(() => {
      setUnconfirmedIds(prev => new Set(prev).add(m.id));
    }, Math.max(0, REPLY_WAIT_MS - (Date.now() - new Date(m.occurredAt).getTime()))));
    return () => timers.forEach(clearTimeout);
  }, [serverMessages]);

  // Merge server + optimistic (server wins once a pending's realId lands).
  const serverIds = new Set(serverMessages.map((m) => m.id));
  const merged: InboxMessageView[] = serverMessages.map((m) =>
    retrying.has(m.id) ? { ...m, status: "sending", failureCode: null, failureDetail: null } :
      m.status === "sending" && unconfirmedIds.has(m.id) ? { ...m, status: "unconfirmed" } : m,
  );
  for (const p of pending) {
    if (p.realId && serverIds.has(p.realId)) continue;
    merged.push(p.view);
  }
  merged.sort((a, b) => {
    const t = a.occurredAt.localeCompare(b.occurredAt);
    return t !== 0 ? t : a.id.localeCompare(b.id);
  });

  // The whole conversation is always shown — nothing folded behind a button.
  const visible = merged;
  const visibleEvents = events;

  // Auto-scroll: forced on open / own send; otherwise only if the reader was near the bottom.
  const renderedCount = visible.length;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (forceScroll.current || wasNearBottom.current) {
      el.scrollTop = el.scrollHeight;
      forceScroll.current = false;
    }
  }, [renderedCount]);

  const onScroll = () => setShowJump(!nearBottom());
  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  const onActionResult = (r: InboxActionResult, done: string) => {
    if (r.header) setHeader(previous=>({...r.header!,channelAccount:r.header!.channelAccount??previous.channelAccount}));
    if (r.ok) {
      setNotice(null);
      setAnnounce(done);
      onModeChanged?.();
    } else {
      const text = r.error ?? "No se pudo completar la acción.";
      setNotice({ kind: r.conflict ? "info" : "error", text });
      setAnnounce(text);
    }
    void load();
  };

  const viewerIsAssigned = header.assignedAgentUserId !== null && header.assignedAgentUserId === viewerUserId;
  const runAction = (kind: ThreadActionKind) => {
    const fromBar = kind === "return" && Boolean(document.activeElement?.closest("[data-ib-handoff-bar], [role='alertdialog']"));
    const ownReturn = kind === "return" && viewerIsAssigned;
    startTransition(async () => {
      const r =
        kind === "take"
          ? await takeConversationAction(clientId, header.id)
          : kind === "dismiss"
            ? await dismissConversationAction(clientId, header.id)
            : await returnConversationToBotAction(clientId, header.id);
      setConfirm(null);
      onActionResult(r, kind === "take" ? "Tomaste la conversación. Ahora respondes tú." : header.channelAccount?.transport==='meta'?"El asistente volvió a atender. Responderá al próximo mensaje.":"El bot volvió a atender.");
      if (r.ok && kind === "return") {
        setReturned({ text: header.channelAccount?.transport === "meta" ? "El asistente volvió a atender" : "El bot volvió a atender", undo: ownReturn, focus: fromBar && ownReturn });
        if (fromBar && !ownReturn) composerFocusAfterAction.current = true;
      }
    });
  };

  /** «Deshacer»: take it straight back (no confirmation: it undoes the viewer's own return). */
  const undoReturn = () =>
    startTransition(async () => {
      const r = await takeConversationAction(clientId, header.id);
      setReturned(null);
      onActionResult(r, "Volviste a tomar la conversación. Ahora respondes tú.");
      composerFocusAfterAction.current = true;
    });

  const closeToast = () => {
    const hadFocus = Boolean(document.activeElement?.closest("[data-ib-return-toast]"));
    setReturned(null);
    if (hadFocus) focusComposer();
  };

  const win = windowState(header.lastUserMessageAt, now);
  const whatsapp = header.channelAccount?.kind === "whatsapp";
  const chip = whatsapp ? windowChip(win) : null;
  // saas-4A-2: a reply that goes through the n8n webhook is not held by the 24 h window (n8n sends it,
  // as always); the window applies only when the reply goes direct to Meta.
  const routedChannel = header.channelAccount?.replyRoute === "workflow" ? null : header.channelAccount ?? null;
  const sendPolicy = channelSendPolicy({channel:routedChannel,lastCustomerMessageAt:header.lastUserMessageAt,now});
  const awaitingReply = whatsapp && serverMessages.some(m=>m.officialTemplate&&m.status==="sent"&&(!header.lastUserMessageAt||m.occurredAt>header.lastUserMessageAt));
  // After a template the window stays closed; the chip says what the team is waiting for.
  if (chip && awaitingReply && !chip.open) chip.label = "Plantilla enviada · esperando respuesta";
  const blockLine = awaitingReply && !sendPolicy.allowed && sendPolicy.code==="window_closed" ? "Plantilla enviada · esperando respuesta. El texto libre se habilita cuando el cliente responda." : sendPolicy.reason;
  const nativeAssistant=header.channelAccount?.transport==='meta'&&header.channelAccount.assistantAvailable===true;
  // ux-1 C: who has the conversation — the header's right-hand indicator (same in both themes).
  const indicator = responderIndicatorState({
    mode: header.mode,
    assignedName: header.assignedAgentName,
    assignedIsViewer: header.assignedAgentUserId !== null && header.assignedAgentUserId === viewerUserId,
    viewerName,
    nativeAssistant: header.channelAccount?.transport === "meta" ? (nativeAssistant ? "available" : "unavailable") : null,
  });
  const basePlan = threadActionPlan({
    mode: header.mode,
    assignedUserId: header.assignedAgentUserId,
    assignedName: header.assignedAgentName,
    viewerUserId,
    viewerIsFullAccess,
    canReply,
    botAvailable:header.channelAccount?.transport!=="meta"||header.channelAccount.assistantAvailable===true,
  });
  const plan=nativeAssistant?{...basePlan,primary:basePlan.primary?{...basePlan.primary,label:basePlan.primary.kind==='return'?'Devolver al asistente':basePlan.primary.label,disabledReason:basePlan.primary.disabledReason?.replace(/al bot/g,'al asistente')??null}:null,secondary:basePlan.secondary?{...basePlan.secondary,label:'Devolver al asistente'}:null}:basePlan;
  // A person has it and the bot (or assistant) can take it back: the composer's status bar.
  const returnAction = header.mode === "human" && plan.primary?.kind === "return" ? plan.primary : null;
  // The toast only while the bot has it (taking it back by any route ends it).
  const toast = returned && header.mode !== "human" ? returned : null;
  const title = conversationTitle(header.contactName, header.conversationRef);
  // The channel's name leads the subtitle in its colour (the seal on the avatar repeats it).
  const sub = [
    header.channelAccount ? (header.channelAccount.address??header.channelAccount.label) : null,
    isPhoneRef(header.conversationRef) ? formatConversationRef(header.conversationRef) : null,
    header.whatsappUsername && whatsapp ? `@${header.whatsappUsername}` : null,
    header.workflowName,
  ].filter(Boolean).join(" · ");
  const baseCopy = confirm ? confirmCopy(confirm, title.kind === "unknown" ? "este contacto" : title.text, header.assignedAgentName, header.assignedAgentUserId === viewerUserId) : null;
  const copy = baseCopy && header.channelAccount?.transport==='meta' ? confirm==='take'?{...baseCopy,body:header.channelAccount.assistantAvailable?"El asistente dejará de responder. Atenderás tú desde Inbox y tu borrador se conserva.":"Atenderás esta conversación desde Inbox hasta que termines de responder. Tu borrador se conserva."}:{...baseCopy,title:'¿Devolver al asistente?',confirm:'Devolver al asistente',body:'El asistente responderá al próximo mensaje del contacto. Tu borrador se conserva.'} : baseCopy;

  const handleSend = async (text: string): Promise<ReplyOutcome> => {
    const tempId = `optimistic-${tempCounter.current++}`;
    const optimistic: InboxMessageView = {
      id: tempId,
      sender: "human_agent",
      agentName: viewerName,
      agentUserId: viewerUserId,
      text,
      contentType: "text",
      status: "sending",
      failureCode: null,
      failureDetail: null,
      occurredAt: new Date().toISOString(),
      payload: null,
    };
    forceScroll.current = true; // your own message → jump to bottom
    setPending((prev) => [...prev, { tempId, realId: null, view: optimistic }]);
    try {
      const r = await replyWithDeadline(sendMessageAction(clientId, header.id, text));
      if (r.ok) {
        setPending((prev) => prev.map((p) => (p.tempId === tempId ? { tempId, realId: r.message.id, view: r.message } : p)));
        void load();
        return { kind: "saved" }; // Includes persisted failed rows: use their existing retry.
      } else {
        setPending((prev) => prev.filter((p) => p.tempId !== tempId));
        if (r.code === "mode_changed" && r.header) setHeader(previous=>({...r.header!,channelAccount:r.header!.channelAccount??previous.channelAccount}));
        setNotice(null); // The recoverable reply shows the rejection beside its text.
        setAnnounce(r.error);
        return { kind: "rejected", error: r.error };
      }
    } catch {
      // No server id: never turn this into a retryable failed bubble or a fresh auto-send.
      setPending(prev => prev.filter(p => p.tempId !== tempId));
      setAnnounce("No pudimos confirmar el envío. El texto se conserva para copiarlo.");
      void load();
      return { kind: "unknown" };
    }
  };

  const handleRetry = (messageId: string) => {
    setRetrying((prev) => new Set(prev).add(messageId));
    void (async () => {
      try {
        const r = await replyWithDeadline(retrySendAction(clientId, header.id, messageId));
        await load();
        if (r.ok) setPending((prev) => prev.map((p) => (p.realId === messageId ? { ...p, view: r.message } : p)));
        else {
          if (r.code === "mode_changed" && r.header) setHeader(previous=>({...r.header!,channelAccount:r.header!.channelAccount??previous.channelAccount}));
          setNotice({ kind: r.code === "mode_changed" ? "info" : "error", text: r.error });
          setAnnounce(r.error);
        }
      } catch {
        setNotice({ kind: "info", text: "No pudimos confirmar el reintento. Revisa el estado del mensaje antes de reintentar otra vez." });
        void load();
      } finally {
        setRetrying(prev => { const next = new Set(prev); next.delete(messageId); return next; });
      }
    })();
  };

  const pipeline = initial.pipeline;
  // Header chips: the WhatsApp window, origin (the platform's OriginChip) and stage. Who answers
  // is the indicator on the right; the ficha opens from «Ficha» (no second «Ver ficha» link).
  const hasChips = Boolean(chip || pipeline?.origin || pipeline?.oppStage);
  const chips = hasChips ? (
    <div data-ib-chips="" className="flex min-w-0 flex-wrap items-center gap-1.5">
      {chip ? <StateChip kind={chip.open ? "open" : "closed"}>{chip.label}</StateChip> : null}
      {pipeline?.origin ? <OriginChip chip={pipeline.origin} detail={pipeline.origin.detail} /> : null}
      {pipeline?.oppStage ? (
        <span className="inline-flex items-center rounded-full bg-chip px-2 py-0.5 text-[0.6875rem] font-medium text-muted" title="Etapa de la oportunidad">
          {pipeline.oppStage}
        </span>
      ) : null}
    </div>
  ) : null;

  return (
    // The whole panel (header, messages, composer) is the mascot's alert zone (MaiMascot).
    <div ref={rootRef} data-mai-hover-zone="" className="relative flex h-full min-h-0 flex-col">
      {/* Permanent live region: take / return / send outcomes are announced here. */}
      <p aria-live="polite" className="sr-only">
        {announce}
      </p>

      <header data-ib-thread-head="" className="flex min-h-[var(--topbar-height)] shrink-0 flex-col gap-2 border-b border-line px-3 py-2.5 md:gap-1.5 md:px-4 md:py-2">
        <div className="flex min-w-0 items-center gap-2.5">
          {onBack ? (
            <button
              type="button"
              onClick={onBack}
              aria-label="Volver a las conversaciones"
              className="-ml-1 inline-flex size-11 shrink-0 items-center justify-center rounded-full text-foreground hover:bg-subtle min-[820px]:hidden"
            >
              <IconBack />
            </button>
          ) : null}
          <span className="relative shrink-0"><InboxAvatar text={avatarText(header.contactName, header.conversationRef)} toneKey={header.conversationRef} />{header.channelAccount?<ChannelBadge kind={header.channelAccount.kind}/>:null}</span>
          <div className="flex min-w-0 flex-1 flex-col">
            <h2 data-ib-title="" className={`truncate text-[1.0625rem] font-semibold leading-tight tracking-[-0.01em] text-foreground md:text-[0.9375rem] ${title.kind === "phone" ? "tabular-nums" : ""}`}>
              {title.text}
            </h2>
            <span className="truncate text-xs text-muted">
              <span data-ib-channel-name="" className={`font-medium ${header.channelAccount ? CHANNEL_TEXT[header.channelAccount.kind] : ""}`}>{header.channelAccount ? CHANNEL_LABEL[header.channelAccount.kind] : "Canal de automatización"}</span>
              {sub ? ` · ${sub}` : ""}
            </span>
          </div>
          <ResponderIndicator state={indicator} />
          {onOpenDetails ? (
            <button
              type="button"
              onClick={onOpenDetails}
              aria-pressed={detailsOpen}
              aria-label="Ficha del cliente"
              data-ib-pill=""
              data-ib-outline=""
              className={`inline-flex size-11 shrink-0 items-center justify-center gap-1.5 rounded-xl border text-sm font-medium transition-colors md:h-8 md:w-auto md:px-2.5 md:text-[0.8125rem] ${
                detailsOpen ? "border-ink text-foreground" : "border-line-strong text-foreground hover:bg-subtle"
              }`}
            >
              <IconPerson />
              <span className="hidden md:inline">Ficha</span>
            </button>
          ) : null}
        </div>
        {chips}
      </header>

      {stale || inboxStale ? (
        <p role="status" className="flex shrink-0 items-center justify-between gap-2 bg-chip px-4 py-2 text-sm text-muted">
          {stale && inboxStale ? "No pudimos actualizar la bandeja ni la conversación." : inboxStale ? "No pudimos actualizar la bandeja." : "No pudimos actualizar la conversación."} La información puede estar desactualizada.
          <button type="button" onClick={() => {void load();onRetryInbox?.();}} disabled={refreshing} className="u-focus shrink-0 font-semibold text-foreground underline underline-offset-2">
            {refreshing ? "Actualizando…" : "Reintentar"}
          </button>
        </p>
      ) : null}
      {notice ? (
        <p role={notice.kind === "error" ? "alert" : "status"} className={`shrink-0 px-4 py-2 text-sm ${notice.kind === "error" ? "text-danger" : "text-warn"}`}>
          {notice.text}
        </p>
      ) : null}

      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} onScroll={onScroll} className="h-full overflow-y-auto bg-[var(--thread-bg)] px-3 pb-4 pt-4 md:px-5 md:pt-3">
          {history.length > 0 ? <HistoryInline turns={history} /> : null}
          <MessageTranscript
            messages={visible}
            now={now}
            onRetry={canReply ? handleRetry : undefined}
            events={visibleEvents}
            schedulingEvents={schedulingEvents}
            agendaHref={(appointmentId) => `/clients/${clientId}/scheduling/agenda?appt=${appointmentId}`}
            viewerUserId={viewerUserId}
          />
        </div>
        {showJump ? (
          <button
            type="button"
            onClick={jumpToLatest}
            className={`absolute left-1/2 inline-flex min-h-[40px] -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-surface px-3.5 text-xs font-medium text-foreground shadow-[var(--shadow-float)] ${toast ? "bottom-16" : "bottom-3"}`}
          >
            <IconArrowDown />
            Ir al último mensaje
          </button>
        ) : null}
        {toast ? (
          <ReturnToast text={toast.text} onUndo={toast.undo ? undoReturn : undefined} onDone={closeToast} busy={busy} focusUndo={toast.focus} />
        ) : null}
      </div>

      <div data-ib-composer-band="" data-mai-composer="" className="shrink-0 bg-[var(--thread-bg)] px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-1.5">
        <Composer
          key={header.id}
          clientId={clientId}
          conversationId={header.id}
          mode={header.mode}
          onSend={handleSend}
          blockedReason={blockLine}
          canReply={canReply}
          onOpenTemplate={whatsapp ? ()=>setTemplateOpen(true):undefined}
          channel={header.channelAccount?.kind ?? null}
          windowNotice={routedChannel?.kind === "whatsapp" && !sendPolicy.allowed && sendPolicy.code === "window_closed" ? { kind: awaitingReply ? "awaiting" : "closed", contact: title.kind === "unknown" ? "el cliente" : title.text } : null}
          handoff={plan.primary && header.mode !== "human" ? <ThreadActions plan={plan} busy={busy} onRequest={setConfirm} /> : null}
          handoffBar={returnAction ? (
            <HandoffBar
              who={viewerIsAssigned ? "Estás atendiendo esta conversación" : `Atiende ${firstName(header.assignedAgentName) ?? "otra persona del equipo"}`}
              label={returnAction.label}
              disabledReason={returnAction.disabledReason}
              busy={busy}
              // Your own return needs no confirmation: «Deshacer» takes it back. Returning a
              // colleague's conversation (an admin) still asks — there is nothing to undo to.
              onReturn={() => (viewerIsAssigned ? runAction("return") : setConfirm("return"))}
            />
          ) : null}
        />
      </div>

      {templateOpen?<TemplateSelector clientId={clientId} conversationId={header.id} channelAccountId={header.channelAccount?.accountId} onClose={()=>setTemplateOpen(false)} onSent={result=>{setTemplateOpen(false);setNotice({kind:"info",text:result.kind==="sent"?"Plantilla enviada · esperando respuesta. El borrador se conserva.":"No pudimos confirmar el envío de la plantilla. Revisa el hilo; no la reenviamos automáticamente."});void load();}}/>:null}
      <InboxConfirm
        open={copy !== null}
        title={copy?.title ?? ""}
        body={copy?.body ?? ""}
        confirmLabel={copy?.confirm ?? ""}
        pending={busy}
        onCancel={() => setConfirm(null)}
        onConfirm={() => confirm && runAction(confirm)}
      />
    </div>
  );
}

/** Reconstructed pre-handoff history (executions before live handoff was wired), read-only.
 *  Shown inline at the top of the thread — no disclosure to open. */
function HistoryInline({ turns }: { turns: HistoryTurnView[] }) {
  return (
    <section aria-label="Historial anterior" className="mb-3">
      <div className="flex flex-col gap-2">
        <p className="text-center text-xs text-faint">Historial anterior · reconstruido a partir de ejecuciones anteriores al handoff (solo lectura)</p>
        {turns.map((t) => (
          <div key={t.id} className="flex flex-col gap-1">
            {t.userText ? (
              <div className="flex justify-start">
                <div className="max-w-[70%] rounded-bubble border border-bubble-in-border bg-bubble-in px-3 py-2 text-sm text-bubble-in-fg">{t.userText}</div>
              </div>
            ) : null}
            {t.aiText ? (
              <div className="flex justify-end">
                <div className="max-w-[70%] rounded-bubble bg-bubble-bot px-3 py-2 text-sm text-bubble-bot-fg">{t.aiText}</div>
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}
