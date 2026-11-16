/**
 * Outbound webhooks — every tunable in ONE place (limits, timings, sizes). Pure.
 */

/** Per-client caps, enforced server-side on create (src/outbound/service.ts). */
export const MAX_DESTINATIONS_PER_CLIENT = 20;
export const MAX_TRIGGERS_PER_CLIENT = 50;

/** HTTP. */
export const REQUEST_TIMEOUT_MS = 10_000;
export const RESPONSE_READ_CAP_BYTES = 64 * 1024;
export const RESPONSE_EXCERPT_CHARS = 2 * 1024;
export const USER_AGENT = 'MAI-Webhooks/1.0';

/** Delivery lifecycle. */
export const DEFAULT_DELIVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Retry delays after attempt N fails (index N-1); past the end, the last one repeats. */
export const RETRY_SCHEDULE_MS = [30e3, 2 * 60e3, 10 * 60e3, 30 * 60e3, 60 * 60e3, 3 * 60 * 60e3, 6 * 60 * 60e3] as const;
/** ±fraction of random jitter on each retry delay. */
export const RETRY_JITTER = 0.2;
export const RETRY_AFTER_CAP_MS = 60 * 60 * 1000;
/** A delivery left in `sending` this long (the worker died mid-request) goes back to pending. */
export const STUCK_SENDING_MS = 2 * 60 * 1000;
/** Max in-flight requests per destination, across every worker instance. */
export const MAX_IN_FLIGHT_PER_DESTINATION = 5;

/** Auto-pause. */
export const AUTO_PAUSE_CONSECUTIVE_FAILURES = 20;
export const AUTO_PAUSE_FAILING_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Secret rotation grace window: the previous secret keeps signing (second v1) this long. */
export const SECRET_ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;

/** Manual resend: at most one per source delivery per this window. */
export const RESEND_RATE_WINDOW_MS = 60 * 1000;

/** Retention. */
export const PAYLOAD_RETENTION_DAYS = 30;
export const ROW_RETENTION_DAYS = 90;

/** Worker cadence (overridable by env, see worker.ts). */
export const DEFAULT_FANOUT_INTERVAL_SECONDS = 5;
export const DEFAULT_DISPATCH_INTERVAL_SECONDS = 5;
export const DEFAULT_RETENTION_INTERVAL_SECONDS = 24 * 60 * 60;
export const FANOUT_BATCH = 100;
export const DISPATCH_DESTINATIONS_PER_CYCLE = 50;

/** Payments carry no currency column yet; every client bills in COP today (scaling-todo). */
export const DEFAULT_CURRENCY = 'COP';

// ── Public ids ────────────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** `evt_…` / `dlv_…` — the uuid's 32 hex digits behind a type prefix (Stripe-style). */
export function publicId(prefix: 'evt' | 'dlv' | 'dst' | 'trg', uuid: string): string {
  return `${prefix}_${uuid.replace(/-/g, '').toLowerCase()}`;
}

/** Accept a public id (`dlv_…`) or a bare uuid; return the uuid, or null when malformed. */
export function parsePublicId(prefix: 'evt' | 'dlv' | 'dst' | 'trg', value: string): string | null {
  const raw = value.startsWith(`${prefix}_`) ? value.slice(prefix.length + 1) : value;
  if (!UUID_RE.test(raw)) return null;
  const hex = raw.replace(/-/g, '').toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
