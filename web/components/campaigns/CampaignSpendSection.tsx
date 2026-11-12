"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert, Button, Field, INPUT, TEXTAREA } from "@/components/ui/controls";
import { ConfirmLayer } from "@/components/ui/module/ConfirmLayer";
import { safeAction } from "@/components/ui/module/safeAction";
import { priceLabelCOP } from "@/lib/money";
import { SPEND_NOTE_MAX } from "@/lib/campaignSpendValidation";
import {
  createCampaignSpendAction,
  deleteCampaignSpendAction,
  updateCampaignSpendAction,
  type SpendEntryView,
  type SpendEventView,
} from "@/lib/campaignSpendActions";
import { weekLabel } from "@worker/metrics/weeks.js";

/**
 * PHASE 4 §1 — «Inversión»: what was spent on this campaign, week by week (Monday–Sunday in the
 * business timezone), in COP. Only rendered for a money viewer (the page never sends spend to a
 * Setter); the add / edit / delete controls only when `canEdit`. The server actions re-check both.
 * The change history (who changed what, before → after) sits under the list.
 */
export function CampaignSpendSection({
  clientId,
  campaignId,
  canEdit,
  entries,
  events,
  weeks,
  curYear,
  tz,
}: {
  clientId: string;
  campaignId: string;
  canEdit: boolean;
  entries: SpendEntryView[];
  events: SpendEventView[];
  /** Mondays the person may pick (current week first). */
  weeks: string[];
  curYear: number;
  /** The business timezone (dates in the list + history are shown in it). */
  tz: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [deleting, setDeleting] = useState<SpendEntryView | null>(null);
  const taken = new Set(entries.map((e) => e.weekStart));
  const total = entries.reduce((s, e) => s + Number(e.amount), 0);

  const run = (fn: () => Promise<{ ok: boolean; error?: string }>, done?: () => void) => {
    setError(null);
    startTransition(async () => {
      const r = await safeAction(fn);
      if (!r.ok) setError(("error" in r && r.error) || "No se pudo guardar el cambio.");
      else {
        done?.();
        router.refresh();
      }
    });
  };

  return (
    <section aria-labelledby="spend-title" className="border-t border-line-soft">
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-4 pt-4 md:px-[20px]">
        <div>
          <h2 id="spend-title" className="text-sm font-semibold text-foreground">Inversión</h2>
          <p className="mt-0.5 text-xs text-muted">
            Lo que se pagó en anuncios de esta campaña, por semana de lunes a domingo.{" "}
            {entries.length ? <>Total registrado: <span className="u-tnum font-medium text-foreground">{priceLabelCOP(total) ?? "$0"}</span>.</> : null}
          </p>
        </div>
        {canEdit && editing !== "new" ? (
          <Button size="sm" variant="secondary" onClick={() => { setError(null); setEditing("new"); }}>
            Registrar inversión
          </Button>
        ) : null}
      </div>

      {error ? <div className="px-4 pt-3 md:px-[20px]"><Alert>{error}</Alert></div> : null}

      {editing === "new" ? (
        <SpendForm
          weeks={weeks.filter((w) => !taken.has(w))}
          curYear={curYear}
          pending={pending}
          submitLabel="Guardar inversión"
          onCancel={() => setEditing(null)}
          onSubmit={(d) => run(() => createCampaignSpendAction(clientId, campaignId, d), () => setEditing(null))}
        />
      ) : null}

      {entries.length === 0 && editing !== "new" ? (
        <p className="px-4 py-5 text-sm text-muted md:px-[20px]">
          {canEdit ? "Aún no hay inversión registrada. Registra cuánto se gastó cada semana para ver el costo por lead y el retorno." : "Aún no hay inversión registrada para esta campaña."}
        </p>
      ) : (
        <ul className="mt-3 divide-y divide-line-soft border-t border-line-soft">
          {entries.map((e) =>
            editing === e.id ? (
              <li key={e.id}>
                <SpendForm
                  initial={e}
                  weeks={[e.weekStart, ...weeks.filter((w) => !taken.has(w))].sort().reverse()}
                  curYear={curYear}
                  pending={pending}
                  submitLabel="Guardar cambios"
                  onCancel={() => setEditing(null)}
                  onSubmit={(d) => run(() => updateCampaignSpendAction(clientId, campaignId, e.id, d), () => setEditing(null))}
                />
              </li>
            ) : (
              <li key={e.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 md:px-[20px]">
                <span className="min-w-[8.5rem] text-sm font-medium text-foreground">{weekLabel(e.weekStart, curYear)}</span>
                <span className="u-tnum min-w-[7rem] text-sm text-foreground">{priceLabelCOP(e.amount) ?? "$0"}</span>
                <span className="min-w-0 flex-1 basis-[12rem] text-xs text-muted">
                  {e.note ? <span className="block truncate text-foreground/80" title={e.note}>{e.note}</span> : null}
                  <span>
                    {e.createdBy ?? "Alguien del equipo"} · {shortDate(e.createdAt, tz)}
                    {e.edited ? ` · editado por ${e.updatedBy ?? "alguien del equipo"} el ${shortDate(e.updatedAt, tz)}` : ""}
                  </span>
                </span>
                {canEdit ? (
                  <span className="flex gap-1">
                    <Button size="sm" variant="tertiary" onClick={() => { setError(null); setEditing(e.id); }} aria-label={`Editar la inversión de ${weekLabel(e.weekStart, curYear)}`}>Editar</Button>
                    <Button size="sm" variant="tertiary" disabled={pending} onClick={() => setDeleting(e)} aria-label={`Eliminar la inversión de ${weekLabel(e.weekStart, curYear)}`}>Eliminar</Button>
                  </span>
                ) : null}
              </li>
            ),
          )}
        </ul>
      )}

      {events.length ? (
        <details className="group border-t border-line-soft px-4 py-3 md:px-[20px]">
          <summary className="u-focus cursor-pointer select-none text-xs font-medium text-muted hover:text-foreground">
            Historial de cambios ({events.length})
          </summary>
          <ol className="mt-2 flex flex-col gap-1.5">
            {events.map((ev) => (
              <li key={ev.id} className="text-xs text-muted">
                <span className="text-foreground">{ev.actor}</span> {eventPhrase(ev, curYear)} <span className="text-faint">· {shortDateTime(ev.at, tz)}</span>
              </li>
            ))}
          </ol>
        </details>
      ) : null}

      {deleting ? (
        <ConfirmLayer
          id="spend-delete"
          title={`¿Eliminar la inversión de ${weekLabel(deleting.weekStart, curYear)}?`}
          body={`Se quita ${priceLabelCOP(deleting.amount) ?? "$0"} de esta campaña. Queda en el historial de cambios.`}
          confirmLabel="Eliminar"
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const id = deleting.id;
            setDeleting(null);
            run(() => deleteCampaignSpendAction(clientId, campaignId, id));
          }}
        />
      ) : null}
    </section>
  );
}

