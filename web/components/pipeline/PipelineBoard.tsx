"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { loadPipelineColumnAction } from "@/lib/pipelineActions";
import { columnScopeKey, type PipelineColumnScope } from "@/lib/pipelineColumnScope";
import type { BoardCard } from "@/lib/pipelineBoard";
import type { OpportunityStage } from "@worker/db/repositories/pipeline.js";

/**
 * pipeline-board-2 §1–§2 — the board, one column at a time. There is no global page here: each
 * column loads its own first 20 (in parallel, on mount), then 20 more when the user scrolls near its
 * bottom (IntersectionObserver) or presses «Cargar más». The header count is the column's TOTAL
 * from the server snapshot, so it never moves while rows load. Any change of scope (period, origin,
 * tab, search, stage…) or a completed action remounts every column → each starts again at its
 * first 20. Each column scrolls inside itself; the header stays put.
 */
interface Props {
  clientId: string;
  scope: PipelineColumnScope;
  stages: Array<{ key: OpportunityStage; label: string }>;
  totals: Record<OpportunityStage, number>;
  /** Bumped by the panel after a completed action, so the columns reload what changed. */
  reloadToken: number;
  renderCard: (card: BoardCard) => ReactNode;
}

/** The board is only drawn above 1000 px (the list stands in below), so columns load only there. */
const WIDE = "(min-width: 1001px)";
function subscribeWide(listener: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const mq = window.matchMedia(WIDE);
  mq.addEventListener?.("change", listener);
  return () => mq.removeEventListener?.("change", listener);
}
const readWide = () => (typeof window === "undefined" || typeof window.matchMedia !== "function" ? true : window.matchMedia(WIDE).matches);

export function PipelineBoard({ clientId, scope, stages, totals, reloadToken, renderCard }: Props) {
  const wide = useSyncExternalStore(subscribeWide, readWide, () => false);
  const resetKey = `${columnScopeKey(scope)}|${reloadToken}`;
  return (
    <div className="pc-board" aria-label="Tablero de ventas por etapa" style={{ ["--pc-cols" as string]: stages.length }}>
      {stages.map((stage) => (
        // The total is part of the key: after an action the refreshed snapshot can move a column
        // from 0 to N (or back), and that column must start over with the new count.
        <BoardColumn key={`${resetKey}|${stage.key}|${totals[stage.key] ?? 0}`} clientId={clientId} scope={scope} stage={stage.key} label={stage.label} total={totals[stage.key] ?? 0} enabled={wide} renderCard={renderCard} />
      ))}
    </div>
  );
}

type ColumnState = "loading" | "idle" | "error" | "done";

function BoardColumn({ clientId, scope, stage, label, total, enabled, renderCard }: {
  clientId: string;
  scope: PipelineColumnScope;
  stage: OpportunityStage;
  label: string;
  total: number;
  enabled: boolean;
  renderCard: (card: BoardCard) => ReactNode;
}) {
  const [cards, setCards] = useState<BoardCard[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [state, setState] = useState<ColumnState>(total > 0 ? "loading" : "done");
  const inflight = useRef(false);
  const alive = useRef(true);
  const started = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /** Fetch the page after `from` and append it (de-duplicated by id). Callers set "loading". */
  const fetchPage = useCallback(async (from: string | null) => {
    if (inflight.current) return;
    inflight.current = true;
    try {
      const r = await loadPipelineColumnAction(clientId, scope, stage, from);
      if (!alive.current) return;
      if (!r.ok) { setState("error"); return; }
      setCards((prev) => {
        const seen = new Set(prev.map((c) => c.id));
        return [...prev, ...r.cards.filter((c) => !seen.has(c.id))];
      });
      setCursor(r.nextCursor);
      setState(r.nextCursor ? "idle" : "done");
    } catch {
      if (alive.current) setState("error");
    } finally {
      inflight.current = false;
    }
  }, [clientId, scope, stage]);

  // First page: on mount (state starts at "loading" when the column has rows), once the board is drawn.
  useEffect(() => {
    if (!enabled || total === 0 || started.current) return;
    started.current = true;
    void fetchPage(null);
  }, [enabled, total, fetchPage]);

  const loadMore = useCallback(() => {
    if (state !== "idle" && state !== "error") return;
    const from = state === "error" && cards.length === 0 ? null : cursor;
    if (state === "idle" && !from) return;
    setState("loading");
    void fetchPage(from);
  }, [state, cursor, cards.length, fetchPage]);

  // Near the bottom of THIS column → load the next 20. The button below is the fallback.
  useEffect(() => {
    if (state !== "idle" || typeof IntersectionObserver === "undefined") return;
    const root = bodyRef.current, target = sentinelRef.current;
    if (!root || !target) return;
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) loadMore(); }, { root, rootMargin: "0px 0px 240px 0px" });
    io.observe(target);
    return () => io.disconnect();
  }, [state, loadMore]);

  const firstLoad = state === "loading" && cards.length === 0;
  return (
    <section className="pc-column" aria-label={`${label}: ${total} ${total === 1 ? "venta" : "ventas"}`}>
      <h2>{label}<span>{total} en el periodo</span></h2>
      <div ref={bodyRef} className="pc-column-body" aria-busy={state === "loading"}>
        {cards.map((c) => renderCard(c))}
        {total === 0 ? <p className="pc-board-empty">Sin ventas en esta etapa</p> : null}
        {state === "loading" ? Array.from({ length: firstLoad ? Math.min(3, total) : 1 }, (_, i) => <div key={i} className="pc-skeleton" aria-hidden><i /><i /><i /></div>) : null}
        {state === "error" ? <button type="button" className="pc-load-more" onClick={loadMore}>No se pudo cargar · Reintentar</button> : null}
        {state === "idle" && cursor ? <><div ref={sentinelRef} className="pc-sentinel" aria-hidden /><button type="button" className="pc-load-more" onClick={loadMore}>Cargar más</button></> : null}
      </div>
    </section>
  );
}
