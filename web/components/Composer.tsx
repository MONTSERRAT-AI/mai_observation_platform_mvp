"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { loadQuickReplies } from "@/lib/quickReplyActions";
import { beginReply, insertQuickReply, draftKey, finishReply, readReplyDraft, recoverReply, serverDraft, subscribeDraft, updateReplyDraft, type ReplyOutcome } from "@/lib/inboxDrafts";
import type { InboxMode } from "@/lib/inboxView";
import { BTN_PRIMARY, BTN_SECONDARY, IconLock, IconSend, InboxConfirm } from "./inbox/InboxUi";
import { ChannelMark, CHANNEL_LABEL } from "./inbox/ChannelBadge";
import type { ChannelKind } from "@worker/inboxChannels/types.js";

/** The closed WhatsApp window, shown as the floating pill above the composer. */
export type WindowNotice = { kind: "closed" | "awaiting"; contact: string };

/** In-flow editor backed by the shared per-business/conversation draft store.
 * Delivery limitations block sending while keeping the draft editable. Quick replies
 * insert without deleting text; replacement requires a fresh explicit confirmation.
 * A template selector never modifies this editor or the inbound service-window clock. */

export function Composer({
  clientId,
  conversationId,
  mode,
  onSend,
  blockedReason = null,
  onTake,
  takeDisabledReason = null,
  canReply = true,
  onOpenTemplate,
  channel = null,
  windowNotice = null,
  handoff = null,
  handoffBar = null,
}: {
  /** While a person has the conversation: the status bar fused to the top of the field
   *  (HandoffBar — who attends + «Devolver al bot»). */
  handoffBar?: ReactNode;
  /** ux-1 C: the conversation's handoff actions (take / return to the bot / return without
   *  taking), rendered in the composer bar — the header no longer carries them. When given,
   *  it replaces the lone «Tomar conversación» button. */
  handoff?: ReactNode;
  /** The conversation's channel: its mark leads the bar and names the placeholder. */
  channel?: ChannelKind | null;
  /** WhatsApp only: the 24 h window is closed (or a template awaits the reply). */
  windowNotice?: WindowNotice | null;
  canReply?: boolean;
  onOpenTemplate?: () => void;
  clientId: string;
  conversationId: string;
  mode: InboxMode;
  onSend: (text: string) => Promise<ReplyOutcome>;
  /** The 24 h window line (closed / never opened). Null when the window is open. */
  blockedReason?: string | null;
  /** Opens the "Tomar conversación" confirmation (bot / pending). */
  onTake?: () => void;
  /** Why this login cannot take it, when it cannot. */
  takeDisabledReason?: string | null;
}) {
  const key = draftKey(clientId, conversationId);
  const draft = useSyncExternalStore(subscribeDraft, () => readReplyDraft(key), serverDraft);
  const { text, replies } = draft;
  const sending = replies.some(r => r.state === "sending");
  const [insertNotice,setInsertNotice]=useState("");
  const [copyError, setCopyError] = useState(false);
  const [focused, setFocused] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const [quick,setQuick]=useState<Array<{id:string;title:string;body:string}>|null>(null);
  const [quickOpen,setQuickOpen]=useState(false),[quickError,setQuickError]=useState("");
  useEffect(()=>{
    document.dispatchEvent(new CustomEvent('mai:quick-replies',{detail:{open:quickOpen}}));
    return()=>{document.dispatchEvent(new CustomEvent('mai:quick-replies',{detail:{open:false}}));};
  },[quickOpen]);
  const [replaceError,setReplaceError]=useState("");
  useEffect(()=>{if(!quickOpen)return;const onKey=(e:KeyboardEvent)=>{if(e.key==="Escape"){setQuickOpen(false);ref.current?.focus();}};document.addEventListener("keydown",onKey);return()=>document.removeEventListener("keydown",onKey);},[quickOpen]);
  const [replace,setReplace]=useState<{body:string;title:string;baseline:string}|null>(null);
  const caret=useRef<number|undefined>(undefined);
  async function openQuick() {
    caret.current=ref.current?.selectionStart;
    setQuickOpen(o=>!o);
    if(quick)return;
    try {const r=await loadQuickReplies(clientId);if(r.ok){setQuick(r.replies);setQuickError("");}else setQuickError(r.error);}catch{setQuickError("No pudimos cargar las respuestas. Vuelve a intentarlo.");}
  }
  function insert(body:string) {
    const at=insertQuickReply(key,body,caret.current);setQuickOpen(false);setInsertNotice("Respuesta insertada. Lo que escribiste sigue ahí.");
    requestAnimationFrame(()=>{ref.current?.focus();ref.current?.setSelectionRange(at,at);});
  }
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resize = () => {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
    };
    resize();
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      resize();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, mode, blockedReason]);

  const editor = () => {
    if (mode !== "human" && canReply) {
      return (
        <div data-ib-field="" className="flex flex-wrap items-center gap-3 rounded-2xl border border-line bg-surface px-3.5 py-2.5">
          <span className="min-w-0 flex-1 text-sm leading-snug text-muted">
            {mode === "bot" ? "El bot está respondiendo. Toma la conversación para escribir." : "Nadie está respondiendo todavía. Tómala para escribir."}
          </span>
          {handoff ?? (onTake ? (
            <button type="button" onClick={onTake} disabled={Boolean(takeDisabledReason)} title={takeDisabledReason ?? undefined} data-ib-pill="" className={BTN_PRIMARY}>
              Tomar conversación
            </button>
          ) : null)}
          {takeDisabledReason ? <span className="w-full text-xs text-faint">{takeDisabledReason}</span> : null}
        </div>
      );
    }

    const update = (v: string) => {
      updateReplyDraft(key, v);
    };
    const submit = async () => {
      if (blockedReason || !canReply) return;
      const reply = beginReply(key);
      if (!reply) return;
      try {
        finishReply(key, reply.id, await onSend(reply.text.trim()));
      } catch {
        finishReply(key, reply.id, { kind: "unknown" });
      }
    };
    const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
      // On a touch phone Enter is a line break; the button sends.
      if (window.matchMedia("(pointer: coarse) and (max-width: 767.98px)").matches) return;
      e.preventDefault();
      submit();
    };

    const label = channel ? CHANNEL_LABEL[channel] : null;
    const placeholder = windowNotice || blockedReason ? "Escribe un borrador; se guarda" : label ? `Responder por ${label}` : "Escribe un mensaje";
    const field = (
      <div data-ib-field="" className={`u-focus @container flex items-end gap-1 border border-line bg-surface py-1.5 pl-3 pr-1.5 ${handoffBar ? "rounded-b-2xl" : "rounded-2xl shadow-[0_4px_14px_rgba(18,21,27,0.06)]"}`}>
        {channel && label ? (
          <span title={`${label}: la respuesta sale por la cuenta de esta conversación.`} className="mb-3 mr-1 inline-flex shrink-0 md:mb-2">
            <ChannelMark kind={channel} size={20} />
          </span>
        ) : null}
        <label htmlFor={`${hintId}-field`} className="sr-only">
          Mensaje
        </label>
        <textarea
          id={`${hintId}-field`}
          ref={ref}
          value={text}
          readOnly={!canReply}
          onChange={(e) => update(e.target.value)}
          onKeyDown={onKeyDown}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          rows={1}
          placeholder={placeholder}
          aria-describedby={hintId}
          className="max-h-[120px] min-h-[2.75rem] w-full flex-1 resize-none bg-transparent py-2.5 text-base leading-snug outline-none placeholder:truncate placeholder:text-faint md:min-h-[2.25rem] md:py-2 md:text-[0.8125rem]"
        />
        <span id={hintId} className={`mb-2.5 hidden shrink-0 whitespace-nowrap text-[0.6875rem] text-faint @lg:block ${focused && !text ? "" : "@lg:sr-only"}`}>
          Enter envía · Shift + Enter salto de línea
        </span>
        <button type="button" aria-expanded={quickOpen} aria-label="Respuestas rápidas" title="Respuestas rápidas" onClick={()=>void openQuick()} className={`${ICON_BTN} ${quickOpen ? "bg-subtle text-foreground" : ""}`}>
          <IconBolt />
        </button>
        {templateIcon ? (
          <button type="button" aria-label="Usar plantilla" title="Usar plantilla de WhatsApp" onClick={()=>{setQuickOpen(false);templateIcon();}} className={ICON_BTN}>
            <IconTemplate />
          </button>
        ) : null}
        <button
          type="button"
          onClick={submit}
          disabled={sending || !!blockedReason || !canReply || text.trim() === ""}
          aria-label="Enviar mensaje"
          className="u-focus inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-ink text-ink-fg transition-colors hover:bg-ink-hover disabled:cursor-not-allowed disabled:bg-[#b9bcc2] disabled:text-white dark:disabled:bg-chip dark:disabled:text-faint md:size-9"
        >
          <IconSend />
        </button>
      </div>
    );
    // One card: the bar and the field share the border and the shadow.
    return handoffBar ? (
      <div data-ib-composer-card="" className="rounded-2xl shadow-[0_4px_14px_rgba(18,21,27,0.06)]">
        {handoffBar}
        {field}
      </div>
    ) : field;
  };
  // The template icon lives in the bar only while the window is open; closed, the pill offers it.
  const templateIcon = windowNotice ? undefined : onOpenTemplate;
  return (
    <div className="flex min-h-0 flex-col gap-2">
      {replies.some(r => r.state !== "sending") ? (
        <div className="max-h-64 overflow-y-auto rounded-xl border border-line bg-surface p-3" aria-label="Respuestas recuperables">
          {replies.filter(r => r.state !== "sending").map(reply => (
            <div key={reply.id} className="space-y-2 py-1 text-sm">
              <p role="status" className="font-medium text-foreground">
                {reply.state === "unknown" ? "No pudimos confirmar el envío" : "La respuesta no se envió"}
              </p>
              <p className="text-muted">{reply.state === "unknown" ? "Revisa los últimos mensajes antes de volver a enviarla: podría haberse enviado. No la reenviamos automáticamente." : reply.error}</p>
              <p className="whitespace-pre-wrap break-words text-foreground">{reply.text}</p>
              <div className="flex flex-wrap gap-2">
                {reply.state === "rejected" ? <button type="button" className={`${BTN_SECONDARY} u-focus`} onClick={() => { recoverReply(key, reply.id); ref.current?.focus(); }}>
                  {text ? "Añadir al borrador" : "Recuperar texto"}
                </button> : null}
                <button type="button" className={`${BTN_SECONDARY} u-focus`} onClick={async () => {
                  try { await navigator.clipboard.writeText(reply.text); setCopyError(false); }
                  catch { setCopyError(true); }
                }}>Copiar texto</button>
              </div>
            </div>
          ))}
          {copyError ? <p role="status" className="text-sm text-muted">No se pudo copiar. Selecciona el texto de la respuesta para copiarlo.</p> : null}
        </div>
      ) : null}
      {windowNotice ? (
        <div role="status" data-ib-window-pill="" title={windowNotice.kind === "closed" ? "Pasaron más de 24 horas desde su último mensaje. WhatsApp solo deja retomar la conversación con un mensaje aprobado." : "Enviar una plantilla no abre la ventana: se abre cuando el cliente responde."} className="flex max-w-full flex-wrap items-center gap-x-2 gap-y-1.5 rounded-2xl border border-line bg-surface p-2 pl-3 text-xs text-muted shadow-[0_6px_18px_rgba(18,21,27,0.10)] md:mx-auto md:flex-nowrap md:rounded-[22px] md:py-1 md:pr-1">
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-[#e8a317]" />
          <span className="min-w-0 flex-1 md:truncate">
            <strong className="font-semibold text-foreground">{windowNotice.kind === "closed" ? "Ventana de 24 h cerrada" : `Esperando respuesta de ${windowNotice.contact}`}</strong>
            {windowNotice.kind === "closed" ? " · retómala con una plantilla" : " · el texto libre se habilita cuando responda"}
          </span>
          {blockedReason ? <span className="sr-only">{blockedReason}</span> : null}
          {onOpenTemplate?<button type="button" onClick={()=>{setQuickOpen(false);onOpenTemplate();}} className="u-focus ml-auto inline-flex h-11 shrink-0 items-center rounded-2xl bg-ink px-3 text-xs font-semibold text-ink-fg hover:bg-ink-hover md:ml-0 md:h-[30px]">{windowNotice.kind === "closed" ? "Usar plantilla" : "Otra plantilla"}</button>:null}
        </div>
      ) : null}
      {(blockedReason && !windowNotice) || !canReply ? <p role="status" className="flex items-start gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-xs text-muted"><span className="mt-0.5"><IconLock/></span>{!canReply?"Tienes permiso de consulta: puedes leer la conversación y ver plantillas, pero no enviar mensajes.":blockedReason}</p>:null}
      <div className="relative">
        {editor()}
        {quickOpen?<div className="absolute bottom-full right-0 z-30 mb-2 max-h-72 w-[min(340px,calc(100vw-2rem))] overflow-auto rounded-xl border border-line bg-popover p-2 shadow-[0_10px_28px_rgba(18,21,27,0.14)]" aria-label="Respuestas rápidas">
          <div className="flex items-center justify-between px-2 py-1"><span className="text-xs font-semibold">Respuestas rápidas del equipo · no son plantillas de WhatsApp</span><button type="button" className="u-focus min-h-11 px-2 text-xs md:min-h-9" onClick={()=>setQuickOpen(false)}>Cerrar</button></div>
          {quickError?<p role="status" className="p-2 text-xs text-danger">{quickError}</p>:quick===null?<p className="p-2 text-sm text-muted">Cargando…</p>:!quick.length?<p className="p-2 text-sm text-muted">Aún no hay respuestas guardadas.</p>:quick.map(r=><div key={r.id} className="border-t border-line p-2"><p className="text-sm font-medium">{r.title}</p><p className="my-1 line-clamp-2 text-xs text-muted">{r.body}</p><div className="flex gap-3"><button type="button" disabled={!canReply} className="u-focus min-h-11 text-xs md:min-h-9 font-medium underline" onClick={()=>insert(r.body)}>Insertar</button>{text?<button type="button" disabled={!canReply} className="u-focus min-h-11 text-xs md:min-h-9 underline" onClick={()=>(setReplaceError(""),setReplace({body:r.body,title:r.title,baseline:text}))}>Reemplazar borrador</button>:null}</div></div>)}
        </div>:null}
      </div>
      <p role="status" className={insertNotice?"text-xs text-muted":"sr-only"}>{insertNotice}</p>
      <InboxConfirm open={replace!==null} title="¿Reemplazar el borrador?" body={`${replaceError?replaceError+" ":""}El texto actual se sustituirá por “${replace?.title??""}”. Puedes cancelar para conservarlo.`} confirmLabel="Reemplazar" pending={false} onCancel={()=>setReplace(null)} onConfirm={()=>{
        if(!replace)return;
        const current=readReplyDraft(key).text;
        if(current!==replace.baseline){setReplace({...replace,baseline:current});setReplaceError("El borrador cambió mientras confirmabas. Revisa el texto y vuelve a confirmar.");return;}
        updateReplyDraft(key,replace.body);setReplace(null);setQuickOpen(false);ref.current?.focus();
      }}/>

    </div>
  );
}

const ICON_BTN = "u-focus inline-flex size-11 shrink-0 items-center justify-center rounded-[10px] text-muted transition-colors hover:bg-subtle hover:text-foreground md:size-9";
function IconBolt() {
  return <svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M13 3 5 14h6l-1 7 8-11h-6z"/></svg>;
}
function IconTemplate() {
  return <svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="3.5" width="16" height="17" rx="3"/><path d="M8 8.5h8M8 12h8M8 15.5h5"/></svg>;
}
