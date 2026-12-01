"use client";

import { useCallback, useEffect, useState } from "react";
import type { PersonFichaView } from "@/lib/ficha/model";
import { loadPipelineFichaAction } from "@/lib/pipelineActions";
import { FichaDock } from "@/components/ficha/FichaDock";
import { PersonFicha, PersonFichaLoading } from "@/components/ficha/PersonFicha";
import type { FichaIntent } from "@/components/ficha/sections";

/**
 * PIPELINE → the sale ficha (ux-3 C): the shared «Desde Pipeline» person ficha. Venta first
 * (compact horizontal progress, time in stage, the amount only with payments.view), then Últimos
 * mensajes and Próxima cita. Footer: «Calificar» (primary) and «Marcar perdida»; «Quitar
 * calificación» and «Reabrir venta» in «Más acciones» — each only when the SERVER built it for a
 * viewer with pipeline.edit (and the actions refuse without it anyway).
 *
 * ux-4 A: it opens DOCKED beside the board (FichaDock, on the canvas inset), never over it. The
 * dock stays mounted while a sale is selected; picking another card swaps only what is inside, so
 * the panel does not jump. The board keeps its own Calificar / Marcar perdida modals: the ficha
 * asks for them through the callbacks and pauses the phone sheet's focus trap while one is open.
 */
export function PipelineFicha({
  clientId,
  opportunityId,
  name,
  modalOpen,
  pending,
  onClose,
  onQualify,
  onUnqualify,
  onLose,
  onReopen,
}: {
  clientId: string;
  opportunityId: string;
  /** The card's display name: the ficha's accessible name while it loads. */
  name: string;
  /** A board modal is over the ficha: Escape and Tab belong to it. */
  modalOpen: boolean;
  pending: boolean;
  onClose: () => void;
  onQualify: () => void;
  onUnqualify: () => void;
  onLose: () => void;
  onReopen: () => void;
}) {
  // Keyed by the sale it belongs to: another card's view is never drawn for this one.
  const [state, setState] = useState<{ id: string; status: "ready" | "error"; view?: PersonFichaView } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    loadPipelineFichaAction(clientId, opportunityId).then((r) => {
      if (!alive) return;
      setState(r.ok ? { id: opportunityId, status: "ready", view: r.view } : { id: opportunityId, status: "error" });
    });
    return () => {
      alive = false;
    };
  }, [clientId, opportunityId, attempt]);

  const onIntent = useCallback(
    (i: FichaIntent) => {
      if (i.type !== "sale" || pending) return;
      ({ qualify: onQualify, unqualify: onUnqualify, lose: onLose, reopen: onReopen })[i.action]();
    },
    [pending, onQualify, onUnqualify, onLose, onReopen],
  );

  const current = state?.id === opportunityId ? state : null;
  return (
    <FichaDock label={`Ficha de ${current?.view?.identity.name ?? name}`} onClose={onClose} trapPaused={modalOpen} inset="surface">
      {current?.status === "ready" && current.view ? (
        <PersonFicha key={opportunityId} view={current.view} onClose={onClose} onIntent={onIntent} trapPaused={modalOpen} />
      ) : (
        <PersonFichaLoading
          label={name}
          onClose={onClose}
          error={current?.status === "error"}
          onRetry={() => {
            setState(null);
            setAttempt((n) => n + 1);
          }}
        />
      )}
    </FichaDock>
  );
}
