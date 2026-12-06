"use client";

import { useState, type ReactNode } from "react";
import { Popover } from "@/components/ui/Popover";
import type { Period, PeriodOption, ResolveOptions } from "@/lib/pipelinePeriod";
import { stepPeriodByWindow, stepPeriodKey } from "@/lib/filterBar";
import { customRangeError, localToday, periodMenuOptions } from "@worker/metrics/period.js";

/**
 * fase-1 A — THE filter bar of every results screen (Ventas, Valor de la automatización, Pipeline,
 * Ocupación, Campañas). The rulebook is docs/ux/filters.md; in short:
 *
 *   <ResultsHeader>  title · the muted «Actualizado …» line under it · the bar, top right, centred on
 *                    the title line (on a phone the bar drops under the title block).
 *   <FilterBar>      one row: the period first, then the screen's other filters.
 *   <PeriodFilter>   ‹ «Nov 2026» › — the arrows step one calendar month, the label opens the
 *                    presets. The window is always resolved on the server (src/metrics/period.ts).
 *   <FilterSelect>   a compact dropdown. At its default it shows its NAME («Profesional»); with
 *                    a choice it shows the CHOICE («Andrés») with an ink border. Nothing else.
 *
 * No helper text lives in or around the bar: no «Nov 2026 vs Oct 2026», no date range, no «afecta a
 * toda la pantalla». Comparisons are written on each card («▲ 12 % vs oct»).
 */

/** The one control size of the bar: the shared `sm` button (44 px on touch, 36 px from lg). */
export const FILTER_CONTROL_H = "h-[44px] lg:h-[36px]";
const FRAME = `${FILTER_CONTROL_H} rounded-sch-control border bg-surface text-sm text-foreground lg:text-[13px]`;
const TRIGGER = `u-focus inline-flex min-w-0 max-w-[16rem] shrink-0 items-center gap-1.5 px-3 font-medium transition-colors hover:bg-subtle aria-expanded:bg-subtle motion-reduce:transition-none`;
/** For a screen's own extra control in the bar (an icon button): same frame, same height. */
export const FILTER_BUTTON = `${FRAME} border-line-strong u-focus inline-flex shrink-0 items-center justify-center gap-1.5 px-3 font-medium transition-colors hover:bg-subtle motion-reduce:transition-none`;

function Chevron({ dir }: { dir: "down" | "left" | "right" }) {
  const d = dir === "down" ? "m4.5 6.5 3.5 3.5 3.5-3.5" : dir === "left" ? "m9.5 4-4 4 4 4" : "m6.5 4 4 4-4 4";
  return (
    <svg aria-hidden width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      <path d={d} />
    </svg>
  );
}

function Check() {
  return (
    <svg aria-hidden width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      <path d="m3.5 8.5 3 3 6-7" />
    </svg>
  );
}

const ITEM = "u-focus flex min-h-[40px] w-full items-center gap-2 rounded-lg px-2.5 text-left text-[13px] text-foreground transition-colors hover:bg-subtle motion-reduce:transition-none lg:min-h-[32px]";

export function MenuItem({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className={`${ITEM} ${active ? "font-semibold" : ""}`} aria-current={active || undefined} onClick={onClick}>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      <span className={active ? "text-foreground" : "invisible"}>
        <Check />
      </span>
    </button>
  );
}

/** Title, the muted «Actualizado …» line and the bar, in the same place on every screen. */
export function ResultsHeader({ title, updated, filters, className = "" }: { title: string; updated?: ReactNode; filters?: ReactNode; className?: string }) {
  return (
    <header className={`grid grid-cols-1 gap-x-4 md:grid-cols-[minmax(0,1fr)_auto] ${className}`} data-results-header>
      <h1 className="u-page-title min-w-0 text-[1.375rem] font-semibold leading-tight tracking-[-0.02em] text-foreground md:col-start-1 md:row-start-1 md:self-center">{title}</h1>
      {updated ? <UpdatedLine className="md:col-start-1 md:row-start-2">{updated}</UpdatedLine> : null}
      {filters ? <div className="mt-3 min-w-0 md:col-start-2 md:row-start-1 md:mt-0 md:self-center">{filters}</div> : null}
    </header>
  );
}

/** The one muted line under a title. Never inside the filter row. */
export function UpdatedLine({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <div className={`mt-0.5 text-xs text-muted ${className}`} data-updated aria-live="polite">
      {children}
    </div>
  );
}

export function FilterBar({ label = "Periodo y filtros", children, className = "" }: { label?: string; children: ReactNode; className?: string }) {
  return (
    // The bar sets its own type: some screens reset `font: inherit` on every button (their CSS is
    // unlayered, so it beats a utility on the button) — the controls then inherit THIS.
    <div role="group" aria-label={label} className={`flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium leading-none text-foreground md:justify-end lg:text-[13px] ${className}`} data-filter-bar>
      {children}
    </div>
  );
}

