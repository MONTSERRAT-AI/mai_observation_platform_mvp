import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * data-2 — the metrics contract (docs/data/metrics.md). Every results screen (Ventas, Ocupación,
 * Valor de la automatización, the Pipeline summary, Campañas) builds its test-data exclusion and its
 * «cobrado» money filter from THE module (src/metrics/sql.ts), never from a copy of its own. A copy
 * is how the audit's BUG-2 happened (three screens, three test rules). This guard fails when one
 * of these files writes the rule or the filter by hand again.
 */
const ROOT = join(import.meta.dirname, '..', '..');

const METRICS_SCREEN_FILES = [
  // the reads
  'src/db/repositories/metrics.ts',
  'src/db/repositories/salesByService.ts',
  'src/db/repositories/pipeline.ts',
  'src/db/repositories/campaignMetrics.ts',
  'src/db/repositories/valueDashboard.ts',
  'src/db/repositories/valueDashboardSql.ts',
  'src/db/repositories/scheduling/occupancy.ts',
  'src/occupancy/compute.ts',
  'src/db/repositories/contacts.ts',
  'src/outbound/snapshot.ts',
  // the screen loaders
  'web/lib/salesData.ts',
  'web/lib/occupancyScreen.ts',
  'src/db/repositories/scheduling/occupancyReads.ts',
  'src/occupancy/timeline.ts',
  'web/lib/valueDashboard.ts',
  'web/lib/campaignResultsData.ts',
  'web/lib/pipelinePeriod.ts',
];

const FORBIDDEN: Array<{ re: RegExp; what: string }> = [
  { re: /'TEST'/, what: "its own contact-name test rule ('TEST') — use notTestSql / NOT_TEST / *NotTestWhere" },
  { re: /\bis_test\s*(=|IS)\s*(false|true|NOT)/i, what: 'its own ads.is_test filter — use the module test rule' },
  { re: /status\s*=\s*'recorded'/, what: "its own «cobrado» filter (status = 'recorded') — use recordedPaymentSql / the money laterals" },
];

test('no metrics screen writes its own test rule or its own «cobrado» filter (BUG-2)', () => {
  const hits: string[] = [];
  for (const rel of METRICS_SCREEN_FILES) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    for (const { re, what } of FORBIDDEN) {
      text.split('\n').forEach((line, i) => {
        if (re.test(line)) hits.push(`  ${rel}:${i + 1} writes ${what}`);
      });
    }
  }
  assert.deepEqual(hits, [], `\n${hits.join('\n')}`);
});

test('the module is where the rule and the filter live (and the replaced screen queries are gone)', () => {
  const sql = readFileSync(join(ROOT, 'src/metrics/sql.ts'), 'utf8');
  assert.match(sql, /'TEST'/, 'the one contact-name rule');
  assert.match(sql, /status = 'recorded'/, 'the one «cobrado» filter');
  const occ = readFileSync(join(ROOT, 'src/db/repositories/scheduling/occupancy.ts'), 'utf8');
  assert.doesNotMatch(occ, /collectedServiceByDay/, 'Ocupación reads its cobrado from the module');
  const vsql = readFileSync(join(ROOT, 'src/db/repositories/valueDashboardSql.ts'), 'utf8');
  assert.doesNotMatch(vsql, /-- Q4d\n|-- Q4bd\n/, 'Valor reads its reservations and money from the module');
  assert.doesNotMatch(vsql, /no hay pagos|no hay registro de pagos/i, 'BUG-1');
  const salesData = readFileSync(join(ROOT, 'web/lib/salesData.ts'), 'utf8');
  assert.doesNotMatch(salesData, /lastClosedMonthKey/, 'D2: every screen defaults through the one resolver');
});
