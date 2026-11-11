/**
 * JP-9b §3/§4 — the pipeline's filter state as ONE URL-synced source of truth. Pure helpers:
 *  - the canonical param keys + a (de)serialize pair (the URL contract — shareable, survives reload);
 *  - the active-filter CHIPS, each with the patch that removes it. Nothing is filtered without a
 *    visible chip, so this is the single list the chip row renders.
 */

/** Every filter the pipeline URL carries. `period`/`from`/`to` are the one period control; the rest
 *  are the facets (Origen, Campaña in the row; Anuncio, Dueño, Estado in "Más filtros"; the search box). */
export const PIPELINE_PARAM_KEYS = ["period", "from", "to", "origin", "campaign", "ad", "owner", "status", "q"] as const;
export type PipelineParamKey = (typeof PIPELINE_PARAM_KEYS)[number];
export type PipelineState = Record<PipelineParamKey, string>;

export const EMPTY_PIPELINE_STATE: PipelineState = {
  period: "", from: "", to: "", origin: "", campaign: "", ad: "", owner: "", status: "", q: "",
};

/** State → query string params, dropping empties (an absent param IS the default). */
export function pipelineStateToParams(state: Partial<PipelineState>): URLSearchParams {
  const p = new URLSearchParams();
  for (const k of PIPELINE_PARAM_KEYS) {
    const v = state[k]?.trim();
    if (v) p.set(k, v);
  }
  return p;
}

/** A plain record (e.g. Next's resolved searchParams) → the full state, empties filled in. */
export function pipelineStateFromRecord(rec: Record<string, string | undefined>): PipelineState {
  const out: PipelineState = { ...EMPTY_PIPELINE_STATE };
  for (const k of PIPELINE_PARAM_KEYS) out[k] = (rec[k] ?? "").trim();
  return out;
}

export interface PipelineChip {
  id: PipelineParamKey | "period";
  label: string;
  /** The URL patch that removes this filter (empty values are deleted by the caller's navigation). */
  patch: Partial<PipelineState>;
}

/**
 * The active-filter chips, in a stable order: the period first (when it isn't the "Todo" default),
 * then the facets, then the search. The caller resolves each facet's human label (campaign name, ad
 * label, owner name, origin group) and the period's chip text; this decides which chips exist and how
 * each one clears itself.
 */
export function buildPipelineChips(input: {
  /** The period chip text ("Entraron: 1–9 nov"), or null when the period is the "Todo" default. */
  period: string | null;
  origin?: string | null;
  campaign?: string | null;
  ad?: string | null;
  owner?: string | null;
  status?: string | null;
  search?: string | null;
}): PipelineChip[] {
  const chips: PipelineChip[] = [];
  if (input.period) chips.push({ id: "period", label: input.period, patch: { period: "", from: "", to: "" } });
  // §9 (G-08): the ad-origin facets cascade (Anuncio › Campaña › Anuncio). When a campaign or ad is
  // chosen under Origen=Anuncio they read as ONE path chip that clears the whole path; clearing a
  // parent also clears its children. Other origins keep a simple chip.
  if (input.origin === "Anuncio" && (input.campaign || input.ad)) {
    const path = ["Anuncio", input.campaign, input.ad].filter(Boolean).join(" › ");
    chips.push({ id: "origin", label: path, patch: { origin: "", campaign: "", ad: "" } });
  } else {
    if (input.origin) chips.push({ id: "origin", label: `Origen: ${input.origin}`, patch: { origin: "", campaign: "", ad: "" } });
    if (input.campaign) chips.push({ id: "campaign", label: `Campaña: ${input.campaign}`, patch: { campaign: "", ad: "" } });
    if (input.ad) chips.push({ id: "ad", label: `Anuncio: ${input.ad}`, patch: { ad: "" } });
  }
  if (input.owner) chips.push({ id: "owner", label: `Dueño: ${input.owner}`, patch: { owner: "" } });
  if (input.status) chips.push({ id: "status", label: `Estado: ${input.status}`, patch: { status: "" } });
  const q = input.search?.trim();
  if (q) chips.push({ id: "q", label: `Buscar: ${q}`, patch: { q: "" } });
  return chips;
}
