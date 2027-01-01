import { inactiveCloud, INACTIVE_CLOUD } from '../n8n/cloud.js';
import { INTERNAL_REMINDER } from './reminderRoute.js';
import { query, withTransaction } from '../db/client.js';
import { decrypt } from '../crypto.js';
import { logger } from '../logger.js';
import { getDestinationSecrets, insertOutboundAudit } from '../db/repositories/outbound.js';
import {
  AUTO_PAUSE_CONSECUTIVE_FAILURES,
  AUTO_PAUSE_FAILING_WINDOW_MS,
  DEFAULT_DELIVERY_WINDOW_MS,
  DISPATCH_DESTINATIONS_PER_CYCLE,
  MAX_IN_FLIGHT_PER_DESTINATION,
  STUCK_SENDING_MS,
  USER_AGENT,
} from './constants.js';
import { serializeEnvelope } from './payload.js';
import { buildScheduledPayload, type DataDecorator } from './scheduled.js';
import { decorateWithWhatsapp } from './whatsapp.js';
import { recordSentWhatsapp } from './conversationRecord.js';
import { backoffMs, classifyAttempt, type AttemptOutcome } from './retry.js';
import { signatureHeader } from './signing.js';
import { pinnedTransport, type Transport } from './transport.js';
import { URL_POLICY_MESSAGE, resolveOutboundUrl, systemLookup, type Lookup } from './urlPolicy.js';
import { STAGING_BLOCKED_MESSAGE, checkEgress } from '../egress.js';
import { raiseAlertSafely } from '../alerts/store.js';
import { publicId } from './constants.js';
import { UNCONFIRMED_INTERRUPTED, deliveryTimeZone, humanizeMessageTimes, resolveReminderTransport, sendReminderToMeta, type DirectOutcome } from './direct.js';
import type { SendableAccount } from '../db/repositories/inboxChannels.js';

/**
 * DISPATCH — send due deliveries. Safe with any number of worker instances:
 *
 *  1. RECOVER: a delivery `sending` for > 2 min (its worker died mid-request) → back to `pending`
 *     (a test delivery → `failed`: tests never retry). An `interrupted` attempt row records it.
 *  2. EXPIRE: `pending` past its deadline (deadline_at, else created_at + 24 h) → `expired`, never sent.
 *  3. CANCEL: `pending` whose trigger was disabled/deleted or whose destination was deleted →
 *     `cancelled`. A PAUSED / AUTO-PAUSED destination does NOT cancel: its deliveries stay `pending`
 *     (nothing is sent while paused) and expire by their deadline if it is not resumed in time.
 *  4. CLAIM, per destination, in a short transaction holding that destination's row lock
 *     (FOR UPDATE SKIP LOCKED): count its in-flight (`sending`) real deliveries, claim at most
 *     5 − in-flight due ones (FOR UPDATE SKIP LOCKED), mark them `sending`. The row lock serialises
 *     the count-and-claim across instances, so the 5-per-destination cap is global, and one
 *     client's slow receiver never starves the others (each destination is capped separately and
 *     sends are not awaited by the cycle).
 *  5. SEND each claimed delivery (outside any transaction): re-validate the URL (DNS can change)
 *     and connect to the pinned IP; sign; POST; record the attempt + the outcome + the
 *     destination's failure streak (auto-pause) in one short transaction.
 *
 * saas-4A-4 — DIRECT REMINDERS: a delivery carrying a WhatsApp message (`data.whatsapp.message`) of a
 * client on «mai» with a WhatsApp connection goes straight to Meta (direct.ts) instead of the webhook;
 * every other delivery is untouched. The attempt is marked `transport = 'meta'` BEFORE the call, so a
 * direct attempt interrupted mid-send is never sent again: recovery makes it 'unconfirmed' («Sin
 * confirmar», terminal) instead of 'pending'. Direct outcomes never touch the destination's failure
 * streak (that streak is the webhook's health). A reminder that ends failed or unconfirmed — either
 * route — raises `reminder_failed` (no customer text in the alert).
 *
 * Payload: an EVENT delivery's exact body is the stored envelope (built at fan-out). A SCHEDULED
 * delivery (occurrence_key set, hooks-3) is rebuilt from live data right before EVERY attempt
 * (scheduled.ts): if the occurrence is no longer valid (cancelled, moved, gone) it is cancelled with
 * its reason and nothing is sent; otherwise the fresh envelope is stored (the log shows the exact
 * bytes) and signed.
 */

