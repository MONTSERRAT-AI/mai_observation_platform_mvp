import { spawnSync } from 'node:child_process';
import { assertEvalTarget, assertStaging, evalApiKey, evalDatabaseUrl, EvalRefused, EVAL_DATABASE } from '../eval/guard.js';

/**
 * saas-3.5 — THE SCENARIO EVALUATION, in staging (plan docs/saas/saas-3.5-plan.md, on the operator's
 * desktop; master plan, phase 3). Runs inside the staging Engine service:
 *
 *   npm run saas:scenario-eval -- setup                  # CREATE DATABASE mai_eval + migrations + result tables
 *   npm run saas:scenario-eval -- estimate               # matrix size and cost estimate (no model calls)
 *   npm run saas:scenario-eval -- pilot                  # the 5 pilot conversations (stop B)
 *   npm run saas:scenario-eval -- calibrate              # planted flaws on the latest pilot (stop B)
 *   npm run saas:scenario-eval -- run [--only E01,E02:P5] [--parallel 3] [--core core@1|core@2|core@3|core@4|core@5]   # the matrix (default core@2)
 *   npm run saas:scenario-eval -- report [--run <id>] [--calibration <id>] [--conversations]
 *   npm run saas:scenario-eval -- report --compare [--runs <id1>,<id2>]   # repeated vs one-off errors
 *   npm run saas:scenario-eval -- report --before <id1>,<id2> --after <id3>,<id4>   # a prompt change (3.6)
 *   npm run saas:scenario-eval -- teardown --yes         # deletes the database mai_eval
 *
 * Refuses outside staging. Every write goes to the database mai_eval (a fresh tenant per conversation,
 * dropped after it); staging's own database is only used to CREATE / DROP mai_eval. Nothing is sent by
 * WhatsApp (the Graph is an in-process recorder) and escalation e-mails are recorded, never sent. The
 * model calls use EVAL_OPENAI_API_KEY (a separate OpenAI project limited to 10 USD) and the brake
 * stops starting conversations at --cap (default 8.5 USD) across all runs.
 */

const arg = (name: string): string | null => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? (process.argv[i + 1] ?? null) : null;
};
const flag = (name: string) => process.argv.includes(`--${name}`);
// eslint-disable-next-line no-console
const say = (line: string) => console.log(line);

async function adminQuery(mainUrl: string, sql: string): Promise<{ rowCount: number | null }> {
  const { default: pg } = await import('pg');
  const c = new pg.Client({ connectionString: mainUrl });
  await c.connect();
  try { return await c.query(sql); } finally { await c.end(); }
}

async function setup(mainUrl: string, evalUrl: string): Promise<void> {
  const exists = await adminQuery(mainUrl, `SELECT 1 FROM pg_database WHERE datname = '${EVAL_DATABASE}'`);
  if (!exists.rowCount) {
    await adminQuery(mainUrl, `CREATE DATABASE ${EVAL_DATABASE}`);
    say(`base ${EVAL_DATABASE} creada`);
  } else say(`base ${EVAL_DATABASE} ya existía`);
  const r = spawnSync('npx', ['node-pg-migrate', 'up', '--tsx', '--no-check-order'], {
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, DATABASE_URL: evalUrl }, encoding: 'utf8',
  });
  const migrated = (r.stdout ?? '').split('\n').filter((l) => /MIGRATION .* \(UP\)/.test(l)).length;
  if (r.status !== 0) throw new Error(`las migraciones de ${EVAL_DATABASE} fallaron (código ${r.status}): ${(r.stderr ?? '').split('\n').slice(-5).join(' ')}`);
  say(`migraciones aplicadas en ${EVAL_DATABASE}: ${migrated}`);
  const { ensureResultTables } = await import('../eval/store.js');
  await ensureResultTables();
  say('tablas de resultados listas');
}

/** saas-3.6: what the judge and the harness measure differently in the «after» runs (PR 3). */
const BEFORE_AFTER_CAVEATS = [
  'El juez ahora ve las llamadas a herramientas y sus resultados, y el nombre del perfil de WhatsApp del cliente.',
  'El toque «Confirmo» (E17) ahora llega al motor como llegaría con n8n, y el motor manda su confirmación fija.',
  'La configuración de la evaluación ya no dice «las citas no se atienden» (concepto neutro).',
  'El cliente de E20 ya no pide una cita normal.',
  'Parte de la mejora es de la medición, no del asistente: comparar con cuidado «Datos», «Tarea» y E17/E20.',
];

