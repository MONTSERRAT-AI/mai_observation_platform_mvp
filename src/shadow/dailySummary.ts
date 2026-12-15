import { query } from '../db/client.js';
import { logger } from '../logger.js';
import { sendAlertEmail, type AlertEmail } from '../alerts/mailer.js';
import { alertEnvironment } from '../alerts/store.js';
import { maiPublicUrl } from '../ops/publicUrl.js';
import { addDays } from '../scheduling/series.js';
import { clientTimeZone, dayBounds, listShadowTurns, localDay, SHADOW_FLAG_LABEL, SHADOW_FLAGS, summarize, type ShadowSummary } from './review.js';

/**
 * saas-S — THE DAILY SHADOW SUMMARY: once a day (from 07:00 Bogotá), one email to the MAI team's
 * alert recipients (scope 'mai_team' — NEVER a client's recipients: the client must not notice) with,
 * per client that had shadow turns the day before: turns, drafts, flagged turns by type, cost, and the
 * link to the review page. Counts only — no customer text, no names, no phone numbers.
 *
 * Exactly once per day across restarts and replicas: the day is claimed in ops_heartbeats
 * ('shadow_summary', detail.day) with a conditional upsert; a failed send releases it for the next tick.
 */

const NAME = 'shadow_summary';
const SUMMARY_TZ = 'America/Bogota';
const SEND_FROM_HOUR = 7;
const TICK_MS = 15 * 60_000;

export interface ClientSummary { clientId: string; tenantId: string; name: string; day: string; summary: ShadowSummary; link: string | null }

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function buildShadowSummaryEmail(day: string, clients: ClientSummary[], environment: 'production' | 'staging'): AlertEmail {
  const prefix = environment === 'staging' ? '[MAI staging] ' : '[MAI] ';
  const flagged = clients.reduce((s, c) => s + c.summary.flagged, 0);
  const subject = `${prefix}Sombra del ${day}: ${clients.reduce((s, c) => s + c.summary.turns, 0)} turnos, ${flagged} marcados`;
  const lines: string[] = [];
  const blocks: string[] = [];
  for (const c of clients) {
    const s = c.summary;
    const flags = SHADOW_FLAGS.filter((f) => s.byFlag[f] > 0).map((f) => `${SHADOW_FLAG_LABEL[f]}: ${s.byFlag[f]}`);
    lines.push(`${c.name}`, `Turnos: ${s.turns} (borradores: ${s.drafted}). Marcados: ${s.flagged}. Costo: ${s.costUsd.toFixed(4)} USD.`,
      ...(flags.length ? flags.map((f) => `- ${f}`) : ['- Sin marcas.']), ...(c.link ? [`Revisar: ${c.link}`] : []), '');
    blocks.push(`<h3 style="margin:16px 0 4px">${esc(c.name)}</h3>
<p style="margin:0">Turnos: <b>${s.turns}</b> (borradores: ${s.drafted}) · Marcados: <b>${s.flagged}</b> · Costo: ${s.costUsd.toFixed(4)} USD</p>
<ul style="margin:6px 0">${flags.length ? flags.map((f) => `<li>${esc(f)}</li>`).join('') : '<li>Sin marcas.</li>'}</ul>
${c.link ? `<p style="margin:0"><a href="${esc(c.link)}">Revisar los turnos en MAI</a></p>` : ''}`);
  }
  const intro = `Resumen del modo sombra del ${day} (hora de Bogotá). n8n respondió; MAI solo redactó, sin enviar.`;
  return {
    subject,
    text: [intro, '', ...lines].join('\n'),
    html: `<div style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.45"><p>${esc(intro)}</p>${blocks.join('')}</div>`,
  };
}

