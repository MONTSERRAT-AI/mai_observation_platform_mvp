"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { beginReply, draftKey, finishReply, readReplyDraft, recoverReply, serverDraft, subscribeDraft, updateReplyDraft, type ReplyOutcome } from "@/lib/inboxDrafts";
import type { InboxMode } from "@/lib/inboxView";
import { BTN_PRIMARY, BTN_SECONDARY, IconLock, IconSend } from "./inbox/InboxUi";

/**
 * The reply composer, IN FLOW (it does not float: the last message always stays above it).
 *
 * What it shows, in this order of precedence — the reason the operator must read first is
 * the one they cannot fix by taking the conversation:
 *   1. the WhatsApp 24 h window is closed (or never opened) → ONE line in its place, with
 *      "Plantilla no disponible": templates are not connected yet, so the button never
 *      pretends otherwise;
 *   2. the bot answers / nobody took it → one line + "Tomar conversación";
 *   3. a person answers → the field + send.
 *
 * DRAFT PER CONVERSATION: kept in sessionStorage under the client + conversation, so
 * switching conversations (or going back to the list on the phone) never loses it.
 * Enter sends and Shift+Enter breaks the line on desktop/tablet; on a touch phone Enter is
 * a line break and the button sends. The hint sits INSIDE the field, beside the send button,
 * while it is focused and empty — below it, it reserved a blank band under the composer.
 * Only when the FIELD is wide enough (container query, not the viewport): with the ficha
 * open the thread is narrow and the hint would squeeze the text to a few letters.
 */

export function Composer({
  clientId,
  conversationId,
  mode,
  onSend,
  blockedReason = null,
  onTake,
  takeDisabledReason = null,
}: {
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
  const [copyError, setCopyError] = useState(false);
  const [focused, setFocused] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resize = () => {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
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
    if (blockedReason) {
      return (
        <div data-ib-field="" className="flex flex-col items-start gap-2.5 rounded-2xl border border-line bg-surface px-3.5 py-2.5 sm:flex-row sm:items-center sm:gap-3">
          <span className="flex min-w-0 flex-1 items-start gap-2 text-sm leading-snug text-muted">
            <span className="mt-0.5 text-faint">
              <IconLock />
            </span>
            {blockedReason}
          </span>
          <button type="button" disabled title="Las plantillas de WhatsApp aún no están conectadas" data-ib-template="" className={BTN_SECONDARY}>
            Plantilla no disponible
          </button>
        </div>
      );
    }

    if (mode !== "human") {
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
          onChange={(e) => update(e.target.value)}
          onKeyDown={onKeyDown}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          rows={1}
          placeholder="Escribe un mensaje"
          aria-describedby={hintId}
          className="max-h-40 min-h-[2.5rem] w-full flex-1 resize-none bg-transparent py-2 text-base leading-snug outline-none placeholder:text-faint md:min-h-[2.125rem] md:py-1.5 md:text-[0.875rem]"
        />
        <span id={hintId} className={`mb-2.5 hidden shrink-0 whitespace-nowrap text-[0.6875rem] text-faint @lg:block ${focused && !text ? "" : "@lg:sr-only"}`}>
          Enter envía · Shift + Enter salto de línea
        </span>
        <button
          type="button"
          onClick={submit}
          disabled={sending || text.trim() === ""}
          aria-label="Enviar mensaje"
          className="u-focus mb-0.5 inline-flex size-9 [@media(pointer:coarse)]:min-h-10 [@media(pointer:coarse)]:min-w-10 shrink-0 items-center justify-center rounded-full bg-ink text-ink-fg transition-colors hover:bg-ink-hover disabled:cursor-not-allowed disabled:bg-chip disabled:text-faint md:size-8"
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
      {editor()}
    </div>
  );
}
