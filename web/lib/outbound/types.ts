/**
 * hooks-2 — the JSON shapes the outbound API returns, as the UI sees them. Type-only re-exports of
 * the hooks-1 views (erased at build, so safe in client components) plus the response envelopes the
 * routes wrap them in. NEVER import a value from @worker/outbound/service.js into the browser — it
 * pulls in pg + node:dns.
 */
import type { DestinationView, TriggerView, DeliveryView } from "@worker/outbound/service.js";
import type { Envelope } from "@worker/outbound/payload.js";
import type { OutboundEntity, OutboundFilterKey } from "@worker/outbound/registry.js";

export type { DestinationView, TriggerView, DeliveryView, Envelope, OutboundEntity, OutboundFilterKey };

export type DeliveryStatus = DeliveryView["status"];
export type DestinationStatus = DestinationView["status"];

/** GET /registry → events[i].fields[j] */
export interface RegistryField {
  key: string;
  label: string;
  example: string | number | null;
  personal: boolean;
}

/** GET /registry → events[i] */
export interface RegistryEvent {
  type: string;
  label: string;
  description: string;
  entity: OutboundEntity;
  fields: RegistryField[];
  default_fields: string[];
  filter_keys: OutboundFilterKey[];
}

export interface Registry {
  api_version: string;
  events: RegistryEvent[];
  booking_channels: string[];
  limits: { destinations: number; triggers: number };
}

/** GET /summary → triggers[i] / destinations[i] (REAL deliveries only; tests excluded). */
export interface SummaryRow {
  id: string;
  last_delivery_at: string | null;
  last_status: DeliveryStatus | null;
  total_7d: number;
  succeeded_7d: number;
  failed_7d: number;
  /** failed + expired, or pending/sending after ≥1 attempt, created in the last 24 h. */
  failed_24h: number;
  success_rate_7d: number | null;
}

export interface Summary {
  triggers: SummaryRow[];
  destinations: SummaryRow[];
}

export interface AttemptRow {
  attempt_number: number;
  started_at: string;
  status_code: number | null;
  latency_ms: number | null;
  error: string | null;
  response_excerpt: string | null;
}

/** GET /deliveries/{id}: the view + the stored payload, the exact bytes sent, and every attempt. */
export type DeliveryDetail = DeliveryView & {
  payload: Record<string, unknown> | null;
  /** The exact request body (wire order, no whitespace); null once purged (30 days). */
  body: string | null;
  attempts: AttemptRow[];
};

export interface DeliveryPage {
  deliveries: DeliveryView[];
  next_cursor: string | null;
}

export interface PreviewResult {
  payload: Envelope | null;
  message: string | null;
}

/** POST /destinations and POST /destinations/{id}/rotate-secret */
export interface DestinationWithSecret {
  destination: DestinationView;
  secret: string;
}

/** The client's own catalog, loaded server-side by the page for the filter multi-selects and to
 *  name saved filter values (inactive rows included: a saved filter may still point at them). */
export interface CatalogOption {
  id: string;
  name: string;
  active: boolean;
}

export interface OutboundCatalog {
  services: CatalogOption[];
  staff: CatalogOption[];
  sites: CatalogOption[];
}

/** Filters as stored on a trigger: AND between keys, OR within a key; absent key = any. */
export type TriggerFilters = Partial<Record<OutboundFilterKey, string[]>>;