/** The summary of every client with shadow turns on `day` (each client's own calendar day). */
export async function shadowSummaries(day: string, env: NodeJS.ProcessEnv = process.env): Promise<ClientSummary[]> {
  // Candidates: a generous UTC window around the day; each client's own day is applied below.
  const wide = dayBounds(day, SUMMARY_TZ);
  const r = await query<{ tenant_id: string; client_id: string; name: string }>(
    `SELECT DISTINCT t.tenant_id, t.client_id, cl.name FROM agent_turns t JOIN clients cl ON cl.id = t.client_id AND cl.tenant_id = t.tenant_id
      WHERE t.kind = 'shadow' AND t.created_at >= $1::timestamptz - interval '14 hours' AND t.created_at < $2::timestamptz + interval '14 hours'
      ORDER BY cl.name`, [wide.from, wide.to]);
  const base = maiPublicUrl(env);
  const out: ClientSummary[] = [];
  for (const c of r.rows) {
    const tz = await clientTimeZone(c.tenant_id, c.client_id);
    const { from, to } = dayBounds(day, tz);
    const turns = await listShadowTurns({ tenantId: c.tenant_id, clientId: c.client_id, from, to, limit: 2000 });
    if (!turns.length) continue;
    out.push({ clientId: c.client_id, tenantId: c.tenant_id, name: c.name, day, summary: summarize(turns),
      link: base ? `${base}/sombra?cliente=${c.client_id}&dia=${day}` : null });
  }
  return out;
}

async function claimDay(day: string): Promise<boolean> {
  const r = await query(
    `INSERT INTO ops_heartbeats (name, status, last_run_at, last_ok_at, detail) VALUES ($1, 'ok', now(), now(), jsonb_build_object('day', $2::text))
     ON CONFLICT (name) DO UPDATE SET last_run_at = now(), detail = EXCLUDED.detail
      WHERE ops_heartbeats.detail->>'day' IS DISTINCT FROM $2::text
     RETURNING name`, [NAME, day]);
  return (r.rowCount ?? 0) > 0;
}

async function releaseDay(day: string, code: string): Promise<void> {
  await query(`UPDATE ops_heartbeats SET status = 'error', detail = jsonb_build_object('failed_day', $2::text, 'code', $3::text) WHERE name = $1 AND detail->>'day' = $2`, [NAME, day, code]);
}

export type SummaryRun = { sent: false; reason: 'too_early' | 'already_sent' | 'no_turns' | 'no_recipients' } | { sent: false; reason: 'send_failed'; code: string } | { sent: true; day: string; clients: number };

/** One tick: from 07:00 Bogotá, yesterday's summary if nobody sent it yet. Never throws. */
export async function runShadowSummaryOnce(opts: { now?: Date; env?: NodeJS.ProcessEnv; send?: typeof sendAlertEmail } = {}): Promise<SummaryRun> {
  const now = opts.now ?? new Date();
  const env = opts.env ?? process.env;
  try {
    const local = new Date(new Date(now).toLocaleString('en-US', { timeZone: SUMMARY_TZ }));
    if (local.getHours() < SEND_FROM_HOUR) return { sent: false, reason: 'too_early' };
    const day = addDays(localDay(now, SUMMARY_TZ), -1);
    if (!(await claimDay(day))) return { sent: false, reason: 'already_sent' };
    const clients = await shadowSummaries(day, env);
    if (!clients.length) return { sent: false, reason: 'no_turns' };
    const to = (await query<{ email: string }>(`SELECT email FROM ops_alert_recipients WHERE scope = 'mai_team' ORDER BY email`)).rows.map((x) => x.email);
    if (!to.length) return { sent: false, reason: 'no_recipients' };
    const res = await (opts.send ?? sendAlertEmail)(buildShadowSummaryEmail(day, clients, alertEnvironment(env)), { audience: 'mai_team', to }, { env });
    if (!res.ok) {
      await releaseDay(day, res.code);
      logger.warn({ event: 'shadow_summary_send_failed', code: res.code }, 'shadow summary not sent');
      return { sent: false, reason: 'send_failed', code: res.code };
    }
    logger.info({ event: 'shadow_summary_sent', day, clients: clients.length, recipients: to.length }, 'shadow summary sent');
    return { sent: true, day, clients: clients.length };
  } catch (err) {
    logger.error({ event: 'shadow_summary_failed', err: err instanceof Error ? err.message : String(err) }, 'shadow summary failed');
    return { sent: false, reason: 'send_failed', code: 'error' };
  }
}

let handle: NodeJS.Timeout | null = null;
export function startShadowSummary(): void {
  if (handle) return;
  handle = setInterval(() => { void runShadowSummaryOnce(); }, TICK_MS);
  handle.unref();
  void runShadowSummaryOnce();
}
export function stopShadowSummary(): void {
  if (handle) { clearInterval(handle); handle = null; }
}
