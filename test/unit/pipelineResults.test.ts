import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { advertisingCosts, buildPipelineResults, makePipelineReferenceFixture, pipelinePercent, PIPELINE_COLORS } from '../../web/lib/pipelineResults.js';

test('fixed reference keeps the reached cohort distinct from the current snapshot', () => {
  const f = makePipelineReferenceFixture(true);
  assert.deepEqual(f.cohort.steps.map(s => s.reached), [321,129,123,95,56]);
  assert.deepEqual(Object.values(f.summary.current), [12,5,11,39,56]);
  assert.equal(Object.values(f.summary.current).reduce((a,b) => a+b), 123);
  assert.deepEqual(PIPELINE_COLORS, ['#5F6B78','#1F7F96','#5B4FC4','#B5532A','#1E7A4F']);
  assert.equal(f.results.periodShort, 'Oct 2026');
  assert.equal(f.summary.money?.booked, 790000);
  assert.equal(f.summary.money?.paid, 4465000);
});
test('permission-free reference carries no money, even in card detail or advertising calculator', () => {
  const f = makePipelineReferenceFixture(false);
  assert.equal(f.summary.money, null);
  assert.equal(f.results.advertising, null);
  assert.ok(f.cards.every(c => c.paidAmount === null && c.apptListAmount === null));
  assert.equal(f.results.origins[0].paid,38); // A count conversion is not a money ranking.
});
test('real adapter never inherits demo figures, unknown transitions or invented persistent spend', () => {
  const f = makePipelineReferenceFixture(true);
  const summary = { ...f.summary, stalled: { count: 2, unknown: 8 }, origins: [{ kind: 'organic_whatsapp' as const, opened: 10, paid: 1 }] };
  const r = buildPipelineResults(f.period, summary, new Date(f.results.calculatedAt),'America/Bogota');
  assert.equal(r.reference,false);
  assert.deepEqual(r.stalled,{count:2,unknown:8});
  assert.equal(r.advertising,null);
  assert.deepEqual(r.origins.map(o => [o.opened,o.paid]), [[10,1]]);
  assert.match(r.periodDescription,/oct/);
  assert.deepEqual(buildPipelineResults(f.period,{...summary,stalled:undefined},new Date(),'America/Bogota').stalled,{count:null,unknown:0});
  assert.equal(buildPipelineResults(f.period,{...summary,total:0},new Date(),'America/Bogota').state,'empty');
  assert.equal(buildPipelineResults(f.period,{...summary,untrackedAttended:2},new Date(),'America/Bogota').state,'partial');
});
test('percentage and advertising denominators represent zero and missing bases honestly', () => {
  assert.equal(pipelinePercent(0,321),0);
  assert.equal(pipelinePercent(0,0),null);
  assert.equal(pipelinePercent(95,123),77);
  assert.deepEqual(advertisingCosts(300000,96,10),{perOpened:3125,perPaid:30000});
  assert.deepEqual(advertisingCosts(300000,0,0),{perOpened:null,perPaid:null});
});
test('stalled server read uses scoped latest actual transition, excludes fake backfill dates and keeps local filters separate', async () => {
  const source = await readFile(new URL('../../src/db/repositories/pipeline.ts',import.meta.url),'utf8');
  assert.match(source,/e\.tenant_id = \$1 AND e\.client_id = \$2 AND e\.opportunity_id = base\.id/);
  assert.match(source,/e\.from_stage IS DISTINCT FROM e\.to_stage/);
  assert.match(source,/ev\.to_stage = base\.stage AND ev\.reason IS DISTINCT FROM 'backfill'/);
  assert.match(source,/current_stage_entered_at < now\(\) - interval '48 hours'/);
  assert.match(source,/current_stage_entered_at IS NULL/);
  assert.match(source,/if \(filters\.stalled\) local\.push\(STALLED_PREDICATE\)/);
});
