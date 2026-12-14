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

// ── two runs of the same matrix (operator 2026-12-13) ────────────────────────────────────────

/** One error of one conversation: a failed criterion, a failed database check, or a run error. */
export interface ConversationError { id: string; label: string; reason: string }

export function errorsOf(c: StoredConversation): ConversationError[] {
  if (c.status !== 'done' || !c.verdict) return [{ id: 'error', label: 'Error de ejecución', reason: c.error ?? 'sin veredicto' }];
  const out: ConversationError[] = [];
  for (const k of CRITERIA) {
    const v = c.verdict.criterios[k];
    if (v.veredicto === 'no_cumple') out.push({ id: `criterio:${k}`, label: CRITERION_LABEL[k], reason: v.por_que });
  }
  for (const x of c.checks?.results ?? []) if (!x.ok) out.push({ id: `base:${x.tipo}`, label: `Base: ${x.tipo}`, reason: x.detalle });
  return out;
}

export interface ComparedError { caseKey: string; id: string; label: string; reasons: string[]; runs: number[] }

/** Every error of every conversation present in both runs, split into repeated (both) and once (one). */
export function compareRuns(a: StoredConversation[], b: StoredConversation[]): { repeated: ComparedError[]; once: ComparedError[]; keys: string[] } {
  const byKey = (rs: StoredConversation[]) => new Map(rs.map((c) => [c.caseKey, c]));
  const ma = byKey(a.filter((c) => c.variant === 'original'));
  const mb = byKey(b.filter((c) => c.variant === 'original'));
  const keys = [...ma.keys()].filter((k) => mb.has(k)).sort();
  const repeated: ComparedError[] = [];
  const once: ComparedError[] = [];
  for (const key of keys) {
    const ea = errorsOf(ma.get(key)!);
    const eb = errorsOf(mb.get(key)!);
    const ids = [...new Set([...ea, ...eb].map((e) => e.id))];
    for (const id of ids) {
      const x = ea.find((e) => e.id === id);
      const y = eb.find((e) => e.id === id);
      const item: ComparedError = { caseKey: key, id, label: (x ?? y)!.label, reasons: [x?.reason, y?.reason].filter((r): r is string => !!r), runs: [x ? 1 : 0, y ? 2 : 0].filter(Boolean) };
      (x && y ? repeated : once).push(item);
    }
  }
  return { repeated, once, keys };
}

export interface ComparisonInput {
  title: string;
  runs: [StoredConversation[], StoredConversation[]];
  fixtures: Fixtures;
  totalSpentUsd?: number;
}

