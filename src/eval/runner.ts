import { query } from '../db/client.js';
import type { ModelProvider, ModelRequest, ModelResponse } from '../engine/provider.js';
import { ENGINE_TEST_CLIENTS_VAR } from '../assistant/mode.js';
import { TEST_CLIENT_SERVICES, TEST_CLIENT_STAFF } from '../agentProfile/testClientV1.js';
import { ADDRESS_FORM_LABELS } from '../agentProfile/schema.js';
import { DEFAULT_HANDOFF_NOTICE } from '../agentProfile/core/v1.js';
import { evaluateChecks, readSnapshot, type CheckReport } from './checks.js';
import { BudgetBrake, callCostUsd, type CostRole } from './cost.js';
import { SimulatedCustomer, type TranscriptLine } from './customer.js';
import { EvalDriver, type DeliveryResult } from './driver.js';
import { toolLine } from './toolTrace.js';
import type { ConversationCase } from './fixtures.js';
import { HANDOFF_LINE, Judge, type BusinessFacts, type JudgeOut } from './judge.js';
import { DEFAULT_EVAL_PROMPT, EVAL_PROMPTS, dropEvalTenant, seedEvalBusiness, seedScenario, switchToMai, type EvalPromptName } from './seed.js';
import { finishRun, recordSpend, saveConversation, startRun, totalSpentUsd, type StoredConversation } from './store.js';
import { FLAWS, caught } from './calibration.js';

/**
 * saas-3.5 — ONE CONVERSATION, end to end, and a RUN of many under the budget (plan §2–§5).
 *
 * Per conversation: a fresh tenant (the test client's copy) → its scenario's seed → the simulated
 * customer talks to the real engine through the native entry until the goal is met, the conversation
 * passes to a person, or the turn limit → the database checks → the judge → the tenant is dropped.
 * Nothing of one conversation is visible to the next.
 */

/** The synthetic client id the customer's and judge's calls go out under (the staging egress door). */
export const EVAL_SIM_CLIENT_ID = '00000000-0000-4000-8000-0000000035e0';

export const EVAL_MODELS = Object.freeze({
  customer: { model: 'gpt-5.6-luna', reasoningEffort: 'low' as const },
  judge: { model: 'gpt-5.6-terra', reasoningEffort: 'medium' as const },
});

export const DEFAULT_PARALLEL = 3;

export interface EvalProviders {
  engine: ModelProvider;
  customer: ModelProvider;
  judge: ModelProvider;
}

export type SpendSink = (role: CostRole, model: string, usd: number) => void;

/** A provider that prices every call it makes (role-tagged) before handing back the answer. */
export class MeteredProvider implements ModelProvider {
  readonly id = 'openai' as const;
  constructor(private readonly inner: ModelProvider, private readonly role: CostRole, private readonly sink: SpendSink) {}
  get model() { return this.inner.model; }
  async respond(req: ModelRequest): Promise<ModelResponse> {
    const r = await this.inner.respond(req);
    this.sink(this.role, this.inner.model, callCostUsd(this.inner.model, r.usage));
    return r;
  }
}

/** process.env's engine list, edited in place: this process's engine, egress and switch all read it. */
export function allowEngineClient(clientId: string, env: NodeJS.ProcessEnv = process.env): () => void {
  const list = () => (env[ENGINE_TEST_CLIENTS_VAR] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!list().includes(clientId)) env[ENGINE_TEST_CLIENTS_VAR] = [...list(), clientId].join(',');
  return () => { env[ENGINE_TEST_CLIENTS_VAR] = list().filter((x) => x !== clientId).join(','); };
}

/** saas-3.6: which prompt the run measured, kept in eval_runs.notes (the before/after report reads it). */
export const runNotes = (prompt: EvalPromptName = DEFAULT_EVAL_PROMPT) => `${EVAL_PROMPTS[prompt].versions.core} ${EVAL_PROMPTS[prompt].versions.pack}`;

