"use client";

import { apptClientLabel } from "@/lib/apptClientLabel";
import { fmtTime } from "@/lib/siteCalendar";
import { serviceColorClass } from "@/lib/serviceColor";
import type { MonthDay } from "@/lib/agendaMonth";
import type { Appt } from "../AgendaView";

const WD_HEAD = ["lun", "mar", "mié", "jue", "vie", "sáb", "dom"];
const WD_LONG = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
/** How many appointments a cell lists before «+N». */
export const MONTH_CELL_ROWS = 3;

const longDay = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return `${WD_LONG[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d} de ${MONTHS[m - 1]}`;
};

/**
 * fase-2 B — the desktop MONTH grid: Monday-first weeks; per day its count and up to three
 * appointments (service-colour dot · time · client), then «+N». The whole cell opens Día for
 * that day; an appointment opens its ficha. Today is inked; a day the site is closed (or the
 * professional in view is off) is hatched, as closed time is on the Day grid.
 */
export function MonthGrid({
  days,
  today,
  timezone,
  onDay,
  onOpen,
}: {
  days: MonthDay<Appt>[];
  today: string;
  timezone: string;
  onDay: (day: string) => void;
  onOpen: (id: string) => void;
}) {
  const rows = days.length / 7;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto rounded-[11px]" data-month-grid="" aria-label="Mes">
      <div className="sticky top-0 z-10 grid shrink-0 grid-cols-7 border-b border-[var(--line)] bg-[var(--surface)]" aria-hidden>
        {WD_HEAD.map((w) => (
          <span key={w} className="px-2.5 py-2 text-[11.5px] text-muted">
            {w}
          </span>
        ))}
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-7" style={{ gridTemplateRows: `repeat(${rows}, minmax(112px, 1fr))` }}>
        {days.map((d, i) => {
          const isToday = d.key === today;
          const grey = d.inMonth && (d.closed || d.off);
          const shown = d.appts.slice(0, MONTH_CELL_ROWS);
          const more = d.count - shown.length;
          const label = `${longDay(d.key)}${isToday ? ", hoy" : ""}, ${d.count === 1 ? "1 cita" : `${d.count} citas`}${d.closed ? ", cerrado" : d.off ? ", no trabaja" : ""}`;
          return (
            <div
              key={d.key}
              data-month-day={d.key}
              data-count={d.inMonth ? d.count : undefined}
              data-today={isToday ? "" : undefined}
              data-closed={d.inMonth && d.closed ? "" : undefined}
              data-off={d.inMonth && d.off ? "" : undefined}
              className={`relative flex min-w-0 flex-col gap-1 border-[var(--line)] p-1.5 ${i % 7 === 6 ? "" : "border-r"} ${i < days.length - 7 ? "border-b" : ""} ${grey ? "u-mo-off" : ""}`}
            >
              {/* The whole cell: open Día. The appointments below are siblings, not children. */}
              <button
                type="button"
                aria-label={`Abrir el ${label}`}
                onClick={() => onDay(d.key)}
                className="u-focus absolute inset-0 rounded-none hover:bg-[color-mix(in_srgb,var(--subtle)_70%,transparent)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus-edge)]"
              />
              <span className="pointer-events-none relative flex items-center justify-between gap-1 px-1">
                <span
                  className={`inline-flex size-[24px] items-center justify-center rounded-full text-[13px] tabular-nums ${
                    isToday ? "bg-[var(--ink)] font-semibold text-[var(--ink-fg)]" : d.inMonth ? (grey ? "text-muted" : "text-foreground") : "text-faint"
                  }`}
                >
                  {d.day}
                </span>
                {d.inMonth && d.count > 0 ? (
                  <span data-month-count="" className="text-[12px] font-medium tabular-nums text-muted">
                    {d.count}
                  </span>
                ) : null}
              </span>
              {d.inMonth ? (
                <span className="relative flex min-w-0 flex-col gap-px">
                  {shown.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      data-month-appt={a.id}
                      onClick={() => onOpen(a.id)}
                      aria-label={`${fmtTime(a.start_at, timezone)} ${apptClientLabel(a)}, ${a.service_name}`}
                      className={`${serviceColorClass(a.service_color)} u-focus flex h-[22px] min-w-0 items-center gap-1.5 rounded-[6px] px-1 text-left text-[12px] leading-none text-foreground hover:bg-[var(--svc-fill)]`}
                    >
                      <span aria-hidden className="u-svc-dot size-[7px] shrink-0 rounded-full" />
                      <span className="shrink-0 tabular-nums text-muted">{fmtTime(a.start_at, timezone)}</span>
                      <span className="min-w-0 truncate">{apptClientLabel(a)}</span>
                    </button>
                  ))}
                  {more > 0 ? (
                    <button
                      type="button"
                      data-month-more=""
                      onClick={() => onDay(d.key)}
                      aria-label={`Ver las ${d.count} citas del ${longDay(d.key)}`}
                      className="u-focus h-[22px] self-start rounded-[6px] px-1 text-[12px] font-medium text-muted hover:text-foreground"
                    >
                      +{more}
                    </button>
                  ) : null}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
