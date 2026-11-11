"use client";

import { useState } from "react";
import { Popover } from "@/components/ui/Popover";
import { periodPresetOptions, type Period, type PeriodOption } from "@/lib/pipelinePeriod";

const INPUT = "h-[34px] rounded-lg border border-line-strong bg-surface px-2.5 text-xs text-foreground outline-none transition focus:border-foreground";
const GHOST = "u-focus inline-flex h-[30px] items-center justify-center rounded-lg border border-line-strong px-2.5 text-xs font-medium text-foreground transition hover:bg-subtle disabled:opacity-50";
const PRIMARY = "u-focus inline-flex h-[30px] items-center justify-center rounded-lg bg-foreground px-3 text-xs font-medium text-background transition hover:opacity-90 disabled:opacity-50";

/**
 * JP-9b §1 — the ONE period control (shared since Phase 4: the pipeline, campaign «Resultados» and
 * «Qué se vende» all use it). The trigger opens a menu with the presets, the list of months (most
 * recent first, back to the first month with data) and a custom range. Picking any option calls
 * `onPeriod`; the caller syncs it to the URL. The window itself is always resolved server-side by
 * `resolvePeriod` (business-tz boundaries).
 *
 * `triggerLabel` defaults to the pipeline's "Entraron: …"; `highlightKey` is the key that counts as
 * "no choice made" (the trigger is emphasised for any other).
 */
export function PeriodControl({
  period,
  months,
  onPeriod,
  label = "Periodo en que entraron los leads",
  triggerLabel,
  highlightKey = "all",
}: {
  period: Period;
  months: PeriodOption[];
  onPeriod: (key: string, from?: string, to?: string) => void;
  label?: string;
  triggerLabel?: string;
  highlightKey?: string;
}) {
  const presets = periodPresetOptions();
  const row = (active: boolean) => `u-focus rounded-md px-2.5 py-1.5 text-left text-xs transition hover:bg-subtle ${active ? "font-semibold text-foreground" : "text-muted"}`;
  return (
    <Popover
      label={label}
      contentWidth={236}
      renderTrigger={({ ref, open, toggle, controls }) => (
        <button
          ref={ref}
          type="button"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={controls}
          onClick={toggle}
          className={`${GHOST} max-w-[14rem] ${period.key !== highlightKey ? "border-foreground text-foreground" : ""}`}
        >
          <span className="truncate">{triggerLabel ?? period.controlLabel}</span>
          <span aria-hidden className="ml-1 shrink-0 text-faint">▾</span>
        </button>
      )}
    >
      {({ close }) => <PeriodMenu period={period} months={months} presets={presets} rowClass={row} onPeriod={onPeriod} close={close} />}
    </Popover>
  );
}

function PeriodMenu({ period, months, presets, rowClass, onPeriod, close }: {
  period: Period;
  months: PeriodOption[];
  presets: PeriodOption[];
  rowClass: (active: boolean) => string;
  onPeriod: (key: string, from?: string, to?: string) => void;
  close: () => void;
}) {
  const [custom, setCustom] = useState(period.key === "custom");
  const [cf, setCf] = useState(period.customFrom);
  const [ct, setCt] = useState(period.customTo);
  return (
    <div className="flex flex-col" role="menu" aria-label="Periodo">
      {presets.map((o) => (
        <button key={o.key} type="button" role="menuitem" onClick={() => { onPeriod(o.key); close(); }} className={rowClass(period.key === o.key)}>{o.label}</button>
      ))}
      {months.length > 0 ? <div className="my-1 h-px bg-line" /> : null}
      {months.map((m) => (
        <button key={m.key} type="button" role="menuitem" onClick={() => { onPeriod(m.key); close(); }} className={rowClass(period.key === m.key)}>{m.label}</button>
      ))}
      <div className="my-1 h-px bg-line" />
      {!custom ? (
        <button type="button" onClick={() => setCustom(true)} className={rowClass(period.key === "custom")}>
          {period.key === "custom" ? `Personalizado · ${period.label}` : "Personalizado…"}
        </button>
      ) : (
        <div className="flex flex-col gap-1.5 p-1.5">
          <label className="flex flex-col gap-0.5 text-[0.625rem] text-muted">Desde<input type="date" value={cf} onChange={(e) => setCf(e.target.value)} className={INPUT} /></label>
          <label className="flex flex-col gap-0.5 text-[0.625rem] text-muted">Hasta<input type="date" value={ct} onChange={(e) => setCt(e.target.value)} className={INPUT} /></label>
          <button type="button" disabled={!cf || !ct || cf > ct} onClick={() => { onPeriod("custom", cf, ct); close(); }} className={`${PRIMARY} h-[30px]`}>Aplicar</button>
        </div>
      )}
    </div>
  );
}
