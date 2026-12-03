import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';

/**
 * data-4 — the value dashboard's evidence gate (execution ↔ message contrast, manual review, the
 * «Conversaciones sin evidencia» chip and its dialog, the reply-evidence mappings) was REMOVED. This
 * guard fails if any screen or server code brings it back. The tables stay (instrumentation_reviews,
 * field_mappings rows): only code is checked, never data or migrations.
 */
const ROOT = join(import.meta.dirname, '..', '..');
const DIRS = ['web/app', 'web/components', 'web/lib', 'src'];

const FORBIDDEN: Array<{ re: RegExp; what: string }> = [
  { re: /Conversaciones sin evidencia/, what: 'the removed chip' },
  { re: /QualityDialog|Ver estado de los datos|Estado de los datos/, what: 'the removed quality dialog' },
  { re: /evidenceCopy|workflowEvidenceRow|EvidenceWorkflow|EVIDENCE_PARAMS|MAPPINGS_FINGERPRINT/, what: 'the removed gate code' },
  { re: /instrumentation_reviews/, what: 'the removed manual-review requirement' },
  { re: /reply_record_id|reply_channel_id|conversation_id_fallback|replyEvidence|reply-evidence/, what: 'the removed reply-evidence mappings' },
];
// The gate's wording, on the value dashboard's own files (other features legitimately say «revisión manual»).
const VALUE_FILES = /^(web\/components\/value\/|web\/lib\/valueDashboard|web\/lib\/valueAssumption|web\/app\/clients\/\[clientId\]\/analytics\/|web\/app\/api\/analytics\/|src\/db\/repositories\/valueDashboard|src\/analytics\/valueDashboard|src\/metrics\/)/;
const WORDING = /evidencia|revisión manual|contraste/i;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    if (e === 'node_modules' || e === '.next') continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|css)$/.test(p)) out.push(p);
  }
  return out;
}

test('no screen or server code references the removed evidence gate', () => {
  const hits: string[] = [];
  for (const d of DIRS) {
    for (const file of walk(join(ROOT, d))) {
      const rel = relative(ROOT, file);
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        for (const { re, what } of FORBIDDEN) if (re.test(line)) hits.push(`  ${rel}:${i + 1} — ${what}`);
        if (VALUE_FILES.test(rel) && WORDING.test(line)) hits.push(`  ${rel}:${i + 1} — gate wording on the value dashboard`);
      });
    }
  }
  assert.deepEqual(hits, [], `\n${hits.join('\n')}`);
});
