import { query, withTransaction } from '../db/client.js';
import { logger } from '../logger.js';
import { beat } from '../ops/heartbeat.js';
import { maiPublicUrl } from '../ops/publicUrl.js';
import { ALERT_KINDS, ALERT_SEVERITY_LABEL, isAlertKind, type AlertSeverity } from './catalog.js';
import { isStagingEnv, type AlertEmailAudience } from '../egress.js';
import { alertEmailConfigured, sendAlertEmail, type AlertEmail, type MailResult } from './mailer.js';
import { hasRecipientSql, recipientsForAlert } from './recipients.js';
import { alertEnvironment, resolveQuietAlerts } from './store.js';
import { alertTurnLink, type AlertLink } from './links.js';

/**
 * saas-2.7 — emails open alerts to their recipients (ops_alert_recipients, src/alerts/recipients.ts),
 * in the worker only. The MAI team's list receives every alert; a client's own list (no screen yet)
 * receives that client's alerts, as a SEPARATE email, and never from staging.
 *
 * An alert is emailed when ALL hold:
 *  - it is open, nobody acknowledged it, and it reached its notify threshold;
 *  - it has at least one recipient (an alert with nobody to tell is left unclaimed, so a recipient
 *    added later still gets it);
 *  - no email went out for the same incident (dedupe key — across reopenings) within the kind's
 *    cooldown (src/alerts/catalog.ts);
 *  - no email attempt for it FAILED in the last 5 minutes (a provider outage is retried, slowly).
 * The alert is claimed (last_notified_at) under FOR UPDATE SKIP LOCKED before sending, so two
 * workers never send the same email. Every attempt is recorded in ops_alert_notifications.
 *
 * The email holds no customer data: environment, severity, alert type, the client's business name,
 * the time and a link into MAI. Without email configuration the loop is idle (heartbeat 'inert').
 * When one audience's send fails and the other's succeeds, the claim is kept (no duplicate for the
 * audience that got it); the claim is given back only when no audience got the email.
 */

const DEFAULT_INTERVAL_SECONDS = 30;
const BATCH = 20;
const FAILED_RETRY_MINUTES = 5;
/** Event-type alerts close themselves after a quiet day. */
const QUIET_KINDS = ['unknown_account'] as const;

