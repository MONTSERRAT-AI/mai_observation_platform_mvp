/**
 * saas-3.3 — THE GOLDEN TEST against real turns (design saas-1 §8.0). READ-ONLY.
 *
 *   GOLDEN_DATABASE_URL=… npx tsx src/scripts/agentProfileGolden.ts [--since 2026-11-05T18:58:00Z] [--limit N]
 *
 * For each of Gallery's bot turns stored in `executions` (the rendered prompt n8n sent to the model is
 * in the node «OpenAI Chat Model», first call), it assembles the prompt with «Gallery v1» and the
 * business data AS IT WAS in that turn (the node «Datos de la sede», the Inbox context, the inbound
 * text, the turn's clock), undoes the decided differences (decisionDiffs.ts) and compares character
 * by character. Prints COUNTS ONLY: never a prompt, a message or an id. The connection is forced
 * read-only twice (connection option + BEGIN READ ONLY … ROLLBACK).
 *
 * saas-3.4-0 — the reminder's buttons. On a button turn the agent's current message is NOT read from
 * n8n's «Contexto del botón»: it is recomputed with buttonAgentTurn() from what MAI's routes answered
 * in that run («Cita del recordatorio», «Confirmar cita (recordatorio)»), and compared with n8n's. The
 * fixed «Confirmo» reply is recomputed too (confirmationReply() vs «Texto de confirmación»), on every
 * run where n8n sent it — those runs have no model call, so they are counted apart («buttons»).
 */
import pg from 'pg';
import { assemblePrompt } from '../agentProfile/assemble.js';
import type { BusinessSnapshot } from '../agentProfile/business.js';
import { revertDecisionDiffs } from '../agentProfile/decisionDiffs.js';
import { GALLERY_V1_PAYLOAD } from '../agentProfile/galleryV1.js';
import { TurnInputError } from '../agentProfile/userMessage.js';
import { buttonAgentTurn, confirmationReply } from '../agentProfile/reminderButton.js';

const GALLERY_WORKFLOW = 'QgFYQ30VWaup56zH';
/** The first turn whose prompt equals today's (the template was last changed on 2026-11-05). */
const DEFAULT_SINCE = '2026-11-05T18:58:00Z';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type Clock = 'input_end' | 'agent' | 'model';
const firstJson = (rd: Any, node: string): Any => rd?.[node]?.[0]?.data?.main?.[0]?.[0]?.json;

/** The button turn as MAI computes it from the run's own route answers (null: not a button turn). */
function buttonTurnOf(rd: Any): { textoInbox: string; textoAgente: string } | null {
  if (!rd?.['Contexto del botón']) return null;
  const tap = firstJson(rd, 'WhatsApp Trigger')?.messages?.[0]?.button ?? {};
  return buttonAgentTurn({
    tap,
    appointments: firstJson(rd, 'Cita del recordatorio')?.appointments,
    confirmErrorCode: firstJson(rd, 'Confirmar cita (recordatorio)')?.body?.error?.code ?? null,
  });
}

/** The heading of the section where two prompts first differ. */
function sectionOfFirstDiff(a: string, b: string): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const head = a.slice(0, i).lastIndexOf('\n## ');
  if (head < 0) return 'title';
  const line = a.slice(head + 4, a.indexOf('\n', head + 4));
  return line.slice(0, 60);
}

