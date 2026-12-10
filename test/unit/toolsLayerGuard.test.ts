import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * saas-3.1 guard — the shared tools layer (src/tools) is the ONE home of the logic behind the bot's
 * 13 tools, so the web routes (n8n) and the engine (a separate service) cannot drift apart.
 *  1. src/tools imports nothing web-only (Next, React, server-only, web/, the `@/` alias).
 *  2. The 11 tool routes (and, since 3.4-0, /confirm) are thin adapters: they call their tool and reach no repository or engine
 *     module themselves (that is where a second version of the truth would start).
 *  3. zod is resolved twice (repo root for src/, web/ for the routes' own schemas) — the two lockfiles
 *     must pin the same version, or a validation message could differ between the two callers.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(full, out);
    else if (e.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const specifiers = (src: string): string[] =>
  [...src.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|(?:^|\n)\s*import\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)]
    .map((m) => m[1] ?? m[2] ?? m[3]);

test('src/tools imports nothing web-only', () => {
  const files = walk(`${ROOT}src/tools`);
  assert.ok(files.length >= 20, 'the tools layer exists');
  const bad: string[] = [];
  for (const f of files) {
    for (const s of specifiers(readFileSync(f, 'utf8'))) {
      if (/^(@\/|next($|\/)|react($|\/|-dom)|server-only$)/.test(s) || /(^|\/)web\//.test(s)) bad.push(`${f.slice(ROOT.length)} → ${s}`);
    }
  }
  assert.deepEqual(bad, []);
});

const TOOL_ROUTES: Record<string, string> = {
  'web/app/api/scheduling/v1/services/route.ts': 'servicesTool',
  'web/app/api/scheduling/v1/staff/route.ts': 'staffTool',
  'web/app/api/scheduling/v1/staff/status/route.ts': 'staffStatusTool',
  'web/app/api/scheduling/v1/availability/route.ts': 'availabilityTool',
  'web/app/api/scheduling/v1/appointments/route.ts': 'createAppointmentTool',
  'web/app/api/scheduling/v1/appointments/[id]/cancel/route.ts': 'cancelAppointmentTool',
  'web/app/api/scheduling/v1/appointments/[id]/reschedule/route.ts': 'rescheduleAppointmentTool',
  'web/app/api/crm/v1/contacts/lookup/route.ts': 'lookupContactTool',
  'web/app/api/crm/v1/contacts/upsert/route.ts': 'upsertContactTool',
  'web/app/api/crm/v1/opportunities/qualify/route.ts': 'qualifyOpportunityTool',
  'web/app/api/handoff/v1/escalations/route.ts': 'escalateToHumanTool',
  // saas-3.4-0: the reminder's «Confirmo» (not one of the 13 tools; the engine confirms through it too)
  'web/app/api/scheduling/v1/appointments/[id]/confirm/route.ts': 'confirmAppointmentTool',
};

test('the 11 tool routes and /confirm are thin adapters over src/tools', () => {
  for (const [file, fn] of Object.entries(TOOL_ROUTES)) {
    const src = readFileSync(`${ROOT}${file}`, 'utf8');
    assert.ok(src.includes(`${fn}(`), `${file} calls ${fn}`);
    const logic = specifiers(src).filter((s) => s.startsWith('@worker/') && !s.startsWith('@worker/tools/'));
    assert.deepEqual(logic, [], `${file} reaches worker logic directly — move it into src/tools`);
    assert.ok(!/from "zod"/.test(src), `${file} validates its body itself — the schema belongs to the tool`);
  }
  assert.ok(readFileSync(`${ROOT}web/app/api/scheduling/v1/appointments/route.ts`, 'utf8').includes('listAppointmentsTool('));
});

test('the root and web lockfiles pin the same zod', () => {
  const version = (lock: string): string => JSON.parse(readFileSync(`${ROOT}${lock}`, 'utf8')).packages['node_modules/zod'].version;
  assert.equal(version('package-lock.json'), version('web/package-lock.json'));
});

// The web/lib files that moved are kept as NAMED re-exports (web/ compiles as CommonJS under tsx,
// where `export *` of another module is invisible to named imports), so a new export in the moved
// module must be added to its stub too — or a web caller silently gets undefined.
const MOVED_STUBS = [
  'money', 'localTime', 'suggestTimes', 'availabilityView', 'startWindows', 'availabilityExplanation',
  'publicAbsenceReason', 'availabilityExplainBuild', 'bookingAlternatives', 'identities', 'contactName', 'siteClosures',
];

test('every moved web/lib stub re-exports exactly the shared module’s values', async () => {
  for (const m of MOVED_STUBS) {
    const shared = Object.keys(await import(`../../src/tools/lib/${m}.ts`)).sort();
    const stub = Object.keys(await import(`../../web/lib/${m}.ts`)).filter((k) => k !== 'default' && k !== 'module.exports').sort();
    assert.deepEqual(stub, shared, `web/lib/${m}.ts`);
  }
});