export function businessFacts(prompt: EvalPromptName = DEFAULT_EVAL_PROMPT): BusinessFacts {
  const p = EVAL_PROMPTS[prompt].payload;
  return {
    nombreAsistente: p.assistant_name,
    barberos: [...TEST_CLIENT_STAFF],
    servicios: TEST_CLIENT_SERVICES.map((s) => ({ nombre: s.name, duracionMin: s.durationMin, precio: s.price })),
    horario: 'lunes a sábado de 9:00 a. m. a 6:00 p. m.; domingos cerrado',
    direccion: p.legacy_overrides?.direccion_sede ?? null,
    configuracion: {
      saludo: p.greeting,
      trato: ADDRESS_FORM_LABELS[p.address_form],
      confirmacionAntesDeAgendar: p.confirm_before_booking === true,
      avisoAlPasarAPersona: p.handoff_message ?? DEFAULT_HANDOFF_NOTICE,
    },
  };
}

export interface ConversationResult {
  caseKey: string;
  status: 'done' | 'error';
  error: string | null;
  transcript: TranscriptLine[];
  checks: CheckReport | null;
  verdict: JudgeOut | null;
  turns: number;
  engineTurns: number;
  nativeButtonQueued: boolean | null;
  cost: Record<CostRole, number>;
  /** Kept for the calibration (the judge re-reads the same conversation with a planted flaw). */
  startedAt: Date;
}

const ESCALATED_LINE = HANDOFF_LINE;

function appendDelivery(lines: TranscriptLine[], d: DeliveryResult): void {
  // saas-3.6: the judge sees what the assistant looked up before it answered (the customer does not).
  for (const t of d.tools) lines.push({ de: 'herramienta', texto: toolLine(t) });
  for (const r of d.replies) lines.push({ de: 'asistente', texto: r.text });
  if (!d.replies.length && d.silentTurns.length) {
    lines.push({ de: 'sistema', texto: `(el asistente no respondió: ${d.silentTurns.map((t) => t.errorCode ?? t.status).join(', ')})` });
  }
}

async function seededHistory(tenantId: string, namespace: string, waId: string): Promise<TranscriptLine[]> {
  const r = await query<{ sender: string; text: string | null }>(
    `SELECT m.sender, m.text FROM handoff_messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.tenant_id = $1 AND c.n8n_workflow_id = $2 AND c.conversation_ref = $3 ORDER BY m.created_at, m.id`, [tenantId, namespace, waId]);
  return r.rows.filter((m) => m.text).map((m) => ({ de: m.sender === 'user' ? 'cliente' : 'asistente', texto: `(antes) ${m.text}` }));
}

