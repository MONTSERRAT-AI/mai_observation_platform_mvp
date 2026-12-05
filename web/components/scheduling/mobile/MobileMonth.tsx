"use client";

import { useRef, useState } from "react";
import { apptClientLabel } from "@/lib/apptClientLabel";
import { serviceColorClass } from "@/lib/serviceColor";
import { monthOf, type MonthDay } from "@/lib/agendaMonth";
import { fmtTime } from "@/lib/siteCalendar";
import type { Appt } from "../AgendaView";
import { AutomationMark, StateTag } from "../agenda/StateTag";
import { agendaStateOf, AUTOMATION_TITLE, isAutomationOrigin } from "../agenda/status";
import { M_CARD, STATE_LABEL } from "./kit";

const WD_LETTER = ["L", "M", "X", "J", "V", "S", "D"];
const WD_LONG = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];
const dowOf = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
};
/** A horizontal swipe longer than this (and clearly more horizontal than vertical) turns the month. */
export const SWIPE_PX = 56;

/**
 * fase-2 B — the PHONE month: a compact calendar (each day: its number and up to three
 * service-colour dots), swiped left / right to change month; tapping a day lists its appointments
 * under the calendar, tapping it again opens Día. Every target is ≥ 44 px; nothing scrolls sideways.
 */
