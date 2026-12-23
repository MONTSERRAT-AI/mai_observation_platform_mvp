import { ENGINE_MODEL, modelCostUsd, modelTariff, type ModelUsage } from '../../src/engine/provider.js';

export const CAP = 1.50;
const maxOutput = 4096;
const price = modelTariff(ENGINE_MODEL.model);
if (!price) throw new Error('Modelo sin tarifa');

// Sequential requests, including each HTTP retry. Reserve uncached input (UTF-8 bytes
// plus framing) and the full output ceiling. No further requests on uncertain usage.
export class ShadowBudget {
  spent: number;
  constructor(previous = 0) {
    if (!Number.isFinite(previous) || previous < 0 || previous > CAP) throw new Error('Saldo inválido');
    this.spent = previous;
  }
  failure?: { http?: number; code?: string; status?: string };
  calls = 0;
  stopped = false;
  private pending = false;
  async request(init: RequestInit, send: (init: RequestInit) => Promise<Response>): Promise<Response> {
    if (this.stopped || this.pending || typeof init.body !== 'string') throw new Error('Evaluación detenida');
    const body = JSON.parse(init.body);
    if (body.model !== ENGINE_MODEL.model) throw new Error('Modelo diferente');
    const data = JSON.stringify({ ...body, max_output_tokens: maxOutput });
    const reserve = modelCostUsd({ input: Buffer.byteLength(data) + 4096, cached: 0,
      output: maxOutput, reasoning: 0 }, price)!;
    if (this.spent + reserve > CAP) {
      this.stopped = true;
      throw new Error('Presupuesto insuficiente');
    }
    this.pending = true;
    this.calls++;
    try {
      const res = await send({ ...init, body: data });
      if (!res.ok) {
        const error = await res.clone().json().catch(() => ({}));
        const code = error?.error?.code;
        this.failure = { http: res.status, code: typeof code === 'string' && /^[a-z_]{1,48}$/.test(code) ? code : undefined };
        throw new Error('Modelo no disponible');
      }
      const { usage: u, status } = await res.clone().json();
      if (status !== 'completed') this.failure = { http: res.status, status: status === 'incomplete' ? 'incomplete' : 'other' };
      const usage: ModelUsage = { input: u.input_tokens, cached: u.input_tokens_details?.cached_tokens ?? 0,
        output: u.output_tokens, reasoning: u.output_tokens_details?.reasoning_tokens ?? 0 };
      if (!Object.values(usage).every(v => Number.isSafeInteger(v) && v >= 0) || usage.input === 0 ||
          usage.cached > usage.input || usage.output > maxOutput) throw new Error('Consumo inválido');
      const amount = modelCostUsd(usage, price)!;
      if (amount > reserve || status !== 'completed') throw new Error('Respuesta incompleta');
      this.spent = Number((this.spent + amount).toFixed(8));
      return res;
    } catch (err) {
      this.stopped = true;
      this.spent = Number((this.spent + reserve).toFixed(8));
      throw err;
    } finally { this.pending = false; }
  }
}
