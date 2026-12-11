import type { AppendStepInput } from '../agentTurns/repository.js';
import type { ClaimedTurn } from './queue.js';

/**
 * saas-3.4a — the two ports of a turn. The runtime (src/engine/runtime.ts) owns the rules; what
 * happens INSIDE a turn is behind these:
 *  - TurnAgent: builds the prompt, calls the model and the tools, returns a reply (piece 3.4b);
 *  - ReplySender: sends the reply through the client's WhatsApp connection (piece 3.4c).
 * 3.4b builds the agent (src/engine/engineAgent.ts) when the service has a model key; there is still
 * no sender (piece 3.4c), so every turn ends as a draft. Tests pass doubles.
 */

export interface TurnContext {
  readonly turn: ClaimedTurn;
  now(): Date;
  /**
   * R5 «during generation» + the lease: throws TurnAbortedError when the conversation stopped being
   * the bot's, the switch moved, the engine shut down or another process took the turn. The agent
   * calls it between model rounds and before any tool with effects.
   */
  checkpoint(): Promise<void>;
  /** Appends a step to the turn log (seq is managed here). */
  step(input: Omit<AppendStepInput, 'tenantId' | 'clientId' | 'turnId' | 'seq'>): Promise<void>;
  /** Aborted on shutdown or a lost lease; pass it to fetches. */
  readonly signal: AbortSignal;
  /**
   * saas-3.4b: what this turn can do with its answer. 'send' only when the turn is a send turn AND
   * the service has a sender; otherwise 'draft' — and then the agent's tools simulate their writes.
   */
  readonly outputMode: 'send' | 'draft';
}

/** saas-3.4b: what the agent gets when R5 stopped the turn because a person handles the conversation. */
export interface SettleInput {
  readonly turn: ClaimedTurn;
  now(): Date;
  readonly outputMode: 'send' | 'draft';
  step: TurnContext['step'];
}

export interface TurnVersions {
  core?: string;
  pack?: string;
  configVersionId?: string;
  promptHash?: string;
}

export type AgentResult =
  | {
    kind: 'reply';
    /** What the customer would receive (already the fallback text when the model returned nothing). */
    text: string;
    /** True when a tool of this turn escalated the conversation (then R5 stops the send, as n8n does). */
    escalated?: boolean;
    contextMessageIds?: string[];
    versions?: TurnVersions;
    timings?: { model_ms?: number; tools_ms?: number };
  }
  /** The agent ended without anything to send (e.g. its escalation tool already moved the conversation). */
  | { kind: 'no_reply'; escalated?: boolean; contextMessageIds?: string[]; versions?: TurnVersions; timings?: { model_ms?: number; tools_ms?: number } }
  /** D2: the model failed after its retries (or the turn ran out of time). */
  | { kind: 'failed'; code: string; detail?: string; rateLimited?: boolean; versions?: TurnVersions };

export interface TurnAgent {
  run(ctx: TurnContext): Promise<AgentResult>;
  /** Optional: the turn's side effects that do not depend on answering (a reminder «Confirmo»). */
  settleWithoutReply?(input: SettleInput): Promise<void>;
}

export type SendResult =
  | { ok: true; replyMessageId: string }
  | { ok: false; code: string; detail?: string };

export interface ReplySender {
  send(input: { turn: ClaimedTurn; text: string; signal: AbortSignal }): Promise<SendResult>;
}

export class TurnAbortedError extends Error {
  constructor(readonly code: 'not_bot' | 'switch_off' | 'engine_unavailable' | 'not_owner' | 'unreadable' | 'lost_lease' | 'shutdown') {
    super(`turn aborted: ${code}`);
    this.name = 'TurnAbortedError';
  }
}
