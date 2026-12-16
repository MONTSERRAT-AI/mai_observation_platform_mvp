"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { ConfirmCopy } from "@/lib/ficha/model";
import { FichaDock, useFichaDock } from "./FichaDock";
import { IconChevron, IconClose, IconMore } from "./icons";

/**
 * THE FICHA SHELL (docs/ux/ficha-system.md §El contenedor) — the one frame every ficha uses.
 *
 *   header   identity / title + close. Never scrolls.
 *   body     stacked sections separated by hairlines. The only part that scrolls.
 *   footer   sticky; at most TWO buttons (one primary) + an overflow menu for the rest.
 *
 * `presentation`:
 *   docked    THE way a ficha opens on a product screen (components/ficha/FichaDock): an inset card
 *             docked beside its content from md (768px) up — the content shrinks, nothing is
 *             covered, no scrim — and a full-screen sheet on a phone. Inside a host's FichaDock the
 *             shell just fills it (so swapping one sale for another never moves the panel); on its
 *             own it brings its own dock.
 *   embedded  the same frame filling its container (the review page, a test).
 *
 * There is no overlay presentation: a ficha never darkens or covers the screen it belongs to.
 * Light and dark come only from the theme tokens: nothing here branches on the theme.
 */

export type FichaPresentation = "docked" | "embedded";

export function FichaShell({
  label,
  presentation = "docked",
  onClose,
  trapPaused = false,
  header,
  footer,
  overlay,
  children,
}: {
  /** The ficha's accessible name («Ficha de Laura Gómez»). */
  label: string;
  presentation?: FichaPresentation;
  onClose?: () => void;
  /** Pause the phone sheet's focus trap while a modal of the host (Calificar, Marcar perdida)
   *  sits over the ficha, so Escape and Tab belong to that modal. */
  trapPaused?: boolean;
  header: ReactNode;
  footer?: ReactNode;
  /** Something drawn over the body (the in-ficha confirmation). */
  overlay?: ReactNode;
  children: ReactNode;
}) {
  const dock = useFichaDock();
  // Inside a dock the dock is the region / dialog; the shell is only its three zones.
  const inDock = presentation === "docked" && dock !== null;

  const frame = (
    <div
      role={inDock ? undefined : "region"}
      aria-label={inDock ? undefined : label}
      data-ficha-shell={presentation}
      className="relative flex h-full min-h-0 w-full flex-col bg-surface text-foreground"
    >
      <header className="@container relative shrink-0 border-b border-line-soft px-5 pb-4 pt-4">
        {/* «Cerrar» comes first in the DOM (it is drawn top-right), so opening the ficha puts the
            focus on it rather than on the first chip or link of the header. */}
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            title="Cerrar"
            className="u-focus absolute right-3 top-3 inline-flex size-9 items-center justify-center rounded-lg text-muted transition-colors hover:bg-subtle hover:text-foreground motion-reduce:transition-none"
          >
            <IconClose />
          </button>
        ) : null}
        {header}
      </header>
      <div className="@container min-h-0 flex-1 overflow-y-auto overscroll-contain" data-ficha-body>
        <div className="divide-y divide-line-soft">{children}</div>
      </div>
      {footer ? (
        <footer className="relative shrink-0 border-t border-line-soft bg-surface px-5 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3" data-ficha-footer>
          {footer}
        </footer>
      ) : null}
      {overlay}
    </div>
  );

  if (presentation === "embedded" || inDock) return frame;
  return (
    <FichaDock label={label} onClose={onClose} trapPaused={trapPaused}>
      {frame}
    </FichaDock>
  );
}

// ── Body building blocks ───────────────────────────────────────────────────────────

/** A section: a quiet sentence-case title (+ one optional action) over its rows. */
export function FichaSection({
  title,
  action,
  children,
  testId,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="px-5 py-3" data-ficha-section={testId}>
      <div className="mb-1 flex min-h-6 items-center justify-between gap-3">
        <h3 id={id} className="text-[0.75rem] font-semibold text-muted">
          {title}
        </h3>
        {action}
      </div>
      {children}
    </section>
  );
}

/** The one link/button style a section title may carry («Abrir venta», «Agregar nota»). */
export const SECTION_ACTION_CLS =
  "u-focus inline-flex h-6 shrink-0 items-center rounded-md px-1.5 -mr-1.5 text-[0.75rem] font-medium text-foreground underline-offset-2 hover:underline";

export function SectionLink({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} className={SECTION_ACTION_CLS}>
      {children}
    </a>
  );
}

export function SectionButton({ onClick, children, expanded }: { onClick: () => void; children: string; expanded?: boolean }) {
  return (
    <button type="button" onClick={onClick} aria-expanded={expanded} className={SECTION_ACTION_CLS}>
      {children}
    </button>
  );
}

