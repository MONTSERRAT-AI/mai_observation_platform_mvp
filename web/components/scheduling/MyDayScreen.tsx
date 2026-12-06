"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { MetricInfo } from "@/components/ui/MetricInfo";
import { UpdatedLine } from "@/components/ui/FilterBar";
import { fmtMoney } from "@/lib/campaignMetrics";
import { fmtTime } from "@/lib/siteCalendar";
import { serviceColorClass } from "@/lib/serviceColor";
import { completeLabel, myDayStateOf, nextActions, planMyDay } from "@/lib/myDay";
import type { MyDayAppt, MyDayView } from "@/lib/myDayData";
import { METRICS, type MetricId } from "@worker/metrics/dictionary.js";
import type { PerformanceTotals } from "@worker/metrics/performance.js";
import type { Appt } from "./AgendaView";
import { StateTag } from "./agenda/StateTag";
import { stateTagOf } from "./agenda/status";

/**
 * fase-4b — «Mi día», the screen itself (docs/ux/my-day.md). No router, no fetching, no actions:
 * the live host (MyDayPanel) passes the view, the clock and the callbacks, and the layout test
 * renders it as is. Phone first, always today:
 *   1. three tiles — Cobrado en servicios, Atendidas, Próximas — value only; the same weekday last
 *      week lives in ⓘ;
 *   2. the NEXT appointment, prominent: time, client, service colour; «Completar…» once it started;
 *   3. the day's list in time order, «Sin cerrar» first in amber with Completar · Inasistencia
 *      inline; a row opens the appointment's ficha (the Agenda's, `?appt=`).
 */

const CARD = "rounded-xl border border-line bg-surface shadow-[var(--shadow-card)]";
const H2 = "text-[0.9375rem] font-semibold tracking-[-0.01em] text-foreground";
const BTN =
  "u-focus inline-flex h-[44px] min-w-0 items-center justify-center rounded-lg px-4 text-center text-[14px] font-semibold leading-tight transition-colors motion-reduce:transition-none disabled:opacity-50 lg:h-[38px] lg:text-[13px]";
const SECONDARY = `${BTN} border border-line-strong bg-surface text-foreground hover:bg-subtle`;
const PRIMARY = `${BTN} bg-ink text-background hover:opacity-90`;
const count = (n: number) => new Intl.NumberFormat("es-CO").format(n);
const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;

