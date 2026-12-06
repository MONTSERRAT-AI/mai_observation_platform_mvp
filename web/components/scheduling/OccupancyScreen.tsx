"use client";

import { useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { FilterBar, FilterSelect, PeriodFilter, ResultsHeader } from "@/components/ui/FilterBar";
import { CardInfo, MetricInfo } from "@/components/ui/MetricInfo";
import { CompareTag } from "@/components/ui/CompareTag";
import { StaffAvatar } from "@/components/ficha/Avatars";
import { FichaDock } from "@/components/ficha/FichaDock";
import { comparePoints } from "@/lib/comparison";
import { fmtMoney } from "@/lib/campaignMetrics";
import type { OccupancyDayDetail, OccupancyScreenView, OccupancyTab } from "@/lib/occupancyScreen";
import {
  OCCUPANCY_STEPS,
  SITE_ID,
  calendarMonths,
  clockLabel,
  heatmapHours,
  hourLabel,
  hoursLabel,
  occupancyPercent,
  occupancyStep,
  type CalendarDay,
  type CalendarMonth,
  type TeamCard,
} from "@/lib/occupancyModel";
import { MESES, occupancyPeriodMenuOptions } from "@worker/metrics/period.js";
import { NoSitesState } from "./NoSitesState";

/**
 * fase-5 B — Ocupación (docs/ux/occupancy.md). Two tabs on one filter bar:
 *   «General»   how full each professional is: the team cards (the site first) and the occupancy
 *               calendar; a day opens its detail in the docked panel.
 *   «Avanzada»  the analysis: hours with appointments vs schedule, free hours in the next 7 days,
 *               the weekday × hour map and the per-professional detail.
 * Numbers and visuals only; every explanation is behind an ⓘ. All figures come from the server
 * (occupancyScreen.ts), sums of the metrics module's day rows.
 */

const CARD = "rounded-xl border border-line bg-surface shadow-[var(--shadow-card)]";
const H2 = "text-[0.9375rem] font-semibold tracking-[-0.01em] text-foreground";
const WEEKDAYS = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];
const WEEKDAYS_NARROW = ["L", "M", "X", "J", "V", "S", "D"];
const WEEKDAY_LONG = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];
const pctText = (p: number | null) => (p === null ? "—" : `${p} %`);
const of = (booked: number, avail: number) => `${hoursLabel(booked)} de ${hoursLabel(avail)}`;
const monthTitle = (ym: string) => {
  const t = `${MESES[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
  return t.charAt(0).toUpperCase() + t.slice(1);
};
const weekdayOf = (day: string) => (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
const dayTitle = (day: string) => {
  const t = `${WEEKDAY_LONG[weekdayOf(day)]} ${Number(day.slice(8))} de ${MESES[Number(day.slice(5, 7)) - 1]}`;
  return t.charAt(0).toUpperCase() + t.slice(1);
};

/** The screen itself — no router, so the layout test renders it as is. */
export function OccupancyScreen({
  view,
  pending = false,
  onPeriod,
  onPro,
  onSite,
  onTab,
  onRetry,
  loadDay,
}: {
  view: OccupancyScreenView;
  pending?: boolean;
  onPeriod: (key: string, from?: string, to?: string) => void;
  onPro: (id: string | null) => void;
  onSite: (id: string) => void;
  onTab: (tab: OccupancyTab) => void;
  onRetry: () => void;
  loadDay: (day: string) => Promise<OccupancyDayDetail | null>;
}) {
  const updated = `Actualizado ${new Intl.DateTimeFormat("es-CO", { timeZone: view.timezone, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(view.updatedAt))}`;
  const names = useMemo(() => new Map(view.professionals.map((p) => [p.id, p])), [view.professionals]);

  return (
    <main className="occ-scale mx-auto flex w-full min-w-0 max-w-[1160px] flex-col gap-4 pb-6" aria-label="Ocupación" aria-busy={pending} data-occupancy={view.tab}>
      <ResultsHeader
        title="Ocupación"
        updated={view.state === "normal" ? updated : null}
        filters={
          view.state === "no_sites" ? null : (
            <FilterBar>
              <PeriodFilter period={view.period} months={view.periodMonths} onPeriod={onPeriod} label="Periodo" tz={view.timezone} options={occupancyPeriodMenuOptions()} stepBy="window" disabled={pending} />
              {!view.isStaff && view.professionals.length ? (
                <FilterSelect
                  label="Profesional"
                  value={view.pro ?? ""}
                  defaultValue=""
                  options={[{ value: "", label: "Todo el equipo" }, ...view.professionals.map((p) => ({ value: p.id, label: p.name }))]}
                  onChange={(pro) => onPro(pro || null)}
                />
              ) : null}
              {view.sites.length > 1 ? <FilterSelect label="Sede" value={view.siteId ?? ""} defaultValue={view.sites[0].id} options={view.sites.map((s) => ({ value: s.id, label: s.name }))} onChange={onSite} /> : null}
            </FilterBar>
          )
        }
      />

      {view.state === "no_sites" ? (
        <section className={`${CARD} p-6`}>
          <NoSitesState clientId={view.clientId} canManageSites={view.canSites} reason="La ocupación se calcula a partir del horario de una sede." />
        </section>
      ) : view.state === "error" ? (
        <div role="status" className={`${CARD} flex flex-wrap items-center justify-between gap-3 p-4 text-sm text-foreground`}>
          <strong className="font-semibold">Cálculo no disponible</strong>
          <button type="button" onClick={onRetry} className="u-focus inline-flex h-[44px] items-center rounded-lg border border-line-strong px-4 text-[13px] font-semibold hover:bg-subtle lg:h-[36px]">
            Reintentar
          </button>
        </div>
      ) : (
        <>
          <Tabs tab={view.tab} onTab={onTab} />
          <div id="occ-tabpanel" role="tabpanel" aria-labelledby={`occ-tab-${view.tab}`} className="flex min-w-0 flex-col gap-4">
            {view.tab === "general" ? <General view={view} names={names} onPro={onPro} loadDay={loadDay} /> : <Advanced view={view} names={names} />}
          </div>
        </>
      )}
    </main>
  );
}

/* ──────────────────────────────────────────────────────────────── tabs ── */

const TABS: Array<[OccupancyTab, string]> = [
  ["general", "General"],
  ["avanzada", "Avanzada"],
];

function Tabs({ tab, onTab }: { tab: OccupancyTab; onTab: (t: OccupancyTab) => void }) {
  const key = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const next = e.key === "ArrowRight" ? (i + 1) % TABS.length : e.key === "ArrowLeft" ? (i - 1 + TABS.length) % TABS.length : e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    document.getElementById(`occ-tab-${TABS[next][0]}`)?.focus();
    onTab(TABS[next][0]);
  };
  return (
    <div role="tablist" aria-label="Vista" className="flex w-fit gap-0.5 rounded-lg bg-chip p-0.5" data-occ-tabs>
      {TABS.map(([t, label], i) => (
        <button
          key={t}
          id={`occ-tab-${t}`}
          type="button"
          role="tab"
          aria-selected={tab === t}
          aria-controls="occ-tabpanel"
          tabIndex={tab === t ? 0 : -1}
          onClick={() => tab !== t && onTab(t)}
          onKeyDown={(e) => key(e, i)}
          className={`u-focus h-[40px] rounded-md px-4 text-[13px] transition-colors motion-reduce:transition-none lg:h-[32px] ${tab === t ? "bg-surface font-semibold text-foreground shadow-[var(--shadow-card)]" : "font-medium text-muted hover:text-foreground"}`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/* ───────────────────────────────────────────────────────────── general ── */

type Names = Map<string, OccupancyScreenView["professionals"][number]>;

function General({ view, names, onPro, loadDay }: { view: OccupancyScreenView; names: Names; onPro: (id: string | null) => void; loadDay: OccupancyScreenViewLoad }) {
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ day: string; data: OccupancyDayDetail | null; state: "loading" | "ready" | "error" } | null>(null);
  const openDay = (day: string) => {
    setOpen(day);
    setDetail({ day, data: null, state: "loading" });
    loadDay(day).then(
      (data) => setDetail((cur) => (cur?.day === day ? { day, data, state: data ? "ready" : "error" } : cur)),
      () => setDetail((cur) => (cur?.day === day ? { day, data: null, state: "error" } : cur)),
    );
  };
  const close = () => {
    setOpen(null);
    setDetail(null);
  };
  return (
    <div className="flex min-w-0 gap-3">
      <div className="flex min-w-0 flex-1 flex-col gap-4">
        <Team view={view} names={names} onPro={onPro} />
        <Calendar view={view} open={open} onOpen={openDay} />
      </div>
      {open && detail ? (
        <FichaDock label={`Ocupación del ${dayTitle(open)}`} onClose={close}>
          <OccupancyDayDetailView view={view} names={names} detail={detail} onClose={close} />
        </FichaDock>
      ) : null}
    </div>
  );
}
type OccupancyScreenViewLoad = (day: string) => Promise<OccupancyDayDetail | null>;

function Team({ view, names, onPro }: { view: OccupancyScreenView; names: Names; onPro: (id: string | null) => void }) {
  const site = view.cards.find((c) => c.id === SITE_ID);
  return (
    <section aria-labelledby="occ-team-title" className="flex min-w-0 flex-col gap-2.5" data-occ-team>
      <div className="flex items-center gap-1">
        <h2 id="occ-team-title" className={H2}>
          Ocupación del equipo
        </h2>
        <MetricInfo id="ocupacion" period={view.period} detail={site ? `${of(site.bookedMin, site.availableMin)} con citas` : undefined} />
      </div>
      {view.cards.length === 0 ? (
        <div className={`${CARD} p-5 text-sm text-muted`}>Sin profesionales con agenda</div>
      ) : (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {view.cards.map((c) => (
            <TeamCardView key={c.id} card={c} view={view} name={c.id === SITE_ID ? "Toda la sede" : names.get(c.id)?.name ?? "Profesional"} staff={names.get(c.id) ?? null} onPick={() => (view.isStaff ? undefined : onPro(c.id === SITE_ID ? null : c.id))} />
          ))}
        </div>
      )}
    </section>
  );
}

function TeamCardView({ card, view, name, staff, onPick }: { card: TeamCard; view: OccupancyScreenView; name: string; staff: Names extends Map<string, infer V> ? V | null : never; onPick: () => void }) {
  const isSite = card.id === SITE_ID;
  const selected = isSite ? view.pro === null && !view.isStaff : view.pro === card.id;
  const dimmed = !isSite && view.pro !== null && !selected && !view.isStaff;
  const step = occupancyStep(card.pct);
  const compare = card.pct !== null && card.prevPct !== null ? comparePoints(card.pct, card.prevPct, view.period, `${card.prevPct} %`) : null;
  const body = (
    <>
      <span className="flex min-w-0 items-center gap-2 pr-7">
        {isSite ? <SiteGlyph /> : staff ? <StaffAvatar staff={staff} size="md" /> : null}
        <span className="truncate text-[13px] font-medium text-foreground" title={name}>
          {name}
        </span>
      </span>
      <strong className={`text-[1.75rem] font-semibold leading-none tracking-[-0.02em] tabular-nums lg:text-[2rem] ${card.pct === null ? "text-muted" : "text-foreground"}`} data-occ-card-value>
        {card.pct === null ? "Sin horario" : `${card.pct} %`}
      </strong>
      <span className="block h-1.5 w-full overflow-hidden rounded-full bg-[var(--meter-track)]" aria-hidden>
        {step ? <span className={`block h-full rounded-full occ-fill-${step}`} style={{ width: `${Math.max(2, Math.min(100, card.pct ?? 0))}%` }} /> : null}
      </span>
      <CompareTag view={compare} className="min-h-[1.25rem]" />
    </>
  );
  return (
    <div className={`relative min-w-0 ${dimmed ? "opacity-70" : ""}`} data-occ-card={card.id}>
      {view.isStaff ? (
        <div className={`${CARD} flex h-full flex-col gap-2.5 p-3.5`}>{body}</div>
      ) : (
        <button
          type="button"
          onClick={onPick}
          aria-pressed={selected}
          aria-label={`${name}: ${pctText(card.pct)}${selected ? "" : isSite ? ". Ver todo el equipo" : ". Filtrar por este profesional"}`}
          className={`${CARD} u-focus flex h-full w-full flex-col gap-2.5 p-3.5 text-left transition-colors hover:bg-subtle motion-reduce:transition-none ${selected ? "border-foreground ring-1 ring-foreground" : ""}`}
        >
          {body}
        </button>
      )}
      <span className="absolute right-1.5 top-2.5">
        <CardInfo title={name} align="right">
          {`${of(card.bookedMin, card.availableMin)} con citas en el periodo${card.prevPct !== null ? ` · periodo anterior: ${card.prevPct} %` : ""}.`}
        </CardInfo>
      </span>
    </div>
  );
}

function SiteGlyph() {
  return (
    <span aria-hidden className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-chip text-muted ring-1 ring-line">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
        <path d="M2.5 14V6.2L8 2.5l5.5 3.7V14M6.2 14v-3.6h3.6V14M1.5 14h13" />
      </svg>
    </span>
  );
}

/* ──────────────────────────────────────────────────────────── calendar ── */

function Legend() {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted" data-occ-legend>
      <span className="inline-flex items-center gap-1.5">
        <i className="occ-closed inline-block size-3 rounded-[3px]" aria-hidden />
        Cerrado
      </span>
      <span className="inline-flex items-center gap-1">
        <span>0 %</span>
        {OCCUPANCY_STEPS.map((s) => (
          <i key={s.step} className={`occ-fill-${s.step} inline-block h-3 w-4 rounded-[3px]`} title={s.label} aria-hidden />
        ))}
        <span>100 %</span>
      </span>
    </div>
  );
}

function Calendar({ view, open, onOpen }: { view: OccupancyScreenView; open: string | null; onOpen: (day: string) => void }) {
  const w = view.period.window!;
  const scope = useMemo(() => new Set(view.pro ? [view.pro] : view.professionals.map((p) => p.id)), [view.pro, view.professionals]);
  const months = useMemo(() => calendarMonths(w.fromDay, w.toDay, view.days, view.unavailable, scope, view.today), [w.fromDay, w.toDay, view.days, view.unavailable, scope, view.today]);
  return (
    <section aria-labelledby="occ-cal-title" className={`${CARD} flex min-w-0 flex-col gap-3 p-3 sm:p-4`} data-occ-calendar>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <h2 id="occ-cal-title" className={H2}>
          Calendario de ocupación
        </h2>
        <Legend />
      </div>
      {months.map((m) => (
        <Month key={m.key} month={m} title={months.length > 1 ? monthTitle(m.key) : null} open={open} onOpen={onOpen} />
      ))}
    </section>
  );
}

function Month({ month, title, open, onOpen }: { month: CalendarMonth; title: string | null; open: string | null; onOpen: (day: string) => void }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-occ-month={month.key}>
      {title ? <h3 className="text-[13px] font-semibold text-foreground">{title}</h3> : null}
      <div role="grid" aria-label={title ?? monthTitle(month.key)} className="grid grid-cols-7 gap-1 sm:gap-1.5">
        <div role="row" className="contents">
          {WEEKDAYS.map((d, i) => (
            <span key={d} role="columnheader" aria-label={WEEKDAY_LONG[i]} className="pb-0.5 text-center text-[11px] font-medium text-muted">
              <span className="sm:hidden">{WEEKDAYS_NARROW[i]}</span>
              <span className="hidden sm:inline">{d}</span>
            </span>
          ))}
        </div>
        {month.weeks.map((week, wi) => (
          <div role="row" className="contents" key={wi}>
            {week.map((cell, ci) => (
              <DayCell key={cell?.day ?? `e${wi}-${ci}`} cell={cell} open={open === cell?.day} onOpen={onOpen} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

const CELL = "relative flex h-11 min-w-0 flex-col justify-center sm:justify-between rounded-md p-1 text-left sm:h-[68px] sm:rounded-lg sm:p-1.5";

function DayCell({ cell, open, onOpen }: { cell: CalendarDay | null; open: boolean; onOpen: (day: string) => void }) {
  if (!cell) return <span role="gridcell" aria-hidden className={CELL} />;
  const label = `${dayTitle(cell.day)}: ${cell.state === "open" ? `${cell.pct} %, ${of(cell.bookedMin, cell.availableMin)}` : cell.state === "closed" ? "cerrado" : cell.state === "unavailable" ? "sin datos" : "fuera del periodo"}`;
  const today = cell.today ? "outline outline-2 outline-offset-1 outline-foreground" : "";
  if (cell.state === "outside") {
    return (
      <span role="gridcell" aria-label={label} className={`${CELL} ${today} text-faintest`} data-occ-day={cell.day} data-state="outside">
        <span className="text-[11px] tabular-nums">{cell.date}</span>
      </span>
    );
  }
  const paint = cell.state === "open" ? `occ-step-${cell.step}` : cell.state === "closed" ? "occ-closed" : "bg-chip text-muted";
  return (
    <span role="gridcell" className="contents">
      <button
        type="button"
        onClick={() => onOpen(cell.day)}
        aria-label={label}
        aria-pressed={open}
        className={`${CELL} ${paint} ${today} u-focus transition-shadow motion-reduce:transition-none ${open ? "ring-2 ring-foreground ring-offset-1 ring-offset-surface" : "hover:ring-1 hover:ring-line-strong"}`}
        data-occ-day={cell.day}
        data-state={cell.state}
        data-step={cell.step ?? undefined}
      >
        <span className="hidden text-[11px] font-medium tabular-nums opacity-80 sm:block">{cell.date}</span>
        <span className="self-center text-[12px] font-semibold tabular-nums sm:self-end sm:text-[15px]" data-occ-day-value>
          {cell.state === "open" ? `${cell.pct}%` : cell.state === "unavailable" ? "—" : <span className="sm:hidden">{cell.date}</span>}
        </span>
      </button>
    </span>
  );
}

/* ────────────────────────────────────────────────────────── day detail ── */

export function OccupancyDayDetailView({ view, names, detail, onClose }: { view: OccupancyScreenView; names: Names; detail: { day: string; data: OccupancyDayDetail | null; state: "loading" | "ready" | "error" }; onClose: () => void }) {
  const d = detail.data;
  const staff = (d?.staff ?? []).slice().sort((a, b) => (occupancyPercent(b) ?? -1) - (occupancyPercent(a) ?? -1));
  const total = staff.reduce((n, s) => ({ availableMin: n.availableMin + s.availableMin, bookedMin: n.bookedMin + s.bookedMin }), { availableMin: 0, bookedMin: 0 });
  const spans = staff.flatMap((s) => s.timeline?.shift ?? []);
  const lo = spans.length ? Math.floor(Math.min(...spans.map((x) => x.from)) / 60) * 60 : 9 * 60;
  const hi = spans.length ? Math.ceil(Math.max(...spans.map((x) => x.to)) / 60) * 60 : 18 * 60;
  // At most ~5 hour labels, evenly stepped; the last one only when it lands on the end.
  const stepH = Math.max(1, Math.ceil((hi - lo) / 60 / 5));
  const ticks = Array.from({ length: Math.floor((hi - lo) / 60 / stepH) + 1 }, (_, i) => lo + i * stepH * 60);
  const agenda = `/clients/${view.clientId}/scheduling/agenda?site=${encodeURIComponent(view.siteId ?? "")}&date=${detail.day}&view=day${view.pro ? `&staff=${encodeURIComponent(view.pro)}` : ""}`;
  const pos = (m: number) => `${((m - lo) / Math.max(1, hi - lo)) * 100}%`;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-occ-day-detail={detail.day}>
      <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="truncate text-[15px] font-semibold text-foreground">{dayTitle(detail.day)}</h2>
          {detail.state === "ready" ? (
            <p className="text-[13px] text-muted tabular-nums" data-occ-day-total>
              {total.availableMin ? `${occupancyPercent(total)} % · ${of(total.bookedMin, total.availableMin)}` : "Cerrado"}
            </p>
          ) : null}
        </div>
        <button type="button" onClick={onClose} aria-label="Cerrar" className="u-focus -mr-1 inline-flex size-9 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-subtle hover:text-foreground">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
        {detail.state === "loading" ? (
          <div role="status" aria-label="Cargando" className="flex flex-col gap-3">
            {[0, 1].map((i) => (
              <span key={i} className="h-12 animate-pulse rounded-lg bg-chip motion-reduce:animate-none" />
            ))}
          </div>
        ) : detail.state === "error" ? (
          <p className="text-sm text-muted">No disponible</p>
        ) : staff.length === 0 ? (
          <p className="text-sm text-muted">Sin horario</p>
        ) : (
          <>
            <ul className="flex flex-col gap-4" aria-label="Por profesional">
              {staff.map((s) => {
                const p = names.get(s.staffId);
                const pct = occupancyPercent(s);
                return (
                  <li key={s.staffId} className="flex flex-col gap-2" data-occ-day-staff={s.staffId}>
                    <div className="flex items-center gap-2">
                      {p ? <StaffAvatar staff={p} size="sm" /> : null}
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{p?.name ?? "Profesional"}</span>
                      <span className="text-[13px] font-semibold tabular-nums text-foreground">{pct === null ? "Sin horario" : `${pct} %`}</span>
                    </div>
                    <div className="occ-closed relative h-5 overflow-hidden rounded-md" role="img" aria-label={`${p?.name ?? "Profesional"}: ${of(s.bookedMin, s.availableMin)} con citas`}>
                      {(s.timeline?.shift ?? []).map((x, i) => (
                        <span key={`s${i}`} className="occ-free absolute inset-y-0" style={{ left: pos(x.from), width: `calc(${pos(x.to)} - ${pos(x.from)})` }} />
                      ))}
                      {(s.timeline?.booked ?? []).map((x, i) => (
                        <span key={`b${i}`} className="occ-fill-4 absolute inset-y-0 border-x border-surface" style={{ left: pos(x.from), width: `calc(${pos(x.to)} - ${pos(x.from)})` }} title={`${clockLabel(x.from)} – ${clockLabel(x.to)}`} />
                      ))}
                    </div>
                    <span className="text-[12px] tabular-nums text-muted">{of(s.bookedMin, s.availableMin)}</span>
                  </li>
                );
              })}
            </ul>
            <div className="relative h-4 text-[10.5px] text-muted tabular-nums" aria-hidden>
              {ticks.map((t, i) => (
                <span key={t} className="absolute top-0 whitespace-nowrap" style={{ left: pos(t), transform: i === 0 ? "none" : t === hi ? "translateX(-100%)" : "translateX(-50%)" }}>
                  {hourLabel(Math.floor(t / 60) % 24)}
                </span>
              ))}
            </div>
            <div className="flex gap-4 text-[11.5px] text-muted">
              <span className="inline-flex items-center gap-1.5">
                <i className="occ-fill-4 inline-block size-3 rounded-[3px]" aria-hidden />
                Con citas
              </span>
              <span className="inline-flex items-center gap-1.5">
                <i className="occ-free inline-block size-3 rounded-[3px]" aria-hidden />
                Libre
              </span>
              <span className="inline-flex items-center gap-1.5">
                <i className="occ-closed inline-block size-3 rounded-[3px]" aria-hidden />
                Sin horario
              </span>
            </div>
          </>
        )}
      </div>
      <div className="border-t border-line px-4 py-3">
        <a href={agenda} className="u-focus inline-flex h-[44px] w-full items-center justify-center rounded-lg border border-line-strong text-[13px] font-semibold text-foreground hover:bg-subtle lg:h-[36px]">
          Abrir en la agenda
        </a>
      </div>
    </div>
  );
}

/* ──────────────────────────────────────────────────────────── advanced ── */

function Advanced({ view, names }: { view: OccupancyScreenView; names: Names }) {
  const inScope = view.pro ? view.totals.filter((t) => t.staffId === view.pro) : view.totals;
  const site = inScope.reduce((n, t) => ({ availableMin: n.availableMin + t.availableMin, bookedMin: n.bookedMin + t.bookedMin }), { availableMin: 0, bookedMin: 0 });
  const rows = inScope.slice().sort((a, b) => (occupancyPercent(b) ?? -1) - (occupancyPercent(a) ?? -1));
  const showSite = !view.isStaff && !view.pro;
  const max = Math.max(1, ...rows.map((r) => r.availableMin));
  return (
    <>
      <div className="grid min-w-0 items-start gap-3 lg:grid-cols-2">
        <Section title="Horas con citas" info={<MetricInfo id="ocupacion" period={view.period} align="right" />} data="hours">
          <ul className="flex flex-col gap-3">
            {showSite ? <HoursRow name="Toda la sede" glyph={<SiteGlyph />} booked={site.bookedMin} avail={site.availableMin} scale={site.availableMin} strong /> : null}
            {rows.map((r) => {
              const p = names.get(r.staffId);
              return <HoursRow key={r.staffId} name={p?.name ?? "Profesional"} glyph={p ? <StaffAvatar staff={p} size="sm" /> : null} booked={r.bookedMin} avail={r.availableMin} scale={max} />;
            })}
          </ul>
        </Section>
        <FreeHours view={view} names={names} />
      </div>
      <Heatmap view={view} />
      <DetailTable view={view} names={names} rows={rows} site={showSite ? site : null} />
    </>
  );
}

function Section({ title, info, data, children, actions }: { title: string; info?: ReactNode; data: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className={`${CARD} flex min-w-0 flex-col gap-3 p-4`} data-occ-section={data} aria-label={title}>
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1">
          <h2 className={H2}>{title}</h2>
          {info}
        </span>
        {actions}
      </div>
      {children}
    </section>
  );
}

function HoursRow({ name, glyph, booked, avail, scale, strong = false }: { name: string; glyph: ReactNode; booked: number; avail: number; scale: number; strong?: boolean }) {
  const pct = occupancyPercent({ bookedMin: booked, availableMin: avail });
  const step = occupancyStep(pct);
  return (
    <li className="flex min-w-0 flex-col gap-1.5" data-occ-hours-row={name}>
      <div className="flex min-w-0 items-center gap-2">
        {glyph}
        <span className={`min-w-0 flex-1 truncate text-[13px] ${strong ? "font-semibold" : "font-medium"} text-foreground`}>{name}</span>
        <span className="shrink-0 text-[13px] tabular-nums text-foreground" data-occ-hours-value>
          {of(booked, avail)}
        </span>
      </div>
      <span className="relative block h-2 overflow-hidden rounded-full bg-[var(--meter-track)]" aria-hidden style={{ width: `${Math.max(8, (avail / Math.max(1, scale)) * 100)}%` }}>
        {step ? <span className={`absolute inset-y-0 left-0 rounded-full occ-fill-${step}`} style={{ width: `${Math.min(100, pct ?? 0)}%` }} /> : null}
      </span>
    </li>
  );
}

function FreeHours({ view, names }: { view: OccupancyScreenView; names: Names }) {
  const a = view.advanced;
  const rows = (a?.free ?? []).slice().sort((x, y) => y.freeMin - x.freeMin);
  const total = rows.reduce((n, r) => n + r.freeMin, 0);
  const max = Math.max(1, ...rows.map((r) => r.freeMin));
  const agenda = (staff?: string) => `/clients/${view.clientId}/scheduling/agenda?site=${encodeURIComponent(view.siteId ?? "")}&view=week${staff ? `&staff=${encodeURIComponent(staff)}` : ""}`;
  return (
    <Section
      title="Horas libres próximos 7 días"
      info={<MetricInfo id="horas_libres" align="right" />}
      data="free"
      actions={
        <a href={agenda(view.pro ?? undefined)} className="u-focus shrink-0 rounded-md px-1.5 py-1 text-[13px] font-medium text-muted underline-offset-2 hover:text-foreground hover:underline">
          Abrir agenda
        </a>
      }
    >
      {!a ? (
        <p className="text-sm text-muted">Cálculo no disponible</p>
      ) : (
        <>
          <strong className="text-[1.75rem] font-semibold leading-none tracking-[-0.02em] tabular-nums text-foreground" data-occ-free-total>
            {hoursLabel(total)}
          </strong>
          <ul className="flex flex-col gap-2.5">
            {rows.map((r) => {
              const p = names.get(r.staffId);
              return (
                <li key={r.staffId} className="grid grid-cols-[minmax(0,9rem)_1fr_auto] items-center gap-2.5" data-occ-free-row={r.staffId}>
                  <span className="flex min-w-0 items-center gap-2">
                    {p ? <StaffAvatar staff={p} size="sm" /> : null}
                    <span className="truncate text-[13px] font-medium text-foreground">{p?.name ?? "Profesional"}</span>
                  </span>
                  <span className="block h-2 overflow-hidden rounded-full bg-[var(--meter-track)]" aria-hidden>
                    <span className="block h-full rounded-full bg-[var(--meter-fill)]" style={{ width: `${(r.freeMin / max) * 100}%` }} />
                  </span>
                  <span className="w-12 text-right text-[13px] tabular-nums text-foreground">{hoursLabel(r.freeMin)}</span>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Section>
  );
}

function Heatmap({ view }: { view: OccupancyScreenView }) {
  const grid = view.advanced?.heatmap?.grid ?? null;
  const hours = grid ? heatmapHours(grid) : [];
  return (
    <Section title="Ocupación por día y hora" info={<MetricInfo id="ocupacion" period={view.period} align="right" />} data="heatmap" actions={<Legend />}>
      {!grid ? (
        <p className="text-sm text-muted">Cálculo no disponible</p>
      ) : hours.length === 0 ? (
        <p className="text-sm text-muted">Sin horario</p>
      ) : (
        <div className="-mx-1 overflow-x-auto px-1 pb-1">
          <table className="w-full min-w-[560px] border-separate border-spacing-1 text-[11px]" data-occ-heatmap>
            <thead>
              <tr>
                <th scope="col" className="w-10" />
                {hours.map((h) => (
                  <th key={h} scope="col" className="whitespace-nowrap px-0.5 text-center font-medium text-muted">
                    {hourLabel(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {WEEKDAYS.map((d, di) => (
                <tr key={d}>
                  <th scope="row" className="pr-1 text-left font-medium text-muted">
                    {d}
                  </th>
                  {hours.map((h) => {
                    const c = grid[di][h];
                    const pct = occupancyPercent(c);
                    const step = occupancyStep(pct);
                    const label = `${WEEKDAY_LONG[di]}, ${hourLabel(h)}: ${pct === null ? "sin horario" : `${pct} %, ${Math.round(c.bookedMin)} de ${Math.round(c.availableMin)} min`}`;
                    return (
                      <td key={h} title={label} aria-label={label} className={`h-8 rounded-[5px] text-center font-semibold tabular-nums ${step ? `occ-step-${step}` : "occ-closed"}`} data-occ-cell={`${di}-${h}`}>
                        {pct === null ? "" : pct}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

function DetailTable({ view, names, rows, site }: { view: OccupancyScreenView; names: Names; rows: OccupancyScreenView["totals"]; site: { availableMin: number; bookedMin: number } | null }) {
  const money = view.canMoney;
  const all = view.pro ? view.totals.filter((t) => t.staffId === view.pro) : view.totals;
  const sum = (k: "attendedMin" | "noShowMin" | "outsideMin") => all.reduce((n, t) => n + t[k], 0);
  const collected = all.reduce((n, t) => n + (t.collected ?? 0), 0);
  const perHour = (c: number, avail: number) => (avail > 0 ? fmtMoney(Math.round(c / (avail / 60))) : "—");
  const TH = "whitespace-nowrap px-2.5 py-2 text-right text-[12px] font-medium text-muted first:text-left";
  const TD = "whitespace-nowrap px-2.5 py-2 text-right tabular-nums text-foreground first:text-left";
  return (
    <Section title="Detalle por profesional" data="detail" info={<CardInfo title="Detalle por profesional" align="right">Horario y tiempo de servicio de las citas del periodo. Atendido y no llegó son parte del tiempo con citas; fuera de horario no cuenta en la ocupación.</CardInfo>}>
      <div className="-mx-4 overflow-x-auto px-4">
        <table className="w-full min-w-[560px] border-collapse text-[13px]" data-occ-detail>
          <thead>
            <tr className="border-b border-line">
              <th scope="col" className={TH}>Profesional</th>
              <th scope="col" className={TH}>Horario</th>
              <th scope="col" className={TH}>Con citas</th>
              <th scope="col" className={TH}>Atendido</th>
              <th scope="col" className={TH}>No llegó</th>
              <th scope="col" className={TH}>Fuera de horario</th>
              {money ? <th scope="col" className={TH}>Cobrado por quien cobró</th> : null}
              {money ? <th scope="col" className={TH}>Cobrado por hora</th> : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.staffId} className="border-b border-line-row" data-occ-detail-row={r.staffId}>
                <td className={`${TD} max-w-[12rem] truncate font-medium`}>{names.get(r.staffId)?.name ?? "Profesional"}</td>
                <td className={TD}>{hoursLabel(r.availableMin)}</td>
                <td className={TD}>{hoursLabel(r.bookedMin)}</td>
                <td className={TD}>{hoursLabel(r.attendedMin)}</td>
                <td className={TD}>{hoursLabel(r.noShowMin)}</td>
                <td className={TD}>{hoursLabel(r.outsideMin)}</td>
                {money ? <td className={TD}>{fmtMoney(r.collected ?? 0)}</td> : null}
                {money ? <td className={TD}>{perHour(r.collected ?? 0, r.availableMin)}</td> : null}
              </tr>
            ))}
          </tbody>
          {site ? (
            <tfoot>
              <tr data-occ-detail-row="site">
                <td className={`${TD} font-semibold`}>Toda la sede</td>
                <td className={`${TD} font-semibold`}>{hoursLabel(site.availableMin)}</td>
                <td className={`${TD} font-semibold`}>{hoursLabel(site.bookedMin)}</td>
                <td className={`${TD} font-semibold`}>{hoursLabel(sum("attendedMin"))}</td>
                <td className={`${TD} font-semibold`}>{hoursLabel(sum("noShowMin"))}</td>
                <td className={`${TD} font-semibold`}>{hoursLabel(sum("outsideMin"))}</td>
                {money ? <td className={`${TD} font-semibold`}>{fmtMoney(collected)}</td> : null}
                {money ? <td className={`${TD} font-semibold`}>{perHour(collected, site.availableMin)}</td> : null}
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
    </Section>
  );
}