function SpendForm({
  initial,
  weeks,
  curYear,
  pending,
  submitLabel,
  onCancel,
  onSubmit,
}: {
  initial?: SpendEntryView;
  weeks: string[];
  curYear: number;
  pending: boolean;
  submitLabel: string;
  onCancel: () => void;
  onSubmit: (d: { weekStart: string; amount: string; note: string }) => void;
}) {
  const [weekStart, setWeekStart] = useState(initial?.weekStart ?? weeks[0] ?? "");
  const [amount, setAmount] = useState(initial ? (priceLabelCOP(initial.amount) ?? "").replace("$", "") : "");
  const [note, setNote] = useState(initial?.note ?? "");
  if (weeks.length === 0) {
    return <p className="px-4 py-3 text-sm text-muted md:px-[20px]">Todas las semanas recientes ya tienen inversión. Edita la que quieras corregir.</p>;
  }
  return (
    <form
      className="grid gap-3 bg-subtle/40 px-4 py-3 sm:grid-cols-[minmax(0,12rem)_minmax(0,10rem)_minmax(0,1fr)] md:px-[20px]"
      onSubmit={(ev) => {
        ev.preventDefault();
        onSubmit({ weekStart, amount, note });
      }}
    >
      <Field label="Semana">
        <select value={weekStart} onChange={(e) => setWeekStart(e.target.value)} className={INPUT}>
          {weeks.map((w) => <option key={w} value={w}>{weekLabel(w, curYear)}</option>)}
        </select>
      </Field>
      <Field label="Monto (COP)">
        <input inputMode="decimal" autoComplete="off" placeholder="700.000" value={amount} onChange={(e) => setAmount(e.target.value)} className={`${INPUT} u-tnum`} required />
      </Field>
      <Field label="Nota" optional>
        <textarea rows={1} maxLength={SPEND_NOTE_MAX} value={note} onChange={(e) => setNote(e.target.value)} className={`${TEXTAREA} min-h-[44px] lg:min-h-[40px]`} placeholder="Ej.: se subió el presupuesto el miércoles" />
      </Field>
      <div className="flex gap-2 sm:col-span-3">
        <Button type="submit" variant="primary" size="sm" loading={pending} loadingLabel="Guardando…">{submitLabel}</Button>
        <Button size="sm" variant="tertiary" onClick={onCancel}>Cancelar</Button>
      </div>
    </form>
  );
}

function eventPhrase(ev: SpendEventView, curYear: number): string {
  const money = (a: string | undefined) => priceLabelCOP(a ?? "0") ?? "$0";
  if (ev.action === "created" && ev.after) return `registró ${money(ev.after.amount)} para ${weekLabel(ev.after.weekStart, curYear)}`;
  if (ev.action === "deleted" && ev.before) return `eliminó ${money(ev.before.amount)} de ${weekLabel(ev.before.weekStart, curYear)}`;
  if (ev.action === "updated" && ev.before && ev.after) {
    const parts: string[] = [];
    if (ev.before.weekStart !== ev.after.weekStart) parts.push(`semana ${weekLabel(ev.before.weekStart, curYear)} → ${weekLabel(ev.after.weekStart, curYear)}`);
    if (ev.before.amount !== ev.after.amount) parts.push(`${money(ev.before.amount)} → ${money(ev.after.amount)}`);
    if (ev.before.note !== ev.after.note) parts.push("cambió la nota");
    return `editó ${weekLabel(ev.after.weekStart, curYear)}: ${parts.join(", ") || "sin cambios"}`;
  }
  return "cambió un registro";
}

const shortDate = (iso: string, tz: string) => new Date(iso).toLocaleDateString("es-CO", { day: "numeric", month: "short", timeZone: tz });
const shortDateTime = (iso: string, tz: string) =>
  new Date(iso).toLocaleString("es-CO", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: tz });
