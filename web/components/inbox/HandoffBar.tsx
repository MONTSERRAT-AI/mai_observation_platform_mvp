"use client";

import { useEffect, useRef, useState } from "react";
import { MaiMascot } from "./MaiMascot";

/**
 * ux-3 handoff — while a PERSON has the conversation, the composer carries a slim status bar
 * fused to the top of its field (same border, same width, one rounded card): who is attending
 * on the left, «Devolver al bot» on the right with the small static mascot as its icon.
 * It replaces the floating white pill that sat above the composer and was easy to miss.
 *
 * Paint is tokens only (`--surface-elevated`, `--foreground`, `--line`), so light and dark
 * render the same element with the same geometry (test/unit/themeParity.test.ts).
 */
export function HandoffBar({
  who,
  label,
  disabledReason,
  busy,
  onReturn,
}: {
  /** «Estás atendiendo esta conversación» / «Atiende Diego». */
  who: string;
  /** «Devolver al bot» (or «Devolver al asistente» on a native account). */
  label: string;
  /** Why this login cannot return it (someone else has it); the button stays visible, disabled. */
  disabledReason: string | null;
  busy: boolean;
  onReturn: () => void;
}) {
  return (
    <div
      data-ib-handoff-bar=""
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-t-2xl border border-b-0 border-line bg-surface-elevated py-1.5 pl-3.5 pr-1.5 md:py-1"
    >
      <span className="min-w-0 flex-1 text-[0.8125rem] font-medium leading-snug text-foreground">{who}</span>
      <button
        type="button"
        onClick={onReturn}
        disabled={busy || Boolean(disabledReason)}
        title={disabledReason ?? undefined}
        aria-describedby={disabledReason ? "thread-action-reason" : undefined}
        data-ib-return=""
        className="u-focus inline-flex h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-ink pl-2 pr-3 text-sm font-semibold text-ink-fg transition-colors hover:bg-ink-hover disabled:cursor-not-allowed disabled:opacity-50 md:h-7 md:pl-1.5 md:pr-2.5 md:text-[0.8125rem]"
      >
        <MaiMascot size={18} />
        {label}
      </button>
      {disabledReason ? (
        <span id="thread-action-reason" className="basis-full pb-1 pr-2 text-xs text-muted">
          {disabledReason}
        </span>
      ) : null}
    </div>
  );
}

/** How long «El bot volvió a atender · Deshacer» stays (paused while hovered or focused). */
export const RETURN_TOAST_MS = 6000;

/**
 * The short confirmation after returning a conversation to the bot, with «Deshacer» when the
 * viewer can take it straight back. Not a live region itself: the thread's permanent live
 * region announces the outcome (a region inserted with its text is not reliably read).
 */
export function ReturnToast({
  text,
  onUndo,
  onDone,
  busy,
  focusUndo,
}: {
  text: string;
  /** Absent when undo isn't the viewer's to make (an admin returned a colleague's conversation). */
  onUndo?: () => void;
  onDone: () => void;
  busy: boolean;
  /** The control that had focus (the bar's button) is gone: carry focus to «Deshacer». */
  focusUndo: boolean;
}) {
  const [held, setHeld] = useState(false);
  const undo = useRef<HTMLButtonElement>(null);
  // The thread re-renders often (polling, the clock): keep the timer independent of its callbacks.
  const done = useRef(onDone);
  useEffect(() => { done.current = onDone; }, [onDone]);
  // Once, as soon as «Deshacer» is enabled (it mounts while the return is still settling).
  const focused = useRef(false);
  useEffect(() => {
    if (!focusUndo || busy || focused.current) return;
    focused.current = true;
    undo.current?.focus();
  }, [focusUndo, busy]);
  useEffect(() => {
    if (held) return;
    const t = setTimeout(() => done.current(), RETURN_TOAST_MS);
    return () => clearTimeout(t);
  }, [held]);
  return (
    <div
      data-ib-return-toast=""
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHeld(false); }}
      onKeyDown={(e) => { if (e.key === "Escape") onDone(); }}
      className="absolute bottom-3 left-1/2 z-20 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-2 rounded-xl bg-ink py-1 pl-3 pr-1 text-sm text-ink-fg shadow-[var(--shadow-float)]"
    >
      <MaiMascot size={16} />
      <span className="whitespace-nowrap font-medium">{text}</span>
      {onUndo ? (
        <button
          ref={undo}
          type="button"
          onClick={onUndo}
          disabled={busy}
          className="u-focus inline-flex h-11 shrink-0 items-center rounded-lg px-2.5 font-semibold text-ink-fg underline underline-offset-2 hover:bg-[color-mix(in_srgb,var(--ink-fg)_12%,transparent)] disabled:opacity-60 md:h-8"
        >
          Deshacer
        </button>
      ) : (
        <span aria-hidden className="w-2" />
      )}
    </div>
  );
}
