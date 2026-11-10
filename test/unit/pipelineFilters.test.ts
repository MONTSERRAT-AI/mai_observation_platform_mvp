import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  EMPTY_PIPELINE_STATE,
  PIPELINE_PARAM_KEYS,
  buildPipelineChips,
  pipelineStateFromRecord,
  pipelineStateToParams,
  type PipelineState,
} from '../../web/lib/pipelineFilters.js';

test('JP-9b URL round-trip: state → params → state is lossless (empties dropped)', () => {
  const state: PipelineState = {
    period: '2026-11', from: '', to: '', origin: 'ads', campaign: 'c1', ad: 'a1', owner: 'u1', status: 'won', q: 'ana',
  };
  const params = pipelineStateToParams(state);
  assert.equal(params.get('period'), '2026-11');
  assert.equal(params.has('from'), false, 'empty values are not serialized');
  assert.equal(params.toString().includes('from='), false);
  const back = pipelineStateFromRecord(Object.fromEntries(params));
  assert.deepEqual(back, state, 'survives a reload / is shareable');

  // A custom range carries from/to; everything comes back.
  const custom: PipelineState = { ...EMPTY_PIPELINE_STATE, period: 'custom', from: '2026-10-01', to: '2026-10-31' };
  assert.deepEqual(pipelineStateFromRecord(Object.fromEntries(pipelineStateToParams(custom))), custom);

  // The empty state serializes to nothing (the default URL has no params).
  assert.equal(pipelineStateToParams(EMPTY_PIPELINE_STATE).toString(), '');
  assert.deepEqual(PIPELINE_PARAM_KEYS.length, 9);
});

test('JP-9b chips: one per active filter (period included), each with its own clear patch', () => {
  const chips = buildPipelineChips({
    period: 'Entraron: 1–9 nov',
    origin: 'Anuncios',
    campaign: 'Lanzamiento',
    ad: 'Factos Fede',
    owner: 'Ana Ruiz',
    status: 'Ganadas',
    search: 'kevin',
  });
  assert.deepEqual(chips.map((c) => c.id), ['period', 'origin', 'campaign', 'ad', 'owner', 'status', 'q'], 'stable order, period first');
  assert.deepEqual(chips.find((c) => c.id === 'period'), {
    id: 'period', label: 'Entraron: 1–9 nov', patch: { period: '', from: '', to: '' },
  }, 'removing the period chip clears period + custom range');
  assert.equal(chips.find((c) => c.id === 'ad')!.label, 'Anuncio: Factos Fede');
  assert.deepEqual(chips.find((c) => c.id === 'ad')!.patch, { ad: '' });
  assert.equal(chips.find((c) => c.id === 'q')!.label, 'Buscar: kevin');
});

test('JP-9b chips: the "Todo" default + no facets → no chips at all', () => {
  assert.deepEqual(buildPipelineChips({ period: null }), [], 'nothing is filtered, so no chips');
  // A blank search is not a chip.
  assert.deepEqual(buildPipelineChips({ period: null, search: '   ' }), []);
  // Only the period active → exactly one chip.
  const one = buildPipelineChips({ period: 'Entraron: Noviembre' });
  assert.equal(one.length, 1);
  assert.equal(one[0].id, 'period');
});
