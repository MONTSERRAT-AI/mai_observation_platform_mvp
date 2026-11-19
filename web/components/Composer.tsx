"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { loadQuickReplies } from "@/lib/quickReplyActions";
import { beginReply, insertQuickReply, draftKey, finishReply, readReplyDraft, recoverReply, serverDraft, subscribeDraft, updateReplyDraft, type ReplyOutcome } from "@/lib/inboxDrafts";
import type { InboxMode } from "@/lib/inboxView";
import { BTN_PRIMARY, BTN_SECONDARY, IconLock, IconSend, InboxConfirm } from "./inbox/InboxUi";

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
}: {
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
          {onTake ? (
            <button type="button" onClick={onTake} disabled={Boolean(takeDisabledReason)} title={takeDisabledReason ?? undefined} data-ib-pill="" className={BTN_PRIMARY}>
              Tomar conversación
            </button>
          ) : null}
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

    return (
      <div data-ib-field="" className="u-focus @container flex items-end gap-2 rounded-2xl border border-line bg-surface py-1.5 pl-3.5 pr-1.5">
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
          placeholder="Escribe un mensaje"
          aria-describedby={hintId}
          className="max-h-[120px] min-h-[2.5rem] w-full flex-1 resize-none bg-transparent py-2 text-base leading-snug outline-none placeholder:text-faint md:min-h-[2.125rem] md:py-1.5 md:text-[0.875rem]"
        />
        <span id={hintId} className={`mb-2.5 hidden shrink-0 whitespace-nowrap text-[0.6875rem] text-faint @lg:block ${focused && !text ? "" : "@lg:sr-only"}`}>
          Enter envía · Shift + Enter salto de línea
        </span>
        <button
          type="button"
          onClick={submit}
          disabled={sending || !!blockedReason || !canReply || text.trim() === ""}
          aria-label="Enviar mensaje"
          className="u-focus mb-0.5 inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-ink text-ink-fg transition-colors hover:bg-ink-hover disabled:cursor-not-allowed disabled:bg-chip disabled:text-faint md:size-9"
        >
          <IconSend />
        </button>
      </div>
    );
  };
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
      {blockedReason || !canReply ? <p role="status" className="flex items-start gap-2 rounded-lg bg-chip px-3 py-2 text-xs text-muted"><span className="mt-0.5"><IconLock/></span>{!canReply?"Tienes permiso de consulta: puedes leer la conversación y ver plantillas, pero no enviar mensajes.":blockedReason}</p>:null}
      {editor()}
      <p role="status" className={insertNotice?"text-xs text-muted":"sr-only"}>{insertNotice}</p>
      <div className="relative flex flex-wrap items-center gap-2">
        <button type="button" aria-expanded={quickOpen} onClick={()=>void openQuick()} className={`${BTN_SECONDARY} u-focus`}>Respuestas rápidas</button>
        {onOpenTemplate?<button type="button" onClick={()=>{setQuickOpen(false);onOpenTemplate();}} className={`${BTN_SECONDARY} u-focus`}>Usar plantilla</button>:null}
        {quickOpen?<div className="absolute bottom-full left-0 z-30 mb-2 max-h-72 w-[min(340px,calc(100vw-2rem))] overflow-auto rounded-xl border border-line bg-popover p-2 shadow-[var(--shadow-float)]" aria-label="Respuestas rápidas">
          <div className="flex items-center justify-between px-2 py-1"><span className="text-xs font-semibold">Respuestas rápidas del equipo · no son plantillas de WhatsApp</span><button type="button" className="u-focus min-h-11 px-2 text-xs md:min-h-9" onClick={()=>setQuickOpen(false)}>Cerrar</button></div>
          {quickError?<p role="status" className="p-2 text-xs text-danger">{quickError}</p>:quick===null?<p className="p-2 text-sm text-muted">Cargando…</p>:!quick.length?<p className="p-2 text-sm text-muted">Aún no hay respuestas guardadas. Puedes gestionarlas en Plantillas.</p>:quick.map(r=><div key={r.id} className="border-t border-line p-2"><p className="text-sm font-medium">{r.title}</p><p className="my-1 line-clamp-2 text-xs text-muted">{r.body}</p><div className="flex gap-3"><button type="button" disabled={!canReply} className="u-focus min-h-11 text-xs md:min-h-9 font-medium underline" onClick={()=>insert(r.body)}>Insertar</button>{text?<button type="button" disabled={!canReply} className="u-focus min-h-11 text-xs md:min-h-9 underline" onClick={()=>(setReplaceError(""),setReplace({body:r.body,title:r.title,baseline:text}))}>Reemplazar borrador</button>:null}</div></div>)}
        </div>:null}
      </div>
      <InboxConfirm open={replace!==null} title="¿Reemplazar el borrador?" body={`${replaceError?replaceError+" ":""}El texto actual se sustituirá por “${replace?.title??""}”. Puedes cancelar para conservarlo.`} confirmLabel="Reemplazar" pending={false} onCancel={()=>setReplace(null)} onConfirm={()=>{
        if(!replace)return;
        const current=readReplyDraft(key).text;
        if(current!==replace.baseline){setReplace({...replace,baseline:current});setReplaceError("El borrador cambió mientras confirmabas. Revisa el texto y vuelve a confirmar.");return;}
        updateReplyDraft(key,replace.body);setReplace(null);setQuickOpen(false);ref.current?.focus();
      }}/>

    </div>
  );
}