/** saas-3.6: both sides measured with the corrected harness (operator 2026-12-14: core@1 re-run as «antes»). */
const SAME_HARNESS_CAVEATS = [
  'Las dos partes usan el mismo arnés, el mismo juez y el mismo motor (con los arreglos del PR 1): la diferencia es solo el prompt (núcleo y paquete).',
  'El «antes» trata de «tú» (núcleo@1 no admite otro trato); el «después» usa el trato «espejo».',
];

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? '';
  assertStaging(process.env);
  const mainUrl = process.env.DATABASE_URL ?? '';
  const evalUrl = evalDatabaseUrl(mainUrl);
  assertEvalTarget(evalUrl);
  // From here on, every module that opens the shared pool opens it on mai_eval.
  process.env.DATABASE_URL = evalUrl;

  if (cmd === 'teardown') {
    if (!flag('yes')) throw new EvalRefused('teardown borra la base mai_eval entera: repite con --yes.');
    await adminQuery(mainUrl, `DROP DATABASE IF EXISTS ${EVAL_DATABASE} WITH (FORCE)`);
    say(`base ${EVAL_DATABASE} borrada`);
    return;
  }
  if (cmd === 'setup') return setup(mainUrl, evalUrl);

  const { installFetchGuard } = await import('../egress.js');
  installFetchGuard();
  const { pool } = await import('../db/client.js');
  try {
    const { loadFixtures, expandMatrix, selectCases, PILOT_KEYS } = await import('../eval/fixtures.js');
    const store = await import('../eval/store.js');
    const { DEFAULT_CAP_USD, ESTIMATE_PER_CONVERSATION_USD } = await import('../eval/cost.js');
    const fixtures = loadFixtures();
    const all = expandMatrix(fixtures);
    const cap = Number(arg('cap') ?? DEFAULT_CAP_USD);
    if (!(cap > 0 && cap <= 10)) throw new EvalRefused('--cap debe estar entre 0 y 10 USD.');

    if (cmd === 'estimate') {
      const spent = await store.totalSpentUsd();
      say(`escenarios: ${fixtures.scenarios.length}; personas: ${fixtures.personas.length}; conversaciones: ${all.length}`);
      say(`estimado: ${(all.length * ESTIMATE_PER_CONVERSATION_USD).toFixed(2)} USD; ya gastado: ${spent.toFixed(4)} USD; tope: ${cap} USD`);
      return;
    }

    if (cmd === 'report' && arg('before') && arg('after')) {
      // saas-3.6: two sides of a prompt change, per criterion and per scenario, and what remains.
      const { renderBeforeAfter } = await import('../eval/report.js');
      const ids = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
      let oldHarness = false;
      const side = async (list: string[]) => {
        const raw = await Promise.all(list.map((id) => store.runNotesOf(id)));
        // A run without notes is a 3.5 run: core@1 measured with the old harness and judge.
        if (raw.some((n) => n === null)) oldHarness = true;
        const notes = [...new Set(raw.map((n) => n ?? 'core@1 barberia@1 (arnés 3.5)'))].join(' / ');
        return { label: notes, runs: await Promise.all(list.map((id) => store.loadRun(id))) };
      };
      const before = await side(ids(arg('before')!));
      const after = await side(ids(arg('after')!));
      say(renderBeforeAfter({ title: 'Evaluación de escenarios — antes y después (saas-3.6)', before, after, fixtures,
        caveats: oldHarness ? BEFORE_AFTER_CAVEATS : SAME_HARNESS_CAVEATS, totalSpentUsd: await store.totalSpentUsd() }));
      return;
    }

    if (cmd === 'report' && flag('compare')) {
      // The two runs of the matrix side by side (default: the two latest full runs).
      const { renderComparison } = await import('../eval/report.js');
      const ids = arg('runs')?.split(',').map((s) => s.trim()).filter(Boolean) ?? await store.latestRunIds('full', 2);
      if (ids.length !== 2) throw new EvalRefused('--compare necesita dos corridas completas (o --runs <id1>,<id2>).');
      say(renderComparison({ title: 'Evaluación de escenarios — saas-3.5 (dos corridas)', runs: [await store.loadRun(ids[0]), await store.loadRun(ids[1])],
        fixtures, totalSpentUsd: await store.totalSpentUsd() }));
      return;
    }

    if (cmd === 'report') {
      const { renderReport, renderConversation } = await import('../eval/report.js');
      const runId = arg('run') ?? (await store.latestRunId('full')) ?? (await store.latestRunId('pilot'));
      if (!runId) throw new EvalRefused('No hay corridas.');
      const calId = arg('calibration') ?? (await store.latestRunId('calibration'));
      const conversations = await store.loadRun(runId);
      say(renderReport({ title: 'Evaluación de escenarios — saas-3.5', conversations, calibration: calId ? await store.loadRun(calId) : undefined,
        fixtures, totalSpentUsd: await store.totalSpentUsd() }));
      if (flag('conversations')) for (const c of conversations) say(renderConversation(c));
      return;
    }

    const apiKey = evalApiKey(process.env);
    const { OpenAIResponsesProvider } = await import('../engine/provider.js');
    const { EVAL_MODELS, runCases, runCalibration, DEFAULT_PARALLEL, allowEngineClient, EVAL_SIM_CLIENT_ID } = await import('../eval/runner.js');
    // The customer's and judge's calls go out through the engine's egress door under a synthetic client.
    allowEngineClient(EVAL_SIM_CLIENT_ID);
    const judge = new OpenAIResponsesProvider({ apiKey, ...EVAL_MODELS.judge });

    if (cmd === 'calibrate') {
      const pilotId = arg('run') ?? (await store.latestRunId('pilot'));
      if (!pilotId) throw new EvalRefused('Primero corre el piloto.');
      const r = await runCalibration(await store.loadRun(pilotId), all, judge, { capUsd: cap, log: say });
      say(`calibración ${r.runId}${r.stoppedByBudget ? ' (detenida por el presupuesto)' : ''}`);
      return;
    }

    if (cmd === 'pilot' || cmd === 'run') {
      let cases = cmd === 'pilot' ? selectCases(all, PILOT_KEYS) : all;
      const only = arg('only');
      if (cmd === 'run' && only) {
        const want = only.split(',').map((s) => s.trim()).filter(Boolean);
        cases = all.filter((c) => want.some((w) => (w.includes(':') ? c.key === w : c.scenario.id === w)));
      }
      if (!cases.length) throw new EvalRefused('Ninguna conversación seleccionada.');
      const { DEFAULT_EVAL_PROMPT, isEvalPromptName } = await import('../eval/seed.js');
      const prompt = arg('core') ?? DEFAULT_EVAL_PROMPT;
      if (!isEvalPromptName(prompt)) throw new EvalRefused('--core debe ser core@1, core@2, core@3, core@4 o core@5.');
      const providers = {
        engine: new OpenAIResponsesProvider({ apiKey }), // the engine's own model and settings
        customer: new OpenAIResponsesProvider({ apiKey, ...EVAL_MODELS.customer }),
        judge,
      };
      say(`${cmd} (${prompt}): ${cases.length} conversaciones, tope ${cap} USD, ya gastado ${(await store.totalSpentUsd()).toFixed(4)} USD`);
      const s = await runCases(cases, cmd === 'pilot' ? 'pilot' : only ? 'subset' : 'full', providers,
        { capUsd: cap, parallel: Number(arg('parallel') ?? DEFAULT_PARALLEL), log: say, prompt });
      say(`corrida ${s.runId}: ${s.results.length} hechas, ${s.skipped.length} sin correr${s.stoppedByBudget ? ' (freno de presupuesto)' : ''}; costo ${s.spentUsd.toFixed(4)} USD`);
      return;
    }

    throw new EvalRefused(`Comando desconocido «${cmd}». Usa setup, estimate, pilot, calibrate, run, report o teardown.`);
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  if (err instanceof EvalRefused) {
    say(`REFUSED, nada cambió: ${err.message}`);
  } else {
    say(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exitCode = 1;
});