export function PeriodFilter({
  period,
  months,
  onPeriod,
  label = "Periodo",
  allowAll = false,
  customRules,
  tz = "America/Bogota",
  disabled = false,
  options,
  stepBy = "month",
}: {
  period: Period;
  months: PeriodOption[];
  onPeriod: (key: string, from?: string, to?: string) => void;
  /** The accessible name: what the period selects («Periodo de las citas»). */
  label?: string;
  allowAll?: boolean;
  customRules?: ResolveOptions;
  tz?: string;
  disabled?: boolean;
  /** The menu's presets when a screen has its own (fase-4: Hoy, Esta semana, Este mes, Mes pasado). */
  options?: PeriodOption[];
  /** "month" (every results screen): ‹ › step a calendar month. "window" (fase-4): a day steps a
   *  day, a week a week, a month a month. */
  stepBy?: "month" | "window";
}) {
  const today = localToday(new Date(), tz);
  const step = (dir: -1 | 1) => {
    if (stepBy === "window") return stepPeriodByWindow(period, months, dir, today);
    const key = stepPeriodKey(period, months, dir, today);
    return key ? { key } : null;
  };
  const prev = step(-1);
  const next = step(1);
  const days = period.window?.days ?? 0;
  const unit = stepBy !== "window" || period.kind === "month" ? "Mes" : days === 1 ? "Día" : days === 7 ? "Semana" : "Periodo";
  return (
    <StepperFilter
      label={label}
      value={period.controlLabel}
      prev={prev ? () => onPeriod(prev.key, prev.from, prev.to) : null}
      next={next ? () => onPeriod(next.key, next.from, next.to) : null}
      prevLabel={`${unit} anterior`}
      nextLabel={`${unit} siguiente`}
      disabled={disabled}
      menu={({ close }) => <PeriodMenu period={period} allowAll={allowAll} options={options} onPeriod={onPeriod} close={close} rules={customRules} today={today} />}
    />
  );
}

/**
 * ‹ value › — the period's shape, for any screen. The arrows step; the value opens `menu`. The
 * period of the metrics screens is `PeriodFilter`; a screen with its own calendar (Ocupación's año /
 * mes / semana / día) passes its own steps and menu, and looks the same.
 */
export function StepperFilter({
  label,
  value,
  prev,
  next,
  prevLabel = "Periodo anterior",
  nextLabel = "Periodo siguiente",
  menu,
  disabled = false,
  triggerClassName = "",
}: {
  label: string;
  value: string;
  prev: (() => void) | null;
  next: (() => void) | null;
  prevLabel?: string;
  nextLabel?: string;
  menu: (ctx: { close: () => void }) => ReactNode;
  disabled?: boolean;
  triggerClassName?: string;
}) {
  const arrow = "u-focus inline-flex w-[40px] shrink-0 items-center justify-center text-muted transition-colors hover:bg-subtle hover:text-foreground disabled:pointer-events-none disabled:opacity-35 motion-reduce:transition-none lg:w-[32px]";
  return (
    <div role="group" aria-label={label} className={`${FRAME} inline-flex items-stretch border-line-strong`} data-period-filter>
      <button type="button" className={`${arrow} rounded-l-sch-control`} aria-label={prevLabel} disabled={disabled || !prev} onClick={() => prev?.()}>
        <Chevron dir="left" />
      </button>
      <Popover
        label={label}
        contentWidth={232}
        sheetOnMobile
        renderTrigger={({ ref, open, toggle, controls }) => (
          <button
            ref={ref}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={controls}
            aria-label={`${label}: ${value}`}
            disabled={disabled}
            onClick={toggle}
            className={`${TRIGGER} min-w-[7.5rem] justify-center border-x border-line ${triggerClassName}`}
            data-period-trigger
          >
            <span className="truncate">{value}</span>
            <span className="text-faint">
              <Chevron dir="down" />
            </span>
          </button>
        )}
      >
        {({ close }) => <div className="flex flex-col gap-0.5">{menu({ close })}</div>}
      </Popover>
      <button type="button" className={`${arrow} rounded-r-sch-control`} aria-label={nextLabel} disabled={disabled || !next} onClick={() => next?.()}>
        <Chevron dir="right" />
      </button>
    </div>
  );
}

/** A divider between groups of a bar menu. */
export function MenuDivider() {
  return <div className="my-1 h-px bg-line" aria-hidden />;
}