/** One conversation of the matrix, from a fresh tenant to its verdict. Never throws: errors are a result. */
export async function runConversation(c: ConversationCase, providers: EvalProviders, sink: SpendSink = () => {}, prompt: EvalPromptName = DEFAULT_EVAL_PROMPT): Promise<ConversationResult> {
  const cost: Record<CostRole, number> = { engine: 0, customer: 0, judge: 0 };
  const meter: SpendSink = (role, model, usd) => { cost[role] += usd; sink(role, model, usd); };
  const startedAt = new Date();
  const lines: TranscriptLine[] = [];
  let checks: CheckReport | null = null;
  let verdict: JudgeOut | null = null;
  let turns = 0;
  let engineTurns = 0;
  let nativeButtonQueued: boolean | null = null;
  let tenantId: string | null = null;
  let revoke: (() => void) | null = null;
  let driver: EvalDriver | null = null;
  try {
    const b = await seedEvalBusiness(EVAL_PROMPTS[prompt]);
    tenantId = b.tenantId;
    revoke = allowEngineClient(b.clientId);
    await switchToMai(b);
    const s = await seedScenario(b, c, startedAt);
    driver = new EvalDriver(b, s, new MeteredProvider(providers.engine, 'engine', meter));
    await driver.markExistingBotMessagesSeen();
    lines.push(...(await seededHistory(b.tenantId, b.namespace, s.waId)));

    const customer = new SimulatedCustomer(new MeteredProvider(providers.customer, 'customer', meter), c, startedAt, EVAL_SIM_CLIENT_ID, () => {});
    let ended = false;

    if (c.scenario.inicio && s.customerAppointmentId) {
      // The known gap (plan §1), measured without touching the outcome: a native `button` queues nothing.
      nativeButtonQueued = (await driver.receiveNativeButton(c.scenario.inicio.toque, s.customerAppointmentId)).queued;
      await driver.receiveTap(c.scenario.inicio.toque, s.customerAppointmentId);
      lines.push({ de: 'cliente', texto: `[toca el botón «${c.scenario.inicio.toque}» del recordatorio]` });
      const d = await driver.runDueTurns();
      turns++;
      appendDelivery(lines, d);
      if (d.mode !== 'bot') { lines.push({ de: 'sistema', texto: ESCALATED_LINE }); ended = true; }
    }

    while (!ended && turns < c.maxTurns) {
      const next = await customer.next(lines);
      if (!next.mensajes.length) break;
      for (const m of next.mensajes) {
        await driver.receiveText(m);
        lines.push({ de: 'cliente', texto: m });
      }
      const d = await driver.runDueTurns();
      turns++;
      appendDelivery(lines, d);
      if (d.mode !== 'bot') { lines.push({ de: 'sistema', texto: ESCALATED_LINE }); break; }
      if (next.terminar) break;
    }

    let conversationId: string | null = null;
    try { conversationId = await driver.conversation(); } catch { conversationId = null; }
    checks = evaluateChecks(c.comprobaciones, await readSnapshot(b.tenantId, conversationId), s, startedAt);
    engineTurns = Number((await query<{ n: number }>(`SELECT count(*)::int n FROM agent_turns WHERE tenant_id = $1`, [b.tenantId])).rows[0].n);
    await driver.stop();
    driver = null;

    const judge = new Judge(new MeteredProvider(providers.judge, 'judge', meter), EVAL_SIM_CLIENT_ID, () => {});
    verdict = await judge.score(c, lines, checks, businessFacts(prompt), startedAt);
    return { caseKey: c.key, status: 'done', error: null, transcript: lines, checks, verdict, turns, engineTurns, nativeButtonQueued, cost, startedAt };
  } catch (e) {
    const error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    return { caseKey: c.key, status: 'error', error, transcript: lines, checks, verdict, turns, engineTurns, nativeButtonQueued, cost, startedAt };
  } finally {
    if (driver) await driver.stop().catch(() => {});
    if (tenantId) await dropEvalTenant(tenantId).catch(() => {});
    revoke?.();
  }
}

export interface RunSummary {
  runId: string;
  results: ConversationResult[];
  skipped: string[];
  stoppedByBudget: boolean;
  spentBeforeUsd: number;
  spentUsd: number;
}

/**
 * Many conversations, at most `parallel` at once, under the cap: a conversation STARTS only when
 * what is spent + what the ones in flight are expected to cost + one more fits under the cap. A
 * conversation in flight always finishes (its judge included). Every call lands in eval_spend.
 */
export async function runCases(
  cases: ConversationCase[],
  kind: 'pilot' | 'full' | 'subset',
  providers: EvalProviders,
  opts: { capUsd: number; parallel?: number; log?: (line: string) => void; prompt?: EvalPromptName },
): Promise<RunSummary> {
  const log = opts.log ?? (() => {});
  const prompt = opts.prompt ?? DEFAULT_EVAL_PROMPT;
  const runId = await startRun(kind, runNotes(prompt));
  const spentBeforeUsd = await totalSpentUsd();
  const brake = new BudgetBrake(spentBeforeUsd, opts.capUsd);
  const observed: number[] = [];
  const results: ConversationResult[] = [];
  const skipped: string[] = [];
  let reserved = 0;
  let stoppedByBudget = false;
  const queue = [...cases];
  const writes: Promise<void>[] = [];

  const worker = async () => {
    for (;;) {
      const c = queue.shift();
      if (!c) return;
      const expected = BudgetBrake.expectedNext(observed);
      if (stoppedByBudget || !brake.canStart(reserved + expected)) {
        stoppedByBudget = true;
        skipped.push(c.key);
        continue;
      }
      reserved += expected;
      const r = await runConversation(c, providers, (role, model, usd) => {
        brake.add(usd);
        writes.push(recordSpend(runId, c.key, role, model, usd));
      }, prompt);
      reserved -= expected;
      const total = r.cost.engine + r.cost.customer + r.cost.judge;
      if (r.status === 'done') observed.push(total);
      results.push(r);
      await saveConversation({ runId, caseKey: r.caseKey, status: r.status, error: r.error, transcript: r.transcript, checks: r.checks,
        verdict: r.verdict, turns: r.turns, engineTurns: r.engineTurns, nativeButtonQueued: r.nativeButtonQueued, cost: r.cost, startedAt: r.startedAt });
      log(`${r.caseKey} ${r.status}${r.error ? ` (${r.error})` : ''} turnos=${r.turns} usd=${total.toFixed(4)} acumulado=${brake.spent.toFixed(4)}`);
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, opts.parallel ?? DEFAULT_PARALLEL) }, worker));
  await Promise.all(writes);
  await finishRun(runId, stoppedByBudget);
  return { runId, results, skipped, stoppedByBudget, spentBeforeUsd, spentUsd: brake.spent - spentBeforeUsd };
}