async function main(): Promise<void> {
  const url = process.env.GOLDEN_DATABASE_URL;
  if (!url) throw new Error('GOLDEN_DATABASE_URL is required');
  const since = arg('since') ?? DEFAULT_SINCE;
  const limit = Number(arg('limit') ?? '100000');
  const client = new pg.Client({
    connectionString: url.replace(/\?.*$/, '') + '?sslmode=no-verify',
    options: '-c default_transaction_read_only=on -c statement_timeout=300000',
  });
  await client.connect();
  await client.query('BEGIN READ ONLY');
  try {
    const biz = (await client.query<{ client_name: string; site_id: string; address: string | null; timezone: string; active_sites: number }>(
      `SELECT c.name AS client_name, s.id AS site_id, s.address, s.timezone,
              (SELECT count(*)::int FROM sites s2 WHERE s2.client_id = c.id AND s2.active) AS active_sites
         FROM workflows w JOIN clients c ON c.id = w.client_id JOIN sites s ON s.client_id = c.id AND s.active
        WHERE w.n8n_workflow_id = $1`, [GALLERY_WORKFLOW])).rows;
    if (biz.length !== 1) throw new Error(`expected one active Gallery site, found ${biz.length}`);
    const b = biz[0];

    const counts = {
      sample: 0, identical_system: 0, identical_user: 0, identical_both: 0,
      skipped_no_prompt: 0, skipped_turn_input_error: 0,
      identical_by_clock: {} as Record<Clock, number>,
      decided: {} as Record<string, number>,
      unexplained_system_by_section: {} as Record<string, number>,
      unexplained_user: 0,
      buttons: {
        agent_turns: 0, agent_text_identical: 0, inbox_text_identical: 0,
        confirm_replies: 0, confirm_reply_identical: 0,
      },
    };
    let after: string | null = since;
    let afterId = '';
    for (;;) {
      const page: pg.QueryResult<{ id: string; started_at: string; rd: Any }> = await client.query(
        `SELECT id, started_at, raw_data->'resultData'->'runData' AS rd FROM executions
          WHERE n8n_workflow_id = $1 AND raw_data->'resultData'->'runData' ? 'OpenAI Chat Model'
            AND (started_at, id::text) > ($2::timestamptz, $3)
          ORDER BY started_at, id::text LIMIT 100`, [GALLERY_WORKFLOW, after, afterId]);
      if (page.rows.length === 0) break;
      for (const row of page.rows) {
        after = row.started_at;
        afterId = row.id;
        if (counts.sample >= limit) break;
        const rd = row.rd;
        const stored: string | undefined = rd['OpenAI Chat Model']?.[0]?.inputOverride?.ai_languageModel?.[0]?.[0]?.json?.messages?.[0];
        const cut = typeof stored === 'string' ? stored.indexOf('\nHuman: ') : -1;
        if (typeof stored !== 'string' || !stored.startsWith('System: ') || cut < 0) {
          counts.skipped_no_prompt++;
          continue;
        }
        const storedSystem = stored.slice('System: '.length, cut);
        const storedUser = stored.slice(cut + '\nHuman: '.length);
        const gate = firstJson(rd, '① Push message + gate');
        // A button turn: MAI recomputes the agent's message; a difference shows up as a user mismatch.
        const button = buttonTurnOf(rd);
        const currentText = button ? button.textoAgente : firstJson(rd, 'WhatsApp Trigger')?.messages?.[0]?.text?.body;
        const business: BusinessSnapshot = {
          clientName: b.client_name, siteId: b.site_id, siteAddress: b.address, timeZone: b.timezone,
          activeSites: b.active_sites, sites: firstJson(rd, 'Datos de la sede') ?? {},
        };
        // n8n evaluates $now while it resolves the agent's parameters, an instant no node records. The
        // candidates, in order: when the node feeding the agent finished (just before), when the agent
        // node started, when the first model call started (just after).
        const feed = rd['Contexto listo para bot?']?.[0];
        const clocks: Array<[Clock, number | undefined]> = [
          ['input_end', typeof feed?.startTime === 'number' ? feed.startTime + (feed.executionTime ?? 0) : undefined],
          ['agent', rd['AI Agent']?.[0]?.startTime],
          ['model', rd['OpenAI Chat Model']?.[0]?.startTime],
        ];
        counts.sample++;
        let best: { sys: string; user: string; applied: string[]; clock: Clock } | null = null;
        try {
          for (const [name, ms] of clocks) {
            if (typeof ms !== 'number') continue;
            const out = assemblePrompt({
              profile: { versionId: null, payload: GALLERY_V1_PAYLOAD, coreVersion: 'core@1', packVersion: 'barberia@1' },
              business,
              turn: { context: firstJson(rd, 'Contexto listo para bot?'), currentText, conversationId: gate?.conversation?.id, messageId: gate?.message_id, now: new Date(ms) },
            });
            const rev = revertDecisionDiffs(out.system);
            const cand = { sys: rev.text, user: out.user, applied: rev.applied, clock: name };
            if (!best) best = cand;
            if (cand.sys === storedSystem && cand.user === storedUser) { best = cand; break; }
          }
        } catch (err) {
          if (err instanceof TurnInputError) { counts.skipped_turn_input_error++; counts.sample--; continue; }
          throw err;
        }
        if (!best) { counts.skipped_no_prompt++; counts.sample--; continue; }
        for (const k of best.applied) counts.decided[k] = (counts.decided[k] ?? 0) + 1;
        const sysOk = best.sys === storedSystem;
        const userOk = best.user === storedUser;
        if (sysOk) counts.identical_system++;
        else {
          const s = sectionOfFirstDiff(storedSystem, best.sys);
          counts.unexplained_system_by_section[s] = (counts.unexplained_system_by_section[s] ?? 0) + 1;
        }
        if (userOk) counts.identical_user++;
        else counts.unexplained_user++;
        if (sysOk && userOk) {
          counts.identical_both++;
          counts.identical_by_clock[best.clock] = (counts.identical_by_clock[best.clock] ?? 0) + 1;
        }
      }
      if (counts.sample >= limit) break;
    }

    // The reminder's buttons, on every run that reached either button node (with or without a model call).
    let bAfter: string = since;
    let bAfterId = '';
    for (;;) {
      const page: pg.QueryResult<{ id: string; started_at: string; rd: Any }> = await client.query(
        `SELECT id, started_at, raw_data->'resultData'->'runData' AS rd FROM executions
          WHERE n8n_workflow_id = $1
            AND (raw_data->'resultData'->'runData' ? 'Contexto del botón' OR raw_data->'resultData'->'runData' ? 'Texto de confirmación')
            AND (started_at, id::text) > ($2::timestamptz, $3)
          ORDER BY started_at, id::text LIMIT 100`, [GALLERY_WORKFLOW, bAfter, bAfterId]);
      if (page.rows.length === 0) break;
      for (const row of page.rows) {
        bAfter = row.started_at;
        bAfterId = row.id;
        const rd = row.rd;
        const stored = firstJson(rd, 'Contexto del botón');
        const mine = buttonTurnOf(rd);
        if (stored && mine) {
          counts.buttons.agent_turns++;
          if (mine.textoAgente === stored.texto_agente) counts.buttons.agent_text_identical++;
          if (mine.textoInbox === stored.texto_inbox) counts.buttons.inbox_text_identical++;
        }
        const reply = firstJson(rd, 'Texto de confirmación');
        if (reply) {
          counts.buttons.confirm_replies++;
          if (confirmationReply(firstJson(rd, 'Confirmar cita (recordatorio)')?.body?.appointment) === reply.respuesta) counts.buttons.confirm_reply_identical++;
        }
      }
    }
    console.log(JSON.stringify({ since, ...counts }, null, 1));
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
}

main().catch((err) => {
  console.error('golden failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
