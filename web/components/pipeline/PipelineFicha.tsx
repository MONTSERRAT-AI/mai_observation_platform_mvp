"use client";

import { useCallback, useEffect, useState } from "react";
import type { PersonFichaView } from "@/lib/ficha/model";
import { loadPipelineFichaAction } from "@/lib/pipelineActions";
import { PersonFicha, PersonFichaLoading } from "@/components/ficha/PersonFicha";
import type { FichaIntent } from "@/components/ficha/sections";

/**
 * PIPELINE → the sale drawer (ux-3 C): the shared «Desde Pipeline» person ficha. Venta first
 * (compact horizontal progress, time in stage, the amount only with payments.view), then Últimos
 * mensajes and Próxima cita. Footer: «Calificar» (primary) and «Marcar perdida»; «Quitar
 * calificación» and «Reabrir venta» in «Más acciones» — each only when the SERVER built it for a
 * viewer with pipeline.edit (and the actions refuse without it anyway).
 *
 * The board keeps its own Calificar / Marcar perdida modals: the ficha asks for them through the
 * callbacks and pauses its focus trap while one is open.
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
  /** The card's display name: the drawer's accessible name while the ficha loads. */
  name: string;
  /** A board modal is over the drawer: Escape and Tab belong to it. */
  modalOpen: boolean;
  pending: boolean;
  onClose: () => void;
  onQualify: () => void;
  onUnqualify: () => void;
  onLose: () => void;
  onReopen: () => void;
}) {
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; view?: PersonFichaView; error?: string }>({ status: "loading" });

  const load = useCallback(() => {
    let alive = true;
    loadPipelineFichaAction(clientId, opportunityId).then((r) => {
      if (!alive) return;
      setState(r.ok ? { status: "ready", view: r.view } : { status: "error", error: r.error });
    });
    return () => {
      alive = false;
    };
  }, [clientId, opportunityId]);
  useEffect(() => load(), [load]);

  const onIntent = useCallback(
    (i: FichaIntent) => {
      if (i.type !== "sale" || pending) return;
      ({ qualify: onQualify, unqualify: onUnqualify, lose: onLose, reopen: onReopen })[i.action]();
    },
    [pending, onQualify, onUnqualify, onLose, onReopen],
  );

  if (state.status === "ready" && state.view)
    return <PersonFicha view={state.view} presentation="drawer" onClose={onClose} onIntent={onIntent} trapPaused={modalOpen} />;
  return (
    <PersonFichaLoading
      label={name}
      presentation="drawer"
      onClose={onClose}
      error={state.status === "error"}
      onRetry={() => {
        setState({ status: "loading" });
        load();
      }}
    />
  );
}
