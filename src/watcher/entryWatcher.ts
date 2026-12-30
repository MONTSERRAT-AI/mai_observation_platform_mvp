import { createHash } from 'node:crypto';
import { query } from '../db/client.js';
import { decrypt } from '../crypto.js';
import { logger } from '../logger.js';
import { readMetaBaseConfiguration, type MetaBaseConfiguration } from '../inboxChannels/meta.js';
import { createConnectionGraph, type ConnectionGraph, type GraphResult } from '../connections/graph.js';
import { raiseAlertSafely, resolveAlertSafely } from '../alerts/store.js';
import { beat } from '../ops/heartbeat.js';
import { isOwnEntryUrl } from '../ops/publicUrl.js';
import { coexistenceFieldsMissing } from '../inboxChannels/coexistence.js';

/**
 * saas-2.7 — THE ENTRY WATCHER (design saas-1 §5.4). Every 5 minutes, READ-ONLY (three GETs; it
 * never writes to Meta or n8n):
 *
 *  1. Each watched connection's NUMBER (GET /{phone}?fields=webhook_configuration):
 *     - webhook_route = 'phone_override' → the override must point at THIS environment's native
 *       entry (src/ops/publicUrl.ts). Removed → 'override_removed'; elsewhere → 'override_elsewhere'.
 *     - webhook_route = 'app' → there must be NO override ('override_unexpected').
 *     - webhook_route = 'waba_override' (saas-ES: an Embedded Signup routes the whole new account to
 *       MAI) → no number-level override other than MAI's ('override_unexpected'), and the account
 *       level must be MAI's entry: gone → 'waba_override_removed', elsewhere → 'waba_override_elsewhere'.
 *     - otherwise a WABA-level override on the number's account is never expected ('waba_override_present').
 *  2. Each watched connection's ACCOUNT (GET /{waba}/subscribed_apps): the MAI app must still be
 *     subscribed ('app_unsubscribed'), its override never foreign ('waba_override_elsewhere') and, for
 *     a 'waba_override' account, present ('waba_override_removed').
 *  3. The APP's general subscription (GET /{app}/subscriptions, as the app — needs the app secret,
 *     which the base Meta configuration includes): the WhatsApp subscription must exist, be active
 *     and include the `messages` field (level checks — n8n deleting it would cut every delivery);
 *     and its URL and fields must not change from the first observation ('app_subscription_changed',
 *     an edge: the new state becomes the reference and the alert stays open until a person closes it).
 *     saas-ES coexistence: while any watched connection is a WhatsApp Business app number, the
 *     subscription must also carry `history`, `smb_app_state_sync` and `smb_message_echoes`
 *     ('coexistence_fields_missing', a level condition that stays open while it lasts — e.g. n8n
 *     reactivating its workflow rewrites the fields to `messages` only).
 *
 * Any change raises an `entry_changed` alert at once (critical); a level condition that clears
 * resolves its alert. A subject Meta cannot be read for 3 runs in a row raises a warning. URLs are
 * stored and compared as a kind + SHA-256 fingerprint, never in clear, and never logged.
 *
 * Watched connections: the WhatsApp connections created by the manual form or Embedded Signup (origin set) with a token
 * and a number (staging: MAI's test number, D1). Without the base Meta variables the watcher is
 * INERT: no SQL beyond the heartbeat, no call (production today). In staging, Graph calls go only
 * through `fetchForWhatsappConnection` for the numbers in STAGING_META_PHONE_ALLOW.
 * No repair button yet — that comes with the switch procedure.
 */

const DEFAULT_INTERVAL_SECONDS = 5 * 60;
const UNREADABLE_ALERT_RUNS = 3;

export type WatchScope = 'phone_override' | 'waba_subscription' | 'app_subscription';
export type WatchStatus = 'ok' | 'changed' | 'unreadable';
export interface WatchFinding {
  scope: WatchScope;
  subjectRef: string;
  status: WatchStatus;
  reason: string | null;
  accountId: string | null;
}
export interface WatchResult {
  configured: boolean;
  findings: WatchFinding[];
}

