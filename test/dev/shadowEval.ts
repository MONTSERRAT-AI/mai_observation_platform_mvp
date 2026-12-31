// From the staging Engine with a fresh mai_eval (saas:scenario-eval setup):
// node --import tsx test/dev/shadowEval.ts --run
// Add --clarify to run only the core@3 clarification cases. Review drafts manually as well.
// Use --neutral instead for core@4 (eleven comparison cases and three new ones).
// Use --cancel to evaluate the thirty cancellation scenarios with core@5. Read each draft too.
// Use --openings to evaluate the six booking conversations with barberia@4.
// All suites require the same explicit staging opt-in and budget. Never part of CI.
import { assertStaging, assertEvalTarget, evalDatabaseUrl, evalApiKey, EVAL_DATABASE } from '../../src/eval/guard.js';
import { resolveDay } from '../../src/eval/dates.js';
import { ShadowBudget } from '../support/shadowBudget.js';

const budget = new ShadowBudget(Number(process.env.SHADOW_EVAL_PREVIOUS_USD ?? 0));
async function main() {
  assertStaging(process.env);
  if (process.env.RAILWAY_ENVIRONMENT_NAME !== 'staging' || !process.argv.includes('--run'))
    throw new Error('Se requiere staging y --run');
  const target = evalDatabaseUrl(process.env.DATABASE_URL);
  assertEvalTarget(target);
  process.env.DATABASE_URL = target;
  const apiKey = evalApiKey(process.env);
  const { installFetchGuard, fetchForEngineModel } = await import('../../src/egress.js');
  installFetchGuard();
  const { pool } = await import('../../src/db/client.js');
  try {
    if ((await pool.query('SELECT current_database() AS db')).rows[0].db !== EVAL_DATABASE)
      throw new Error('Base incorrecta');
    const { OpenAIResponsesProvider } = await import('../../src/engine/provider.js');
    const { exercise } = await import('../support/shadowRun.js');
    const { matrix } = await import('../support/shadowMatrix.js');
    const day = resolveDay('proximo_habil', new Date());
    const neutral = process.argv.includes('--neutral');
    const clarify = process.argv.includes('--clarify');
    const cancel = process.argv.includes('--cancel');
    const openings = process.argv.includes('--openings');
    if ([neutral, clarify, cancel, openings].filter(Boolean).length > 1) throw new Error('Elige una sola evaluación');
    const cases = openings ? (await import('../support/openingMatrix.js')).openingCases(day)
      : cancel ? (await import('../support/cancellationMatrix.js')).cancellationCases(day)
      : neutral || clarify
        ? (await import('../support/clarificationMatrix.js')).clarificationCases(day, neutral ? 'core@4' : 'core@3')
        : matrix(day);
    let failed = 0;
    for (const c of cases) {
      const result = await exercise(c, clientId => new OpenAIResponsesProvider({
        apiKey, fetchImpl: (url, init) => budget.request(init!, data =>
          fetchForEngineModel(String(url), data, clientId)),
      }));
      if (result.issues.length) failed++;
      console.log('DRAFT', JSON.stringify({ ...result, usd: budget.spent }));
      if (budget.stopped) throw new Error('Detenido');
    }
    console.log('SUMMARY', JSON.stringify({ total: cases.length, failed, calls: budget.calls, usd: budget.spent }));
    if (failed) process.exitCode = 1;
  } finally { await pool.end(); }
}

main().catch(err => {
  // Do not print connection details, request contents, identifiers or API errors.
  console.error('STOP', JSON.stringify({ type: err.name, code: err.code, calls: budget.calls,
    failure: budget.failure, stopped: budget.stopped, reservedOrSpent: budget.spent, location: err.stack?.split('\n').find((s: string) => s.includes('shadowRun.ts:'))?.match(/shadowRun.ts:\d+/)?.[0] }));
  process.exitCode = 2;
});
