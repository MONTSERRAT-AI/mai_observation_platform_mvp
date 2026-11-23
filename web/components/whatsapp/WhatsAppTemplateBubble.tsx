import type { ReactNode } from "react";
import { fillVariables } from "@worker/whatsappMeta/bubble.js";

/**
 * wa-2 — THE WhatsApp template bubble. One component for every place a template appears: the
 * automation stepper's phone preview, the template picker grid (`compact`) and the Inbox thread.
 *
 *   header   bold first line (text header), or a grey placeholder for a media header
 *   body     wraps (never scrolls sideways); {{n}} left in it are filled from `examples` if given
 *   footer   small muted line
 *   buttons  under the bubble, in Meta's order — VISUAL ONLY everywhere (spans, not buttons)
 *
 * Theme-aware through the design tokens only (success tint over --surface, --line borders), so it
 * reads the same in light and dark. `tail` picks which top corner is squared: "left" = how the
 * customer's phone shows a business message (stepper, grid); "right" = the business side of the
 * Inbox thread. `footerSlot` renders inside the bubble under everything (the Inbox's time line).
 */

export const MEDIA_LABEL: Record<string, string> = { IMAGE: "Imagen", VIDEO: "Video", DOCUMENT: "Documento", LOCATION: "Ubicación" };

export interface WhatsAppTemplateBubbleProps {
  header?: string | null;
  media?: string | null;
  body: string;
  /** Values for {{n}} still in `header`/`body` (e.g. Meta's examples). Absent → shown as written. */
  examples?: Readonly<Record<string, string>> | null;
  footer?: string | null;
  buttons?: readonly string[];
  compact?: boolean;
  tail?: "left" | "right";
  /** A small line above the header, inside the bubble («Plantilla · Recordatorio»). */
  label?: ReactNode;
  /** Rendered inside the bubble, last (the Inbox's time). */
  footerSlot?: ReactNode;
  /** Extra classes on the outer column (width limits, alignment). */
  className?: string;
  /** Extra classes on the bubble itself (a failed send's border, a highlight ring). */
  bubbleClassName?: string;
}

export function WhatsAppTemplateBubble({
  header = null,
  media = null,
  body,
  examples = null,
  footer = null,
  buttons = [],
  compact = false,
  tail = "left",
  label,
  footerSlot,
  className = "",
  bubbleClassName = "",
}: WhatsAppTemplateBubbleProps) {
  const fill = (s: string) => (examples ? fillVariables(s, examples) : s);
  const shownHeader = header && header.trim() ? fill(header) : null;
  const text = compact ? "text-xs leading-snug" : "text-[0.8125rem] leading-relaxed";
  return (
    <span data-testid="wa-bubble" className={`flex min-w-0 flex-col gap-1 ${className}`}>
      <span
        className={`block min-w-0 rounded-xl border border-line bg-[color-mix(in_oklab,var(--success)_12%,var(--surface))] text-foreground ${
          tail === "right" ? "rounded-tr-sm" : "rounded-tl-sm"
        } ${compact ? "px-2.5 py-1.5" : "px-3 py-2"} ${text} ${bubbleClassName}`}
      >
        {label ? <span className="mb-1 block text-[10px] font-semibold text-muted">{label}</span> : null}
        {media ? (
          <span
            data-testid="wa-preview-media"
            className={`mb-1.5 flex items-center justify-center rounded-lg bg-line/60 text-[0.6875rem] font-medium text-muted ${compact ? "h-10" : "h-16"}`}
          >
            {MEDIA_LABEL[media.toUpperCase()] ?? media}
          </span>
        ) : null}
        {shownHeader ? (
          <span className="mb-1 block font-semibold break-words [overflow-wrap:anywhere]" data-testid="wa-preview-header">
            {shownHeader}
          </span>
        ) : null}
        <span className={`block whitespace-pre-wrap break-words [overflow-wrap:anywhere] ${compact ? "line-clamp-6" : ""}`} data-testid="wa-preview-text">
          {fill(body)}
        </span>
        {footer && footer.trim() ? (
          <span className={`mt-1 block text-muted ${compact ? "text-[0.6875rem]" : "text-[0.75rem]"}`} data-testid="wa-preview-footer">
            {footer}
          </span>
        ) : null}
        {footerSlot}
      </span>
      {buttons.length > 0 ? (
        <span className="flex flex-col gap-1" data-testid="wa-preview-buttons">
          {buttons.map((b, i) => (
            <span
              key={`${i}-${b}`}
              className={`rounded-xl border border-line bg-surface px-3 text-center font-medium break-words text-[var(--status-confirmed-fg)] ${compact ? "py-1 text-[0.6875rem]" : "py-1.5 text-xs"}`}
            >
              {b}
            </span>
          ))}
        </span>
      ) : null}
    </span>
  );
}
