"use client";

import { Popover } from "@/components/ui/Popover";
import { metricHelp, metricLine, type MetricId, type PeriodPhrases } from "@worker/metrics/dictionary.js";

/**
 * data-2 PR D — the two things every number card says, from THE dictionary (src/metrics/dictionary.ts,
 * docs/data/metrics.md), so the same metric reads the same on every screen:
 *
 *   <MetricLine>  one short line under the value: its universe and its date basis
 *                 («Citas de noviembre · todas las fuentes, sin canceladas»);
 *   <MetricInfo>  the card's info button: the definition — what it counts, what it leaves out,
 *                 and which date puts a row in the period.
 *
 * Neither takes free text: a card that needs a different sentence needs a different metric.
 */

export function MetricLine({ id, period, className = "" }: { id: MetricId; period: PeriodPhrases; className?: string }) {
  return (
    <span className={className} data-metric-line={id}>
      {metricLine(id, period)}
    </span>
  );
}

const SECTION = "flex flex-col gap-0.5";
const HEAD = "text-[0.6875rem] font-semibold text-foreground";
const BODY = "text-xs leading-relaxed text-muted";

export function MetricInfo({ id, align = "left", className = "" }: { id: MetricId; align?: "left" | "right"; className?: string }) {
  const h = metricHelp(id);
  return (
    <Popover
      label={`Qué mide: ${h.title}`}
      align={align}
      contentWidth={288}
      sheetOnMobile
      renderTrigger={({ ref, open, toggle, controls }) => (
        <button
          ref={ref}
          type="button"
          onClick={toggle}
          aria-expanded={open}
          aria-controls={controls}
          aria-label={`Qué mide: ${h.title}`}
          data-metric-info={id}
          // 32px target around a 15px glyph; the negative margin keeps the label row's rhythm.
          className={`u-focus -my-2 inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-subtle hover:text-foreground aria-expanded:bg-subtle aria-expanded:text-foreground ${className}`}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
            <circle cx="8" cy="8" r="6.2" />
            <path d="M8 7.2v4M8 4.9v.2" />
          </svg>
        </button>
      )}
    >
      <div className="flex flex-col gap-2.5 p-3.5" data-metric-definition={id}>
        <p className="text-[0.8125rem] font-semibold leading-snug text-foreground">{h.title}</p>
        <div className={SECTION}>
          <span className={HEAD}>Qué cuenta</span>
          <span className={BODY}>{h.counts}</span>
        </div>
        <div className={SECTION}>
          <span className={HEAD}>Qué deja fuera</span>
          <span className={BODY}>{h.excludes}</span>
        </div>
        <div className={SECTION}>
          <span className={HEAD}>Fecha que usa</span>
          <span className={BODY}>{h.dateBasis}</span>
        </div>
      </div>
    </Popover>
  );
}
