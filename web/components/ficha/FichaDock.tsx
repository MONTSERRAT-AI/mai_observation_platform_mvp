"use client";

import { createContext, useContext, useEffect, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useIsOverlayWidth, useTrappedPanel } from "@/components/ui/Overlay";

/**
 * THE FICHA DOCK (docs/ux/ficha-system.md §La presentación) — where every ficha opens.
 *
 * A ficha never covers its screen. From `md` (768px) up it is an inset card DOCKED beside the
 * content it belongs to — the list, the board, the agenda, the thread — at the panel width
 * (--contact-panel-w, Contactos' lane), the same height as the page content, rounded, with a gap
 * from the edges. The content shrinks to make room and keeps scrolling inside its own area.
 * There is no scrim and no darkened background, and the focus is not trapped: the rest of the
 * screen stays usable beside it.
 *
 * Below `md` (a phone) the ficha is a full-screen sheet: there it is a dialog with a focus trap
 * and Escape, because there is nothing left to see beside it.
 *
 * The dock is the persistent box. A host keeps ONE dock mounted while a ficha is open and swaps
 * only what is inside it (another sale, another appointment), so opening the next one never moves
 * or re-animates the panel. A ficha shell rendered inside a dock fills it (see FichaShell); a
 * shell rendered on its own brings its own dock.
 *
 * Placement is the host's: the dock is a flex child of a ROW whose other child is the content
 * (`min-w-0 flex-1`).
 *   inset="page"     the host already pads its content (Contactos: the row has the page gutter
 *                    and `gap-3`), so the card sits straight in the row.
 *   inset="surface"  the host is a full-bleed surface (Pipeline, Inbox, Agenda): the dock adds the
 *                    same gutter itself — the page gutter on the top, right and bottom, 12px to the
 *                    content — on the canvas colour, so the card reads exactly as in Contactos.
 */

/** The width the dock begins at: below it a ficha is a full-screen sheet. Tailwind `md`. */
export const FICHA_DOCK_MIN_PX = 768;

interface DockCtx {
  /** True while the dock is the full-screen sheet (a phone). */
  sheet: boolean;
}
const FichaDockContext = createContext<DockCtx | null>(null);

/** Non-null inside a FichaDock: the shell then fills it instead of drawing its own box. */
export function useFichaDock(): DockCtx | null {
  return useContext(FichaDockContext);
}

/** True while a docked ficha is a full-screen sheet (below `md`). SSR: false (docked). */
export function useFichaSheet(): boolean {
  return useIsOverlayWidth(FICHA_DOCK_MIN_PX - 0.02);
}

const CARD = "flex min-h-0 flex-col overflow-hidden bg-surface";

export function FichaDock({
  label,
  onClose,
  trapPaused = false,
  inset = "page",
  children,
}: {
  /** The panel's accessible name («Ficha de Laura Gómez»). */
  label: string;
  onClose?: () => void;
  /** A host modal sits over the ficha (Calificar, Marcar perdida): Escape and Tab are its. */
  trapPaused?: boolean;
  inset?: "page" | "surface";
  children: ReactNode;
}) {
  const sheet = useFichaSheet();
  const trapRef = useTrappedPanel({ active: sheet && !trapPaused, onClose: onClose ?? (() => {}) });
  useDockedFocus(trapRef, !sheet);

  const card = (
    <section
      ref={trapRef as RefObject<HTMLElement>}
      role={sheet ? "dialog" : "region"}
      aria-modal={sheet || undefined}
      aria-label={label}
      data-ficha-dock={sheet ? "sheet" : "docked"}
      // Escape closes a docked ficha while the focus is inside it (the sheet's trap owns the key
      // below md). A React handler, so a confirmation or menu inside that handles Escape first
      // (and stops it) keeps the ficha open.
      onKeyDown={(e) => {
        if (sheet || trapPaused || e.key !== "Escape" || !onClose) return;
        e.stopPropagation();
        onClose();
      }}
      // Phone: the whole screen, above the app header. md+: in flow, the panel card.
      className={`${CARD} u-ficha-sheet-in fixed inset-0 z-50 w-full text-foreground md:static md:z-auto md:h-full md:w-[var(--contact-panel-w)] md:rounded-xl md:border md:border-line md:shadow-[var(--shadow-card)]`}
    >
      <FichaDockContext.Provider value={{ sheet }}>{children}</FichaDockContext.Provider>
    </section>
  );

  // The phone sheet covers the whole screen, so it is portalled to <body>: a host whose desktop
  // column is hidden on a phone (the Agenda) still shows it. Docked, it stays in its row.
  if (sheet) return createPortal(card, document.body);
  return (
    <div
      data-ficha-dock-slot={inset}
      className={`flex shrink-0 self-stretch ${inset === "surface" ? "md:bg-background md:py-[var(--content-pad)] md:pl-3 md:pr-[var(--content-pad)]" : ""}`}
    >
      {card}
    </div>
  );
}

const FIRST_CONTROL = "button:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])";

/**
 * Docked (md+) focus. Nothing is trapped, but opening the dock from a control (a card, a row,
 * «Ficha») moves the focus into it, and closing it hands the focus back to that control — so the
 * next Tab is in the ficha, not further down the board. A dock already open on page load (`?c=`,
 * `?opp=`) leaves the focus where it is.
 *
 * At every width: when the content inside is swapped while the focus is in it (the loading frame
 * becomes the loaded ficha, another sale replaces this one), the focus would fall to <body>; it
 * goes back to the ficha's first control («Cerrar») instead.
 */
function useDockedFocus(ref: RefObject<HTMLElement | null>, docked: boolean) {
  useEffect(() => {
    if (!docked) return;
    const node = ref.current;
    if (!node) return;
    const opener = document.activeElement as HTMLElement | null;
    const fromControl = !!opener && opener !== document.body && !node.contains(opener);
    if (fromControl) node.querySelector<HTMLElement>(FIRST_CONTROL)?.focus({ preventScroll: true });
    return () => {
      const now = document.activeElement;
      if (fromControl && opener?.isConnected && (!now || now === document.body || node.contains(now))) opener.focus({ preventScroll: true });
    };
  }, [docked, ref]);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    let inside = node.contains(document.activeElement);
    const lost = () => !document.activeElement || document.activeElement === document.body;
    const refocus = () => node.querySelector<HTMLElement>(FIRST_CONTROL)?.focus({ preventScroll: true });
    const onIn = () => {
      inside = true;
    };
    const onOut = (e: FocusEvent) => {
      const to = e.relatedTarget as Node | null;
      if (to) {
        inside = node.contains(to);
        return;
      }
      const from = e.target as HTMLElement;
      requestAnimationFrame(() => {
        if (!from.isConnected && lost() && node.isConnected) refocus();
        else if (!node.contains(document.activeElement)) inside = false;
      });
    };
    const mo = new MutationObserver(() => {
      if (inside && lost()) refocus();
    });
    node.addEventListener("focusin", onIn);
    node.addEventListener("focusout", onOut);
    mo.observe(node, { childList: true, subtree: true });
    return () => {
      node.removeEventListener("focusin", onIn);
      node.removeEventListener("focusout", onOut);
      mo.disconnect();
    };
  }, [ref]);
}
