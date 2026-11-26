"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { OVERLAY_SCRIM, useIsOverlayWidth, useTrappedPanel } from "@/components/ui/Overlay";
import type { ConfirmCopy } from "@/lib/ficha/model";
import { IconChevron, IconClose, IconMore } from "./icons";

/**
 * THE FICHA SHELL (docs/ux/ficha-system.md §Contenedor) — the one frame every ficha uses.
 *
 *   header   identity / title + close. Never scrolls.
 *   body     stacked sections separated by hairlines. The only part that scrolls.
 *   footer   sticky; at most TWO buttons (one primary) + an overflow menu for the rest.
 *
 * `presentation`:
 *   drawer    a right-side drawer, 440px from `sm` (640px) up, a full-screen sheet below it;
 *             scrim, Escape and a focus trap (components/ui/Overlay), like every covering panel.
 *   embedded  the same frame filling its container (an in-flow column, or the review page).
 *   lane      a list's right-hand column (Contactos): from `xl` (1280px) up an in-flow card at the
 *             lane's width (--contact-panel-w, shared with «Nuevo contacto»), so the list narrows
 *             instead of being covered; below `xl` the same drawer as above. The focus trap is on
 *             only while it covers the list.
 *
 * Light and dark come only from the theme tokens: nothing here branches on the theme.
 */

export const FICHA_WIDTH_PX = 440;

export function FichaShell({
  label,
  presentation = "drawer",
  onClose,
  trapPaused = false,
  header,
  footer,
  overlay,
  children,
}: {
  /** The dialog's accessible name («Ficha de Laura Gómez»). */
  label: string;
  presentation?: "drawer" | "embedded" | "lane";
  onClose?: () => void;
  /** Pause the focus trap while a modal of the host (Calificar, Marcar perdida) sits over the
   *  ficha, so Escape and Tab belong to that modal. */
  trapPaused?: boolean;
  header: ReactNode;
  footer?: ReactNode;
  /** Something drawn over the body (the in-ficha confirmation). */
  overlay?: ReactNode;
  children: ReactNode;
}) {
  const lane = presentation === "lane";
  // A lane covers the list below xl (a drawer there) and sits beside it from xl up.
  const laneCovering = useIsOverlayWidth(1279.98);
  const modal = presentation === "drawer" || (lane && laneCovering);
  const trapRef = useTrappedPanel({ active: modal && !trapPaused, onClose: onClose ?? (() => {}) });

  const frameCls =
    presentation === "drawer"
      ? "u-drawer-in z-50 h-full border-line shadow-[var(--shadow-float)] sm:w-[440px] sm:border-l"
      : lane
        ? "u-drawer-in z-50 h-full border-line shadow-[var(--shadow-float)] sm:w-[440px] sm:border-l xl:z-auto xl:w-[var(--contact-panel-w)] xl:overflow-hidden xl:rounded-xl xl:border xl:shadow-[var(--shadow-card)]"
        : "h-full";

  const frame = (
    <section
      ref={presentation !== "embedded" ? (trapRef as React.RefObject<HTMLElement>) : undefined}
      role={modal ? "dialog" : "region"}
      aria-modal={modal || undefined}
      aria-label={label}
      data-ficha-shell={presentation}
      className={`relative flex min-h-0 w-full flex-col bg-surface text-foreground ${frameCls}`}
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
    </section>
  );

  if (presentation === "embedded") return frame;
  if (lane)
    return (
      <div className="fixed inset-0 z-50 flex justify-end xl:static xl:z-auto xl:flex xl:shrink-0 xl:self-stretch" data-ficha-lane>
        <button type="button" tabIndex={-1} aria-hidden onClick={onClose} className={`${OVERLAY_SCRIM} cursor-default xl:hidden`} />
        {frame}
      </div>
    );
  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <button type="button" tabIndex={-1} aria-hidden onClick={onClose} className={`${OVERLAY_SCRIM} cursor-default`} />
      {frame}
    </div>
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
export function FichaTechnical({ items }: { items: Array<{ label: string; value: string }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="px-5 py-2.5" data-ficha-section="technical">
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

/** The in-ficha confirmation (cancel, no-show): a sheet over the footer, «Volver» focused first. */
export function FichaConfirm({ copy, onCancel, onConfirm }: { copy: ConfirmCopy; onCancel: () => void; onConfirm: () => void }) {
  const back = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const bodyId = useId();
  useEffect(() => {
    back.current?.focus();
  }, []);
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
        <div className="mt-4 flex justify-end gap-2">
          <button ref={back} type="button" className={FICHA_SECONDARY_CLS} onClick={onCancel}>
            Volver
          </button>
          <button type="button" className={`${BTN} bg-sch-destructive font-semibold text-white hover:bg-sch-destructive-hover`} onClick={onConfirm}>
            {copy.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
