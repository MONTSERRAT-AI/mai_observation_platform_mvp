"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FichaDock } from "@/components/ficha/FichaDock";
import { serviceColorClass } from "@/lib/serviceColor";
import { refreshMyDayAction } from "@/lib/myDayActions";
import { completeAppointmentAction, noShowAppointmentAction } from "@/lib/schedulingActions";
import type { MyDayView } from "@/lib/myDayData";
import type { Appt } from "./AgendaView";
import { ChargePanel } from "./agenda/ChargePanel";
import { MyDayScreen } from "./MyDayScreen";

/**
 * fase-4b — «Mi día», the LIVE host (docs/ux/my-day.md): keeps the day fresh and runs the closing
 * actions; the screen itself is MyDayScreen.
 *   - Refreshes every minute and when the tab comes back into view, through a server action (the
 *     page's own loader: same gate, same own-only reads) — no page reload, nothing else resets.
 *   - A 30-second clock moves the next appointment and «Sin cerrar» between reads.
 *   - «Completar y cobrar» opens the Agenda's charge step in the shared dock (payments.record);
 *     without it «Marcar completada» completes directly. «Inasistencia» confirms first (the screen).
 * Every write is the Agenda's own action; the server re-checks all of it.
 */

const REFRESH_MS = 60_000;

export function MyDayPanel({ initial }: { initial: MyDayView }) {
  const [view, setView] = useState(initial);
  const [nowMs, setNowMs] = useState(() => Date.parse(initial.asOf));
  const [busy, setBusy] = useState<string | null>(null);
  const [charging, setCharging] = useState<Appt | null>(null);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const seq = useRef(0);
  const last = useRef(0);
  const clientId = initial.clientId;

  const refresh = useCallback(
    async (force = false) => {
      const t = Date.now();
      // focus + visibilitychange fire together: one read, not two.
      if (!force && t - last.current < 5_000) return;
      last.current = t;
      const n = ++seq.current;
      try {
        const r = await refreshMyDayAction(clientId);
        // Only the latest answer is drawn; a lost access keeps the last view (the next navigation 404s).
        if (n === seq.current && r.ok) {
          setView(r);
          setNowMs(Date.now());
        }
      } catch {
        /* offline for a moment: the next tick tries again */
      }
    },
    [clientId],
  );

  useEffect(() => {
    // Both from callbacks, never during render: the clock (the server's instant until the first tick,
    // so the hydrated markup matches) and the read.
    const first = window.setTimeout(() => setNowMs(Date.now()), 0);
    const clock = window.setInterval(() => setNowMs(Date.now()), 30_000);
    const tick = window.setInterval(() => void refresh(true), REFRESH_MS);
    const onBack = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", onBack);
    document.addEventListener("visibilitychange", onBack);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(clock);
      window.clearInterval(tick);
      window.removeEventListener("focus", onBack);
      document.removeEventListener("visibilitychange", onBack);
    };
  }, [refresh]);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 4_000);
    return () => window.clearTimeout(t);
  }, [notice]);

  const run = async (id: string, act: () => Promise<{ ok: true } | { ok: false; error: string }>, done: string) => {
    if (busy) return;
    setBusy(id);
    try {
      const r = await act();
      setNotice(r.ok ? { text: done, error: false } : { text: r.error, error: true });
    } catch {
      setNotice({ text: "No se pudo guardar. Intenta de nuevo.", error: true });
    } finally {
      setBusy(null);
      await refresh(true);
    }
  };

  const onComplete = (a: Appt) => {
    if (view.canCharge) setCharging(a);
    else void run(a.id, () => completeAppointmentAction(clientId, a.id), "Cita completada");
  };
  const onNoShow = (a: Appt) => void run(a.id, () => noShowAppointmentAction(clientId, a.id), "Inasistencia registrada");

  return (
    <div className="flex min-h-0 min-w-0 flex-1 gap-3">
      <div className="min-w-0 flex-1">
        <MyDayScreen view={view} nowMs={nowMs} busy={busy} onComplete={onComplete} onNoShow={onNoShow} onRetry={() => void refresh(true)} />
      </div>
      {charging ? (
        <FichaDock label={`Completar y cobrar: ${charging.service_name}`} onClose={() => setCharging(null)}>
          <ChargePanel
            key={`charge:${charging.id}`}
            clientId={clientId}
            appt={charging}
            timezone={view.timezone}
            mode="complete"
            toneClass={serviceColorClass(charging.service_color)}
            onClose={() => setCharging(null)}
            onDone={(m) => {
              setCharging(null);
              setNotice({ text: m, error: false });
              void refresh(true);
            }}
            onCompleteWithout={() => {
              const a = charging;
              setCharging(null);
              void run(a.id, () => completeAppointmentAction(clientId, a.id), "Cita completada");
            }}
          />
        </FichaDock>
      ) : null}
      {notice ? (
        <div
          role={notice.error ? "alert" : "status"}
          className={`fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-[90] flex min-h-[44px] max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-2 rounded-lg px-4 text-sm text-background shadow-[var(--shadow-float)] ${notice.error ? "bg-danger" : "bg-ink"}`}
          data-my-day-notice
        >
          {notice.error ? null : <span aria-hidden>✓</span>}
          {notice.text}
        </div>
      ) : null}
    </div>
  );
}