const FIELD = "h-[40px] w-full rounded-lg border border-line-strong bg-surface px-2.5 text-[13px] text-foreground outline-none transition focus:border-foreground lg:h-[34px]";

function PeriodMenu({ period, allowAll, options, onPeriod, close, rules, today }: {
  period: Period;
  allowAll: boolean;
  options?: PeriodOption[];
  onPeriod: (key: string, from?: string, to?: string) => void;
  close: () => void;
  rules?: ResolveOptions;
  today: string;
}) {
  const [custom, setCustom] = useState(period.key === "custom");
  const [cf, setCf] = useState(period.customFrom);
  const [ct, setCt] = useState(period.customTo);
  const error = cf && ct ? customRangeError(cf, ct, today, rules) : null;
  // The two month presets are the same window as their month key: mark whichever names it.
  const thisMonth = today.slice(0, 7);
  const activeKey = period.kind === "month" && period.window?.fromDay.slice(0, 7) === thisMonth ? "this_month" : period.key;
  const lastMonth = (() => {
    const [y, m] = thisMonth.split("-").map(Number);
    return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
  })();
  const active = activeKey === lastMonth ? "last_month" : activeKey;
  return (
    <div className="flex flex-col gap-0.5" data-period-menu>
      {(options ?? periodMenuOptions({ allowAll })).map((o) => (
        <MenuItem key={o.key} active={active === o.key} onClick={() => { onPeriod(o.key); close(); }}>
          {o.label}
        </MenuItem>
      ))}
      <div className="my-1 h-px bg-line" />
      {!custom ? (
        <MenuItem active={period.key === "custom"} onClick={() => setCustom(true)}>
          Personalizado
        </MenuItem>
      ) : (
        <div className="flex flex-col gap-2 p-1.5">
          <span className="text-[13px] font-semibold text-foreground">Personalizado</span>
          <label className="flex flex-col gap-1 text-xs text-muted">
            Desde
            <input type="date" value={cf} max={rules?.customNotAfterToday ? today : undefined} onChange={(e) => setCf(e.target.value)} className={FIELD} />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted">
            Hasta
            <input type="date" value={ct} max={rules?.customNotAfterToday ? today : undefined} onChange={(e) => setCt(e.target.value)} className={FIELD} />
          </label>
          {error ? (
            <span className="text-xs leading-snug text-danger" aria-live="polite">
              {error}
            </span>
          ) : null}
          <button
            type="button"
            disabled={!cf || !ct || !!error}
            onClick={() => { onPeriod("custom", cf, ct); close(); }}
            className="u-focus inline-flex h-[40px] items-center justify-center rounded-lg bg-ink px-3 text-[13px] font-semibold text-ink-fg transition-colors hover:bg-ink-hover disabled:opacity-50 lg:h-[34px]"
          >
            Aplicar
          </button>
        </div>
      )}
    </div>
  );
}

export interface FilterOption {
  value: string;
  label: string;
}

/**
 * A compact dropdown of the bar. `value === defaultValue` → the trigger shows `label` (the filter's
 * name) quietly; any other value → the trigger shows that option's label with an ink border.
 */
export function FilterSelect({
  label,
  value,
  options,
  onChange,
  defaultValue = "",
  disabled = false,
  className = "",
}: {
  label: string;
  value: string;
  options: FilterOption[];
  onChange: (value: string) => void;
  defaultValue?: string;
  disabled?: boolean;
  className?: string;
}) {
  const current = options.find((o) => o.value === value) ?? options.find((o) => o.value === defaultValue) ?? null;
  const active = value !== defaultValue && current !== null;
  return (
    <Popover
      label={label}
      contentWidth={248}
      sheetOnMobile
      renderTrigger={({ ref, open, toggle, controls }) => (
        <button
          ref={ref}
          type="button"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={controls}
          aria-label={`${label}: ${current?.label ?? label}`}
          disabled={disabled}
          onClick={toggle}
          data-filter-select={label}
          data-active={active || undefined}
          className={`${FRAME} ${TRIGGER} ${active ? "border-foreground" : "border-line-strong text-muted hover:text-foreground"} disabled:cursor-not-allowed disabled:opacity-60 ${className}`}
        >
          <span className="truncate">{active ? current!.label : label}</span>
          <span className="text-faint">
            <Chevron dir="down" />
          </span>
        </button>
      )}
    >
      {({ close }) => (
        <div className="flex max-h-[60vh] flex-col gap-0.5 overflow-y-auto" role="group" aria-label={label}>
          {options.map((o) => (
            <MenuItem key={o.value || "__default"} active={o.value === value} onClick={() => { onChange(o.value); close(); }}>
              {o.label}
            </MenuItem>
          ))}
        </div>
      )}
    </Popover>
  );
}
