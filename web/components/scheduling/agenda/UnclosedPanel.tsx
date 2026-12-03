"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { listUnclosedAppointmentsAction, type UnclosedAppointmentDTO } from "@/lib/unclosedActions";
import { fmtTime, siteDayKey } from "@/lib/siteCalendar";
import { Button } from "../ui/system";
import { SidePanel } from "./SidePanel";

/**
 * D3 «Citas sin cerrar» — the Agenda's quiet daily reminder and its list.
 *
 * A past appointment still «Sin confirmar»/«Confirmada» after it ended is «Sin cerrar»: it counts
 * neither as attended nor as upcoming on any screen until someone closes it. The Agenda says so ONCE
 * A DAY, quietly (one line, «Hoy no» hides it until tomorrow), for logins that can close
 * appointments (agenda.book). No email, no notification, and nothing is ever closed by itself: the
 * list only opens each appointment, where «Completar y cobrar» · «Inasistencia» live.
 */

export type UnclosedState = { state: "loading" } | { state: "error"; error: string } | { state: "ready"; items: UnclosedAppointmentDTO[] };

const quietKey = (clientId: string) => `mai:agenda:unclosed-quiet:${clientId}`;

// The «Hoy no» day lives in localStorage (a per-viewer convenience). Read through an external store:
// on the server (and the first client render) it reads as «quiet», so the line appears only after
// hydration — no mismatch, no effect.
const quietListeners = new Set<() => void>();
function subscribeQuiet(cb: () => void) {
  quietListeners.add(cb);
  window.addEventListener("storage", cb);
  return () => {
    quietListeners.delete(cb);
    window.removeEventListener("storage", cb);
  };
}
function readQuiet(clientId: string): string | null {
  try {
    return window.localStorage.getItem(quietKey(clientId));
  } catch {
    return null;
  }
}

/** The Agenda's clock for «Sin cerrar» (D3): one instant per render, refreshed every minute so an
 *  appointment turns «Sin cerrar» as its end passes without a reload. */
export function useMinuteClock(): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, []);
  return nowMs;
}

/** The list (shared by the reminder and the panel so their counts never disagree) and the
 *  once-a-day quiet flag. `refreshKey` reloads it when the Agenda redraws (an appointment closed). */
export function useUnclosedReminder(clientId: string, enabled: boolean, todayKey: string, refreshKey: unknown) {
  const [list, setList] = useState<UnclosedState>({ state: "loading" });
  const [tick, setTick] = useState(0);
  const quietDay = useSyncExternalStore(subscribeQuiet, () => readQuiet(clientId), () => todayKey);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    listUnclosedAppointmentsAction(clientId)
      .then((r) => alive && setList(r.ok ? { state: "ready", items: r.items } : { state: "error", error: r.error }))
      .catch(() => alive && setList({ state: "error", error: "No pudimos cargar las citas sin cerrar." }));
    return () => {
      alive = false;
    };
  }, [clientId, enabled, tick, refreshKey]);
  const reload = useCallback(() => {
    setList({ state: "loading" });
    setTick((n) => n + 1);
  }, []);
  const quietToday = useCallback(() => {
    try {
      window.localStorage.setItem(quietKey(clientId), todayKey);
    } catch {
      /* private mode / blocked storage: it simply shows again next visit */
    }
    quietListeners.forEach((cb) => cb());
  }, [clientId, todayKey]);
  const count = list.state === "ready" ? list.items.length : 0;
  return { list, count, reload, showReminder: enabled && count > 0 && quietDay !== todayKey, quietToday };
}

export const unclosedCountLabel = (n: number) => (n === 1 ? "1 cita sin cerrar" : `${n} citas sin cerrar`);