interface WatchedConnection {
  id: string;
  tenant_id: string;
  client_id: string;
  external_account_id: string;
  waba_id: string | null;
  webhook_route: WebhookRoute;
  access_token_encrypted: string;
  connection_type: 'api_only' | 'coexistence';
}

type UrlKind = 'own' | 'n8n' | 'other' | 'none';
export type WebhookRoute = 'app' | 'phone_override' | 'waba_override';
const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function urlFacts(url: unknown, env: NodeJS.ProcessEnv): { kind: UrlKind; fp: string | null } {
  if (typeof url !== 'string' || !url) return { kind: 'none', fp: null };
  const fp = createHash('sha256').update(url).digest('hex').slice(0, 16);
  if (isOwnEntryUrl(url, env)) return { kind: 'own', fp };
  try {
    return { kind: /n8n/i.test(new URL(url).hostname) ? 'n8n' : 'other', fp };
  } catch {
    return { kind: 'other', fp };
  }
}

/** Pure: what the number's webhook_configuration says against what MAI expects. */
export function evaluateNumber(body: Record<string, unknown>, route: WebhookRoute, env: NodeJS.ProcessEnv): { observed: Record<string, unknown>; reason: string | null } {
  const wc = asObject(body.webhook_configuration);
  const phone = urlFacts(wc.phone_number, env);
  const waba = urlFacts(wc.whatsapp_business_account, env);
  const observed = { route, phone: phone.kind, phoneFp: phone.fp, waba: waba.kind, wabaFp: waba.fp };
  let reason: string | null = null;
  if (route === 'waba_override') {
    if (phone.kind !== 'none' && phone.kind !== 'own') reason = 'override_unexpected';
    else if (waba.kind === 'none') reason = 'waba_override_removed';
    else if (waba.kind !== 'own') reason = 'waba_override_elsewhere';
    return { observed, reason };
  }
  if (route === 'phone_override') {
    if (phone.kind === 'none') reason = 'override_removed';
    else if (phone.kind !== 'own') reason = 'override_elsewhere';
  } else if (phone.kind !== 'none') reason = 'override_unexpected';
  if (!reason && waba.kind !== 'none') reason = 'waba_override_present';
  return { observed, reason };
}

/** Pure: is the MAI app among the account's subscribed apps? */
export function evaluateWaba(body: Record<string, unknown>, appId: string, env: NodeJS.ProcessEnv, route: WebhookRoute = 'app'): { observed: Record<string, unknown>; reason: string | null } {
  const apps = Array.isArray(body.data) ? body.data.map(asObject) : [];
  const mine = apps.find((a) => String(asObject(a.whatsapp_business_api_data).id ?? '') === appId);
  const override = urlFacts(mine?.override_callback_uri, env);
  const observed = { subscribed: Boolean(mine), apps: apps.length, override: override.kind, overrideFp: override.fp };
  if (!mine) return { observed, reason: 'app_unsubscribed' };
  if (override.kind !== 'none' && override.kind !== 'own') return { observed, reason: 'waba_override_elsewhere' };
  if (route === 'waba_override' && override.kind === 'none') return { observed, reason: 'waba_override_removed' };
  return { observed, reason: null };
}

const fieldsFp = (fields: unknown): string | null =>
  Array.isArray(fields) ? createHash('sha256').update(fields.map(String).sort().join(',')).digest('hex').slice(0, 16) : null;

/**
 * Pure: what an `app_subscription_changed` alert keeps (operator, 2026-12-20). The edge swaps the
 * baseline, so without this nobody could tell afterwards whether the URL or the fields changed. It keeps:
 * the URL kind and fingerprint before → after (never the URL), the field names and their fingerprint
 * before → after, the fields added / removed, and which parts changed. Flat, so it survives safeDetail.
 */