/** The label column: 100px in a phone-width ficha, 120px from a 416px-wide one (a container
 *  query on the body, so it follows the ficha's own width, not the window's). */
const ROW_COLS = "grid-cols-[6.25rem_minmax(0,1fr)] @min-[26rem]:grid-cols-[7.5rem_minmax(0,1fr)]";

/** Rows: label left, value right, ~32px tall. Wrap them in <FichaRows>. */
export function FichaRows({ children }: { children: ReactNode }) {
  return <dl className="flex flex-col">{children}</dl>;
}

export function FichaRow({
  label,
  children,
  onEdit,
  editLabel = "Cambiar",
  hint,
}: {
  label: string;
  children: ReactNode;
  /** In-place edit («Cambiar»): the row's own editor opens beneath it. */
  onEdit?: () => void;
  editLabel?: string;
  /** A quiet line under the value (a lock reason). */
  hint?: string | null;
}) {
  return (
    <div className={`grid min-h-8 items-start gap-x-3 py-1.5 text-[0.8125rem] leading-5 ${ROW_COLS}`}>
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">{children}</div>
          {onEdit ? (
            <button type="button" onClick={onEdit} aria-label={`${editLabel} ${label.toLocaleLowerCase("es")}`} className={SECTION_ACTION_CLS}>
              {editLabel}
            </button>
          ) : null}
        </div>
        {hint ? <p className="mt-0.5 text-[0.75rem] leading-4 text-faint">{hint}</p> : null}
      </dd>
    </div>
  );
}

/** A short notice inside the body (time passed, a lock). Neutral or warn. */
export function FichaNotice({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "warn" }) {
  return (
    <p
      role="status"
      className={`rounded-lg px-3 py-2 text-[0.8125rem] leading-5 ${tone === "warn" ? "bg-warn-soft text-warn" : "bg-subtle text-muted"}`}
    >
      {children}
    </p>
  );
}

