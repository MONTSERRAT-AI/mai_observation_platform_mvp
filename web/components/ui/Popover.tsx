"use client";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { computeAnchoredPosition } from "@/lib/popoverPosition";
import { OVERLAY_SCRIM, useFocusTrap, useIsOverlayWidth } from "./Overlay";

/**
 * A disclosure POPOVER anchored to its trigger (JP-9b §2). The content is portaled into <body>
 * (never clipped by a scrolling/overflow-hidden ancestor), FLIPS above the trigger when there's no
 * room below, and is CLAMPED to the viewport so it can't spill off the right edge — the positioning
 * is `computeAnchoredPosition` (unit-tested). It closes on outside click and Escape. On a phone
 * (≤ `sheetBreakpointPx`) it becomes a bottom sheet with a scrim + focus trap, when `sheetOnMobile`.
 *
 * The trigger is the caller's own button (so it can carry a label, a badge or a filter count): the
 * render prop hands back a ref + the open state + a toggle to spread onto it.
 */
export function Popover({
  label,
  renderTrigger,
  children,
  align = "right",
  sheetOnMobile = false,
  sheetBreakpointPx = 480,
  contentWidth = 272,
  contentClassName = "",
}: {
  label: string;
  renderTrigger: (p: { ref: RefObject<HTMLButtonElement | null>; open: boolean; toggle: () => void; controls: string }) => ReactNode;
  children: ReactNode | ((ctx: { close: () => void }) => ReactNode);
  align?: "left" | "right";
  sheetOnMobile?: boolean;
  sheetBreakpointPx?: number;
  contentWidth?: number;
  contentClassName?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  // Typed as HTMLElement so the same ref serves the focus trap (Overlay) and the anchored/sheet nodes.
  const contentRef = useRef<HTMLElement | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; maxHeight: number } | null>(null);

  const narrow = useIsOverlayWidth(sheetBreakpointPx);
  const asSheet = sheetOnMobile && narrow;

  // Closing also clears the measured position, so the next open re-measures and stays hidden until placed.
  const close = useCallback(() => { setOpen(false); setCoords(null); }, []);
  const toggle = useCallback(() => setOpen((v) => !v), []);
  const content = typeof children === "function" ? children({ close }) : children;

  // Outside-click + Escape (both modes). The portaled card lives outside the trigger's subtree, so
  // it's counted "inside" explicitly. In sheet mode the focus trap owns Escape, so skip it here.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || contentRef.current?.contains(t)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        close();
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    if (!asSheet) document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, asSheet, close]);

  // Anchor the floating card and keep it anchored while the page scrolls or resizes.
  useLayoutEffect(() => {
    if (!open || asSheet) return;
    const place = () => {
      const trigger = triggerRef.current;
      const card = contentRef.current;
      if (!trigger || !card) return;
      const r = trigger.getBoundingClientRect();
      const pos = computeAnchoredPosition({
        trigger: { top: r.top, bottom: r.bottom, left: r.left, right: r.right },
        content: { width: contentWidth, naturalHeight: card.scrollHeight },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        align,
      });
      setCoords({ left: pos.left, top: pos.top, maxHeight: pos.maxHeight });
    };
    place();
    window.addEventListener("scroll", place, true); // capture → inner scroll containers too
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, asSheet, align, contentWidth]);

  // Trap focus only in the bottom-sheet (a covering overlay); the anchored desktop popover doesn't.
  useFocusTrap(contentRef, { active: open && asSheet, onClose: close });

  return (
    <>
      {renderTrigger({ ref: triggerRef, open, toggle, controls: id })}
      {open && typeof document !== "undefined"
        ? createPortal(
            asSheet ? (
              <>
                <button type="button" aria-label={`Cerrar ${label}`} className={`${OVERLAY_SCRIM} z-50`} onClick={close} />
                <div
                  id={id}
                  ref={contentRef as RefObject<HTMLDivElement | null>}
                  role="dialog"
                  aria-modal="true"
                  aria-label={label}
                  className={`fixed inset-x-0 bottom-0 z-50 max-h-[80vh] overflow-y-auto rounded-t-2xl border-t border-line bg-surface p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-[0_-8px_30px_rgba(0,0,0,0.18)] ${contentClassName}`}
                >
                  {content}
                </div>
              </>
            ) : (
              <div
                id={id}
                ref={contentRef as RefObject<HTMLDivElement | null>}
                role="dialog"
                aria-label={label}
                className={`fixed z-50 overflow-y-auto rounded-xl border border-line bg-surface p-3 shadow-lg ${contentClassName}`}
                style={{
                  left: coords?.left ?? -9999,
                  top: coords?.top ?? -9999,
                  width: contentWidth,
                  maxHeight: coords?.maxHeight,
                  visibility: coords ? "visible" : "hidden",
                }}
              >
                {content}
              </div>
            ),
            document.body,
          )
        : null}
    </>
  );
}