export function appChangeDetail(before: Record<string, unknown>, after: Record<string, unknown>): Record<string, unknown> {
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String).sort() : []);
  const bf = list(before.fields), af = list(after.fields);
  const changed = [
    before.urlFp !== after.urlFp ? 'url' : null,
    JSON.stringify(bf) !== JSON.stringify(af) ? 'fields' : null,
    before.active !== after.active ? 'active' : null,
    before.present !== after.present ? 'present' : null,
  ].filter((x): x is string => x !== null);
  return {
    changed,
    urlBefore: typeof before.url === 'string' ? before.url : null, urlFpBefore: typeof before.urlFp === 'string' ? before.urlFp : null,
    urlAfter: typeof after.url === 'string' ? after.url : null, urlFpAfter: typeof after.urlFp === 'string' ? after.urlFp : null,
    fieldsBefore: bf, fieldsFpBefore: fieldsFp(bf), fieldsAfter: af, fieldsFpAfter: fieldsFp(af),
    fieldsAdded: af.filter((f) => !bf.includes(f)), fieldsRemoved: bf.filter((f) => !af.includes(f)),
    activeBefore: before.active === true, activeAfter: after.active === true,
  };
}

/** Pure: the app's general WhatsApp subscription. Level reasons first, then the change from baseline. */
export function evaluateApp(body: Record<string, unknown>, baseline: Record<string, unknown> | null, env: NodeJS.ProcessEnv, needCoexistence = false): { observed: Record<string, unknown>; level: string | null; changed: boolean } {
  const subs = Array.isArray(body.data) ? body.data.map(asObject) : [];
  const sub = subs.find((s) => s.object === 'whatsapp_business_account');
  const url = urlFacts(sub?.callback_url, env);
  const fields = (Array.isArray(sub?.fields) ? sub!.fields : []).map((f) => String(asObject(f).name ?? f)).filter(Boolean).sort();
  const observed = { present: Boolean(sub), active: sub ? sub.active === true : false, url: url.kind, urlFp: url.fp, fields };
  const level = !sub || sub.active !== true ? 'app_subscription_missing' : !fields.includes('messages') ? 'messages_field_missing'
    : needCoexistence && coexistenceFieldsMissing(body).length ? 'coexistence_fields_missing' : null;
  const changed = baseline !== null && (baseline.urlFp !== observed.urlFp || JSON.stringify(baseline.fields ?? []) !== JSON.stringify(fields) || baseline.active !== observed.active || baseline.present !== observed.present);
  return { observed, level, changed };
}

interface StateRow { status: WatchStatus; baseline: Record<string, unknown> | null; unreadable_runs: number }

async function previous(scope: WatchScope, subject: string): Promise<StateRow | null> {
  return (await query<StateRow>(`SELECT status, baseline, unreadable_runs FROM entry_watch_state WHERE scope = $1 AND subject_ref = $2`, [scope, subject])).rows[0] ?? null;
}

async function save(f: WatchFinding, owner: { tenantId: string | null; clientId: string | null }, observed: Record<string, unknown>, baseline: Record<string, unknown> | null, unreadableRuns: number): Promise<void> {
  await query(
    `INSERT INTO entry_watch_state (scope, subject_ref, tenant_id, client_id, account_id, status, observed, baseline, reason, unreadable_runs, checked_at, changed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, now(), CASE WHEN $6 = 'changed' THEN now() END)
     ON CONFLICT (scope, subject_ref) DO UPDATE SET
       tenant_id = EXCLUDED.tenant_id, client_id = EXCLUDED.client_id, account_id = EXCLUDED.account_id,
       status = EXCLUDED.status,
       observed = CASE WHEN EXCLUDED.status = 'unreadable' THEN entry_watch_state.observed ELSE EXCLUDED.observed END,
       baseline = COALESCE(EXCLUDED.baseline, entry_watch_state.baseline),
       reason = EXCLUDED.reason, unreadable_runs = EXCLUDED.unreadable_runs, checked_at = now(),
       changed_at = CASE WHEN EXCLUDED.status = 'changed' AND entry_watch_state.status <> 'changed' THEN now() ELSE entry_watch_state.changed_at END`,
    [f.scope, f.subjectRef, owner.tenantId, owner.clientId, f.accountId, f.status, JSON.stringify(observed), baseline ? JSON.stringify(baseline) : null, f.reason, unreadableRuns],
  );
}