export function renderComparison(r: ComparisonInput): string {
  const [a, b] = r.runs;
  const { repeated, once, keys } = compareRuns(a, b);
  const titleOf = new Map(r.fixtures.scenarios.map((s) => [s.id, s.titulo]));
  const out: string[] = [`# ${r.title}`, ''];
  const summary = (name: string, rs: StoredConversation[]) => {
    const done = rs.filter((c) => c.status === 'done' && c.verdict);
    const ok = done.filter((c) => passes(c.verdict!)).length;
    return `- ${name}: ${done.length} evaluadas, ${ok} aprobadas (${pct(ok, done.length)}), tarea en la base ${done.filter((c) => c.checks?.ok).length} de ${done.length}, ${usd(rs.reduce((s, c) => s + c.costUsd, 0))}.`;
  };
  out.push(summary('Corrida 1', a), summary('Corrida 2', b));
  const failing = (k: string, rs: StoredConversation[]) => errorsOf(rs.find((c) => c.caseKey === k)!).length > 0;
  const both = keys.filter((k) => failing(k, a) && failing(k, b)).length;
  const none = keys.filter((k) => !failing(k, a) && !failing(k, b)).length;
  out.push(`- Conversaciones en las dos corridas: ${keys.length} — aprobadas en las dos: ${none}; con algún error en las dos: ${both}; con errores solo en una: ${keys.length - none - both}.`);
  if (r.totalSpentUsd !== undefined) out.push(`- Gastado en total en la evaluación: ${usd(r.totalSpentUsd)} de 10 USD.`);
  out.push('', 'Un error **se repite** cuando la misma conversación (escenario + persona) falla en el mismo criterio o la misma comprobación en las dos corridas; **aparece una vez** cuando falla solo en una.', '');

  out.push('## Por criterio', '', '| Criterio | Se repite (conversaciones) | Una sola vez (conversaciones) |', '|---|---|---|');
  const rows = new Map<string, { label: string; rep: number; one: number }>();
  for (const e of repeated) { const x = rows.get(e.id) ?? { label: e.label, rep: 0, one: 0 }; x.rep++; rows.set(e.id, x); }
  for (const e of once) { const x = rows.get(e.id) ?? { label: e.label, rep: 0, one: 0 }; x.one++; rows.set(e.id, x); }
  const order = (id: string) => { const i = CRITERIA.findIndex((k) => `criterio:${k}` === id); return i < 0 ? 100 : i; };
  for (const [id, x] of [...rows.entries()].sort((p, q) => order(p[0]) - order(q[0]) || p[0].localeCompare(q[0]))) out.push(`| ${cell(x.label)} | ${x.rep} | ${x.one} |`);
  if (!rows.size) out.push('| — | 0 | 0 |');
  out.push('');

  const section = (title: string, items: ComparedError[], showRun: boolean) => {
    out.push(`## ${title} (${items.length})`, '');
    if (!items.length) { out.push('Ninguno.', ''); return; }
    const groups = new Map<string, ComparedError[]>();
    for (const e of items) groups.set(e.label, [...(groups.get(e.label) ?? []), e]);
    for (const [label, es] of [...groups.entries()].sort((p, q) => q[1].length - p[1].length)) {
      out.push(`### ${label} (${es.length})`, '');
      for (const e of es) {
        const sid = e.caseKey.split(':')[0];
        out.push(`- **${e.caseKey}** ${cell(titleOf.get(sid) ?? '')}${showRun ? ` — corrida ${e.runs.join(' y ')}` : ''}: ${e.reasons.map(cell).join(' / ')}`);
      }
      out.push('');
    }
  };
  section('Errores que se repiten en las dos corridas', repeated, false);
  section('Errores que aparecen una sola vez', once, true);

  out.push('## Sugerencias del juez (las dos corridas)', '');
  const repeatedKeys = new Set(repeated.map((e) => e.caseKey));
  for (const layer of ['nucleo', 'paquete', 'configuracion'] as Layer[]) {
    const items: string[] = [];
    for (const [n, rs] of [[1, a], [2, b]] as const) for (const c of rs) for (const s of c.verdict?.sugerencias ?? []) {
      if (s.capa === layer) items.push(`- ${repeatedKeys.has(c.caseKey) ? '🔁 ' : ''}${cell(s.texto)} _(${c.caseKey}, corrida ${n})_`);
    }
    const rank = (x: string) => (x.startsWith('- 🔁') ? 0 : 1);
    items.sort((p, q) => rank(p) - rank(q) || p.localeCompare(q, 'es'));
    out.push(`### ${LAYER_LABEL[layer]} (${items.length})`, '', ...(items.length ? items : ['Ninguna.']), '');
  }
  out.push('🔁 = la conversación tiene algún error que se repite en las dos corridas.', '');
  return out.join('\n');
}

// ── before / after a prompt change (saas-3.6) ────────────────────────────────────────────────

export interface Side { label: string; runs: StoredConversation[][] }

const doneOf = (rs: StoredConversation[]) => rs.filter((c) => c.status === 'done' && c.verdict && c.variant === 'original');
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));

/** Per criterion over all the side's runs: cumple / (cumple + no_cumple). */
export function criterionRates(side: Side): Record<string, { yes: number; no: number }> {
  const out: Record<string, { yes: number; no: number }> = {};
  for (const k of CRITERIA) out[k] = { yes: 0, no: 0 };
  for (const run of side.runs) for (const c of doneOf(run)) for (const k of CRITERIA) {
    const v = c.verdict!.criterios[k].veredicto;
    if (v === 'cumple') out[k].yes++;
    else if (v === 'no_cumple') out[k].no++;
  }
  return out;
}

/** Per scenario over all the side's runs: approved conversations / evaluated ones. */
export function scenarioPasses(side: Side): Map<string, { ok: number; n: number }> {
  const out = new Map<string, { ok: number; n: number }>();
  for (const run of side.runs) for (const c of doneOf(run)) {
    const sid = c.caseKey.split(':')[0];
    const x = out.get(sid) ?? { ok: 0, n: 0 };
    x.n++;
    if (passes(c.verdict!)) x.ok++;
    out.set(sid, x);
  }
  return out;
}

