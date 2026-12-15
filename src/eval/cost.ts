import { modelCostUsd, modelTariff, type ModelUsage } from '../engine/provider.js';

/**
 * saas-3.5 — THE BUDGET (10 USD, hard; plan §5). Every model call of the evaluation is priced with the
 * repository's list prices (src/analytics/llmPricing.ts), the same ones the engine records on its
 * turns. The brake refuses to START a conversation when what is already spent plus what one
 * conversation costs would pass the cap; a conversation in flight is never cut (its judge included).
 * The OpenAI project's own 10 USD limit is the second barrier.
 */

export const DEFAULT_CAP_USD = 8.5;
/** The plan's estimate per conversation (engine + customer + judge), used until real numbers exist. */
export const ESTIMATE_PER_CONVERSATION_USD = 0.07;

export type CostRole = 'engine' | 'customer' | 'judge';

export function callCostUsd(model: string, usage: ModelUsage): number {
  const tariff = modelTariff(model);
  if (!tariff) throw new Error(`no list price for ${model}: refusing to spend without a price`);
  return modelCostUsd(usage, tariff) ?? 0;
}

export class BudgetBrake {
  constructor(private spentBefore: number, readonly capUsd: number = DEFAULT_CAP_USD) {}

  get spent(): number {
    return this.spentBefore;
  }

  add(usd: number): void {
    this.spentBefore += usd;
  }

  /** The cost one more conversation is expected to have: the observed mean × 1.5, or the plan's estimate. */
  static expectedNext(observed: number[]): number {
    if (!observed.length) return ESTIMATE_PER_CONVERSATION_USD;
    const mean = observed.reduce((a, b) => a + b, 0) / observed.length;
    return Math.max(mean * 1.5, ESTIMATE_PER_CONVERSATION_USD / 2);
  }

  canStart(expectedUsd: number): boolean {
    return this.spentBefore + expectedUsd <= this.capUsd;
  }
}
