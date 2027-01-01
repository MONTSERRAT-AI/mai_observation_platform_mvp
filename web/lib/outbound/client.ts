/**
 * hooks-2 — the browser's ONLY way to talk to the outbound API (/api/outbound/{clientId}/…, built in
 * hooks-1). Every call resolves to a Result — never throws — so each component can render a loading,
 * error and success state without try/catch. Server messages are already plain Spanish; they are
 * passed through untouched. No business logic here: shapes in, shapes out.
 */
import { COPY, type DeliveryFilterValue } from "./labels";
import type {
  DeliveryDetail,
  DeliveryPage,
  DeliveryView,
  DestinationView,
  DestinationWithSecret,
  OutboundPreset,
  PreviewResult,
  Schedule,
  WhatsappTemplate,
  Registry,
  ConnectionState,
  ConnectionView,
  TemplateList,
  Summary,
  TriggerFilters,
  TriggerView,
} from "./types";

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; error: string };

/** Low-level fetch; exported for tests that stub `globalThis.fetch`. */
export async function apiFetch<T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, body?: unknown): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      cache: "no-store",
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    return { ok: false, status: 0, error: COPY.networkError };
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (res.ok) return { ok: true, data: json as T };
  const msg = json && typeof json === "object" && typeof (json as { error?: unknown }).error === "string" ? (json as { error: string }).error : null;
  // The gate's refusal body is the literal "forbidden"; never show that word to an owner.
  const error = !msg || msg === "forbidden" ? (res.status === 401 ? "Tu sesión terminó. Vuelve a iniciar sesión." : COPY.genericError) : msg;
  return { ok: false, status: res.status, error };
}

export interface DeliveryQuery {
  status?: DeliveryFilterValue | "";
  trigger_id?: string;
  destination_id?: string;
  /** ISO instants (from inclusive, to exclusive). */
  from?: string;
  to?: string;
  cursor?: string | null;
  limit?: number;
}

/** Maps the UI filter to the API query: tests are visible by default (with a «Prueba» badge);
 *  «Prueba» narrows to tests only; «Reintentando» is the API's virtual `retrying` status. */
export function deliveryQueryString(q: DeliveryQuery): string {
  const p = new URLSearchParams();
  if (q.status === "test") p.set("include_tests", "only");
  else {
    p.set("include_tests", "1");
    if (q.status) p.set("status", q.status);
  }
  if (q.trigger_id) p.set("trigger_id", q.trigger_id);
  if (q.destination_id) p.set("destination_id", q.destination_id);
  if (q.from) p.set("from", q.from);
  if (q.to) p.set("to", q.to);
  if (q.cursor) p.set("cursor", q.cursor);
  p.set("limit", String(q.limit ?? 50));
  return p.toString();
}

export interface TriggerInput {
  name: string;
  /** Event triggers only (a scheduled trigger sends `kind` + `schedule` instead). */
  event_type?: string;
  kind?: "event" | "scheduled";
  schedule?: Schedule;
  destination_id: string | null;
  fields: string[];
  filters: TriggerFilters;
  enabled?: boolean;
  /** null removes it (edit). */
  whatsapp_template?: WhatsappTemplate | null;
  template_key?: string | null;
}

/** What a preview / test send describes when the trigger is not saved yet. */
export interface UnsavedTrigger {
  kind?: "event" | "scheduled";
  event_type?: string;
  schedule?: Schedule;
  fields?: string[];
  filters?: TriggerFilters;
  whatsapp_template?: WhatsappTemplate | null;
}