/** Collapsed agency-only technical ids. */
export function FichaTechnical({ items: all }: { items: Array<{ label: string; value: string; href?: string }> }) {
  const [open, setOpen] = useState(false);
  // saas-5a: link items (agency only, e.g. «Turnos del asistente») stay visible above the collapsed ids.
  const links = all.filter((i) => i.href);
  const items = all.filter((i) => !i.href);
  return (
    <div className="px-5 py-2.5" data-ficha-section="technical">
      {links.map((i) => (
        <a key={i.label} href={i.href} className="u-focus -ml-1 mb-1 flex min-h-7 items-center justify-between gap-3 rounded-md px-1 text-[0.8125rem] font-medium text-foreground no-underline hover:bg-subtle" data-ficha-link={i.label}>
          <span>{i.label}</span>
          <span className="text-xs font-normal text-muted">{i.value}</span>
        </a>
      ))}
      {items.length === 0 ? null : <>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="u-focus -ml-1 inline-flex h-7 items-center gap-1 rounded-md px-1 text-[0.75rem] font-medium text-muted hover:text-foreground"
      >
        <IconChevron open={open} />
        Detalles técnicos
      </button>
      {open ? (
        <dl className="mt-1 flex flex-col">
          {items.map((i) => (
            <div key={i.label} className={`grid min-h-7 items-center gap-x-3 text-[0.75rem] ${ROW_COLS}`}>
              <dt className="text-faint">{i.label}</dt>
              <dd className="u-mono min-w-0 break-all text-muted">{i.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      </>}
    </div>
  );
}

// ── Footer ─────────────────────────────────────────────────────────────────────────

export interface FooterButton {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

export interface OverflowItem {
  key: string;
  label: string;
  /** When set, choosing the item asks first (the in-ficha confirmation). */
  confirm?: ConfirmCopy;
  onSelect: () => void;
}

const BTN = "u-focus inline-flex h-10 min-w-0 items-center justify-center rounded-lg px-4 text-[0.8125rem] font-medium transition-colors motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-50";
export const FICHA_PRIMARY_CLS = `${BTN} bg-ink font-semibold text-ink-fg hover:bg-ink-hover`;
export const FICHA_SECONDARY_CLS = `${BTN} border border-line-strong bg-surface text-foreground hover:bg-subtle`;

/**
 * The sticky footer: overflow (left) · secondary · primary (right). The type allows two
 * buttons and no more — that is the rule, enforced where it is written.
 */
export function FichaFooter({
  primary,
  secondary,
  overflow = [],
  onConfirmRequest,
}: {
  primary?: FooterButton | null;
  secondary?: FooterButton | null;
  overflow?: OverflowItem[];
  /** Called with an item that needs confirmation; the shell's `overlay` shows it. */
  onConfirmRequest?: (item: OverflowItem) => void;
}) {
  if (!primary && !secondary && overflow.length === 0) return null;
  return (
    <div className="flex items-center gap-2">
      {overflow.length > 0 ? (
        <OverflowMenu items={overflow} onPick={(item) => (item.confirm && onConfirmRequest ? onConfirmRequest(item) : item.onSelect())} />
      ) : null}
      <div className="ml-auto flex min-w-0 items-center gap-2">
        {secondary ? (
          <button type="button" className={FICHA_SECONDARY_CLS} onClick={secondary.onClick} disabled={secondary.disabled}>
            <span className="truncate">{secondary.label}</span>
          </button>
        ) : null}
        {primary ? (
          <button type="button" className={FICHA_PRIMARY_CLS} onClick={primary.onClick} disabled={primary.disabled}>
            <span className="truncate">{primary.label}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

function OverflowMenu({ items, onPick }: { items: OverflowItem[]; onPick: (item: OverflowItem) => void }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const menuId = useId();
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    wrap.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
  return (
    <div ref={wrap} className="relative">
      <button
        type="button"
        aria-label="Más acciones"
        title="Más acciones"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        className={`${FICHA_SECONDARY_CLS} w-10 px-0`}
      >
        <IconMore />
      </button>
      {open ? (
        <div
          id={menuId}
          role="menu"
          aria-label="Más acciones"
          className="absolute bottom-full left-0 z-10 mb-2 min-w-[13rem] rounded-xl border border-line bg-popover p-1 text-popover-foreground shadow-[var(--shadow-float)]"
        >
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onPick(item);
              }}
              className="u-focus flex h-9 w-full items-center rounded-lg px-3 text-left text-[0.8125rem] text-foreground hover:bg-subtle"
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The in-ficha confirmation (cancel, no-show): a sheet over the footer, «Volver» focused first. It
 * says what will happen. With `copy.reasons` it offers them as optional chips; «Otro» opens a short
 * text, and the chosen reason goes to `onConfirm`.
 */
export function FichaConfirm({
  copy,
  onCancel,
  onConfirm,
  pending = false,
}: {
  copy: ConfirmCopy;
  onCancel: () => void;
  onConfirm: (reason?: string) => void;
  pending?: boolean;
}) {
  const back = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const [reason, setReason] = useState<string | null>(null);
  const [other, setOther] = useState("");
  useEffect(() => {
    back.current?.focus();
  }, []);
  const chosen = reason === "Otro" ? other.trim() || "Otro" : (reason ?? undefined);
  return (
    <div className="absolute inset-0 z-20 flex flex-col justify-end bg-black/30" data-ficha-confirm>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onCancel();
          }
        }}
        className="border-t border-line bg-surface px-5 pb-[max(1rem,env(safe-area-inset-bottom))] pt-4"
      >
        <h2 id={titleId} className="text-[0.9375rem] font-semibold">
          {copy.title}
        </h2>
        <p id={bodyId} className="mt-1 text-[0.8125rem] leading-5 text-muted">
          {copy.body}
        </p>
        {copy.reasons && copy.reasons.length > 0 ? (
          <div className="mt-3 flex flex-col gap-2">
            <p className="text-[0.75rem] font-medium text-muted">Motivo (opcional)</p>
            <div role="radiogroup" aria-label="Motivo" className="flex flex-wrap gap-1.5">
              {copy.reasons.map((r) => (
                <button
                  key={r}
                  type="button"
                  role="radio"
                  aria-checked={reason === r}
                  onClick={() => setReason(reason === r ? null : r)}
                  className={`u-focus inline-flex h-8 items-center rounded-full border px-3 text-[0.8125rem] transition-colors motion-reduce:transition-none ${
                    reason === r ? "border-ink bg-ink text-ink-fg" : "border-line-strong bg-surface text-foreground hover:bg-subtle"
                  }`}
                >
                  {r}
                </button>
              ))}
            </div>
            {reason === "Otro" ? (
              <textarea
                value={other}
                onChange={(e) => setOther(e.target.value)}
                maxLength={500}
                rows={2}
                aria-label="Describe el motivo"
                placeholder="Describe el motivo"
                className="u-focus resize-none rounded-lg border border-line-strong bg-surface px-3 py-2 text-[0.875rem] text-foreground placeholder:text-faint"
              />
            ) : null}
          </div>
        ) : null}
        <div className="mt-4 flex justify-end gap-2">
          <button ref={back} type="button" className={FICHA_SECONDARY_CLS} onClick={onCancel} disabled={pending}>
            Volver
          </button>
          <button
            type="button"
            aria-busy={pending || undefined}
            className={`${BTN} bg-sch-destructive font-semibold text-white hover:bg-sch-destructive-hover`}
            onClick={() => !pending && onConfirm(chosen)}
          >
            {pending ? "Guardando…" : copy.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