export function MobileMonth({
  days,
  date,
  todayKey,
  timezone,
  nowMs,
  onMonth,
  onDay,
  onOpen,
}: {
  days: MonthDay<Appt>[];
  date: string;
  todayKey: string;
  timezone: string;
  nowMs: number;
  /** ±1: the month before / after. */
  onMonth: (delta: -1 | 1) => void;
  onDay: (day: string) => void;
  onOpen: (id: string) => void;
}) {
  const month = monthOf(date);
  // The selected day belongs to the month on screen: today when it is in it, else the date.
  const fallback = todayKey.startsWith(month) ? todayKey : date;
  const [picked, setPicked] = useState<{ month: string; day: string }>({ month, day: fallback });
  const selected = picked.month === month ? picked.day : fallback;
  const sel = days.find((d) => d.key === selected && d.inMonth) ?? null;

  const start = useRef<{ x: number; y: number } | null>(null);
  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    start.current = t ? { x: t.clientX, y: t.clientY } : null;
  };
  const onTouchEnd = (e: React.TouchEvent) => {
    const s = start.current;
    const t = e.changedTouches[0];
    start.current = null;
    if (!s || !t) return;
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;
    if (Math.abs(dx) >= SWIPE_PX && Math.abs(dx) > Math.abs(dy) * 1.5) onMonth(dx < 0 ? 1 : -1);
  };

  return (
    <div className="flex flex-col gap-3" data-m-month="">
      <div
        role="grid"
        aria-label="Mes"
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        className="touch-pan-y select-none rounded-[16px] border border-m-bd bg-m-sf p-1.5"
      >
        <div role="row" className="grid grid-cols-7">
          {WD_LETTER.map((w, i) => (
            <span key={i} role="columnheader" aria-label={WD_LONG[(i + 1) % 7]} className="flex h-[28px] items-center justify-center text-[12px] text-m-tx3">
              {w}
            </span>
          ))}
        </div>
        {Array.from({ length: days.length / 7 }, (_, r) => (
          <div key={r} role="row" className="grid grid-cols-7">
            {days.slice(r * 7, r * 7 + 7).map((d) => {
              if (!d.inMonth) return <span key={d.key} role="gridcell" aria-hidden className="min-h-[52px]" />;
              const isSel = d.key === selected;
              const isToday = d.key === todayKey;
              const grey = d.closed || d.off;
              return (
                <span key={d.key} role="gridcell" className="flex min-w-0">
                  <button
                    type="button"
                    data-m-month-day={d.key}
                    data-count={d.count}
                    aria-pressed={isSel}
                    aria-label={`${WD_LONG[dowOf(d.key)]} ${d.day}${isToday ? ", hoy" : ""}, ${d.count === 1 ? "1 cita" : `${d.count} citas`}${d.closed ? ", cerrado" : d.off ? ", no trabaja" : ""}${isSel ? ". Toca otra vez para abrir el día" : ""}`}
                    onClick={() => (isSel ? onDay(d.key) : setPicked({ month, day: d.key }))}
                    className={`u-focus flex min-h-[52px] min-w-0 flex-1 flex-col items-center justify-center gap-[3px] rounded-[12px] border-0 p-0 ${grey ? "bg-m-sf2" : "bg-transparent"}`}
                  >
                    <span
                      className={`flex size-[34px] items-center justify-center rounded-full text-[15px] tabular-nums ${isSel || isToday ? "font-semibold" : ""} ${
                        isSel ? "bg-m-pri text-m-onpri" : grey ? "text-m-tx3" : "text-m-tx"
                      } ${isToday && !isSel ? "shadow-[inset_0_0_0_1.5px_var(--m-tx)]" : ""}`}
                    >
                      {d.day}
                    </span>
                    <span aria-hidden className="flex h-[6px] items-center gap-[3px]" data-m-month-dots={d.colors.length}>
                      {d.colors.map((c) => (
                        <span key={c} className={`${serviceColorClass(c)} u-svc-dot size-[6px] rounded-full`} />
                      ))}
                    </span>
                  </button>
                </span>
              );
            })}
          </div>
        ))}
      </div>

      {sel ? (
        <section className="flex flex-col gap-2" aria-label={`Citas del ${WD_LONG[dowOf(sel.key)].toLocaleLowerCase("es")} ${sel.day}`} data-m-month-list={sel.key}>
          <div className="flex min-h-[44px] items-center gap-2">
            <h2 className="m-0 text-[16px] font-semibold">
              {WD_LONG[dowOf(sel.key)]} {sel.day}
              {sel.key === todayKey ? " · Hoy" : ""}
            </h2>
            <span className="text-[13px] text-m-tx3">{sel.count ? `${sel.count} ${sel.count === 1 ? "cita" : "citas"}` : sel.closed ? "Cerrado" : "Sin citas"}</span>
            <button type="button" onClick={() => onDay(sel.key)} className="ml-auto flex h-[44px] items-center rounded-[12px] border border-m-bd bg-m-sf px-3 text-[14px] text-m-tx">
              Ver día
            </button>
          </div>
          {sel.appts.length === 0 ? (
            <div className={`min-h-[48px] rounded-[16px] px-[14px] py-3 text-[14px] ${sel.closed ? "bg-m-sf2 text-m-tx2" : "border border-dashed border-m-bd text-m-tx3"}`}>
              {sel.closed ? "La sede no abre este día" : sel.off ? "No trabaja este día" : "Sin citas"}
            </div>
          ) : (
            <div className={M_CARD}>
              {sel.appts.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => onOpen(a.id)}
                  aria-label={`${fmtTime(a.start_at, timezone)} ${apptClientLabel(a)}, ${a.service_name}, ${STATE_LABEL[agendaStateOf(a, nowMs)] ?? a.status}${isAutomationOrigin(a.origin) ? `, ${AUTOMATION_TITLE.toLocaleLowerCase("es")}` : ""}`}
                  className="flex min-h-[60px] w-full items-center gap-[10px] border-0 border-t border-m-dv bg-transparent py-[10px] pl-[14px] pr-3 text-left text-m-tx first:border-t-0"
                >
                  <span className="u-tnum w-11 flex-none text-[14px] font-semibold">{fmtTime(a.start_at, timezone)}</span>
                  <span aria-hidden className={`${serviceColorClass(a.service_color)} u-svc-dot size-[10px] flex-none rounded-full`} />
                  <span className="flex min-w-0 flex-1 flex-col gap-px">
                    <span className="truncate text-[15px] font-semibold leading-[1.3]">{apptClientLabel(a)}</span>
                    <span className="truncate text-[13px] leading-[1.3] text-m-tx3">{a.service_name}</span>
                  </span>
                  {isAutomationOrigin(a.origin) ? <AutomationMark size={20} /> : null}
                  <StateTag state={agendaStateOf(a, nowMs)} size="md" className="self-center" />
                </button>
              ))}
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
