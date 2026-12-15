import { LLM_PRICES, priceKeyFor, type ModelPrice } from '../analytics/llmPricing.js';
import type { AssembledTool } from '../agentProfile/assemble.js';
import { fetchForEngineModel, isEgressBlockedError } from '../egress.js';

/**
 * saas-3.4b — THE model provider (design saas-1 §7.1–7.2, appendix C-1). The engine talks to «a
 * model» through this one interface; OpenAI's Responses API is the first implementation. Changing
 * provider later means another implementation, not another engine.
 *
 * Pinned for the equivalence with today's n8n bot (version 136f9643, node «OpenAI Chat Model»):
 * model gpt-5.6-luna, reasoning effort medium, everything else at its default (no temperature, no
 * output format), non-strict tools. `store: false`: nothing is kept at OpenAI; the reasoning items
 * come back encrypted and are handed back on the next round.
 *
 * Rate limits (§7.2): a 429 or 503 honours Retry-After with a small random margin, at most 2 retries,
 * and only while the turn's budget allows the wait. A quota or billing error is never retried.
 *
 * saas-3.4c: every call goes through src/egress.ts `fetchForEngineModel` with the turn's client — in
 * staging only MAI_ENGINE_TEST_CLIENT_IDS reach the OpenAI API.
 */

export const ENGINE_MODEL = Object.freeze({
  provider: 'openai' as const,
  model: 'gpt-5.6-luna',
  reasoningEffort: 'medium' as const,
  /** §7.1: 60 s per model call. */
  callTimeoutMs: 60_000,
  /** §7.2: retries after a 429 / 503. */
  maxRetries: 2,
  /** Wait when the answer carries no Retry-After. */
  defaultRetryMs: 2_000,
  /** Random margin added to each wait. */
  jitterMs: 500,
});

/** An item of the conversation with the model, in the Responses API's own shape (opaque here). */
export type ModelItem = Record<string, unknown>;

export interface ToolCall {
  callId: string;
  name: string;
  /** The raw JSON the model wrote. */
  arguments: string;
}

export interface ModelUsage {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
}

export interface ModelRequest {
  instructions: string;
  input: ModelItem[];
  tools: AssembledTool[];
  /** This call's limit (already cut to what is left of the turn). */
  timeoutMs: number;
  /** Aborts the call (the engine's shutdown or a lost lease). */
  signal?: AbortSignal;
  /** saas-3.4c: the turn's client (the staging egress rule allows only the test clients). */
  clientId: string;
}

export interface ModelResponse {
  /** Every output item, to hand back on the next round (reasoning, function calls, the message). */
  items: ModelItem[];
  /** The assistant's text, or null when it only called tools / wrote nothing. */
  text: string | null;
  toolCalls: ToolCall[];
  usage: ModelUsage;
  requestId: string | null;
  /** How many 429/503 retries this call took. */
  retries: number;
}

export type ModelErrorCode =
  | 'rate_limited' // 429 / 503 still after the retries
  | 'quota' // insufficient_quota / billing: never retried
  | 'timeout'
  | 'aborted'
  | 'auth' // 401 / 403: the key
  | 'bad_request' // 400: our request
  | 'server' // 5xx
  | 'network'
  | 'blocked' // saas-3.4c: the staging egress rule refused the call (not the test client)
  | 'bad_response'; // 200 that is not a Responses object

export class ModelCallError extends Error {
  constructor(
    readonly code: ModelErrorCode,
    message: string,
    readonly status: number | null = null,
    readonly requestId: string | null = null,
    readonly retries = 0,
  ) {
    super(message);
    this.name = 'ModelCallError';
  }

  get rateLimited(): boolean {
    return this.code === 'rate_limited' || this.code === 'quota';
  }
}

export interface ModelProvider {
  readonly id: 'openai';
  readonly model: string;
  respond(req: ModelRequest): Promise<ModelResponse>;
}

/** The list price used for a call, as recorded on the step (tariff snapshot). */
export function modelTariff(model: string, prices: Readonly<Record<string, ModelPrice>> = LLM_PRICES): (ModelPrice & { model: string }) | null {
  const key = priceKeyFor(model, prices);
  return key ? { model: key, ...prices[key] } : null;
}

/** USD of one call: uncached input + cached input + output (reasoning bills as output). null = no price. */
export function modelCostUsd(usage: ModelUsage, tariff: ModelPrice | null): number | null {
  if (!tariff) return null;
  const cached = Math.min(usage.cached, usage.input);
  const cachedRate = tariff.cachedInPerM ?? tariff.inPerM;
  const usd = ((usage.input - cached) * tariff.inPerM + cached * cachedRate + usage.output * tariff.outPerM) / 1_000_000;
  return Math.round(usd * 1e8) / 1e8;
}

// ── OpenAI Responses ────────────────────────────────────────────────────────────────────────────

