import type { CSSProperties } from "react";

/**
 * MAI's mascot: the red rounded character with two eyes — the artwork of the former floating
 * launcher (removed in ux-1), kept as one component so the Inbox can reuse it. Decorative by
 * default; pass `label` to make it an image with an accessible name. `animated` adds a slow
 * blink and a gentle breathing motion; both stop under prefers-reduced-motion (globals.css).
 */
export function MaiMascot({ size = 26, animated = false, label, className = "" }: { size?: number; animated?: boolean; label?: string; className?: string }) {
  const style = {
    "--mai-size": `${size}px`,
    "--mai-eye-w": `${Math.max(2, Math.round(size * 0.1))}px`,
    "--mai-eye-h": `${Math.max(3, Math.round(size * 0.19))}px`,
    "--mai-gap": `${Math.max(2, Math.round(size * 0.12))}px`,
  } as CSSProperties;
  return (
    <span
      data-mai-mascot=""
      data-animated={animated ? "" : undefined}
      className={className}
      style={style}
      {...(label ? { role: "img", "aria-label": label, title: label } : { "aria-hidden": true })}
    >
      <span data-mai-eye="" />
      <span data-mai-eye="" />
    </span>
  );
}
