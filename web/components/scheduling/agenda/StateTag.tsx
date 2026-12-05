import { MaiMascot } from "@/components/inbox/MaiMascot";
import { AUTOMATION_TITLE, stateTagOf } from "./status";

/**
 * fase-2 A — the status tag inside an appointment block (day, week, phone list): words in the
 * semantic colours (`STATE_TAG`), opaque so it reads on every service colour. `compact` keeps
 * only a dot for a red / amber state and nothing for the ordinary ones (the word stays in the
 * tooltip; the block's accessible name always says it).
 */
export function StateTag({ state, size = "sm", compact = false, className = "" }: { state: string; size?: "sm" | "md"; compact?: boolean; className?: string }) {
  const tag = stateTagOf(state);
  return (
    <span
      aria-hidden
      title={tag.label}
      data-state-tag={state}
      data-tone={tag.tone}
      data-size={size === "md" ? "md" : undefined}
      data-compact={compact ? "" : undefined}
      className={`u-st-tag ${className}`}
    >
      {tag.label}
    </span>
  );
}

/**
 * «Agendada por MAI»: the STATIC mascot (the Inbox bot indicator's artwork, no animation) on a
 * small light disc, so its red reads on every palette colour. Only for automation origins
 * (`isAutomationOrigin`); the caller decides.
 */
export function AutomationMark({ size = 16 }: { size?: number }) {
  return (
    <span aria-hidden data-automation-mark="" title={AUTOMATION_TITLE} className="u-svc-bot" style={{ width: size, height: size }}>
      <MaiMascot size={Math.round(size * 0.75)} />
    </span>
  );
}
