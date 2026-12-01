"use client";

import { useState, useTransition } from "react";
import { setContactOriginManualAction } from "@/lib/attributionActions";
import { FICHA_PRIMARY_CLS, FICHA_SECONDARY_CLS } from "@/components/ficha/FichaShell";

/**
 * The full contact page's «Origen» editor (the ficha's `originEditor` slot): assign the origin of a
 * person whose origin was never classified — a campaign and/or a note («volante, recomendación…»).
 * Offered only to a viewer with campaigns.manage and only for an unset / unknown / import origin;
 * setContactOriginManualAction re-checks both on the server. A captured origin (an ad, organic,
 * the booking page) is immutable and shows as the header's origin chip instead.
 */
export function OriginAssignForm({
  clientId,
  contactId,
  campaigns,
  onSaved,
}: {
  clientId: string;
  contactId: string;
  campaigns: Array<{ id: string; name: string }>;
  onSaved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [campaignId, setCampaignId] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const field = "u-focus w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-[0.8125rem] text-foreground placeholder:text-faint";

  if (!open)
    return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[0.8125rem] text-muted">Sin origen registrado.</p>
        <button type="button" onClick={() => setOpen(true)} className={FICHA_SECONDARY_CLS}>
          Asignar origen
        </button>
      </div>
    );

  return (
    <form
      className="flex flex-col gap-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        start(async () => {
          const r = await setContactOriginManualAction(clientId, contactId, { campaignId: campaignId || null, note: note.trim() || null });
          if (!r.ok) setError(r.error ?? "No se pudo guardar el origen.");
          else {
            setOpen(false);
            onSaved();
          }
        });
      }}
    >
      {campaigns.length > 0 ? (
        <label className="flex flex-col gap-1 text-[0.75rem] text-muted">
          Campaña
          <select value={campaignId} onChange={(e) => setCampaignId(e.target.value)} className={field}>
            <option value="">Sin campaña</option>
            {campaigns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <label className="flex flex-col gap-1 text-[0.75rem] text-muted">
        Nota
        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={2}
          placeholder="Para un origen fuera de los anuncios detectados: volante, recomendación…"
          className={`${field} resize-none`}
        />
      </label>
      {error ? (
        <p role="status" className="text-[0.8125rem] text-warn">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <button type="button" className={FICHA_SECONDARY_CLS} onClick={() => (setOpen(false), setError(null))}>
          Cancelar
        </button>
        <button type="submit" className={FICHA_PRIMARY_CLS} disabled={pending || (campaignId === "" && note.trim() === "")}>
          {pending ? "Guardando…" : "Guardar origen"}
        </button>
      </div>
    </form>
  );
}
