"use client";

import { useEffect, useRef, type CSSProperties } from "react";

/**
 * MAI's mascot — the character of the former floating launcher (removed in ux-1, kept on
 * archive/inbox-channels-templates-2026-11): a blob in the launcher's exact red (#e60a2f, in
 * BOTH themes — it is artwork, not the theme's --brand), two glowing white oval eyes and a soft
 * red glow. Drawn as SVG so it stays crisp at header size.
 *
 *   idle   round, a slow blink every few seconds and a very gentle breath (CSS, globals.css)
 *   alert  `alertZone`: while the pointer is anywhere inside the closest `[data-mai-hover-zone]`
 *          ancestor (the conversation panel), the body morphs continuously into the launcher's
 *          wavy star-like blob, eyes wide, and eases back to round when the pointer leaves.
 *
 * The morph writes the path's `d` from one requestAnimationFrame loop — no React render per
 * frame, no layout (the SVG box never changes size). The loop only runs while alert or easing
 * back. Under prefers-reduced-motion the mascot is static and round: no blink, no morph.
 *
 * Decorative by default; pass `label` to make it an image with an accessible name + tooltip.
 */
export const MAI_RED = "#e60a2f";

/** Body radius in the 32-unit viewBox (−16…16); the rest is room for the lobes and the glow. */
const R = 13.4;
const POINTS = 96;

/** The blob outline for a morph amount `m` (0 round … 1 star) at time `t` (seconds). */
export function blobPath(m: number, t: number): string {
  let d = "";
  for (let i = 0; i < POINTS; i++) {
    const a = (i / POINTS) * Math.PI * 2;
    const wave = 0.105 * Math.sin(7 * a + 1.15 * t) + 0.035 * Math.sin(3 * a - 0.7 * t + 1) + 0.022 * Math.sin(11 * a + 1.9 * t);
    const r = R * (1 - 0.045 * m + m * wave);
    d += `${i ? "L" : "M"}${(r * Math.cos(a)).toFixed(2)} ${(r * Math.sin(a)).toFixed(2)}`;
  }
  return `${d}Z`;
}

const ROUND = blobPath(0, 0);

/**
 * The eye-glow filter's id. FIXED, not useId(): the markup must be identical in every render
 * (the header's light/dark parity test compares it), and each mascot carries an identical copy
 * of the definition, so whichever copy `url(#…)` resolves to draws the same glow.
 */
const GLOW_ID = "mai-mascot-eye-glow";

export function MaiMascot({ size = 32, animated = false, alertZone = false, label, className = "" }: {
  size?: number;
  /** Slow blink + gentle breath (idle). */
  animated?: boolean;
  /** Morph into the alert blob while the pointer is inside the closest `[data-mai-hover-zone]`. */
  alertZone?: boolean;
  label?: string;
  className?: string;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const shape = useRef<SVGPathElement>(null);

  useEffect(() => {
    const host = root.current;
    const path = shape.current;
    const zone = alertZone ? host?.closest<HTMLElement>("[data-mai-hover-zone]") : null;
    if (!host || !path || !zone) return;
    let target = 0, m = 0, t = 0, last = 0, frame = 0;
    const reduced = () => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const tick = (now: number) => {
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016;
      last = now; t += dt;
      m += (target - m) * (1 - Math.exp(-dt / 0.28));
      if (target === 0 && m < 0.01) {
        m = 0; frame = 0; last = 0;
        path.setAttribute("d", ROUND);
        return;
      }
      path.setAttribute("d", blobPath(m, t));
      frame = requestAnimationFrame(tick);
    };
    const enter = (e: Event) => {
      if ((e as PointerEvent).pointerType === "touch" || reduced()) return;
      target = 1;
      host.setAttribute("data-state", "alert");
      if (!frame && typeof requestAnimationFrame === "function") frame = requestAnimationFrame(tick);
    };
    const leave = () => {
      target = 0;
      host.setAttribute("data-state", "idle");
    };
    zone.addEventListener("pointerenter", enter);
    zone.addEventListener("pointerleave", leave);
    // Mounted under a pointer that is already inside (the bot took the conversation back while
    // someone was reading it): no pointerenter will come, so start alert now.
    try { if (zone.matches(":hover")) enter(new Event("pointerenter")); } catch { /* no :hover support */ }
    return () => {
      zone.removeEventListener("pointerenter", enter);
      zone.removeEventListener("pointerleave", leave);
      if (frame) cancelAnimationFrame(frame);
      path.setAttribute("d", ROUND);
      host.setAttribute("data-state", "idle");
    };
  }, [alertZone]);

  return (
    <span
      ref={root}
      data-mai-mascot=""
      data-state="idle"
      data-animated={animated ? "" : undefined}
      className={className}
      style={{ "--mai-size": `${size}px` } as CSSProperties}
      {...(label ? { role: "img", "aria-label": label, title: label } : { "aria-hidden": true })}
    >
      <svg viewBox="-16 -16 32 32" width={size} height={size} aria-hidden focusable="false">
        <defs>
          <filter id={GLOW_ID} x="-150%" y="-150%" width="400%" height="400%">
            <feGaussianBlur stdDeviation="1.15" />
          </filter>
        </defs>
        <g data-mai-body="">
          <path ref={shape} data-mai-shape="" d={ROUND} fill={MAI_RED} />
          <g data-mai-eyes="">
            {[-3.7, 3.7].map((cx) => (
              <g key={cx} data-mai-eye="">
                <ellipse cx={cx} cy={-0.4} rx={2.3} ry={3.3} fill="#fff" opacity={0.75} filter={`url(#${GLOW_ID})`} />
                <ellipse cx={cx} cy={-0.4} rx={1.7} ry={2.65} fill="#fff" />
              </g>
            ))}
          </g>
        </g>
      </svg>
    </span>
  );
}
