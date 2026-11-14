import { RESPONSE_EXCERPT_CHARS, RETRY_AFTER_CAP_MS, RETRY_JITTER, RETRY_SCHEDULE_MS } from './constants.js';
import type { TransportResult } from './transport.js';

/**
 * What one HTTP attempt means for its delivery. Pure.
 *
 *   2xx                                    → success (a JSON body's string `external_id` is kept)
 *   408, 429, 5xx, timeout, connection     → retry (429 honours Retry-After, capped at 1 h)
 *   3xx                                    → fail, no retry ("La dirección redirige; usa la URL final")
 *   other 4xx                              → fail, no retry (the receiver refused on purpose)
 *
 * Every non-success counts as a failure for auto-pause, retryable or not.
 */

export type AttemptOutcome =
  | { kind: 'success'; statusCode: number; externalId: string | null; excerpt: string | null }
  | { kind: 'retry'; statusCode: number | null; error: string; excerpt: string | null; retryAfterMs: number | null }
  | { kind: 'fail'; statusCode: number | null; error: string; excerpt: string | null };

export function excerptOf(body: string | null | undefined): string | null {
  if (!body) return null;
  return body.length > RESPONSE_EXCERPT_CHARS ? body.slice(0, RESPONSE_EXCERPT_CHARS) : body;
}

function externalIdOf(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const v = (parsed as Record<string, unknown>).external_id;
      if (typeof v === 'string' && v.trim() !== '') return v.trim().slice(0, 255);
    }
  } catch {
    /* not JSON — just the excerpt */
  }
  return null;
}

/** Retry-After → milliseconds (delta-seconds or an HTTP date), capped at 1 h; null if absent/invalid. */
export function parseRetryAfter(value: string | null, now: Date = new Date()): number | null {
  if (!value) return null;
  const v = value.trim();
  let ms: number;
  if (/^\d+$/.test(v)) ms = Number(v) * 1000;
  else {
    const at = Date.parse(v);
    if (Number.isNaN(at)) return null;
    ms = at - now.getTime();
  }
  return Math.min(Math.max(ms, 0), RETRY_AFTER_CAP_MS);
}

export function classifyAttempt(result: TransportResult, now: Date = new Date()): AttemptOutcome {
  if (result.kind === 'error') {
    return result.error === 'timeout'
      ? { kind: 'retry', statusCode: null, error: 'El receptor no respondió en 10 segundos.', excerpt: null, retryAfterMs: null }
      : { kind: 'retry', statusCode: null, error: 'No se pudo conectar con el receptor.', excerpt: null, retryAfterMs: null };
  }
  const s = result.status;
  const excerpt = excerptOf(result.body);
  if (s >= 200 && s < 300) return { kind: 'success', statusCode: s, externalId: externalIdOf(result.body), excerpt };
  if (s === 429) return { kind: 'retry', statusCode: s, error: 'El receptor pidió esperar (HTTP 429).', excerpt, retryAfterMs: parseRetryAfter(result.retryAfter, now) };
  if (s === 408 || (s >= 500 && s < 600)) return { kind: 'retry', statusCode: s, error: `El receptor falló (HTTP ${s}).`, excerpt, retryAfterMs: null };
  if (s >= 300 && s < 400) return { kind: 'fail', statusCode: s, error: 'La dirección redirige; usa la URL final.', excerpt };
  return { kind: 'fail', statusCode: s, error: `El receptor rechazó el envío (HTTP ${s}).`, excerpt };
}

/** Delay before the next attempt after attempt number `attempt` (1-based) failed, with ±jitter. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = RETRY_SCHEDULE_MS[Math.min(Math.max(attempt, 1), RETRY_SCHEDULE_MS.length) - 1];
  const factor = 1 + (random() * 2 - 1) * RETRY_JITTER;
  return Math.round(base * factor);
}
