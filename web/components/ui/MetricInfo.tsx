"use client";

import type { ReactNode } from "react";
import { Popover } from "@/components/ui/Popover";
import { metricHelp, metricLine, type MetricId, type PeriodPhrases } from "@worker/metrics/dictionary.js";

/**
 * data-2 PR D — the two things every number card says, from THE dictionary (src/metrics/dictionary.ts,
 * docs/data/metrics.md), so the same metric reads the same on every screen:
 *
 *   <MetricLine>  the short line: its universe and its date basis
 *                 («Citas de noviembre · todas las fuentes, sin canceladas»);
 *   <MetricInfo>  the card's info button: the definition — what it counts, what it leaves out,
 *                 and which date puts a row in the period.
 *
 * Neither takes free text: a card that needs a different sentence needs a different metric.
 *
 * fase-1 B: a results card shows only its label, its value and its comparison. The line moves INTO
 * the info button (`period`), with the card's own figures for the period (`detail`: numbers the card
 * computed, such as «78 % de las citas · 10 no llegaron»), above the definition.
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

export function MetricInfo({ id, period, detail, align = "left", className = "" }: { id: MetricId; period?: PeriodPhrases; detail?: ReactNode; align?: "left" | "right"; className?: string }) {
  const h = metricHelp(id);
  return (
    <InfoButton label={`Qué mide: ${h.title}`} align={align} className={className} data={{ "data-metric-info": id }}>
      <div className="flex flex-col gap-2.5 p-3.5" data-metric-definition={id}>
        <p className="text-[0.8125rem] font-semibold leading-snug text-foreground">{h.title}</p>
        {period ? <MetricLine id={id} period={period} className={BODY} /> : null}
        {detail ? (
          <div className={SECTION} data-metric-detail>
            <span className={HEAD}>En este periodo</span>
            <span className={BODY}>{detail}</span>
          </div>
        ) : null}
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
    </InfoButton>
  );
}

/** A card that is not a dictionary metric (Unidades, Cobros con productos) keeps its sentence here. */
export function CardInfo({ title, children, align = "left", className = "" }: { title: string; children: ReactNode; align?: "left" | "right"; className?: string }) {
  return (
    <InfoButton label={`Qué mide: ${title}`} align={align} className={className}>
      <div className="flex flex-col gap-2.5 p-3.5">
        <p className="text-[0.8125rem] font-semibold leading-snug text-foreground">{title}</p>
        <span className={BODY}>{children}</span>
      </div>
    </InfoButton>
  );
}

/** The ⓘ button: a 32 px target around a 15 px glyph; the popover becomes a sheet on phones. */
export function InfoButton({ label, align = "left", className = "", data, children }: { label: string; align?: "left" | "right"; className?: string; data?: Record<string, string>; children: ReactNode }) {
  return (
    <Popover
      label={label}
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
          aria-label={label}
          {...data}
          // The negative margin keeps the label row's rhythm.
          className={`u-focus -my-2 inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-subtle hover:text-foreground aria-expanded:bg-subtle aria-expanded:text-foreground motion-reduce:transition-none ${className}`}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
            <circle cx="8" cy="8" r="6.2" />
            <path d="M8 7.2v4M8 4.9v.2" />
          </svg>
        </button>
      )}
    >
      {children}
    </Popover>
  );
}
