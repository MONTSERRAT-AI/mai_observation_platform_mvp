"use client";

import { useState, useTransition, type KeyboardEvent } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { FilterBar, FilterSelect, PeriodFilter, ResultsHeader } from "@/components/ui/FilterBar";
import { MetricInfo } from "@/components/ui/MetricInfo";
import { CompareTag } from "@/components/ui/CompareTag";
import { compareTag, comparePoints } from "@/lib/comparison";
import { fmtMoney } from "@/lib/campaignMetrics";
import type { PerformanceView } from "@/lib/performanceData";
import { serviceColorClass } from "@/lib/serviceColor";
import { MES_ABBR, localToday, professionalPeriodMenuOptions } from "@worker/metrics/period.js";
import { METRICS, type MetricId } from "@worker/metrics/dictionary.js";
import type { PerformanceBucket, PerformanceGranularity, PerformanceTotals } from "@worker/metrics/performance.js";

/**
 * fase-4 — the professional's dashboard (docs/data/metrics.md §2.5, docs/ux/filters.md). One panel
 * for «Mi rendimiento» (own mode) and «Rendimiento por profesional» (team mode); the server decided
 * which, and what the payload holds. Numbers first: four tiles (value + comparison; the rest in ⓘ),
 * the chart, the services in their Agenda colours, and for the owner the team. No sentences.
 */

type ChartMetric = "cobrado" | "atendidas";
const WEEKDAY = ["lun", "mar", "mié", "jue", "vie", "sáb", "dom"];
const isoWeekday = (day: string) => {
  const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
  return wd === 0 ? 7 : wd;
};
const dayNum = (day: string) => Number(day.slice(8, 10));
const monthAbbr = (day: string) => MES_ABBR[Number(day.slice(5, 7)) - 1];
const dayLabel = (day: string) => `${WEEKDAY[isoWeekday(day) - 1]} ${dayNum(day)} ${monthAbbr(day)}`;
const bucketLabel = (b: PerformanceBucket) =>
  b.fromDay === b.toDay ? dayLabel(b.fromDay) : `${dayNum(b.fromDay)}${monthAbbr(b.fromDay) !== monthAbbr(b.toDay) ? ` ${monthAbbr(b.fromDay)}` : ""}–${dayNum(b.toDay)} ${monthAbbr(b.toDay)}`;
const count = (n: number) => new Intl.NumberFormat("es-CO").format(n);
const hours = (min: number) => `${new Intl.NumberFormat("es-CO", { maximumFractionDigits: 1 }).format(min / 60)} h`;
const atendidasLabel = (n: number) => `${count(n)} ${n === 1 ? "atendida" : "atendidas"}`;

const CARD = "rounded-xl border border-line bg-surface shadow-[var(--shadow-card)]";
const H2 = "text-[0.9375rem] font-semibold tracking-[-0.01em] text-foreground";

/** The routed screen: URL params in, router pushes out. */
export function PerformancePanel({ view }: { view: PerformanceView }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const [pending, startTransition] = useTransition();
  const nav = (patch: Record<string, string | null | undefined>, scroll = false) => {
    const p = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === undefined || v === "") p.delete(k);
      else p.set(k, v);
    }
    startTransition(() => router.push(p.size ? `${pathname}?${p}` : pathname, { scroll }));
  };
  return (
    <PerformanceDashboard
      view={view}
      pending={pending}
      onPeriod={(key, from, to) => nav({ period: key === view.defaultPeriodKey ? null : key, from: key === "custom" ? from : null, to: key === "custom" ? to : null })}
      onPro={(pro, scroll) => nav({ pro }, scroll)}
      onRetry={() => startTransition(() => router.refresh())}
    />
  );
}

