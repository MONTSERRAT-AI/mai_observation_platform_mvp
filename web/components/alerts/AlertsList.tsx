"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import s from "./alerts.module.css";
import type { AlertView, RecipientChangeView, RecipientView } from "@/lib/alertsView";
import { AlertRecipients } from "./AlertRecipients";

/**
 * saas-2.7 — the alerts, compact (home panel) or full (/alertas, with «Marcar como vista» and
 * «Cerrar»). Times in Bogotá. No detail values are ever shown: label, business, times, counts.
 */

const dt = new Intl.DateTimeFormat("es-CO", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "America/Bogota" });
const rtf = new Intl.RelativeTimeFormat("es-CO", { numeric: "auto" });

function ago(iso: string, now: number): string {
  const secs = Math.round((new Date(iso).getTime() - now) / 1000);
  const abs = Math.abs(secs);
  if (abs < 60) return "hace un momento";
  if (abs < 3600) return rtf.format(Math.round(secs / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(secs / 3600), "hour");
  return rtf.format(Math.round(secs / 86400), "day");
}

function Arrow() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" />
    </svg>
  );
}

function state(a: AlertView): string {
  if (a.resolved) {
    const why = a.resolved.reason === "manual" ? "cerrada a mano" : a.resolved.reason === "quiet" ? "sin repetirse en un día" : "se resolvió sola";
    return `Cerrada ${dt.format(new Date(a.resolved.at))} · ${why}`;
  }
  const parts: string[] = [];
  if (a.acknowledged) parts.push(`Vista${a.acknowledged.by ? ` por ${a.acknowledged.by}` : ""}`);
  if (a.emailsSent > 0) parts.push(a.emailsSent === 1 ? "Correo enviado" : `${a.emailsSent} correos enviados`);
  else if (a.belowThreshold) parts.push("Aún bajo el umbral de correo");
  return parts.join(" · ");
}

export function AlertsPanel({ alerts, now }: { alerts: AlertView[]; now: string }) {
  const t = new Date(now).getTime();
  return (
    <section aria-labelledby="home-alerts">
      <h2 id="home-alerts" className={s.label}>
        Alertas
      </h2>
      <div className={s.card}>
        {alerts.length === 0 ? (
          <p className={s.empty}>Sin alertas abiertas.</p>
        ) : (
          <ul className={s.list}>
            {alerts.map((a) => (
              <li key={a.id} className={s.row}>
                <span className={`${s.mark} ${s[a.severity]}`} aria-hidden />
                <span className={s.main}>
                  <span className={s.title}>{a.label}</span>
                  <span className={s.meta}>
                    {a.severityLabel} · {a.scopeLabel} · {ago(a.lastAt, t)}
                    {a.count > 1 ? ` · ${a.count} veces` : ""}
                  </span>
                </span>
                <Link href={`/alertas#alerta-${a.id}`} className={`${s.side} u-focus`}>
                  Ver <Arrow />
                </Link>
              </li>
            ))}
          </ul>
        )}
        <div className={s.foot}>
          <Link href="/alertas" className={`${s.side} u-focus`}>
            Todas las alertas <Arrow />
          </Link>
        </div>
      </div>
    </section>
  );
}

function AlertItem({ a, now }: { a: AlertView; now: number }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const act = (action: "acknowledge" | "resolve") =>
    start(async () => {
      setError(null);
      const r = await fetch(`/api/alerts/${a.id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) });
      if (!r.ok && r.status !== 409) setError("No se pudo guardar. Vuelve a intentarlo.");
      router.refresh();
    });
  const line = state(a);
  return (
    <li id={`alerta-${a.id}`} className={`${s.row} ${s.item}`}>
      <span className={`${s.mark} ${s[a.severity]}`} aria-hidden />
      <div className={s.main}>
        <span className={s.title}>{a.label}</span>
        <span className={s.meta}>
          {a.severityLabel} · {a.scopeLabel} · desde {dt.format(new Date(a.firstAt))}
          {a.count > 1 ? ` · ${a.count} veces, la última ${ago(a.lastAt, now)}` : ""}
          {a.environment === "staging" ? " · staging" : ""}
        </span>
        {line ? <span className={s.meta}>{line}</span> : null}
        {a.hint && !a.resolved ? <p className={s.hint}>{a.hint}</p> : null}
        {a.turnLink ? (
          <Link href={a.turnLink.href} className={`${s.btn} u-focus`} data-testid="alert-turn-link" style={{ alignSelf: "flex-start", marginTop: 6 }}>
            {a.turnLink.label}
          </Link>
        ) : null}
        {!a.resolved ? (
          <div className={s.actions}>
            {!a.acknowledged ? (
              <button type="button" className={`${s.btn} u-focus`} disabled={pending} onClick={() => act("acknowledge")}>
                Marcar como vista
              </button>
            ) : null}
            <button type="button" className={`${s.btn} u-focus`} disabled={pending} onClick={() => act("resolve")}>
              Cerrar
            </button>
          </div>
        ) : null}
        {error ? <p className={s.error} role="alert">{error}</p> : null}
      </div>
    </li>
  );
}

export function AlertsPage({
  alerts,
  team = null,
  now,
}: {
  alerts: AlertView[];
  team?: { recipients: RecipientView[]; changes: RecipientChangeView[] } | null;
  now: string;
}) {
  const t = new Date(now).getTime();
  const open = alerts.filter((a) => !a.resolved);
  const closed = alerts.filter((a) => a.resolved);
  return (
    <main className={s.page}>
      <header>
        <h1 className={s.h1}>Alertas</h1>
        <p className={s.lead}>
          Lo que las revisiones de MAI detectaron. Cada alerta se cuenta una sola vez mientras siga abierta, y el correo a quienes la reciben
          no se repite antes de su tiempo de espera. «Marcar como vista» detiene los recordatorios; «Cerrar» la da por resuelta.
        </p>
      </header>
      <section aria-labelledby="alerts-open">
        <h2 id="alerts-open" className={s.label}>
          Abiertas
        </h2>
        <div className={s.card}>
          {open.length === 0 ? (
            <p className={s.empty}>Sin alertas abiertas.</p>
          ) : (
            <ul className={s.list}>
              {open.map((a) => (
                <AlertItem key={a.id} a={a} now={t} />
              ))}
            </ul>
          )}
        </div>
      </section>
      {closed.length > 0 ? (
        <section aria-labelledby="alerts-closed">
          <h2 id="alerts-closed" className={s.label}>
            Cerradas recientemente
          </h2>
          <div className={s.card}>
            <ul className={s.list}>
              {closed.map((a) => (
                <AlertItem key={a.id} a={a} now={t} />
              ))}
            </ul>
          </div>
        </section>
      ) : null}
      {team ? <AlertRecipients recipients={team.recipients} changes={team.changes} /> : null}
    </main>
  );
}
