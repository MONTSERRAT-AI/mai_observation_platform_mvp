/**
 * saas-3.6 — the engine's tool calls as the judge reads them: one «[herramienta]» line per call,
 * `nombre(argumentos) → resultado`, taken from agent_turn_steps (src/eval/driver.ts). Pure.
 */

export interface ToolTrace { name: string; ok: boolean; errorCode: string | null; input: unknown; output: unknown }

/** Long tool results are cut for the judge: enough to check a price, a slot list or a booking. */
export const TOOL_TEXT_MAX = 1500;
const compact = (v: unknown): string => {
  if (v === undefined || v === null || v === '') return '';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > TOOL_TEXT_MAX ? `${s.slice(0, TOOL_TEXT_MAX)}… (recortado)` : s;
};

/** One transcript line per tool call: `nombre(argumentos) → resultado`. */
export function toolLine(t: ToolTrace): string {
  const out = compact(t.output);
  return `${t.name}(${compact(t.input)}) → ${t.ok ? '' : `FALLÓ${t.errorCode ? ` (${t.errorCode})` : ''} `}${out || (t.ok ? 'ok' : '')}`.trim();
}