/** The dashboard itself — no router, so the layout test renders it as is. */
export function PerformanceDashboard({ view, pending = false, onPeriod, onPro, onRetry }: {
  view: PerformanceView;
  pending?: boolean;
  onPeriod: (key: string, from?: string, to?: string) => void;
  onPro: (id: string, scroll: boolean) => void;
  onRetry: () => void;
}) {
  const team = view.mode === "team";
  const updated = `Actualizado ${new Intl.DateTimeFormat("es-CO", { timeZone: view.timezone, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(view.asOf))}`;

  return (
    <main className="mx-auto flex w-full min-w-0 max-w-[1160px] flex-col gap-4 pb-6" aria-label={team ? "Rendimiento por profesional" : "Mi rendimiento"} aria-busy={pending} data-performance={view.mode}>
      <ResultsHeader
        title={team ? "Rendimiento por profesional" : "Mi rendimiento"}
        updated={view.state === "normal" ? updated : null}
        filters={
          <FilterBar>
            <PeriodFilter
              period={view.period}
              months={view.periodMonths}
              onPeriod={onPeriod}
              label="Periodo"
              tz={view.timezone}
              options={professionalPeriodMenuOptions()}
              stepBy="window"
            />
            {team && view.professionals.length ? (
              <FilterSelect
                label="Profesional"
                value={view.selected?.id ?? ""}
                defaultValue="__none"
                options={view.professionals.map((p) => ({ value: p.id, label: p.name }))}
                onChange={(pro) => onPro(pro, false)}
              />
            ) : null}
          </FilterBar>
        }
      />

      {view.state === "error" ? (
        <div role="status" className={`${CARD} flex flex-wrap items-center justify-between gap-3 p-4 text-sm text-foreground`}>
          <strong className="font-semibold">Cálculo no disponible</strong>
          <button type="button" onClick={onRetry} className="u-focus inline-flex h-[44px] items-center rounded-lg border border-line-strong px-4 text-[13px] font-semibold hover:bg-subtle lg:h-[36px]">
            Reintentar
          </button>
        </div>
      ) : view.state === "no_professionals" || !view.totals ? (
        <div className={`${CARD} p-6 text-sm text-muted`}>Sin profesionales con agenda</div>
      ) : (
        <>
          <Tiles view={view} totals={view.totals} previous={view.previous} />
          <div className="grid min-w-0 items-start gap-3 lg:grid-cols-3">
            <Chart key={`${view.period.key}-${view.period.window?.fromDay}-${view.selected?.id}`} view={view} />
            <Services view={view} />
          </div>
          {view.team ? <Team view={view} onPick={(pro) => onPro(pro, true)} /> : null}
        </>
      )}
    </main>
  );
}

/* ─────────────────────────────────────────────────────────────── tiles ── */

function Tiles({ view, totals: t, previous: p }: { view: PerformanceView; totals: PerformanceTotals; previous: PerformanceTotals | null }) {
  const period = view.period;
  const money = (n: number) => fmtMoney(n);
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-tiles>
      <Tile
        metric="cobrado_servicios"
        view={view}
        value={fmtMoney(t.cobrado)}
        compare={compareTag(t.cobrado, p?.cobrado, period, money)}
        detail={view.incomplete ? "Parcial: hay cobros sin desglosar por servicio" : `${atendidasLabel(t.atendidas)} · ${count(t.paidVisits)} cobradas`}
      />
      <Tile
        metric="atendidas"
        view={view}
        value={count(t.atendidas)}
        compare={compareTag(t.atendidas, p?.atendidas, period, count)}
        detail={`${count(t.citas)} citas · ${count(t.noLlegaron)} no llegaron · ${count(t.sinCerrar)} sin cerrar · ${count(t.proximas)} próximas`}
      />
      <Tile
        metric="ocupacion"
        view={view}
        value={t.ocupacion === null ? null : `${t.ocupacion} %`}
        empty="Sin horario"
        compare={t.ocupacion !== null && p?.ocupacion != null ? comparePoints(t.ocupacion, p.ocupacion, period, `${p.ocupacion} %`) : null}
        detail={`${hours(t.bookedMin)} con citas de ${hours(t.availableMin)} de horario`}
      />
      <Tile
        metric="ticket_promedio"
        view={view}
        value={t.ticket === null ? null : fmtMoney(t.ticket)}
        empty="Sin cobros"
        compare={t.ticket !== null ? compareTag(t.ticket, p?.ticket ?? null, period, money) : null}
        detail={`${count(t.paidVisits)} citas cobradas`}
      />
    </div>
  );
}

