import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { columnScopeKey, isBoardStage, parseColumnScope, type PipelineColumnScope } from '../../web/lib/pipelineColumnScope.js';

const scope: PipelineColumnScope = {
  origin: 'anuncio', campaign: '3f0c6c1e-8a39-4c2a-9a52-2b1d1c1f1a10', ad: '', openedFrom: '2025-11-01T05:00:00.000Z', openedTo: '2025-12-01T05:00:00.000Z',
  status: '', q: ' Mar ', stage: 'booked', tab: 'lost', loss: 'no_asistio', test: false,
};

test('pipeline-board-2: a valid column scope becomes exactly the page filters', () => {
  const f = parseColumnScope(scope);
  assert.deepEqual(f.originKinds, ['meta_ad', 'meta_post']);
  assert.equal(f.campaignId, scope.campaign);
  assert.equal(f.adId, undefined);
  assert.equal(f.openedFrom, scope.openedFrom);
  assert.equal(f.openedTo, scope.openedTo);
  assert.equal(f.search, 'Mar');
  assert.equal(f.stage, 'booked');
  assert.equal(f.tab, 'lost');
  assert.equal(f.lossReason, 'no_asistio');
  assert.equal(f.includeTest, false);
});

test('pipeline-board-2: untrusted junk is dropped, never an error', () => {
  for (const junk of [null, undefined, 'x', 42, [], { tab: 'drop', stage: 'won', campaign: "1' OR 1=1", openedFrom: 'ayer', status: 'deleted', loss: 'x', q: { $ne: 1 }, test: 'true' }]) {
    const f = parseColumnScope(junk);
    assert.equal(f.tab, 'all');
    assert.equal(f.stage, undefined);
    assert.equal(f.campaignId, undefined);
    assert.equal(f.openedFrom, undefined);
    assert.equal(f.status, undefined);
    assert.equal(f.lossReason, undefined);
    assert.equal(f.search, undefined);
    assert.equal(f.includeTest, false);
  }
  assert.equal(isBoardStage('paid'), true);
  assert.equal(isBoardStage('won'), false);
});

test('pipeline-board-2: any change of scope (a search included) changes the reset key', () => {
  assert.equal(columnScopeKey(scope), columnScopeKey({ ...scope }));
  for (const patch of [{ q: 'Pedro' }, { tab: 'all' as const }, { stage: '' }, { openedFrom: '' }, { origin: '' }, { loss: '' }, { test: true }]) {
    assert.notEqual(columnScopeKey({ ...scope, ...patch }), columnScopeKey(scope), JSON.stringify(patch));
  }
});