function unreadableReason(r: GraphResult): string {
  if (r.ok) return 'unreadable';
  return r.kind === 'blocked' ? 'staging_blocked' : r.kind === 'network' ? 'meta_unreachable' : r.status === 429 ? 'rate_limited' : 'meta_refused';
}

/** Records one observation, raising / resolving its alert. */
async function settle(input: {
  scope: WatchScope; subjectRef: string; accountId: string | null; tenantId: string | null; clientId: string | null;
  read: GraphResult; evaluate: (body: Record<string, unknown>, prev: StateRow | null) => { observed: Record<string, unknown>; reason: string | null; baseline?: Record<string, unknown> | null; edge?: boolean; alertDetail?: Record<string, unknown> };
}): Promise<WatchFinding> {
  const prev = await previous(input.scope, input.subjectRef);
  const owner = { tenantId: input.tenantId, clientId: input.clientId };
  const alertBase = { kind: 'entry_changed' as const, tenantId: input.tenantId, clientId: input.clientId, subjectRef: `${input.scope}:${input.subjectRef}` };
  if (!input.read.ok) {
    const runs = (prev?.unreadable_runs ?? 0) + 1;
    const finding: WatchFinding = { scope: input.scope, subjectRef: input.subjectRef, status: 'unreadable', reason: unreadableReason(input.read), accountId: input.accountId };
    await save(finding, owner, {}, null, runs);
    // A staging block is a configuration fact, not a Meta change: never alert on it.
    if (runs >= UNREADABLE_ALERT_RUNS && finding.reason !== 'staging_blocked') {
      await raiseAlertSafely({ ...alertBase, severity: 'warning', detail: { scope: input.scope, reason: finding.reason, runs } });
    }
    return finding;
  }
  const e = input.evaluate(input.read.body, prev);
  const finding: WatchFinding = { scope: input.scope, subjectRef: input.subjectRef, status: e.reason ? 'changed' : 'ok', reason: e.reason, accountId: input.accountId };
  await save(finding, owner, e.observed, e.baseline ?? null, 0);
  if (e.edge) {
    // An edge change: its own incident, closed by a person (the new state is the new reference).
    // No level condition holds, so the subject's level/unreadable alert (if any) clears.
    await raiseAlertSafely({ ...alertBase, subjectRef: `${alertBase.subjectRef}:change`, detail: { scope: input.scope, reason: e.reason, ...e.alertDetail } });
    await resolveAlertSafely({ ...alertBase });
  } else if (e.reason) {
    await raiseAlertSafely({ ...alertBase, detail: { scope: input.scope, reason: e.reason } });
  } else {
    await resolveAlertSafely({ ...alertBase });
  }
  return finding;
}

async function watchedConnections(): Promise<WatchedConnection[]> {
  return (await query<WatchedConnection>(
    `SELECT id, tenant_id, client_id, external_account_id, waba_id, webhook_route, access_token_encrypted, connection_type
       FROM inbox_channel_accounts
      WHERE kind = 'whatsapp' AND transport = 'meta' AND origin IS NOT NULL
        AND access_token_encrypted IS NOT NULL AND external_account_id IS NOT NULL
        AND state IN ('verification_pending','connected','attention')
      ORDER BY created_at, id`,
  )).rows;
}