function Tile({ metric, view, value, empty, compare, detail }: { metric: MetricId; view: PerformanceView; value: string | null; empty?: string; compare: ReturnType<typeof compareTag>; detail: string }) {
  return (
    <div className={`${CARD} flex min-h-[104px] min-w-0 flex-col gap-1 p-3.5 lg:p-4`} data-tile={metric}>
      <span className="flex min-w-0 items-start gap-1 text-[13px] text-muted">
        <span className="line-clamp-2 min-h-[2.5em] leading-[1.25] sm:min-h-0">{METRICS[metric].label}</span>
        <MetricInfo id={metric} period={view.period} detail={detail} />
      </span>
      {value === null ? (
        <strong className="text-[1.0625rem] font-semibold leading-tight text-muted">{empty}</strong>
      ) : (
        <strong className="truncate text-[1.5rem] font-semibold leading-tight tracking-[-0.02em] text-foreground tabular-nums lg:text-[1.875rem]" data-tile-value>
          {value}
        </strong>
      )}
      <CompareTag view={compare} className="mt-auto" />
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────── chart ── */

function Chart({ view }: { view: PerformanceView }) {
  const grans = view.granularities;
  const [gran, setGran] = useState<PerformanceGranularity>(grans[0] ?? "day");
  const [metric, setMetric] = useState<ChartMetric>("cobrado");
  const buckets = gran === "week" ? view.weeks : view.days;
  const today = localToday(new Date(), view.timezone);
  const value = (b: PerformanceBucket) => (metric === "cobrado" ? b.cobrado : b.atendidas);
  const max = Math.max(1, ...buckets.map(value));
  const todayIdx = buckets.findIndex((b) => b.fromDay <= today && today <= b.toDay);
  const lastWithData = buckets.reduce((acc, b, i) => (b.cobrado || b.atendidas ? i : acc), -1);
  const [active, setActive] = useState(todayIdx >= 0 ? todayIdx : lastWithData >= 0 ? lastWithData : buckets.length - 1);
  const a = buckets[Math.min(active, buckets.length - 1)];

  if (grans.length === 0) return <ChartToday view={view} />;

  const move = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? buckets.length - 1 : null;
    if (next === null || next < 0 || next >= buckets.length) return;
    e.preventDefault();
    setActive(next);
    (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  };
  const showLabel = (b: PerformanceBucket, i: number) => gran === "week" || buckets.length <= 7 || i === 0 || isoWeekday(b.fromDay) === 1;
  const fmt = (n: number) => (metric === "cobrado" ? fmtMoney(n) : count(n));

  return (
    <section className={`${CARD} flex min-w-0 flex-col gap-3 p-3.5 lg:col-span-2 lg:p-4`} aria-label="Rendimiento" data-chart={gran}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className={H2}>Rendimiento</h2>
        <div className="flex flex-wrap gap-2">
          <Segmented label="Medida" value={metric} onChange={setMetric} options={[{ value: "cobrado", label: "Cobrado" }, { value: "atendidas", label: "Atendidas" }]} />
          {grans.length > 1 ? <Segmented label="Agrupar" value={gran} onChange={(g) => { setGran(g); setActive(0); }} options={[{ value: "day", label: "Días" }, { value: "week", label: "Semanas" }]} /> : null}
        </div>
      </div>
      <div className="flex min-h-[1.25rem] flex-wrap items-baseline gap-x-2 text-[13px] tabular-nums" aria-live="polite" data-readout>
        {a ? (
          <>
            <span className="text-muted">{bucketLabel(a)}</span>
            <strong className={metric === "cobrado" ? "font-semibold text-foreground" : "font-normal text-muted"}>{fmtMoney(a.cobrado)}</strong>
            <span className={metric === "atendidas" ? "font-semibold text-foreground" : "text-muted"}>{atendidasLabel(a.atendidas)}</span>
          </>
        ) : null}
      </div>
      <div className="relative">
        <span className="pointer-events-none absolute right-0 top-0 -translate-y-full pb-0.5 text-[11px] text-faint tabular-nums" aria-hidden>
          {fmt(max)}
        </span>
        <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-line" aria-hidden />
        <div role="group" aria-label={`${METRICS[metric === "cobrado" ? "cobrado_servicios" : "atendidas"].label} por ${gran === "week" ? "semana" : "día"}`} className="flex h-[148px] items-end gap-[2px] lg:h-[180px]">
          {buckets.map((b, i) => {
            const v = value(b);
            const on = i === active;
            return (
              <button
                key={b.fromDay}
                type="button"
                tabIndex={on ? 0 : -1}
                aria-pressed={on}
                aria-label={`${bucketLabel(b)}: ${fmtMoney(b.cobrado)}, ${atendidasLabel(b.atendidas)}`}
                onClick={() => setActive(i)}
                onMouseEnter={() => setActive(i)}
                onFocus={() => setActive(i)}
                onKeyDown={(e) => move(e, i)}
                className="u-focus group flex h-full min-w-0 flex-1 items-end rounded-[4px]"
                data-bar={b.fromDay}
              >
                <span
                  className={`block w-full rounded-t-[4px] transition-colors motion-reduce:transition-none ${v ? (on ? "bg-ink" : "bg-meter-fill group-hover:bg-ink-hover") : on ? "bg-line-strong" : "bg-meter-track"}`}
                  style={{ height: v ? `max(3px, ${(v / max) * 100}%)` : "2px" }}
                />
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex gap-[2px] text-[11px] leading-tight text-faint tabular-nums" aria-hidden>
        {buckets.map((b, i) => (
          <span key={b.fromDay} className={`flex min-w-0 flex-1 flex-col items-center ${i === active ? "text-foreground" : ""}`}>
            <span className="whitespace-nowrap">{showLabel(b, i) ? (gran === "week" ? `${dayNum(b.fromDay)}–${dayNum(b.toDay)}` : buckets.length <= 7 ? WEEKDAY[isoWeekday(b.fromDay) - 1] : dayNum(b.fromDay)) : ""}</span>
            {buckets.length <= 7 && gran === "day" ? <span>{dayNum(b.fromDay)}</span> : null}
            <span className={`mt-0.5 size-1 rounded-full ${i === todayIdx ? "bg-brand" : "bg-transparent"}`} />
          </span>
        ))}
      </div>
    </section>
  );
}

/** One day has no chart: its numbers already are the tiles. The slot shows the day's split instead. */
function ChartToday({ view }: { view: PerformanceView }) {
  const t = view.totals!;
  const parts = [
    { label: "Atendidas", n: t.atendidas, cls: "bg-ink" },
    { label: "Próximas", n: t.proximas, cls: "bg-meter-fill" },
    { label: "Sin cerrar", n: t.sinCerrar, cls: "bg-warn-rule" },
    { label: "No llegaron", n: t.noLlegaron, cls: "bg-danger" },
  ];
  const total = Math.max(1, parts.reduce((n, p) => n + p.n, 0));
  return (
    <section className={`${CARD} flex min-w-0 flex-col gap-3 p-3.5 lg:col-span-2 lg:p-4`} aria-label="Citas del día" data-chart="today">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className={H2}>Citas del día</h2>
        <span className="text-[1.5rem] font-semibold tabular-nums text-foreground">{count(t.citas)}</span>
      </div>
      <div className="flex h-2.5 gap-[2px] overflow-hidden rounded-full bg-meter-track" aria-hidden>
        {parts.filter((p) => p.n).map((p) => (
          <span key={p.label} className={`${p.cls} h-full`} style={{ width: `${(p.n / total) * 100}%` }} />
        ))}
      </div>
      <ul className="grid grid-cols-2 gap-x-4 gap-y-2 text-[13px] sm:grid-cols-4">
        {parts.map((p) => (
          <li key={p.label} className="flex items-center gap-2">
            <span className={`size-2 shrink-0 rounded-full ${p.cls}`} aria-hidden />
            <span className="text-muted">{p.label}</span>
            <strong className="ml-auto font-semibold tabular-nums text-foreground sm:ml-0">{count(p.n)}</strong>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<{ value: T; label: string }>; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded-lg bg-subtle p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={`u-focus inline-flex h-[40px] items-center rounded-md px-3 text-[13px] font-medium transition-colors motion-reduce:transition-none lg:h-[30px] ${value === o.value ? "bg-surface text-foreground shadow-[var(--shadow-card)]" : "text-muted hover:text-foreground"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* ──────────────────────────────────────────────────────────── services ── */

const SERVICES_SHOWN = 6;

function Services({ view }: { view: PerformanceView }) {
  const rows = view.services;
  const [all, setAll] = useState(false);
  const byMoney = rows.some((r) => r.cobrado > 0);
  const max = Math.max(1, ...rows.map((r) => (byMoney ? r.cobrado : r.atendidas)));
  return (
    <section className={`${CARD} flex min-w-0 flex-col gap-3 p-3.5 lg:p-4`} aria-label="Por servicio" data-services>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_5.75rem] items-baseline gap-x-3">
        <h2 className={H2}>Por servicio</h2>
        <span className="text-right text-[11px] text-faint">Atendidas</span>
        <span className="text-right text-[11px] text-faint">Cobrado</span>
      </div>
      {rows.length === 0 ? (
        <p className="py-6 text-center text-[13px] text-muted">Sin servicios</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {(all ? rows : rows.slice(0, SERVICES_SHOWN)).map((r) => (
            <li key={r.serviceId} className={`${serviceColorClass(r.colorKey)} grid grid-cols-[minmax(0,1fr)_auto_5.75rem] items-center gap-x-3 gap-y-1.5`} data-service={r.serviceId}>
              <span className="flex min-w-0 items-center gap-2 text-[13px] text-foreground">
                <span className="size-2.5 shrink-0 rounded-full bg-[var(--svc-dot)]" aria-hidden />
                <span className="truncate">{r.name}</span>
              </span>
              <span className="text-right text-[13px] text-muted tabular-nums">{count(r.atendidas)}</span>
              <strong className="text-right text-[13px] font-semibold text-foreground tabular-nums">{fmtMoney(r.cobrado)}</strong>
              <span className="col-span-3 h-1.5 overflow-hidden rounded-full bg-meter-track" aria-hidden>
                <span className="block h-full rounded-full bg-[var(--svc-dot)]" style={{ width: `${((byMoney ? r.cobrado : r.atendidas) / max) * 100}%` }} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {rows.length > SERVICES_SHOWN ? (
        <button type="button" aria-expanded={all} onClick={() => setAll((v) => !v)} className="u-focus -mx-1 inline-flex h-[44px] items-center self-start rounded-lg px-1 text-[13px] font-medium text-muted hover:text-foreground lg:h-[32px]" data-services-toggle>
          {all ? "Ver menos" : `Ver los ${rows.length}`}
        </button>
      ) : null}
    </section>
  );
}

/* ──────────────────────────────────────────────────────────────── team ── */

function Team({ view, onPick }: { view: PerformanceView; onPick: (id: string) => void }) {
  const t = view.team!;
  const cell = "px-3 py-2.5 text-right tabular-nums";
  const pct = (n: number | null) => (n === null ? "—" : `${n} %`);
  return (
    <section className={`${CARD} min-w-0 overflow-hidden`} aria-label="Equipo" data-team>
      <h2 className={`${H2} px-3.5 pt-3.5 lg:px-4 lg:pt-4`}>Equipo</h2>
      <div className="overflow-x-auto">
        <table className="mt-2 w-full table-fixed border-collapse text-[13px]">
          <colgroup>
            <col />
            <col className="w-[6.5rem] sm:w-[8rem]" />
            <col className="w-[4.75rem] sm:w-[6.5rem]" />
            <col className="w-[5rem] sm:w-[6.5rem]" />
            <col className="hidden w-[8rem] sm:table-column" />
          </colgroup>
          <thead>
            <tr className="border-b border-line text-[11px] text-faint">
              <th scope="col" className="px-3 py-2 text-left font-medium lg:pl-4">Profesional</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Cobrado</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Atendidas</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Ocupación</th>
              <th scope="col" className="hidden px-3 py-2 text-right font-medium sm:table-cell lg:pr-4">Ticket</th>
            </tr>
          </thead>
          <tbody>
            {t.rows.map((r) => {
              const on = r.staffId === view.selected?.id;
              return (
                <tr key={r.staffId} className={`border-b border-line-row ${on ? "bg-subtle" : ""}`} data-team-row={r.staffId}>
                  <th scope="row" className="p-0 text-left font-normal">
                    <button type="button" aria-current={on || undefined} onClick={() => onPick(r.staffId)} className={`u-focus flex min-h-[44px] w-full items-center px-3 text-left text-foreground hover:underline lg:min-h-[40px] lg:pl-4 ${on ? "font-semibold" : ""}`}>
                      <span className="truncate">{r.name}</span>
                    </button>
                  </th>
                  <td className={`${cell} font-semibold text-foreground`}>{fmtMoney(r.totals.cobrado)}</td>
                  <td className={`${cell} text-foreground`}>{count(r.totals.atendidas)}</td>
                  <td className={`${cell} text-foreground`}>{pct(r.totals.ocupacion)}</td>
                  <td className={`${cell} hidden text-muted sm:table-cell lg:pr-4`}>{r.totals.ticket === null ? "—" : fmtMoney(r.totals.ticket)}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="text-foreground" data-team-total>
              <th scope="row" className="px-3 py-2.5 text-left font-semibold lg:pl-4">Total</th>
              <td className={`${cell} font-semibold`}>{fmtMoney(t.total.cobrado)}</td>
              <td className={`${cell} font-semibold`}>{count(t.total.atendidas)}</td>
              <td className={`${cell} font-semibold`}>{pct(t.total.ocupacion)}</td>
              <td className={`${cell} hidden font-semibold sm:table-cell lg:pr-4`}>{t.total.ticket === null ? "—" : fmtMoney(t.total.ticket)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}