interface Candidate {
  id: string;
  tenant_id: string | null;
  client_id: string | null;
  kind: string;
  severity: AlertSeverity;
  dedupe_key: string;
  client_name: string | null;
  first_at: Date;
  last_at: Date;
  count: number;
  environment: string;
  previous_notified_at: Date | null;
  detail: Record<string, unknown> | null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const MONTHS_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const bogotaParts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Bogota', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** «8 de diciembre de 2024, 10:04» in Bogotá time — built from parts, so it does not depend on the runtime's ICU wording. */
export function formatBogota(d: Date): string {
  const p = Object.fromEntries(bogotaParts.formatToParts(d).map((x) => [x.type, x.value]));
  return `${Number(p.day)} de ${MONTHS_ES[Number(p.month) - 1]} de ${p.year}, ${p.hour}:${p.minute}`;
}

/**
 * The email for one alert. Exported for the test that proves it carries no customer data.
 * saas-5a: `turnLink` (MAI-team audience only — the page is a 404 for anyone else) adds «Ver el turno».
 */
export function buildAlertEmail(a: { id: string; kind: string; severity: AlertSeverity; client_name: string | null; first_at: Date; count: number; environment: string }, baseUrl: string | null, turnLink: AlertLink | null = null): AlertEmail {
  const spec = isAlertKind(a.kind) ? ALERT_KINDS[a.kind] : null;
  const label = spec?.label ?? a.kind;
  const env = a.environment === 'staging' ? '[MAI staging] ' : '[MAI] ';
  const who = a.client_name ?? 'Toda la instalación';
  const subject = `${env}${ALERT_SEVERITY_LABEL[a.severity]} · ${label} · ${who}`.slice(0, 200);
  const when = `${formatBogota(a.first_at)} (hora de Bogotá)`;
  const link = baseUrl ? `${baseUrl}/alertas#alerta-${a.id}` : null;
  const turn = baseUrl && turnLink ? { href: `${baseUrl}${turnLink.path}`, label: turnLink.label } : null;
  const repeats = a.count > 1 ? `Se ha repetido ${a.count} veces.` : null;
  const text = [label, `Cliente: ${who}`, `Desde: ${when}`, repeats, spec?.hint ?? null, turn ? `${turn.label}: ${turn.href}` : null, link ? `Ver en MAI: ${link}` : null].filter(Boolean).join('\n');
  const html = `<div style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.5;color:#111">
<p style="margin:0 0 4px;color:#666">${esc(env.trim())} · ${esc(ALERT_SEVERITY_LABEL[a.severity])}</p>
<h2 style="margin:0 0 12px;font-size:18px">${esc(label)}</h2>
<p style="margin:0">Cliente: <b>${esc(who)}</b></p>
<p style="margin:0">Desde: ${esc(when)}</p>
${repeats ? `<p style="margin:0">${esc(repeats)}</p>` : ''}
${spec ? `<p style="margin:12px 0 0;color:#444">${esc(spec.hint)}</p>` : ''}
${turn ? `<p style="margin:16px 0 0"><a href="${esc(turn.href)}">${esc(turn.label)}</a></p>` : ''}
${link ? `<p style="margin:${turn ? '8px' : '16px'} 0 0"><a href="${esc(link)}">Ver la alerta en MAI</a></p>` : ''}
</div>`;
  return { subject, html, text };
}

/** Claims the alerts due for an email (stamps last_notified_at) and returns them. */
async function claimDue(now: Date, includeClientScope: boolean): Promise<Candidate[]> {
  return withTransaction(async (db) => {
    const rows = (await db.query<Candidate>(
      `SELECT a.id, a.tenant_id, a.client_id, a.kind, a.severity, a.dedupe_key, c.name AS client_name, a.first_at, a.last_at, a.count, a.environment, a.detail,
              (SELECT max(b.last_notified_at) FROM ops_alerts b WHERE b.dedupe_key = a.dedupe_key) AS previous_notified_at
         FROM ops_alerts a
         LEFT JOIN clients c ON c.id = a.client_id AND c.tenant_id = a.tenant_id
        WHERE a.resolved_at IS NULL AND a.acknowledged_at IS NULL AND a.count >= a.notify_threshold
          AND ${hasRecipientSql(includeClientScope)}
          AND NOT EXISTS (SELECT 1 FROM ops_alert_notifications n
                           WHERE n.alert_id = a.id AND n.status = 'failed' AND n.created_at > $1::timestamptz - make_interval(mins => $2))
        ORDER BY a.first_at
        LIMIT 200
        FOR UPDATE OF a SKIP LOCKED`,
      [now, FAILED_RETRY_MINUTES],
    )).rows;
    const due = rows.filter((r) => {
      const cooldown = (isAlertKind(r.kind) ? ALERT_KINDS[r.kind].cooldownMinutes : 60) * 60_000;
      return !r.previous_notified_at || now.getTime() - r.previous_notified_at.getTime() >= cooldown;
    }).slice(0, BATCH);
    if (due.length) await db.query(`UPDATE ops_alerts SET last_notified_at = $2 WHERE id = ANY($1::uuid[])`, [due.map((d) => d.id), now]);
    return due;
  });
}

async function record(alertId: string, audience: AlertEmailAudience, r: MailResult): Promise<void> {
  await query(
    `INSERT INTO ops_alert_notifications (alert_id, audience, status, reason, provider_message_id, recipients) VALUES ($1, $6, $2, $3, $4, $5)`,
    [alertId, r.ok ? 'sent' : r.code === 'not_configured' || r.code === 'staging_blocked' ? 'skipped' : 'failed',
      r.ok ? null : [r.code, r.detail].filter(Boolean).join(':').slice(0, 120), r.ok ? r.id || null : null, r.recipients, audience],
  );
}

export interface NotifyResult {
  configured: boolean;
  sent: number;
  failed: number;
}

export async function runAlertNotifierOnce(opts: { env?: NodeJS.ProcessEnv; fetcher?: typeof fetch; now?: Date } = {}): Promise<NotifyResult> {
  const env = opts.env ?? process.env;
  await resolveQuietAlerts([...QUIET_KINDS]);
  if (!alertEmailConfigured(env)) return { configured: false, sent: 0, failed: 0 };
  const now = opts.now ?? new Date();
  const includeClientScope = !isStagingEnv(env);
  const due = await claimDue(now, includeClientScope);
  let sent = 0, failed = 0;
  for (const a of due) {
    const audiences = await recipientsForAlert(a, { includeClientScope });
    const base = maiPublicUrl(env);
    // saas-5a: the MAI team's email links straight to the turn; a client's never does (404 for them).
    const emails = { mai_team: buildAlertEmail(a, base, alertTurnLink(a)), client: buildAlertEmail(a, base) };
    let anyOk = false, retry = false;
    for (const audience of ['mai_team', 'client'] as const) {
      if (audiences[audience].length === 0) continue;
      const r = await sendAlertEmail(emails[audience], { audience, to: audiences[audience] }, { env, fetcher: opts.fetcher });
      await record(a.id, audience, r);
      if (r.ok) { sent += 1; anyOk = true; }
      else {
        failed += 1;
        if (r.code !== 'not_configured' && r.code !== 'staging_blocked') retry = true;
      }
    }
    // A failed attempt gives the claim back so it is retried after FAILED_RETRY_MINUTES — unless some
    // audience already got it (no duplicate email for them).
    if (retry && !anyOk) await query(`UPDATE ops_alerts SET last_notified_at = $2 WHERE id = $1`, [a.id, a.previous_notified_at]);
  }
  return { configured: true, sent, failed };
}

let handle: NodeJS.Timeout | null = null;
let running = false;

async function cycle(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const r = await runAlertNotifierOnce();
    await beat('alert_notifier', r.configured ? 'ok' : 'inert', { sent: r.sent, failed: r.failed, environment: alertEnvironment() });
    if (r.sent || r.failed) logger.info({ event: 'ops_alert_notifier', ...r }, 'alert emails processed');
  } catch (err) {
    await beat('alert_notifier', 'error', {});
    logger.warn({ err: err instanceof Error ? err.name : 'unknown' }, 'alert notifier cycle failed; will retry');
  } finally {
    running = false;
  }
}

export function startAlertNotifier(env: NodeJS.ProcessEnv = process.env): void {
  if (handle) return;
  const secs = Number(env.ALERT_NOTIFY_INTERVAL_SECONDS) || DEFAULT_INTERVAL_SECONDS;
  handle = setInterval(() => void cycle(), secs * 1000);
  handle.unref();
  void cycle();
  logger.info({ intervalSeconds: secs, configured: alertEmailConfigured(env) }, 'alert notifier started');
}

export function stopAlertNotifier(): void {
  if (handle) {
    clearInterval(handle);
    handle = null;
  }
}