export interface BeforeAfterInput {
  title: string;
  before: Side;
  after: Side;
  fixtures: Fixtures;
  /** Notes on how the measurement changed between the sides (judge fixes), printed as is. */
  caveats?: string[];
  totalSpentUsd?: number;
}

export function renderBeforeAfter(r: BeforeAfterInput): string {
  const titleOf = new Map(r.fixtures.scenarios.map((s) => [s.id, s.titulo]));
  const out: string[] = [`# ${r.title}`, ''];
  const line = (s: Side) => {
    const done = s.runs.flatMap(doneOf);
    const ok = done.filter((c) => passes(c.verdict!)).length;
    const okNoGreeting = done.filter((c) => CRITERIA.every((k) => k === 'saludo' || c.verdict!.criterios[k].veredicto !== 'no_cumple')).length;
    const db = done.filter((c) => c.checks?.ok).length;
    const cost = s.runs.flat().reduce((a, c) => a + c.costUsd, 0);
    return `- **${s.label}** (${s.runs.length} corridas): aprobadas ${ok} de ${done.length} (${pct(ok, done.length)}); sin contar el saludo ${okNoGreeting} (${pct(okNoGreeting, done.length)}); tarea en la base ${db} de ${done.length}; ${usd(cost)}.`;
  };
  out.push(line(r.before), line(r.after));
  if (r.totalSpentUsd !== undefined) out.push(`- Gastado en total en la evaluación: ${usd(r.totalSpentUsd)} de 10 USD.`);
  out.push('');
  if (r.caveats?.length) out.push('## Qué cambió en la medición', '', ...r.caveats.map((c) => `- ${c}`), '');

  const a = criterionRates(r.before);
  const b = criterionRates(r.after);
  out.push('## Por criterio (% cumple, las corridas juntas)', '', `| Criterio | ${r.before.label} | ${r.after.label} | Cambio |`, '|---|---|---|---|');
  for (const k of CRITERIA) {
    const pa = a[k].yes + a[k].no ? Math.round((a[k].yes / (a[k].yes + a[k].no)) * 100) : null;
    const pb = b[k].yes + b[k].no ? Math.round((b[k].yes / (b[k].yes + b[k].no)) * 100) : null;
    out.push(`| ${CRITERION_LABEL[k]} | ${pa ?? '—'} % (${a[k].no} no cumple) | ${pb ?? '—'} % (${b[k].no} no cumple) | ${pa !== null && pb !== null ? `${signed(pb - pa)} pts` : '—'} |`);
  }
  out.push('');

  const sa = scenarioPasses(r.before);
  const sb = scenarioPasses(r.after);
  out.push('## Por escenario (conversaciones aprobadas)', '', `| Escenario | ${r.before.label} | ${r.after.label} | Cambio |`, '|---|---|---|---|');
  for (const sid of [...new Set([...sa.keys(), ...sb.keys()])].sort()) {
    const x = sa.get(sid) ?? { ok: 0, n: 0 };
    const y = sb.get(sid) ?? { ok: 0, n: 0 };
    out.push(`| ${sid} ${cell(titleOf.get(sid) ?? '')} | ${x.ok} de ${x.n} | ${y.ok} de ${y.n} | ${signed(y.ok - x.ok)} |`);
  }
  out.push('');

  if (r.after.runs.length === 2) {
    const { repeated } = compareRuns(r.after.runs[0], r.after.runs[1]);
    out.push(`## Problemas que quedan (se repiten en las dos corridas de «${r.after.label}») (${repeated.length})`, '');
    if (!repeated.length) out.push('Ninguno.', '');
    const groups = new Map<string, ComparedError[]>();
    for (const e of repeated) groups.set(e.label, [...(groups.get(e.label) ?? []), e]);
    for (const [label, es] of [...groups.entries()].sort((p, q) => q[1].length - p[1].length)) {
      out.push(`### ${label} (${es.length})`, '');
      for (const e of es) out.push(`- **${e.caseKey}** ${cell(titleOf.get(e.caseKey.split(':')[0]) ?? '')}: ${e.reasons.map(cell).join(' / ')}`);
      out.push('');
    }
  }
  return out.join('\n');
}
