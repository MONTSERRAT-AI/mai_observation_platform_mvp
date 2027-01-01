/**
 * hooks-2 — PURE URL + tab state for the «Envíos a otras apps» screen (no React, no next/*), shared by
 * the server page (parsing ?tab=…&entrega=…) and OutboundScreen (building the URL it replaces), so
 * both read the same contract and tests can pin it.
 *
 *   /clients/{id}/webhooks?tab=disparadores|destinos|entregas
 *                         &entrega=<deliveryId>          (the delivery drawer, deep-linkable)
 *                         &disparador=<triggerId> &destino=<destinationId> &estado=<filter> &dia=YYYY-MM-DD
 */
import { DELIVERY_FILTERS, TAB_PARAM, type OutboundTab } from "./labels";
import type { DestinationView, Summary, TriggerView } from "./types";

export type { OutboundTab };

export interface DeliveryFiltersParam {
  status?: string;
  trigger_id?: string;
  destination_id?: string;
  day?: string;
}

export interface ScreenState {
  tab: OutboundTab;
  deliveryId: string | null;
  deliveryFilters: DeliveryFiltersParam;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DELIVERY_ID = /^dlv_[0-9a-f]{32}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES = new Set<string>(DELIVERY_FILTERS.map((f) => f.value).filter(Boolean));

export const webhooksBase = (clientId: string) => `/clients/${clientId}/webhooks`;

type Raw = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** ?tab= value → tab (unknown/missing → Disparadores). */
export function parseTab(v: string | null | undefined): OutboundTab | null {
  const hit = (Object.keys(TAB_PARAM) as OutboundTab[]).find((k) => TAB_PARAM[k] === v);
  return hit ?? null;
}

/** The search params → a validated screen state. Anything malformed is dropped (never an error). */
export function parseScreenParams(sp: Raw): ScreenState {
  const uuid = (v: string | undefined) => (v && UUID.test(v) ? v : undefined);
  // Delivery ids are public `dlv_<32 hex>` (the API also accepts a bare uuid).
  const rawDelivery = first(sp.entrega);
  const deliveryId = rawDelivery && (DELIVERY_ID.test(rawDelivery) || UUID.test(rawDelivery)) ? rawDelivery.toLowerCase() : null;
  const status = first(sp.estado);
  const day = first(sp.dia);
  const deliveryFilters: DeliveryFiltersParam = {};
  if (status && STATUSES.has(status)) deliveryFilters.status = status;
  const t = uuid(first(sp.disparador));
  if (t) deliveryFilters.trigger_id = t;
  const d = uuid(first(sp.destino));
  if (d) deliveryFilters.destination_id = d;
  if (day && DAY.test(day)) deliveryFilters.day = day;
  const hasDeliveryParams = deliveryId !== null || Object.keys(deliveryFilters).length > 0;
  const tab = parseTab(first(sp.tab)) ?? (hasDeliveryParams ? "deliveries" : "triggers");
  // Delivery params only mean something on Entregas.
  return tab === "deliveries" ? { tab, deliveryId, deliveryFilters } : { tab, deliveryId: null, deliveryFilters: {} };
}

/** The URL for a screen state (the default tab keeps a clean URL). */
export function screenHref(clientId: string, s: ScreenState): string {
  const q = new URLSearchParams();
  if (s.tab !== "triggers") q.set("tab", TAB_PARAM[s.tab]);
  if (s.tab === "deliveries") {
    const f = s.deliveryFilters;
    if (f.trigger_id) q.set("disparador", f.trigger_id);
    if (f.destination_id) q.set("destino", f.destination_id);
    if (f.status) q.set("estado", f.status);
    if (f.day) q.set("dia", f.day);
    if (s.deliveryId) q.set("entrega", s.deliveryId);
  }
  const qs = q.toString();
  return qs ? `${webhooksBase(clientId)}?${qs}` : webhooksBase(clientId);
}

/** The tab's filter values (empty strings for "any") → the URL param shape (empties dropped). */
export function toFiltersParam(f: { status?: string; trigger_id?: string; destination_id?: string; day?: string }): DeliveryFiltersParam {
  const out: DeliveryFiltersParam = {};
  if (f.status) out.status = f.status;
  if (f.trigger_id) out.trigger_id = f.trigger_id;
  if (f.destination_id) out.destination_id = f.destination_id;
  if (f.day) out.day = f.day;
  return out;
}

/** A stable identity for a filter set (to tell a real change from a re-render). */
export const filtersKey = (f: DeliveryFiltersParam) =>
  [f.status ?? "", f.trigger_id ?? "", f.destination_id ?? "", f.day ?? ""].join("|");

export type AttentionTone = "danger" | "warn" | null;

/**
 * Which tabs need the owner's attention (a dot next to the tab name, with its words for screen
 * readers). Destinos: a destination we paused automatically (it needs a decision → danger).
 * Disparadores: an active automation whose destination is auto-paused (danger), or one with failed
 * deliveries in the last 24 h (warn). Unknown data (loading/error) → no dot.
 */
export function tabAttention(
  triggers: TriggerView[] | null,
  destinations: DestinationView[] | null,
  summary: Summary | null,
): { triggers: AttentionTone; destinations: AttentionTone } {
  const paused = new Set((destinations ?? []).filter((d) => d.status === "auto_paused").map((d) => d.id));
  const destinationsTone: AttentionTone = paused.size > 0 ? "danger" : null;
  let triggersTone: AttentionTone = null;
  if (triggers) {
    if (triggers.some((t) => t.enabled && t.destination_id !== null && paused.has(t.destination_id))) triggersTone = "danger";
    else {
      const failing = new Set((summary?.triggers ?? []).filter((r) => r.failed_24h > 0).map((r) => r.id));
      if (triggers.some((t) => failing.has(t.id))) triggersTone = "warn";
    }
  }
  return { triggers: triggersTone, destinations: destinationsTone };
}

export const ATTENTION_LABEL: Record<Exclude<AttentionTone, null>, string> = {
  danger: "Requiere atención",
  warn: "Hubo fallas recientes",
};
