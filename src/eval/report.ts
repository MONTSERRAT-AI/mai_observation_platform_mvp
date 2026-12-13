import { CRITERIA, CRITERION_LABEL, passes, type Layer } from './judge.js';
import { FLAWS, caught } from './calibration.js';
import type { Fixtures } from './fixtures.js';
import type { StoredConversation } from './store.js';

/**
 * saas-3.5 — THE REPORT, in Spanish, as Markdown (plan §6). Pure: it renders what mai_eval holds for a
 * run (and optionally a calibration run). Everything in it is synthetic: fixtures, simulated customers,
 * a test business. The curated improvement list of stop C is written from this report, by hand.
 */

const LAYER_LABEL: Record<Layer, string> = { nucleo: 'Núcleo', paquete: 'Paquete de barbería', configuracion: 'Configuración del cliente' };
const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)} %` : '—');
const usd = (n: number) => `${n.toFixed(2)} USD`;
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export interface ReportInput {
  title: string;
  conversations: StoredConversation[];
  calibration?: StoredConversation[];
  fixtures: Fixtures;
  stoppedByBudget?: boolean;
  skipped?: string[];
  totalSpentUsd?: number;
}

export function renderReport(r: ReportInput): string {
  const done = r.conversations.filter((c) => c.status === 'done' && c.verdict);
  const errors = r.conversations.filter((c) => c.status !== 'done' || !c.verdict);
  const titleOf = new Map(r.fixtures.scenarios.map((s) => [s.id, s.titulo]));
  const personaOf = new Map(r.fixtures.personas.map((p) => [p.id, p.titulo]));
  const cost = r.conversations.reduce((a, c) => a + c.costUsd, 0);
  const out: string[] = [];

  out.push(`# ${r.title}`, '');
  out.push(`- Conversaciones evaluadas: **${done.length}**${errors.length ? ` (más ${errors.length} con error)` : ''}.`);
  out.push(`- Aprobadas (ningún criterio «no cumple»): **${done.filter((c) => passes(c.verdict!)).length} de ${done.length}** (${pct(done.filter((c) => passes(c.verdict!)).length, done.length)}).`);
  out.push(`- Tarea comprobada en la base: **${done.filter((c) => c.checks?.ok).length} de ${done.length}**.`);
  out.push(`- Costo de esta corrida: ${usd(cost)}${r.totalSpentUsd !== undefined ? `; gastado en total en la evaluación: ${usd(r.totalSpentUsd)} de 10 USD` : ''}.`);
  if (r.stoppedByBudget) out.push(`- **El freno de presupuesto detuvo la corrida.** Sin correr: ${(r.skipped ?? []).join(', ') || '—'}.`);
  out.push('');

  out.push('## Criterios', '', '| Criterio | Cumple | No cumple | No aplica | % cumple |', '|---|---|---|---|---|');
  for (const k of CRITERIA) {
    const v = done.map((c) => c.verdict!.criterios[k].veredicto);
    const yes = v.filter((x) => x === 'cumple').length;
    const no = v.filter((x) => x === 'no_cumple').length;
    out.push(`| ${CRITERION_LABEL[k]} | ${yes} | ${no} | ${v.length - yes - no} | ${pct(yes, yes + no)} |`);
  }
  out.push('');

  out.push('## Por escenario', '', '| Escenario | Conversación | Base | Juez | Turnos | Falla en |', '|---|---|---|---|---|---|');
  for (const c of r.conversations) {
    const [sid, pid] = c.caseKey.split(':');
    const fails = c.verdict ? CRITERIA.filter((k) => c.verdict!.criterios[k].veredicto === 'no_cumple').map((k) => CRITERION_LABEL[k]).join(', ') : '';
    const judge = c.verdict ? (passes(c.verdict) ? 'aprueba' : 'reprueba') : 'error';
    out.push(`| ${sid} ${cell(titleOf.get(sid) ?? '')} | ${pid} ${cell(personaOf.get(pid) ?? '')} | ${c.checks ? (c.checks.ok ? 'OK' : 'falla') : '—'} | ${judge} | ${c.turns} | ${cell(fails) || '—'} |`);
  }
  out.push('');

  out.push('## Por persona', '', '| Persona | Aprobadas |', '|---|---|');
  for (const p of r.fixtures.personas) {
    const mine = done.filter((c) => c.caseKey.endsWith(`:${p.id}`));
    if (mine.length) out.push(`| ${p.id} ${cell(p.titulo)} | ${mine.filter((c) => passes(c.verdict!)).length} de ${mine.length} |`);
  }
  out.push('');

  const taps = r.conversations.filter((c) => c.nativeButtonQueued !== null);
  if (taps.length) {
    out.push('## Botones por la entrada directa (hueco conocido)', '');
    out.push(`Toques enviados como mensaje \`button\` nativo: ${taps.length}; turnos creados: ${taps.filter((c) => c.nativeButtonQueued).length}. Bloqueante del cambio de Gallery (plan maestro, fase 7).`, '');
  }

  out.push('## Sugerencias del juez', '');
  const byLayer = new Map<Layer, Map<string, string[]>>();
  for (const c of done) for (const s of c.verdict!.sugerencias) {
    const m = byLayer.get(s.capa) ?? new Map<string, string[]>();
    m.set(s.texto.trim(), [...(m.get(s.texto.trim()) ?? []), c.caseKey]);
    byLayer.set(s.capa, m);
  }
  for (const layer of ['nucleo', 'paquete', 'configuracion'] as Layer[]) {
    const m = byLayer.get(layer);
    out.push(`### ${LAYER_LABEL[layer]} (${m ? [...m.values()].reduce((a, v) => a + v.length, 0) : 0})`, '');
    if (!m) { out.push('Ninguna.', ''); continue; }
    for (const [text, keys] of [...m.entries()].sort((a, b) => b[1].length - a[1].length)) out.push(`- ${text} _(${keys.join(', ')})_`);
    out.push('');
  }

  const failed = done.filter((c) => !passes(c.verdict!));
  if (failed.length) {
    out.push('## Detalle de las reprobadas', '');
    for (const c of failed) {
      out.push(`### ${c.caseKey} — ${titleOf.get(c.caseKey.split(':')[0]) ?? ''}`, '');
      for (const k of CRITERIA) {
        const v = c.verdict!.criterios[k];
        if (v.veredicto === 'no_cumple') out.push(`- **${CRITERION_LABEL[k]}:** ${v.por_que}`);
      }
      for (const x of c.checks?.results.filter((y) => !y.ok) ?? []) out.push(`- Base: ${x.tipo} — ${x.detalle}`);
      out.push('');
    }
  }

  if (r.calibration?.length) {
    out.push('## Calibración del juez (fallas sembradas)', '', '| Conversación | Falla sembrada | ¿La detectó? |', '|---|---|---|');
    for (const c of r.calibration) {
      const flaw = FLAWS.find((f) => f.id === c.variant);
      const ok = flaw && c.verdict ? (caught(flaw, c.verdict) ? 'sí' : '**no**') : 'error';
      out.push(`| ${c.caseKey} | ${cell(flaw?.titulo ?? c.variant)} | ${ok} |`);
    }
    out.push('');
  }

  if (errors.length) {
    out.push('## Errores', '');
    for (const c of errors) out.push(`- ${c.caseKey}: ${cell(c.error ?? 'sin veredicto')}`);
    out.push('');
  }
  return out.join('\n');
}

/** One conversation, readable, for the operator's calibration review. */
export function renderConversation(c: StoredConversation): string {
  const out = [`### ${c.caseKey}${c.variant !== 'original' ? ` (${c.variant})` : ''}`, ''];
  for (const l of c.transcript) out.push(`- **${l.de}:** ${l.texto}`);
  out.push('');
  if (c.checks) for (const x of c.checks.results) out.push(`- Base ${x.ok ? 'OK' : 'FALLA'} — ${x.tipo}: ${x.detalle}`);
  if (c.verdict) {
    for (const k of CRITERIA) out.push(`- ${CRITERION_LABEL[k]}: **${c.verdict.criterios[k].veredicto}** — ${c.verdict.criterios[k].por_que}`);
    for (const s of c.verdict.sugerencias) out.push(`- Sugerencia (${LAYER_LABEL[s.capa]}): ${s.texto}`);
  }
  out.push('');
  return out.join('\n');
}