function relativeIn(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `en ${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `en ${h} h ${m} min` : `en ${h} h`;
}

export function MyDayScreen({ view, nowMs, busy = null, onComplete, onNoShow, onRetry }: {
  view: MyDayView;
  nowMs: number;
  busy?: string | null;
  onComplete: (a: Appt) => void;
  onNoShow: (a: Appt) => void;
  onRetry: () => void;
}) {
  const dateLabel = new Intl.DateTimeFormat("es-CO", { timeZone: view.timezone, weekday: "long", day: "numeric", month: "long" }).format(new Date(view.asOf));
  const plan = planMyDay(view.appointments.map((x) => ({ ...x.appt, item: x })), nowMs);
  return (
    <main className="mx-auto flex w-full min-w-0 max-w-[1160px] flex-col gap-4 pb-6" aria-label="Mi día" data-my-day>
      {/* The title and «Ver mi mes» share one row at every width: the numbers stay above the fold. */}
      <header className="flex min-w-0 items-start justify-between gap-3" data-results-header>
        <div className="min-w-0">
          <h1 className="u-page-title text-[1.375rem] font-semibold leading-tight tracking-[-0.02em] text-foreground">Mi día</h1>
          <UpdatedLine>{dateLabel.charAt(0).toUpperCase() + dateLabel.slice(1)}</UpdatedLine>
        </div>
        <Link href={view.monthHref} className={`${SECONDARY} shrink-0`} data-my-month>
          Ver mi mes
        </Link>
      </header>
      {view.state === "error" || !view.totals ? (
        <div role="status" className={`${CARD} flex flex-wrap items-center justify-between gap-3 p-4 text-sm text-foreground`}>
          <strong className="font-semibold">No pudimos cargar tu día</strong>
          <button type="button" onClick={onRetry} className={SECONDARY}>
            Reintentar
          </button>
        </div>
      ) : (
        <>
          <Tiles view={view} totals={view.totals} lastWeek={view.lastWeek} />
          <div className="grid min-w-0 items-start gap-3 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            <NextCard view={view} next={plan.next?.item ?? null} nowMs={nowMs} busy={busy} onComplete={onComplete} />
            <DayList view={view} unclosed={plan.unclosed.map((x) => x.item)} rest={plan.rest.map((x) => x.item)} nowMs={nowMs} busy={busy} onComplete={onComplete} onNoShow={onNoShow} />
          </div>
        </>
      )}
    </main>
  );
}

/* ─────────────────────────────────────────────────────────────── tiles ── */

function Tiles({ view, totals: t, lastWeek: p }: { view: MyDayView; totals: PerformanceTotals; lastWeek: PerformanceTotals | null }) {
  const ref = view.period.compare?.label ?? "La semana pasada";
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3" data-tiles>
      <Tile
        metric="cobrado_servicios"
        view={view}
        value={fmtMoney(t.cobrado)}
        wide
        detail={`${plural(t.paidVisits, "cita cobrada", "citas cobradas")}${p ? ` · ${ref}: ${fmtMoney(p.cobrado)}` : ""}`}
      />
      <Tile
        metric="atendidas"
        view={view}
        value={count(t.atendidas)}
        detail={`${plural(t.citas, "cita", "citas")} · ${count(t.noLlegaron)} no llegaron · ${count(t.sinCerrar)} sin cerrar${p ? ` · ${ref}: ${plural(p.atendidas, "atendida", "atendidas")}` : ""}`}
      />
      <Tile
        metric="proximas"
        view={view}
        value={count(t.proximas)}
        detail={`${plural(t.citas, "cita", "citas")} hoy${p ? ` · ${ref}: ${plural(p.citas, "cita", "citas")}` : ""}`}
      />
    </div>
  );
}

function Tile({ metric, view, value, detail, wide = false }: { metric: MetricId; view: MyDayView; value: string; detail: string; wide?: boolean }) {
  return (
    <div className={`${CARD} flex min-w-0 flex-col gap-1 p-3.5 lg:p-4 ${wide ? "col-span-2 sm:col-span-1" : ""}`} data-tile={metric}>
      <span className="flex min-w-0 items-start gap-1 text-[13px] text-muted">
        <span className="truncate leading-[1.25]">{METRICS[metric].label}</span>
        <MetricInfo id={metric} period={view.period} detail={detail} />
      </span>
      <strong className="truncate text-[1.5rem] font-semibold leading-tight tracking-[-0.02em] text-foreground tabular-nums lg:text-[1.75rem]" data-tile-value>
        {value}
      </strong>
    </div>
  );
}

/* ──────────────────────────────────────────────────── the next one ── */

function NextCard({ view, next, nowMs, busy, onComplete }: { view: MyDayView; next: MyDayAppt | null; nowMs: number; busy: string | null; onComplete: (a: Appt) => void }) {
  if (!next) {
    return (
      <p className={`${CARD} px-4 py-3.5 text-sm text-muted`} data-next="none">
        No te quedan citas hoy.
      </p>
    );
  }
  const a = next.appt;
  const tz = view.timezone;
  const started = Date.parse(a.start_at) <= nowMs;
  const can = nextActions(a, nowMs, { modify: a.can_modify });
  return (
    <section aria-labelledby="my-day-next" className={`${CARD} ${serviceColorClass(a.service_color)} flex min-w-0 overflow-hidden`} data-next={started ? "now" : "ahead"}>
      <span aria-hidden className="w-1.5 shrink-0 bg-[var(--svc-dot)]" />
      <div className="flex min-w-0 flex-1 flex-col gap-3 p-4">
        <div className="flex items-baseline justify-between gap-3 text-[13px] text-muted">
          <h2 id="my-day-next" className="font-semibold text-foreground">
            {started ? "Ahora" : "Siguiente"}
          </h2>
          <span className="tabular-nums" data-next-when>
            {started ? `hasta ${fmtTime(a.service_end_at, tz)}` : relativeIn(Date.parse(a.start_at) - nowMs)}
          </span>
        </div>
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1">
          <strong className="text-[2.5rem] font-semibold leading-none tracking-[-0.035em] text-foreground tabular-nums" data-next-time>
            {fmtTime(a.start_at, tz)}
          </strong>
          <div className="flex min-w-0 flex-1 basis-[10rem] flex-col">
            <span className="line-clamp-2 break-words text-[1.0625rem] font-semibold leading-snug text-foreground" title={next.person} data-next-person>
              {next.person}
            </span>
            <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted">
              <span aria-hidden className="size-2 shrink-0 rounded-full bg-[var(--svc-dot)]" />
              <span className="truncate">{a.service_name}</span>
              <span className="shrink-0">· {a.duration_min} min</span>
            </span>
          </div>
        </div>
        <div className="grid grid-cols-1 gap-2 min-[380px]:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
          {can.complete ? (
            <button type="button" className={PRIMARY} disabled={busy !== null} onClick={() => onComplete(a)} data-next-complete>
              {busy === a.id ? "Guardando…" : completeLabel(view.canCharge)}
            </button>
          ) : null}
          <Link href={next.href} className={`${SECONDARY} ${can.complete ? "" : "min-[380px]:col-span-2"}`} aria-label={`Abrir la cita de las ${fmtTime(a.start_at, tz)} con ${next.person}`} data-next-open>
            Abrir cita
          </Link>
        </div>
      </div>
    </section>
  );
}

/* ─────────────────────────────────────────────────────── the day's list ── */

function DayList({ view, unclosed, rest, nowMs, busy, onComplete, onNoShow }: {
  view: MyDayView;
  unclosed: MyDayAppt[];
  rest: MyDayAppt[];
  nowMs: number;
  busy: string | null;
  onComplete: (a: Appt) => void;
  onNoShow: (a: Appt) => void;
}) {
  const [asking, setAsking] = useState<string | null>(null);
  const total = unclosed.length + rest.length;
  return (
    <section aria-labelledby="my-day-list" className={`${CARD} min-w-0 overflow-hidden`} data-day-list>
      <div className="flex items-baseline justify-between gap-3 px-4 pb-1.5 pt-3.5">
        <h2 id="my-day-list" className={H2}>
          Citas de hoy
        </h2>
        {unclosed.length ? <span className="text-[13px] font-semibold text-warn tabular-nums">{count(unclosed.length)} sin cerrar</span> : null}
      </div>
      {total === 0 ? (
        <p className="px-4 pb-4 text-sm text-muted">{view.appointments.length ? "Nada más por hoy." : "Sin citas hoy."}</p>
      ) : (
        <ul className="divide-y divide-line-soft border-t border-line-soft">
          {unclosed.map((x) => (
            <li key={x.appt.id} className="relative bg-warn-soft" data-unclosed-row>
              <span aria-hidden className="absolute inset-y-0 left-0 w-[3px] bg-warn-rule" />
              <Row view={view} item={x} nowMs={nowMs} />
              {x.appt.can_modify ? (
                asking === x.appt.id ? (
                  <NoShowConfirm
                    disabled={busy !== null}
                    onBack={() => setAsking(null)}
                    onConfirm={() => {
                      setAsking(null);
                      onNoShow(x.appt);
                    }}
                  />
                ) : (
                  <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] gap-2 px-4 pb-3 sm:grid-cols-[auto_auto] sm:justify-start sm:pl-[76px]" data-close-actions>
                    <button type="button" className={PRIMARY} disabled={busy !== null} onClick={() => onComplete(x.appt)}>
                      {busy === x.appt.id ? "Guardando…" : completeLabel(view.canCharge)}
                    </button>
                    <button type="button" className={SECONDARY} disabled={busy !== null} onClick={() => setAsking(x.appt.id)}>
                      Inasistencia
                    </button>
                  </div>
                )
              ) : null}
            </li>
          ))}
          {rest.map((x) => (
            <li key={x.appt.id}>
              <Row view={view} item={x} nowMs={nowMs} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** «Inasistencia» asks first, saying what happens (docs/ux/ficha-system.md); «Volver» has the focus. */
function NoShowConfirm({ disabled, onBack, onConfirm }: { disabled: boolean; onBack: () => void; onConfirm: () => void }) {
  const back = useRef<HTMLButtonElement | null>(null);
  useEffect(() => back.current?.focus(), []);
  return (
    <div role="group" aria-label="Confirmar inasistencia" className="flex flex-col gap-2 px-4 pb-3 sm:pl-[76px]" data-no-show-confirm>
      <p className="text-[13px] leading-snug text-foreground">
        <strong className="font-semibold">¿Marcar inasistencia?</strong> Si la cita tiene una venta abierta, se marca perdida con el motivo «No asistió».
      </p>
      <div className="grid grid-cols-2 gap-2">
        <button ref={back} type="button" className={SECONDARY} onClick={onBack}>
          Volver
        </button>
        <button type="button" className={`${BTN} bg-danger text-background hover:opacity-90`} disabled={disabled} onClick={onConfirm}>
          Marcar inasistencia
        </button>
      </div>
    </div>
  );
}

function Row({ view, item, nowMs }: { view: MyDayView; item: MyDayAppt; nowMs: number }) {
  const a = item.appt;
  const time = fmtTime(a.start_at, view.timezone);
  const state = myDayStateOf(a, nowMs);
  const done = state === "cancelled" || state === "no_show";
  return (
    <Link
      href={item.href}
      className={`u-focus flex min-h-[56px] min-w-0 items-center gap-3 px-4 py-2.5 hover:bg-subtle ${serviceColorClass(a.service_color)}`}
      aria-label={`${time}, ${item.person}, ${a.service_name}, ${stateTagOf(state).label}`}
      data-row-state={state}
      data-row={a.id}
    >
      <span className={`w-11 shrink-0 text-[14px] font-semibold tabular-nums ${done ? "text-faint line-through" : "text-foreground"}`}>{time}</span>
      <span aria-hidden className="size-2 shrink-0 rounded-full bg-[var(--svc-dot)]" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={`truncate text-[14px] ${done ? "text-muted" : "text-foreground"}`}>{item.person}</span>
        <span className="truncate text-[12.5px] text-muted">{a.service_name}</span>
      </span>
      <StateTag state={state} size="md" />
    </Link>
  );
}