export interface DispatchDeps {
  transport: Transport;
  lookup: Lookup;
  now: () => Date;
  random: () => number;
  /** hooks-3: extra `data` for a scheduled payload (the WhatsApp message). */
  decorate?: DataDecorator;
  /** saas-4A-4, tests only: replaces the network for a direct Meta send (after the egress decision). */
  metaFetch?: typeof fetch;
}

export const defaultDispatchDeps = (): DispatchDeps => ({
  transport: pinnedTransport(),
  lookup: systemLookup,
  now: () => new Date(),
  random: Math.random,
  decorate: ({ trigger, snapshot, data }) => decorateWithWhatsapp(trigger, snapshot, data),
});

export interface ClaimedDelivery {
  id: string;
  tenant_id: string;
  client_id: string;
  destination_id: string | null;
  trigger_id: string | null;
  is_test: boolean;
  attempt_count: number;
  payload: Record<string, unknown> | null;
  sending_started_at: Date;
  /** hooks-3: set on scheduled deliveries (payload rebuilt at send time). */
  occurrence_key: string | null;
  entity_type: string | null;
  entity_id: string | null;
  fire_at: Date | null;
  /** saas-4A-4: 'meta' while/after a direct attempt; NULL = the webhook. */
  transport: 'meta' | null;
}

export const CLAIM_COLS = `id, tenant_id, client_id, destination_id, trigger_id, is_test, attempt_count, payload, sending_started_at,
  occurrence_key, entity_type, entity_id, fire_at, transport`;
const LOOKUP_TIMEOUT_MS = 5_000;

export interface DispatchResult {
  recovered: number;
  expired: number;
  cancelled: number;
  claimed: number;
  succeeded: number;
  retried: number;
  failed: number;
}

/** In-flight sends of this process (so shutdown can wait for them). */
const inFlight = new Set<Promise<unknown>>();

export async function waitForInFlight(): Promise<void> {
  await Promise.allSettled([...inFlight]);
}

// ── 1–3: housekeeping ─────────────────────────────────────────────────────────

async function recoverStuck(tenantScope: string | undefined): Promise<number> {
  const params: unknown[] = [STUCK_SENDING_MS];
  const scope = tenantScope ? (params.push(tenantScope), 'AND tenant_id = $2') : '';
  // saas-4A-4: a DIRECT attempt (transport 'meta') may already have reached the customer → never
  // back to pending: 'unconfirmed', terminal, with an alert.
  params.push(UNCONFIRMED_INTERRUPTED);
  const unconfirmedParam = `$${params.length}`;
  const r = await query<{ id: string; tenant_id: string; client_id: string; attempt_count: number; trigger_id: string | null; status: string }>(
    `UPDATE outbound_deliveries
        SET status = CASE WHEN is_test THEN 'failed' WHEN transport = 'meta' THEN 'unconfirmed' ELSE 'pending' END,
            next_attempt_at = now(), sending_started_at = NULL,
            last_error = CASE WHEN transport = 'meta' AND NOT is_test THEN ${unconfirmedParam} ELSE 'El envío se interrumpió; se reintentará.' END,
            updated_at = now()
      WHERE status = 'sending' AND sending_started_at < now() - ($1::bigint * interval '1 millisecond') ${scope}
      RETURNING id, tenant_id, client_id, attempt_count, trigger_id, status`,
    params,
  );
  for (const d of r.rows) {
    await query(
      `INSERT INTO outbound_delivery_attempts (tenant_id, client_id, delivery_id, attempt_number, started_at, error)
       VALUES ($1, $2, $3, $4, now(), 'interrupted') ON CONFLICT (delivery_id, attempt_number) DO NOTHING`,
      [d.tenant_id, d.client_id, d.id, Math.max(d.attempt_count, 1)],
    );
    if (d.status === 'unconfirmed') {
      await alertReminderFailed({ tenant_id: d.tenant_id, client_id: d.client_id, id: d.id, trigger_id: d.trigger_id }, { route: 'meta', status: 'unconfirmed', statusCode: null, error: UNCONFIRMED_INTERRUPTED });
    }
  }
  return r.rowCount ?? 0;
}

