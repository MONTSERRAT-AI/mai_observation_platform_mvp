"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import s from "./alerts.module.css";
import type { RecipientChangeView, RecipientView } from "@/lib/alertsView";

/**
 * saas-2.7 — «Quién recibe los correos»: the MAI team's alert list, on /alertas, for platform
 * administrators only (the server decides; this component is only rendered for them). Every change
 * is audited on the server; the last ones are listed under the list.
 */

const dt = new Intl.DateTimeFormat("es-CO", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "America/Bogota" });

export function AlertRecipients({ recipients, changes }: { recipients: RecipientView[]; changes: RecipientChangeView[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);

  const add = (e: FormEvent) => {
    e.preventDefault();
    start(async () => {
      setError(null);
      const r = await fetch("/api/alerts/recipients", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }) });
      if (r.ok) setEmail("");
      else setError(((await r.json().catch(() => ({}))) as { error?: string }).error ?? "No se pudo guardar. Vuelve a intentarlo.");
      router.refresh();
    });
  };
  const remove = (id: string) =>
    start(async () => {
      setError(null);
      const r = await fetch(`/api/alerts/recipients/${id}`, { method: "DELETE" });
      if (!r.ok && r.status !== 404) setError("No se pudo quitar. Vuelve a intentarlo.");
      router.refresh();
    });

  return (
    <section aria-labelledby="alerts-recipients">
      <h2 id="alerts-recipients" className={s.label}>
        Quién recibe los correos
      </h2>
      <div className={s.card}>
        <p className={s.cardLead}>
          El equipo de MAI recibe todas las alertas, de todos los clientes y de toda la instalación. Solo los administradores de la plataforma ven
          y editan esta lista.
        </p>
        {recipients.length === 0 ? (
          <p className={s.empty}>Nadie todavía: las alertas se ven aquí, pero no se envía ningún correo.</p>
        ) : (
          <ul className={s.list}>
            {recipients.map((r) => (
              <li key={r.id} className={s.row}>
                <span className={s.main}>
                  <span className={s.title}>{r.email}</span>
                  <span className={s.meta}>
                    Agregado {dt.format(new Date(r.addedAt))}
                    {r.addedBy ? ` por ${r.addedBy}` : ""}
                  </span>
                </span>
                <button type="button" className={`${s.btn} u-focus`} disabled={pending} onClick={() => remove(r.id)} aria-label={`Quitar ${r.email}`}>
                  Quitar
                </button>
              </li>
            ))}
          </ul>
        )}
        <form className={s.addRow} onSubmit={add}>
          <label htmlFor="alert-recipient-email" className={s.srOnly}>
            Correo
          </label>
          <input
            id="alert-recipient-email"
            type="email"
            inputMode="email"
            autoComplete="off"
            required
            placeholder="nombre@montserratai.com.co"
            className={`${s.input} u-focus`}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={pending}
          />
          <button type="submit" className={`${s.btn} u-focus`} disabled={pending || !email.trim()}>
            Agregar
          </button>
        </form>
        {error ? (
          <p className={`${s.error} ${s.padX}`} role="alert">
            {error}
          </p>
        ) : null}
        {changes.length > 0 ? (
          <div className={s.changes}>
            <p className={s.meta}>Últimos cambios</p>
            <ul className={s.changeList}>
              {changes.map((c) => (
                <li key={c.id} className={s.meta}>
                  {dt.format(new Date(c.at))} · {c.by ?? "Alguien"} {c.action === "added" ? "agregó" : "quitó"} {c.email}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}