export interface OpenAIProviderOptions {
  apiKey: string;
  /** Default https://api.openai.com/v1 (tests point it at a local server). */
  baseUrl?: string;
  model?: string;
  /**
   * saas-3.5: the reasoning effort of every call of this provider. Default: the engine's own
   * (ENGINE_MODEL.reasoningEffort, «medium»). Only the scenario evaluation passes another one, for its
   * simulated customers; the engine never does.
   */
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  /** Tests only: replaces the egress door (src/egress.ts fetchForEngineModel). */
  fetchImpl?: typeof fetch;
  /** Tests: deterministic waits. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

const sleepFor = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new ModelCallError('aborted', 'aborted'));
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(new ModelCallError('aborted', 'aborted')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Retry-After in ms: `retry-after-ms`, else `retry-after` (seconds or an HTTP date). */
export function retryAfterMs(headers: Headers, nowMs: number): number | null {
  const ms = Number(headers.get('retry-after-ms'));
  if (Number.isFinite(ms) && ms >= 0 && headers.get('retry-after-ms') !== null) return ms;
  const ra = headers.get('retry-after');
  if (ra === null) return null;
  const secs = Number(ra);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(ra);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
}

function isQuotaError(body: unknown): boolean {
  const e = (body as { error?: { code?: unknown; type?: unknown } } | null)?.error;
  const v = `${String(e?.code ?? '')} ${String(e?.type ?? '')}`;
  return /insufficient_quota|billing/i.test(v);
}

/** The pieces of a Responses object the engine reads. Throws bad_response on anything else. */
export function parseResponsesBody(body: unknown, requestId: string | null): Omit<ModelResponse, 'retries'> {
  const b = body as { output?: unknown; usage?: Record<string, unknown> } | null;
  if (!b || !Array.isArray(b.output)) throw new ModelCallError('bad_response', 'response without output', 200, requestId);
  const items = b.output as ModelItem[];
  const toolCalls: ToolCall[] = [];
  const texts: string[] = [];
  for (const item of items) {
    if (item.type === 'function_call' && typeof item.name === 'string' && typeof item.call_id === 'string') {
      toolCalls.push({ callId: item.call_id, name: item.name, arguments: typeof item.arguments === 'string' ? item.arguments : '{}' });
    } else if (item.type === 'message' && Array.isArray(item.content)) {
      for (const c of item.content as Array<Record<string, unknown>>) {
        if (c && c.type === 'output_text' && typeof c.text === 'string') texts.push(c.text);
      }
    }
  }
  const u = b.usage ?? {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const usage: ModelUsage = {
    input: num(u.input_tokens),
    cached: num((u.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens),
    output: num(u.output_tokens),
    reasoning: num((u.output_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens),
  };
  return { items, text: texts.length ? texts.join('') : null, toolCalls, usage, requestId };
}

export class OpenAIResponsesProvider implements ModelProvider {
  readonly id = 'openai' as const;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch | null;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;

  constructor(private readonly opts: OpenAIProviderOptions) {
    if (!opts.apiKey) throw new Error('OpenAIResponsesProvider needs an API key');
    this.model = opts.model ?? ENGINE_MODEL.model;
    this.baseUrl = (opts.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? null;
    this.sleep = opts.sleep ?? sleepFor;
    this.random = opts.random ?? Math.random;
    this.now = opts.now ?? Date.now;
  }

  async respond(req: ModelRequest): Promise<ModelResponse> {
    const deadline = this.now() + req.timeoutMs;
    const body = JSON.stringify({
      model: this.model,
      instructions: req.instructions,
      input: req.input,
      tools: req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false })),
      reasoning: { effort: this.opts.reasoningEffort ?? ENGINE_MODEL.reasoningEffort },
      store: false,
      include: ['reasoning.encrypted_content'],
    });
    for (let attempt = 0; ; attempt++) {
      const left = deadline - this.now();
      if (left <= 0) throw new ModelCallError('timeout', 'model call ran out of time', null, null, attempt);
      const timeout = AbortSignal.timeout(Math.min(left, ENGINE_MODEL.callTimeoutMs));
      const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
      let res: Response;
      try {
        const init: RequestInit = {
          method: 'POST',
          headers: { authorization: `Bearer ${this.opts.apiKey}`, 'content-type': 'application/json' },
          body,
          signal,
        };
        const url = `${this.baseUrl}/responses`;
        res = this.fetchImpl ? await this.fetchImpl(url, init) : await fetchForEngineModel(url, init, req.clientId);
      } catch (err) {
        if (isEgressBlockedError(err)) throw new ModelCallError('blocked', 'model call blocked by the staging egress rule', null, null, attempt);
        if (req.signal?.aborted) throw new ModelCallError('aborted', 'aborted', null, null, attempt);
        if (timeout.aborted) throw new ModelCallError('timeout', 'model call timed out', null, null, attempt);
        throw new ModelCallError('network', err instanceof Error ? err.message : String(err), null, null, attempt);
      }
      const requestId = res.headers.get('x-request-id');
      let parsed: unknown = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      if (res.ok) return { ...parseResponsesBody(parsed, requestId), retries: attempt };
      if (res.status === 429 && isQuotaError(parsed)) {
        throw new ModelCallError('quota', 'OpenAI quota or billing limit', 429, requestId, attempt);
      }
      if (res.status === 429 || res.status === 503) {
        const wait = (retryAfterMs(res.headers, this.now()) ?? ENGINE_MODEL.defaultRetryMs) + Math.floor(this.random() * ENGINE_MODEL.jitterMs);
        if (attempt >= ENGINE_MODEL.maxRetries || this.now() + wait >= deadline) {
          throw new ModelCallError('rate_limited', `OpenAI answered ${res.status}`, res.status, requestId, attempt);
        }
        await this.sleep(wait, req.signal);
        continue;
      }
      const code: ModelErrorCode = res.status === 401 || res.status === 403 ? 'auth' : res.status >= 500 ? 'server' : 'bad_request';
      const message = (parsed as { error?: { message?: unknown } } | null)?.error?.message;
      throw new ModelCallError(code, `OpenAI answered ${res.status}${typeof message === 'string' ? `: ${message.slice(0, 200)}` : ''}`, res.status, requestId, attempt);
    }
  }
}