export async function runEntryWatcherOnce(opts: { env?: NodeJS.ProcessEnv; fetcher?: typeof fetch } = {}): Promise<WatchResult> {
  const env = opts.env ?? process.env;
  const config = readMetaBaseConfiguration(env);
  if (!config) return { configured: false, findings: [] };
  const findings: WatchFinding[] = [];
  const graphFor = (c: WatchedConnection, cfg: MetaBaseConfiguration): ConnectionGraph | null => {
    try {
      return createConnectionGraph({ config: cfg, token: decrypt(c.access_token_encrypted), phoneNumberId: c.external_account_id, fetcher: opts.fetcher });
    } catch {
      return null; // an unreadable token: connection health reports it
    }
  };

  const connections = await watchedConnections();
  let appGraph: ConnectionGraph | null = null;
  const wabasSeen = new Set<string>();
  for (const c of connections) {
    const graph = graphFor(c, config);
    if (!graph) continue;
    appGraph ??= graph;
    const read = await graph.get(c.external_account_id, { fields: 'webhook_configuration' });
    findings.push(await settle({
      scope: 'phone_override', subjectRef: c.external_account_id, accountId: c.id, tenantId: c.tenant_id, clientId: c.client_id, read,
      evaluate: (body) => evaluateNumber(body, c.webhook_route, env),
    }));
    if (read.ok) await query(`UPDATE inbox_channel_accounts SET webhook_override_checked_at = now() WHERE id = $1 AND tenant_id = $2 AND client_id = $3`, [c.id, c.tenant_id, c.client_id]);

    if (c.waba_id && /^\d{1,80}$/.test(c.waba_id) && !wabasSeen.has(c.waba_id)) {
      wabasSeen.add(c.waba_id);
      const wread = await graph.get(`${c.waba_id}/subscribed_apps`);
      findings.push(await settle({
        scope: 'waba_subscription', subjectRef: c.waba_id, accountId: c.id, tenantId: c.tenant_id, clientId: c.client_id, read: wread,
        evaluate: (body) => evaluateWaba(body, config.appId, env, c.webhook_route),
      }));
    }
  }

  // The app's general subscription. In production a client-less graph works (only the host is
  // checked); in staging the call must ride on an allowed connection's number.
  appGraph ??= connections.length === 0 ? createConnectionGraph({ config, token: 'app-only', phoneNumberId: '', fetcher: opts.fetcher }) : null;
  if (appGraph) {
    const aread = await appGraph.appSubscriptions();
    findings.push(await settle({
      scope: 'app_subscription', subjectRef: config.appId, accountId: null, tenantId: null, clientId: null, read: aread,
      evaluate: (body, prev) => {
        const a = evaluateApp(body, prev?.baseline ?? null, env, connections.some((c) => c.connection_type === 'coexistence'));
        if (a.level) return { observed: a.observed, reason: a.level, baseline: prev?.baseline ? null : a.observed };
        if (a.changed) return { observed: a.observed, reason: 'app_subscription_changed', baseline: a.observed, edge: true, alertDetail: appChangeDetail(prev!.baseline!, a.observed) };
        return { observed: a.observed, reason: null, baseline: prev?.baseline ? null : a.observed };
      },
    }));
  }
  return { configured: true, findings };
}

let handle: NodeJS.Timeout | null = null;
let running = false;

async function cycle(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const r = await runEntryWatcherOnce();
    const count = (s: WatchStatus) => r.findings.filter((f) => f.status === s).length;
    const detail = { watched: r.findings.length, changed: count('changed'), unreadable: count('unreadable'), reasons: [...new Set(r.findings.map((f) => f.reason).filter(Boolean))] };
    await beat('entry_watcher', r.configured ? 'ok' : 'inert', detail);
    if (r.configured) logger.info({ event: 'entry_watcher', ...detail }, 'entry watcher ran');
  } catch (err) {
    await beat('entry_watcher', 'error', {});
    logger.warn({ err: err instanceof Error ? err.name : 'unknown' }, 'entry watcher cycle failed; will retry next cycle');
  } finally {
    running = false;
  }
}

export function startEntryWatcher(env: NodeJS.ProcessEnv = process.env): void {
  if (handle) return;
  const secs = Number(env.ENTRY_WATCH_INTERVAL_SECONDS) || DEFAULT_INTERVAL_SECONDS;
  handle = setInterval(() => void cycle(), secs * 1000);
  handle.unref();
  void cycle();
  logger.info({ intervalSeconds: secs, configured: readMetaBaseConfiguration(env) !== null }, 'entry watcher started');
}

export function stopEntryWatcher(): void {
  if (handle) {
    clearInterval(handle);
    handle = null;
  }
}