async function expireOverdue(tenantScope: string | undefined): Promise<number> {
  const params: unknown[] = [DEFAULT_DELIVERY_WINDOW_MS];
  const scope = tenantScope ? (params.push(tenantScope), 'AND tenant_id = $2') : '';
  const r = await query(
    `UPDATE outbound_deliveries
        SET status = 'expired', updated_at = now(),
            last_error = COALESCE(last_error, 'Venció el plazo sin poder entregarse.')
      WHERE status = 'pending'
        AND COALESCE(deadline_at, created_at + ($1::bigint * interval '1 millisecond')) <= now() ${scope}`,
    params,
  );
  return r.rowCount ?? 0;
}

// Reuse the same occurrence across a deploy, retry or explicit switch back.
// Only pending scheduled WhatsApp deliveries can move between queues. Never
// move a sending/uncertain delivery or reset its attempts, deadline or backoff.
async function routePendingReminders(tenantId?: string): Promise<void> {
  await query(
    `UPDATE outbound_deliveries d
        SET destination_id = CASE WHEN ${INTERNAL_REMINDER} THEN NULL ELSE t.destination_id END, updated_at=now()
       FROM outbound_triggers t
      WHERE d.tenant_id=t.tenant_id AND d.client_id=t.client_id AND d.trigger_id=t.id
        AND d.status='pending' AND NOT d.is_test AND d.occurrence_key IS NOT NULL
        AND t.enabled AND t.deleted_at IS NULL AND t.kind='scheduled' AND t.whatsapp_template IS NOT NULL
        AND ($1::uuid IS NULL OR d.tenant_id=$1)
        AND CASE WHEN ${INTERNAL_REMINDER} THEN d.destination_id IS NOT NULL
                 ELSE d.destination_id IS NULL AND t.destination_id IS NOT NULL END`,
    [tenantId ?? null],
  );
}

async function cancelOrphans(tenantScope: string | undefined): Promise<number> {
  const params: unknown[] = [];
  const scope = tenantScope ? (params.push(tenantScope), 'AND d.tenant_id = $1') : '';
  const a = await query(
    `UPDATE outbound_deliveries d
        SET status = 'cancelled', last_error = 'El disparador se desactivó o se eliminó.', updated_at = now()
       FROM outbound_triggers t
      WHERE d.status = 'pending' AND t.id = d.trigger_id AND (NOT t.enabled OR t.deleted_at IS NOT NULL) ${scope}`,
    params,
  );
  const b = await query(
    `UPDATE outbound_deliveries d
        SET status = 'cancelled', last_error = 'El destino se eliminó.', updated_at = now()
       FROM outbound_destinations ds
      WHERE d.status = 'pending' AND ds.id = d.destination_id AND ds.deleted_at IS NOT NULL ${scope}`,
    params,
  );
  return (a.rowCount ?? 0) + (b.rowCount ?? 0);
}

// ── 4: claim ──────────────────────────────────────────────────────────────────