export function outboundClient(clientId: string) {
  const base = `/api/outbound/${encodeURIComponent(clientId)}`;
  const enc = encodeURIComponent;
  return {
    registry: () => apiFetch<Registry>("GET", `${base}/registry`),
    summary: () => apiFetch<Summary>("GET", `${base}/summary`),

    listDestinations: () => apiFetch<{ destinations: DestinationView[] }>("GET", `${base}/destinations`),
    createDestination: (input: { name: string; url: string }) => apiFetch<DestinationWithSecret>("POST", `${base}/destinations`, input),
    updateDestination: (id: string, input: { name?: string; url?: string }) => apiFetch<DestinationView>("PATCH", `${base}/destinations/${enc(id)}`, input),
    deleteDestination: (id: string) => apiFetch<{ id: string }>("DELETE", `${base}/destinations/${enc(id)}`),
    pauseDestination: (id: string) => apiFetch<DestinationView>("POST", `${base}/destinations/${enc(id)}/pause`),
    resumeDestination: (id: string) => apiFetch<DestinationView>("POST", `${base}/destinations/${enc(id)}/resume`),
    rotateSecret: (id: string) => apiFetch<DestinationWithSecret>("POST", `${base}/destinations/${enc(id)}/rotate-secret`),
    /** Synchronous send of fabricated data (`"test": true`); up to ~15 s. HTTP 200 even when the
     *  receiver failed — branch on `data.status`. Omit `trigger_id` rather than sending null. */
    testDestination: (id: string, input: { trigger_id?: string; whatsapp_to?: string } & UnsavedTrigger = {}) =>
      apiFetch<DeliveryView>("POST", `${base}/destinations/${enc(id)}/test`, input),

    listTriggers: () => apiFetch<{ triggers: TriggerView[] }>("GET", `${base}/triggers`),
    getTrigger: (id: string) => apiFetch<TriggerView>("GET", `${base}/triggers/${enc(id)}`),
    createTrigger: (input: TriggerInput) => apiFetch<TriggerView>("POST", `${base}/triggers`, input),
    updateTrigger: (id: string, input: Partial<Omit<TriggerInput, "enabled" | "event_type" | "kind" | "template_key">>) =>
      apiFetch<TriggerView>("PATCH", `${base}/triggers/${enc(id)}`, input),
    deleteTrigger: (id: string) => apiFetch<{ id: string }>("DELETE", `${base}/triggers/${enc(id)}`),
    setTriggerEnabled: (id: string, enabled: boolean) => apiFetch<TriggerView>("POST", `${base}/triggers/${enc(id)}/${enabled ? "enable" : "disable"}`),
    /** Built from the client's most recent REAL record; nothing is sent. */
    preview: (input: UnsavedTrigger) => apiFetch<PreviewResult>("POST", `${base}/triggers/preview`, input),
    /** hooks-3 «Plantillas listas». */
    presets: () => apiFetch<{ presets: OutboundPreset[] }>("GET", `${base}/presets`),

    /** WA-1 — the read-only WhatsApp (Meta) connection. The token is sent once, on save; never read back. */
    whatsappConnection: () => apiFetch<ConnectionState>("GET", `${base}/whatsapp/connection`),
    saveWhatsappConnection: (input: { waba_id: string; access_token: string }) => apiFetch<ConnectionView>("PUT", `${base}/whatsapp/connection`, input),
    checkWhatsappConnection: () => apiFetch<ConnectionView>("POST", `${base}/whatsapp/connection/check`),
    deleteWhatsappConnection: () => apiFetch<{ deleted: true }>("DELETE", `${base}/whatsapp/connection`),
    /** The cached catalog; `auto` = the step opening (refreshes first when older than 10 min). */
    whatsappTemplates: (auto = false) => apiFetch<TemplateList>("GET", `${base}/whatsapp/templates${auto ? "?auto=1" : ""}`),
    refreshWhatsappTemplates: () => apiFetch<TemplateList>("POST", `${base}/whatsapp/templates/refresh`),

    listDeliveries: (q: DeliveryQuery) => apiFetch<DeliveryPage>("GET", `${base}/deliveries?${deliveryQueryString(q)}`),
    getDelivery: (id: string) => apiFetch<DeliveryDetail>("GET", `${base}/deliveries/${enc(id)}`),
    resend: (id: string) => apiFetch<DeliveryView>("POST", `${base}/deliveries/${enc(id)}/resend`),
  };
}

export type OutboundClient = ReturnType<typeof outboundClient>;
