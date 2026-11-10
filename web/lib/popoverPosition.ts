/**
 * PURE anchored-popover positioning (JP-9b §2) — no DOM, so the "stays inside the viewport"
 * rule is unit-testable. A floating card is anchored to a trigger, FLIPS above it when there
 * isn't room below, and is CLAMPED horizontally so it can never spill past the viewport edge
 * (the "Más filtros" bug: the popover was clipped at the right edge of the screen).
 *
 * This is the same math the scheduling `Menu` does inline; extracting it here lets the
 * "Más filtros" popover reuse a single tested implementation instead of a second copy.
 */

export interface AnchorRect {
  /** Viewport-relative trigger box (what getBoundingClientRect returns). */
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface Viewport {
  width: number;
  height: number;
}

export interface AnchoredPosition {
  left: number;
  top: number;
  /** The card's own max-height so it scrolls rather than overflow the viewport. */
  maxHeight: number;
  placement: "below" | "above";
}

/**
 * Place a floating card of `content` size against `trigger`, inside `viewport`.
 *  - vertical: below by default; flips above only when there's less room below than the card
 *    needs AND more room above than below.
 *  - horizontal: lined up with the trigger's `align` edge, then clamped to [margin, vw - w - margin]
 *    so the card is always fully on-screen.
 *  - maxHeight: the available vertical space (min `minHeight`) so a tall card scrolls internally.
 */
export function computeAnchoredPosition(args: {
  trigger: AnchorRect;
  content: { width: number; naturalHeight: number };
  viewport: Viewport;
  align?: "left" | "right";
  gap?: number;
  margin?: number;
  minHeight?: number;
}): AnchoredPosition {
  const { trigger: r, content, viewport } = args;
  const align = args.align ?? "right";
  const gap = args.gap ?? 6;
  const margin = args.margin ?? 8;
  const minHeight = args.minHeight ?? 140;
  const { width: vw, height: vh } = viewport;
  const w = content.width;
  const naturalH = content.naturalHeight;

  const spaceBelow = vh - r.bottom - margin;
  const spaceAbove = r.top - margin;
  const up = spaceBelow < naturalH + gap && spaceAbove > spaceBelow;
  const maxHeight = Math.max(minHeight, (up ? spaceAbove : spaceBelow) - gap);
  const usedH = Math.min(naturalH, maxHeight);
  const top = up ? Math.max(margin, r.top - gap - usedH) : r.bottom + gap;

  let left = align === "right" ? r.right - w : r.left;
  // Clamp so the card never crosses either viewport edge (the right-edge clip fix).
  left = Math.min(Math.max(margin, left), Math.max(margin, vw - w - margin));

  return { left, top, maxHeight, placement: up ? "above" : "below" };
}
