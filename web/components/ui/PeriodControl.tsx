"use client";

import { useState } from "react";
import { Popover } from "@/components/ui/Popover";
import { periodPresetOptions, type Period, type PeriodOption, type ResolveOptions } from "@/lib/pipelinePeriod";
import { customRangeError, localToday } from "@worker/metrics/period.js";

const INPUT = "h-[34px] rounded-lg border border-line-strong bg-surface px-2.5 text-xs text-foreground outline-none transition focus:border-foreground";
const GHOST = "u-focus inline-flex h-[30px] items-center justify-center rounded-lg border border-line-strong px-2.5 text-xs font-medium text-foreground transition hover:bg-subtle disabled:opacity-50";
const PRIMARY = "u-focus inline-flex h-[30px] items-center justify-center rounded-lg bg-foreground px-3 text-xs font-medium text-background transition hover:opacity-90 disabled:opacity-50";

/**
 * data-2 / D2 — THE period control of every results screen: Valor de la automatización, Ventas,
 * Ocupación, the Pipeline and Campañas. The menu has the same presets everywhere («Este mes», «Mes
 * pasado», «Esta semana», «Últimos 7 / 30 / 90 días»), the months with data and a custom range;
 * «Todo» only where the screen allows it (the Pipeline board). The window is ALWAYS resolved
 * server-side by the one resolver (src/metrics/period.ts); this control only picks a key.
 *
 * `showCompare` writes what the screen compares with («Nov 2026 vs Oct 2026») under the trigger.
 * `customRules` mirrors the screen's resolver options so the form refuses what the server would.
 */
export function PeriodControl({
  period,
  months,
  onPeriod,
  label = "Periodo",
  triggerLabel,
  highlightKey = "this_month",
  allowAll = false,
  showCompare = false,
  customRules,
  tz = "America/Bogota",
}: {
  period: Period;
  months: PeriodOption[];
  onPeriod: (key: string, from?: string, to?: string) => void;
  label?: string;
  triggerLabel?: string;
  highlightKey?: string;
  allowAll?: boolean;
  showCompare?: boolean;
  customRules?: ResolveOptions;
  tz?: string;
}) {
  const presets = periodPresetOptions({ allowAll });
  const row = (active: boolean) => `u-focus rounded-md px-2.5 py-1.5 text-left text-xs transition hover:bg-subtle ${active ? "font-semibold text-foreground" : "text-muted"}`;
  return (
    <span className="inline-flex min-w-0 flex-col items-start gap-0.5">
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
        {({ close }) => <PeriodMenu period={period} months={months} presets={presets} rowClass={row} onPeriod={onPeriod} close={close} rules={customRules} tz={tz} />}
      </Popover>
      {showCompare && period.compare ? (
        <span className="text-[0.6875rem] leading-tight text-muted" data-period-compare>
          {period.compareLine}
        </span>
      ) : null}
    </span>
  );
}

function PeriodMenu({ period, months, presets, rowClass, onPeriod, close, rules, tz }: {
  period: Period;
  months: PeriodOption[];
  presets: PeriodOption[];
  rowClass: (active: boolean) => string;
  onPeriod: (key: string, from?: string, to?: string) => void;
  close: () => void;
  rules?: ResolveOptions;
  tz: string;
}) {
  const [custom, setCustom] = useState(period.key === "custom");
  const [cf, setCf] = useState(period.customFrom);
  const [ct, setCt] = useState(period.customTo);
  const today = localToday(new Date(), tz);
  const error = cf && ct ? customRangeError(cf, ct, today, rules) : null;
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
          <label className="flex flex-col gap-0.5 text-[0.625rem] text-muted">Desde<input type="date" value={cf} max={rules?.customNotAfterToday ? today : undefined} onChange={(e) => setCf(e.target.value)} className={INPUT} /></label>
          <label className="flex flex-col gap-0.5 text-[0.625rem] text-muted">Hasta<input type="date" value={ct} max={rules?.customNotAfterToday ? today : undefined} onChange={(e) => setCt(e.target.value)} className={INPUT} /></label>
          {error ? <span className="text-[0.625rem] leading-snug text-danger" aria-live="polite">{error}</span> : null}
          <button type="button" disabled={!cf || !ct || !!error} onClick={() => { onPeriod("custom", cf, ct); close(); }} className={`${PRIMARY} h-[30px]`}>Aplicar</button>
        </div>
      )}
    </div>
  );
}
