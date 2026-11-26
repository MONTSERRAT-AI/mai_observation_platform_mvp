"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { mergeContactsAction, dismissCandidateAction } from "@/lib/contactActions";

/** One open duplicate pair, as the page hands it over: display titles only (the shared title rule,
 *  lib/ficha/rules personTitle) — never the raw channel refs. */
export interface CandidateView {
  id: string;
  contact_id_keep: string;
  keepLabel: string;
  contact_id_duplicate: string;
  dupLabel: string;
}

/**
 * «Posibles duplicados» (contacts.delete only; server-gated too). «Fusionar» keeps the survivor
 * (the older contact) and moves the duplicate's history into it; «No es la misma persona» clears
 * the pair. Both are server actions that re-check the permission.
 */
export function DuplicateCandidates({ clientId, candidates }: { clientId: string; candidates: CandidateView[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [err, setErr] = useState<string | null>(null);

  if (candidates.length === 0) return null;

  const run = (fn: () => Promise<{ ok: boolean; error?: string }>) => {
    setErr(null);
    startTransition(async () => {
      const r = await fn();
      if (!r.ok) setErr(r.error && !/^Not found\.?$/.test(r.error) ? r.error : "No se pudo completar. Recarga la página e inténtalo otra vez.");
      else router.refresh();
    });
  };

  return (
    <section className="rounded-xl border border-warn/35 bg-warn-soft p-3">
      <h2 className="text-sm font-semibold text-warn">
        Posibles duplicados ({candidates.length})
      </h2>
      <p className="mt-0.5 text-xs text-muted">
        Dos contactos comparten un mismo dato de identidad. La actividad nueva se asocia al que sobrevive; fusiona para combinar sus historiales.
      </p>
      <ul className="mt-2 flex flex-col gap-2">
        {candidates.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-card px-3 py-2 text-sm">
            <span className="min-w-0">
              <strong className="font-semibold">{c.keepLabel}</strong> <span className="text-faint">y</span>{" "}
              <strong className="font-semibold">{c.dupLabel}</strong>
              <span className="ml-2 text-[11px] text-faint">Comparten un teléfono o un correo</span>
            </span>
            <span className="flex shrink-0 gap-2">
              <button
                type="button"
                disabled={pending}
                onClick={() => run(() => mergeContactsAction(clientId, c.contact_id_keep, c.contact_id_duplicate))}
                className="rounded-md bg-brand px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                Fusionar
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() => run(() => dismissCandidateAction(clientId, c.id))}
                className="rounded-lg border border-line px-2.5 py-1 text-xs text-muted hover:bg-subtle disabled:opacity-50"
              >
                No es la misma persona
              </button>
            </span>
          </li>
        ))}
      </ul>
      {err ? <p className="mt-1 text-xs text-danger">{err}</p> : null}
    </section>
  );
}
