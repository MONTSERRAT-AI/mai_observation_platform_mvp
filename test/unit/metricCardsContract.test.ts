import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test, after, afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dom } from './support/dom.js';
import { DATE_BASIS_TEXT, METRICS, metricHelp, metricLine } from '../../src/metrics/dictionary.js';

/**
 * data-2 PR D — every number card says its universe and date basis in ONE line from the dictionary,
 * its info button shows the dictionary definition, and the same metric has the same name on every
 * screen (src/metrics/dictionary.ts · docs/data/metrics.md).
 */
const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const d = await dom();
const { MetricInfo, MetricLine } = await import('../../web/components/ui/MetricInfo.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

test('MetricInfo shows the dictionary definition — what it counts, what it leaves out, which date', async () => {
  await d.render(d.h(MetricInfo, { id: 'cobrado_cohorte' }));
  const btn = document.querySelector('[data-metric-info="cobrado_cohorte"]') as HTMLButtonElement;
  assert.equal(btn.getAttribute('aria-label'), `Qué mide: ${METRICS.cobrado_cohorte.label}`);
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  await d.click(btn);
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  const def = document.querySelector('[data-metric-definition="cobrado_cohorte"]')!;
  const text = d.textOf(def);
  const h = metricHelp('cobrado_cohorte');
  for (const part of [h.title, 'Qué cuenta', h.counts, 'Qué deja fuera', h.excludes, 'Fecha que usa', DATE_BASIS_TEXT.cohort]) assert.ok(text.includes(part), part);
});

test('MetricLine is the dictionary line for the period, nothing else', async () => {
  const period = { ofPhrase: 'de noviembre', inPhrase: 'en noviembre' };
  await d.render(d.h(MetricLine, { id: 'citas', period }));
  const el = document.querySelector('[data-metric-line="citas"]')!;
  assert.equal(d.textOf(el), metricLine('citas', period));
  assert.equal(d.textOf(el), 'Citas de noviembre · todas las fuentes, sin canceladas');
});

const SCREENS: Array<{ file: string; ids: string[] }> = [
  { file: 'web/components/scheduling/SalesPanel.tsx', ids: ['citas', 'atendidas', 'ticket_promedio', 'cobrado_servicios', 'cobrado_productos'] },
  { file: 'web/components/scheduling/OccupancyScreen.tsx', ids: ['ocupacion'] },
  // fase-1 D: the always-$0 list-price lines (valor_reservado, asistieron_sin_cobro) left the summary.
  { file: 'web/components/pipeline/PipelinePanel.tsx', ids: ['conversion_pago', 'cobrado_cohorte', 'ventas_cita_sin_cerrar'] },
  { file: 'web/components/campaigns/CampaignResults.tsx', ids: ['cobrado_cohorte', 'ventas_entraron'] },
];

test('each results screen names its cards from the dictionary and gives each an info button + line', () => {
  for (const s of SCREENS) {
    const src = r(s.file);
    assert.ok(src.includes('from "@/components/ui/MetricInfo"'), `${s.file}: the shared MetricInfo`);
    // fase-1 B: the line may live inside the info button (`<MetricInfo id period>`) instead of under the value.
    assert.ok(/<MetricInfo id=/.test(src) && (/<MetricLine id=/.test(src) || /<MetricInfo id=[^>]*period=\{/.test(src)), `${s.file}: info button + line`);
    for (const id of s.ids) assert.ok(src.includes(`"${id}"`) || src.includes(`'${id}'`), `${s.file} shows ${id}`);
  }
  // Valor de la automatización: its own card, the same dictionary text (line + definition + date).
  const vd = r('web/components/value/ValueDashboard.tsx');
  assert.ok(vd.includes('{metricLineOf(k.id, data.period)}') && vd.includes('Fecha que usa') && vd.includes('{t.fecha}'));
  const vdv = r('web/lib/valueDashboardView.ts');
  assert.ok(vdv.includes('const h = metricHelp(DICT[id]);') && vdv.includes('fecha: h.dateBasis'));
});

test('same metric, same name: the old labels are gone from the results screens', () => {
  const banned: Array<[string, RegExp]> = [
    ['web/components/scheduling/SalesPanel.tsx', /label="Reservas"|"Reservas"|reservas no canceladas|de las reservas/],
    ['web/lib/salesResults.ts', /"Reservas"/],
    ['web/components/scheduling/OccupancyScreen.tsx', /'Servicios cobrados'/],
    ['web/components/pipeline/PipelinePanel.tsx', /<span>llegaron a pago<\/span>|ventas iniciadas/],
    ['web/components/campaigns/CampaignResults.tsx', /label="Ventas"|>Ventas<|"Ventas"\)/],
    ['web/components/value/ValueDashboard.tsx', /Qué excluye/],
  ];
  for (const [f, re] of banned) assert.doesNotMatch(code(r(f)), re, f);
  // Two different metrics never share a name; every label shown above is a dictionary label.
  const labels = Object.values(METRICS).map((m) => m.label);
  assert.equal(new Set(labels).size, labels.length);
});

test('the Pipeline step keeps ONE filter button; the money and its info button sit beside it, not inside', () => {
  const p = r('web/components/pipeline/PipelinePanel.tsx');
  const cell = p.slice(p.indexOf('<div className="pc-stage-cell"'), p.indexOf('</div>)}</div>', p.indexOf('<div className="pc-stage-cell"')));
  const button = cell.slice(cell.indexOf('<button'), cell.indexOf('</button>'));
  assert.ok(!button.includes('MetricInfo'), 'no button inside a button');
  assert.ok(cell.slice(cell.indexOf('</button>')).includes('<MetricInfo id={STAGE_MONEY_METRIC'), 'the money info lives in the cell');
  const css = r('web/components/pipeline/pipeline.css');
  assert.ok(css.includes('.pc-stage-cell:last-child .pc-track>span'), 'the Pagó bar keeps its colour');
});