async function claimForDestination(dest: { destination_id: string | null; tenant_id: string; client_id: string }): Promise<ClaimedDelivery[]> {
  return withTransaction(async (c) => {
    // A direct queue belongs to exactly one business. Serialize claimers on
    // that business, never on the old webhook or a global NULL destination.
    const lock = dest.destination_id === null
      ? await c.query(`SELECT id FROM clients WHERE tenant_id=$1 AND id=$2 FOR NO KEY UPDATE SKIP LOCKED`,
        [dest.tenant_id, dest.client_id])
      : await c.query(`SELECT id FROM outbound_destinations
          WHERE id=$1 AND tenant_id=$2 AND client_id=$3 AND status='active' AND deleted_at IS NULL
          FOR UPDATE SKIP LOCKED`, [dest.destination_id, dest.tenant_id, dest.client_id]);
    if (!lock.rowCount) return [];
    const busy = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM outbound_deliveries
        WHERE destination_id IS NOT DISTINCT FROM $1::uuid AND tenant_id=$2 AND client_id=$3
          AND status='sending' AND NOT is_test`,
      [dest.destination_id, dest.tenant_id, dest.client_id],
    );
    const slots = MAX_IN_FLIGHT_PER_DESTINATION - (busy.rows[0]?.n ?? 0);
    if (slots <= 0) return [];
    const r = await c.query<ClaimedDelivery>(
      `UPDATE outbound_deliveries
          SET status = 'sending', sending_started_at = now(), attempt_count = attempt_count + 1, updated_at = now()
        WHERE id IN (
          SELECT d.id FROM outbound_deliveries d
            JOIN outbound_triggers t ON t.id = d.trigger_id AND t.tenant_id = d.tenant_id AND t.client_id = d.client_id
           WHERE d.destination_id IS NOT DISTINCT FROM $1::uuid AND d.tenant_id = $2 AND d.client_id = $3
             AND d.status = 'pending' AND d.next_attempt_at <= now()
             AND COALESCE(d.deadline_at, d.created_at + ($5::bigint * interval '1 millisecond')) > now()
             AND t.enabled AND t.deleted_at IS NULL
           ORDER BY d.next_attempt_at
           LIMIT $4
           FOR UPDATE OF d SKIP LOCKED)
        RETURNING ${CLAIM_COLS}`,
      [dest.destination_id, dest.tenant_id, dest.client_id, slots, DEFAULT_DELIVERY_WINDOW_MS],
    );
    return r.rows;
  });
}

// ── 5: send + record ──────────────────────────────────────────────────────────

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('lookup timeout')), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

export interface AttemptReport {
  outcome: AttemptOutcome;
  latencyMs: number | null;
}

/** Send ONE delivery that is already `sending` (claimed by the worker, or created so by a test send),
 *  and record the result. Never throws for a receiver problem; it records it. */
export async function deliverClaimed(deps: DispatchDeps, d: ClaimedDelivery): Promise<AttemptReport> {
  const startedAt = deps.now();
  let outcome: AttemptOutcome;
  let latencyMs: number | null = null;

  if (d.occurrence_key && !d.is_test) {
    const built = await buildScheduledPayload(d, deps.decorate);
    if (!built.ok) {
      // Not an attempt: nothing was sent. The claim's attempt_count bump is undone.
      await query(
        `UPDATE outbound_deliveries
            SET status = 'cancelled', sending_started_at = NULL, attempt_count = GREATEST(attempt_count - 1, 0),
                last_error = $2, updated_at = now()
          WHERE id = $1 AND status = 'sending'`,
        [d.id, built.reason],
      );
      return { outcome: { kind: 'fail', statusCode: null, error: built.reason, excerpt: null }, latencyMs: null };
    }
    d = { ...d, payload: built.payload as unknown as Record<string, unknown> };
    await query(`UPDATE outbound_deliveries SET payload = $2, updated_at = now() WHERE id = $1 AND status = 'sending'`, [d.id, JSON.stringify(built.payload)]);
  }

  // saas-4A-4: a reminder (WhatsApp message) of a client on «mai» with a connection goes straight to Meta.
  const waMessage = whatsappMessageOf(d.payload);
  if (waMessage && !d.is_test) {
    const route = await resolveReminderTransport(d.tenant_id, d.client_id);
    if (route.kind === 'meta') return deliverDirect(deps, d, route.account, waMessage);
    if (route.kind === 'blocked') return failDirect(d, deps, startedAt, route.reason);
  }

  // No webhook lookup, URL, signature or secret on a direct attempt. A
  // switch racing the claim must never cause an unverified fallback.
  const destinationId = d.destination_id;
  if (!destinationId) return failDirect(d, deps, startedAt, 'Este recordatorio no tiene una ruta de WhatsApp disponible.');
  const dest = await query<{ url: string; status: string; deleted_at: Date | null }>(
    `SELECT url, status, deleted_at FROM outbound_destinations WHERE id = $1 AND tenant_id = $2 AND client_id = $3`,
    [d.destination_id, d.tenant_id, d.client_id],
  );
  const row = dest.rows[0];
  if (!row || row.deleted_at) {
    const error = 'El destino se eliminó.';
    await query(
      `UPDATE outbound_deliveries SET status='cancelled', sending_started_at=NULL, last_error=$2, updated_at=now()
        WHERE id=$1 AND status='sending'`, [d.id, error],
    );
    return { outcome: { kind: 'fail', statusCode: null, error, excerpt: null }, latencyMs: null };
  }
  if (d.transport === 'meta') {
    // An earlier attempt went direct; this one goes through the webhook (the client is back on n8n).
    await query(`UPDATE outbound_deliveries SET transport = NULL, updated_at = now() WHERE id = $1 AND status = 'sending'`, [d.id]);
    d = { ...d, transport: null };
  }

  if (!d.payload) {
    outcome = { kind: 'fail', statusCode: null, error: 'La entrega no tiene contenido para enviar.', excerpt: null };
  } else if (await inactiveCloud(d.tenant_id, row.url)) {
    outcome = { kind: 'fail', statusCode: null, error: INACTIVE_CLOUD, excerpt: null };
  } else if (!checkEgress(row.url, 'outbound_webhook', { method: 'POST' })) {
    // Staging kill switch (src/egress.ts): nothing leaves; the delivery is recorded as blocked.
    outcome = { kind: 'fail', statusCode: null, error: STAGING_BLOCKED_MESSAGE, excerpt: null };
  } else {
    const resolved = await resolveOutboundUrl(row.url, (h) => withTimeout(deps.lookup(h), LOOKUP_TIMEOUT_MS)).catch(
      () => ({ ok: false as const, error: 'dns_failed' as const }),
    );
    if (!resolved.ok) {
      // DNS trouble is transient → retry; a URL that now points somewhere internal never is.
      outcome =
        resolved.error === 'dns_failed'
          ? { kind: 'retry', statusCode: null, error: URL_POLICY_MESSAGE.dns_failed, excerpt: null, retryAfterMs: null }
          : { kind: 'fail', statusCode: null, error: URL_POLICY_MESSAGE[resolved.error], excerpt: null };
    } else {
      const secrets = await getDestinationSecrets(d.tenant_id, d.client_id, destinationId);
      if (!secrets) {
        outcome = { kind: 'fail', statusCode: null, error: 'El destino no tiene una clave de firma.', excerpt: null };
      } else {
        const keys = [decrypt(secrets.secret_encrypted)];
        if (secrets.previous_secret_encrypted) keys.push(decrypt(secrets.previous_secret_encrypted));
        const body = serializeEnvelope(d.payload);
        const t = Math.floor(deps.now().getTime() / 1000);
        const result = await deps.transport({
          url: resolved.url,
          address: resolved.address,
          family: resolved.family,
          body,
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT,
            'MAI-Event-Id': String(d.payload.id ?? ''),
            'MAI-Delivery-Id': String(d.payload.delivery_id ?? ''),
            'MAI-Event-Type': String(d.payload.type ?? ''),
            'MAI-Signature': signatureHeader(body, keys, t),
          },
        });
        latencyMs = result.latencyMs;
        outcome = classifyAttempt(result, deps.now());
      }
    }
  }

  const applied = await recordOutcome(deps, d, startedAt, outcome, latencyMs);
  // rem-2: a sent WhatsApp template joins the contact's conversation (after commit; fail-safe).
  if (applied && outcome.kind === 'success' && !d.is_test && outcome.externalId) {
    await recordSentWhatsapp(d, outcome.externalId);
  }
  // saas-4A-4: a reminder that ends failed through the webhook raises the alert too.
  if (applied && outcome.kind === 'fail' && !d.is_test && waMessage) {
    await alertReminderFailed(d, { route: 'webhook', status: 'failed', statusCode: outcome.statusCode, error: outcome.error });
  }
  return { outcome, latencyMs };
}

/** The Cloud API message a delivery carries (`data.whatsapp.message`), or null. */
function whatsappMessageOf(payload: Record<string, unknown> | null): Record<string, unknown> | null {
  const data = payload?.data as Record<string, unknown> | undefined;
  const wa = data?.whatsapp as Record<string, unknown> | undefined;
  const m = wa?.message;
  return m && typeof m === 'object' && !Array.isArray(m) ? (m as Record<string, unknown>) : null;
}

async function failDirect(d: ClaimedDelivery, deps: DispatchDeps, startedAt: Date, error: string): Promise<AttemptReport> {
  const outcome: AttemptOutcome = { kind: 'fail', statusCode: null, error, excerpt: null };
  if (await recordOutcome(deps, d, startedAt, outcome, null, { direct: true, unconfirmed: false })) {
    await alertReminderFailed(d, { route: 'meta', status: 'failed', statusCode: null, error });
  }
  return { outcome, latencyMs: null };
}

/**
 * saas-4A-4 — ONE direct attempt: mark → readable times → store the exact message → one Graph POST →
 * record. A `retry` follows MAI's schedule; `unconfirmed` and `failed` are terminal.
 */
async function deliverDirect(deps: DispatchDeps, d: ClaimedDelivery, account: SendableAccount, message: Record<string, unknown>): Promise<AttemptReport> {
  const startedAt = deps.now();
  // The mark is committed BEFORE the call: if this worker dies during it, recovery never resends.
  const mark = await query(`UPDATE outbound_deliveries SET transport = 'meta', updated_at = now() WHERE id = $1 AND status = 'sending' RETURNING id`, [d.id]);
  if (!mark.rowCount) return { outcome: { kind: 'fail', statusCode: null, error: 'La entrega ya no estaba en envío.', excerpt: null }, latencyMs: null };
  const sent = humanizeMessageTimes(message, await deliveryTimeZone(d));
  const data = { ...((d.payload!.data as Record<string, unknown>) ?? {}) };
  data.whatsapp = { ...((data.whatsapp as Record<string, unknown>) ?? {}), message: sent };
  d = { ...d, transport: 'meta', payload: { ...d.payload!, data } };
  await query(`UPDATE outbound_deliveries SET payload = $2, updated_at = now() WHERE id = $1 AND status = 'sending'`, [d.id, JSON.stringify(d.payload)]);

  const t0 = Date.now();
  const r: DirectOutcome = await sendReminderToMeta({ tenantId: d.tenant_id, clientId: d.client_id, account, message: sent }, { fetcher: deps.metaFetch });
  const latencyMs = Date.now() - t0;
  const outcome: AttemptOutcome =
    r.kind === 'sent'
      ? { kind: 'success', statusCode: r.statusCode, externalId: r.externalId, excerpt: r.excerpt }
      : r.kind === 'retry'
        ? { kind: 'retry', statusCode: r.statusCode, error: r.error, excerpt: r.excerpt, retryAfterMs: null }
        : { kind: 'fail', statusCode: r.statusCode, error: r.error, excerpt: r.excerpt };
  const applied = await recordOutcome(deps, d, startedAt, outcome, latencyMs, { direct: true, unconfirmed: r.kind === 'unconfirmed' });
  if (!applied) return { outcome, latencyMs };
  if (r.kind === 'sent') {
    await recordSentWhatsapp(d, r.externalId, { accountId: account.id, namespace: account.thread_namespace ?? `inbox-channel:${account.id}` });
  } else if (r.kind === 'failed' || r.kind === 'unconfirmed') {
    await alertReminderFailed(d, { route: 'meta', status: r.kind, statusCode: r.statusCode, error: r.error });
  }
  return { outcome, latencyMs };
}

/** `reminder_failed`, once per client per cooldown (src/alerts/catalog.ts). Ids and reasons only. */
async function alertReminderFailed(
  d: Pick<ClaimedDelivery, 'tenant_id' | 'client_id' | 'id' | 'trigger_id'>,
  x: { route: 'meta' | 'webhook'; status: 'failed' | 'unconfirmed'; statusCode: number | null; error: string },
): Promise<void> {
  // Staging's kill switch is a deliberate «not sent», not an incident.
  if (x.error === STAGING_BLOCKED_MESSAGE) return;
  await raiseAlertSafely({
    kind: 'reminder_failed',
    tenantId: d.tenant_id,
    clientId: d.client_id,
    subjectRef: 'reminders',
    detail: {
      route: x.route,
      status: x.status,
      status_code: x.statusCode,
      reason: x.error.slice(0, 300),
      delivery_id: publicId('dlv', d.id),
      trigger_id: d.trigger_id ? publicId('trg', d.trigger_id) : null,
    },
  });
}

/** Returns whether this attempt's outcome was applied (false: the delivery was no longer `sending`). */
async function recordOutcome(
  deps: DispatchDeps,
  d: ClaimedDelivery,
  startedAt: Date,
  outcome: AttemptOutcome,
  latencyMs: number | null,
  direct: { direct: boolean; unconfirmed: boolean } = { direct: false, unconfirmed: false },
): Promise<boolean> {
  const now = deps.now();
  const error = outcome.kind === 'success' ? null : outcome.error;
  // A test never retries; everything else retries per the schedule (Retry-After wins on 429).
  const retry = outcome.kind === 'retry' && !d.is_test;
  const status = outcome.kind === 'success' ? 'succeeded' : retry ? 'pending' : direct.unconfirmed ? 'unconfirmed' : 'failed';
  const nextAt = retry
    ? new Date(now.getTime() + Math.max(outcome.kind === 'retry' && outcome.retryAfterMs != null ? outcome.retryAfterMs : backoffMs(d.attempt_count, deps.random), 1000))
    : now;

  return withTransaction(async (c) => {
    await c.query(
      `INSERT INTO outbound_delivery_attempts (tenant_id, client_id, delivery_id, attempt_number, started_at, status_code, latency_ms, error, response_excerpt)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (delivery_id, attempt_number) DO NOTHING`,
      [d.tenant_id, d.client_id, d.id, d.attempt_count, startedAt, outcome.statusCode, latencyMs, error, outcome.excerpt],
    );
    const upd = await c.query(
      `UPDATE outbound_deliveries
          SET status = $2, next_attempt_at = $3, sending_started_at = NULL,
              last_status_code = $4, last_latency_ms = $5, last_error = $6, last_response_excerpt = $7,
              external_id = COALESCE($8, external_id), updated_at = now()
        WHERE id = $1 AND status = 'sending'`,
      [d.id, status, nextAt, outcome.statusCode, latencyMs, error, outcome.excerpt, outcome.kind === 'success' ? outcome.externalId : null],
    );
    // Recovered as stuck meanwhile (cannot happen within the 10 s timeout, but never double-count).
    if (upd.rowCount === 0) return false;
    if (d.is_test) return true;
    // saas-4A-4: a direct attempt says nothing about the webhook destination's health.
    if (direct.direct || d.destination_id === null) return true;

    if (outcome.kind === 'success') {
      await c.query(
        `UPDATE outbound_destinations SET consecutive_failures = 0, failing_since = NULL, updated_at = now()
          WHERE id = $1 AND (consecutive_failures <> 0 OR failing_since IS NOT NULL)`,
        [d.destination_id],
      );
      return true;
    }
    const streak = await c.query<{ status: string; consecutive_failures: number; failing_since: Date }>(
      `UPDATE outbound_destinations
          SET consecutive_failures = consecutive_failures + 1, failing_since = COALESCE(failing_since, $2), updated_at = now()
        WHERE id = $1 RETURNING status, consecutive_failures, failing_since`,
      [d.destination_id, startedAt],
    );
    const s = streak.rows[0];
    if (!s || s.status !== 'active') return true;
    const reason =
      s.consecutive_failures >= AUTO_PAUSE_CONSECUTIVE_FAILURES
        ? `${AUTO_PAUSE_CONSECUTIVE_FAILURES} intentos fallidos seguidos.`
        : new Date(s.failing_since).getTime() <= now.getTime() - AUTO_PAUSE_FAILING_WINDOW_MS
          ? 'Solo fallos durante las últimas 24 horas.'
          : null;
    if (!reason) return true;
    const paused = await c.query(
      `UPDATE outbound_destinations SET status = 'auto_paused', auto_paused_at = now(), auto_paused_reason = $2, updated_at = now()
        WHERE id = $1 AND status = 'active' RETURNING id`,
      [d.destination_id, reason],
    );
    if (paused.rowCount) {
      await insertOutboundAudit(c, {
        tenantId: d.tenant_id,
        clientId: d.client_id,
        actorUserId: null,
        action: 'destination.auto_paused',
        targetType: 'destination',
        targetId: d.destination_id,
        before: { status: 'active' },
        after: { status: 'auto_paused', reason },
      });
      logger.warn({ destinationId: d.destination_id, clientId: d.client_id, reason }, 'outbound: destination auto-paused');
    }
    return true;
  });
}

// ── the cycle ─────────────────────────────────────────────────────────────────

export async function runDispatchOnce(
  deps: DispatchDeps = defaultDispatchDeps(),
  opts: { tenantId?: string; awaitSends?: boolean } = {},
): Promise<DispatchResult> {
  const result: DispatchResult = { recovered: 0, expired: 0, cancelled: 0, claimed: 0, succeeded: 0, retried: 0, failed: 0 };
  result.recovered = await recoverStuck(opts.tenantId);
  result.expired = await expireOverdue(opts.tenantId);
  await routePendingReminders(opts.tenantId);
  result.cancelled = await cancelOrphans(opts.tenantId);

  const params: unknown[] = [DISPATCH_DESTINATIONS_PER_CYCLE];
  const scope = opts.tenantId ? (params.push(opts.tenantId), 'AND d.tenant_id = $2') : '';
  const due = await query<{ destination_id: string | null; tenant_id: string; client_id: string }>(
    `SELECT d.destination_id, d.tenant_id, d.client_id
       FROM outbound_deliveries d
       LEFT JOIN outbound_destinations ds ON ds.id = d.destination_id AND ds.tenant_id = d.tenant_id AND ds.client_id = d.client_id
      WHERE d.status = 'pending' AND d.next_attempt_at <= now() AND (d.destination_id IS NULL OR (ds.status='active' AND ds.deleted_at IS NULL)) ${scope}
      GROUP BY d.destination_id, d.tenant_id, d.client_id
      ORDER BY min(d.next_attempt_at)
      LIMIT $1`,
    params,
  );

  const sends: Promise<void>[] = [];
  for (const dest of due.rows) {
    const claimed = await claimForDestination(dest);
    result.claimed += claimed.length;
    for (const d of claimed) {
      const p = deliverClaimed(deps, d)
        .then((r) => {
          if (r.outcome.kind === 'success') result.succeeded += 1;
          else if (r.outcome.kind === 'retry') result.retried += 1;
          else result.failed += 1;
        })
        .catch((err) => logger.error({ err, deliveryId: d.id }, 'outbound: send crashed (stuck recovery will retry it)'));
      inFlight.add(p);
      void p.finally(() => inFlight.delete(p));
      sends.push(p);
    }
  }
  if (opts.awaitSends !== false) await Promise.all(sends);
  return result;
}
