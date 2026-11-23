/**
 * hooks-2 — the JSON shapes the outbound API returns, as the UI sees them. Type-only re-exports of
 * the hooks-1 views (erased at build, so safe in client components) plus the response envelopes the
 * routes wrap them in. NEVER import a value from @worker/outbound/service.js into the browser — it
 * pulls in pg + node:dns.
 */
import type { DestinationView, TriggerView, DeliveryView } from "@worker/outbound/service.js";
import type { Envelope } from "@worker/outbound/payload.js";
import type { OutboundEntity, OutboundFilterKey } from "@worker/outbound/registry.js";
import type { OutboundPreset } from "@worker/outbound/presets.js";
import type { QuietHours, Schedule } from "@worker/outbound/schedule.js";
import type { BodyParam, TemplateButtonConfig, WhatsappTemplate } from "@worker/outbound/whatsapp.js";
import type { MetaButton, MetaHeader, MetaTemplateView, MetaVariable } from "@worker/whatsappMeta/catalog.js";
import type { ConnectionState, ConnectionView, TemplateList } from "@worker/whatsappMeta/service.js";
import type { UpcomingOccurrence } from "@worker/outbound/upcoming.js";
import type { WhatsappPreview } from "@worker/outbound/service.js";

export type { DestinationView, TriggerView, DeliveryView, Envelope, OutboundEntity, OutboundFilterKey };
export type { OutboundPreset, QuietHours, Schedule, BodyParam, WhatsappTemplate, UpcomingOccurrence, WhatsappPreview };
export type { TemplateButtonConfig, MetaButton, MetaHeader, MetaTemplateView, MetaVariable, ConnectionState, ConnectionView, TemplateList };

export type DeliveryStatus = DeliveryView["status"];
export type DestinationStatus = DestinationView["status"];

/** GET /registry → events[i].fields[j] */
export interface RegistryField {
  key: string;
  label: string;
  example: string | number | null;
  personal: boolean;
  /** wa-2: raw / machine format (id, ISO timestamp, code) → the WhatsApp menu's «Técnico» group. */
  technical?: boolean;
  /** wa-2: for a raw timestamp, the field a customer should read instead. */
  human?: string;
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

/** GET /registry → anchors[i] (hooks-3 scheduled triggers). `type` is the payload type it sends. */
export interface RegistryAnchor {
  key: string;
  /** Completes "60 minutos …": "antes de que empiece la cita". */
  label: string;
  type: string;
  type_label: string;
  description: string;
  entity: OutboundEntity;
  direction: "before" | "after";
  min_offset_minutes: number;
  max_offset_minutes: number;
  default_offset_minutes: number;
  default_skip_if_created_after_fire: boolean;
  default_quiet_hours: QuietHours | null;
  fields: RegistryField[];
  default_fields: string[];
  filter_keys: OutboundFilterKey[];
}

export interface RegistryWhatsapp {
  languages: { code: string; label: string }[];
  default_language: string;
  quick_reply_max: number;
  quick_reply_payload_max: number;
  quick_reply_tokens: string[];
  /** WA-1 (absent from older fixtures). */
  button_actions?: RegistryButtonAction[];
}

/** GET /registry → whatsapp.button_actions[i] */
export interface RegistryButtonAction {
  key: string;
  label: string;
  /** null = no payload parameter is sent («Sin acción»). Shown only under «Ver detalles técnicos». */
  payload: string | null;
  entities: OutboundEntity[];
}

export interface Registry {
  api_version: string;
  events: RegistryEvent[];
  /** hooks-3 (absent from older fixtures). */
  anchors?: RegistryAnchor[];
  whatsapp?: RegistryWhatsapp;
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
  /** hooks-3: scheduled triggers' next sends; null/absent for event triggers. */
  upcoming?: UpcomingOccurrence[] | null;
  /** hooks-3: the WhatsApp message rendered for the sample record, or the template's error. */
  whatsapp?: WhatsappPreview | { error: string } | null;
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