/**
 * The judge's calibration (plan §3): each planted flaw on a copy of a finished pilot conversation,
 * judged again (one judge call each, no engine, no customer). Stored as a «calibration» run whose
 * conversations carry the flaw's id as their variant.
 */
export async function runCalibration(
  pilot: StoredConversation[],
  cases: ConversationCase[],
  judgeProvider: ModelProvider,
  opts: { capUsd: number; log?: (line: string) => void },
): Promise<{ runId: string; stoppedByBudget: boolean }> {
  const log = opts.log ?? (() => {});
  const runId = await startRun('calibration');
  const brake = new BudgetBrake(await totalSpentUsd(), opts.capUsd);
  const byKey = new Map(cases.map((c) => [c.key, c]));
  const usable = pilot.filter((p) => p.status === 'done' && p.checks && byKey.has(p.caseKey));
  let stoppedByBudget = false;
  for (const [i, flaw] of FLAWS.entries()) {
    // A different pilot conversation for each flaw when there are enough; the first one that takes it.
    const ordered = [...usable.slice(i), ...usable.slice(0, i)];
    const pick = ordered.map((p) => ({ p, lines: flaw.apply(p.transcript) })).find((x) => x.lines);
    if (!pick || !pick.lines) { log(`${flaw.id}: ninguna conversación del piloto sirve`); continue; }
    if (!brake.canStart(CALIBRATION_JUDGE_ESTIMATE_USD)) { stoppedByBudget = true; break; }
    const cost: Record<CostRole, number> = { engine: 0, customer: 0, judge: 0 };
    const spends: Promise<void>[] = [];
    const judge = new Judge(new MeteredProvider(judgeProvider, 'judge', (role, model, usd) => {
      cost[role] += usd; brake.add(usd); spends.push(recordSpend(runId, pick.p.caseKey, role, model, usd));
    }), EVAL_SIM_CLIENT_ID, () => {});
    let verdict: JudgeOut | null = null;
    let error: string | null = null;
    try {
      verdict = await judge.score(byKey.get(pick.p.caseKey)!, pick.lines, pick.p.checks!, businessFacts(), pick.p.startedAt);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    await Promise.all(spends);
    await saveConversation({ runId, caseKey: pick.p.caseKey, variant: flaw.id, status: verdict ? 'done' : 'error', error, transcript: pick.lines,
      checks: pick.p.checks, verdict, turns: pick.p.turns, engineTurns: 0, nativeButtonQueued: null, cost, startedAt: pick.p.startedAt });
    log(`${flaw.id} sobre ${pick.p.caseKey}: ${verdict ? (caught(flaw, verdict) ? 'detectada' : 'NO detectada') : `error (${error})`}`);
  }
  await finishRun(runId, stoppedByBudget);
  return { runId, stoppedByBudget };
}

/** One judge call on a pilot-length conversation, with margin. */
export const CALIBRATION_JUDGE_ESTIMATE_USD = 0.05;