/** The reminder line — quiet (neutral surface, warn glyph), one line, two actions. */
export function UnclosedReminder(props: { count: number; onOpen: () => void; onQuiet: () => void; variant?: "desktop" | "phone" }) {
  const phone = props.variant === "phone";
  return (
    <div
      role="status"
      data-unclosed-reminder=""
      className={
        phone
          ? "mb-2 flex min-h-[48px] w-full items-center gap-2 rounded-[14px] border border-m-bd bg-m-sf px-[14px] text-[15px] text-m-tx"
          : "mx-6 mb-2 flex min-h-[36px] items-center gap-2 rounded-[10px] bg-[var(--subtle)] px-3 text-[13px] text-foreground"
      }
    >
      <span aria-hidden className={phone ? "text-m-warn" : "text-[var(--warn)]"}>
        ◷
      </span>
      <span className="min-w-0 flex-1 truncate">
        {unclosedCountLabel(props.count)}
        <span className={phone ? "text-m-tx2" : "text-muted"}> · ya terminaron y nadie marcó qué pasó</span>
      </span>
      <button type="button" onClick={props.onOpen} className={`u-focus shrink-0 rounded-[8px] px-2 font-semibold ${phone ? "min-h-[40px] text-[14px]" : "min-h-[28px] hover:bg-[var(--surface)]"}`}>
        Ver lista
      </button>
      <button type="button" onClick={props.onQuiet} className={`u-focus shrink-0 rounded-[8px] px-2 ${phone ? "min-h-[40px] text-[14px] text-m-tx2" : "min-h-[28px] text-muted hover:bg-[var(--surface)]"}`}>
        Hoy no
      </button>
    </div>
  );
}

export function UnclosedPanel(props: {
  list: UnclosedState;
  timezone: string;
  onReload: () => void;
  onOpen: (item: { appointmentId: string; siteId: string; dayKey: string }) => void;
  onClose: () => void;
}) {
  const tz = props.timezone;
  const { list } = props;
  return (
    <SidePanel
      name="unclosed"
      title="Citas sin cerrar"
      subtitle={list.state === "ready" ? unclosedCountLabel(list.items.length) : "Ya terminaron y nadie marcó qué pasó"}
      onClose={props.onClose}
    >
      <div className="flex flex-col gap-3">
        <p className="text-[12.5px] leading-[1.45] text-muted">
          Siguen como «Sin confirmar» o «Confirmada» aunque ya pasó la hora. Mientras sigan así no cuentan como atendidas ni como próximas, y su precio queda fuera del valor reservado. Abre cada una y marca «Completar y cobrar» o «Inasistencia». Nunca se cierran solas.
        </p>
        {list.state === "loading" ? (
          <p role="status" className="flex items-center gap-2 text-[13px] text-muted">
            <span aria-hidden className="u-ag-busy-dot size-[7px] rounded-full bg-[var(--ag-ink2)]" />
            Cargando citas sin cerrar…
          </p>
        ) : list.state === "error" ? (
          <div className="flex items-center gap-3 text-[13px] text-muted">
            {list.error}
            <Button size="sm" onClick={props.onReload}>
              Reintentar
            </Button>
          </div>
        ) : list.items.length === 0 ? (
          <p role="status" className="rounded-[10px] bg-[var(--chip)] px-3 py-3 text-[13px] text-[var(--ag-ink2)]">
            No hay citas sin cerrar.
          </p>
        ) : (
          <ul className="flex flex-col" data-unclosed-list="">
            {list.items.map((it) => {
              const day = siteDayKey(it.startAt, tz);
              return (
                <li key={it.appointmentId}>
                  <button
                    type="button"
                    onClick={() => props.onOpen({ appointmentId: it.appointmentId, siteId: it.siteId, dayKey: day })}
                    className="u-focus flex min-h-[56px] w-full items-center gap-3 rounded-[10px] px-2 py-2 text-left hover:bg-[var(--subtle)]"
                  >
                    <span aria-hidden className="shrink-0 text-[13px] text-[var(--warn)]">
                      ◷
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-[14px]">{it.personName ?? "Sin contacto"}</span>
                      <span className="truncate text-[12.5px] text-muted">
                        {new Intl.DateTimeFormat("es-CO", { weekday: "short", day: "numeric", month: "short", timeZone: tz }).format(new Date(it.startAt)).replace(/\./g, "")} · {fmtTime(it.startAt, tz)} · {it.serviceName}
                        {it.staffName ? ` · ${it.staffName}` : ""}
                      </span>
                    </span>
                    <span className="shrink-0 text-[13px] text-muted">Abrir</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </SidePanel>
  );
}
