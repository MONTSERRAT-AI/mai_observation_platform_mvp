import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cleanupTenant, closeDb } from './fixtures.js';
import { raw, setupTools, WF, WA_E164, pushInbound, type RouteName } from './toolsContractHarness.js';

/**
 * saas-3.1 — the tool functions are callable OUTSIDE the web app, the way the engine (its own
 * Railway service) will call them. A child process loads src/tools/index.ts with:
 *   - a tsconfig WITHOUT the web path aliases (`@/…`, `@worker/…`),
 *   - the default export conditions (no `react-server`, which Next route handlers need),
 *   - the repo root as its only node_modules (`server-only`, `next`, `react` live under web/ only,
 *     so any web module in the tool layer's import graph fails to resolve here);
 * then calls the tools against the test database and returns their outcomes. Each body must be
 * byte-identical to what the web route returns for the same call.
 */

after(closeDb);

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const run = promisify(execFile);

interface ChildCall { fn: string; input: unknown }

async function callOutsideWeb(scope: unknown, calls: ChildCall[]): Promise<Array<{ ok: boolean; kind?: string; created?: boolean; body: unknown }>> {
  const dir = mkdtempSync(join(tmpdir(), 'mai-tools-'));
  const tsconfig = join(dir, 'tsconfig.json');
  writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true } }));
  const script = `
    const tools = await import(${JSON.stringify(new URL('src/tools/index.ts', `file://${ROOT}`).href)});
    const { closePool } = await import(${JSON.stringify(new URL('src/db/client.ts', `file://${ROOT}`).href)});
    const scope = JSON.parse(process.env.TOOLS_SCOPE);
    const out = [];
    for (const c of JSON.parse(process.env.TOOLS_CALLS)) out.push(await tools[c.fn](scope, c.input));
    await closePool();
    process.stdout.write(JSON.stringify(out));
  `;
  const { stdout } = await run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: ROOT,
    env: {
      ...process.env,
      // the parent's preload already pointed DATABASE_URL at the local test database
      TSX_TSCONFIG_PATH: tsconfig,
      NODE_OPTIONS: '',
      TOOLS_SCOPE: JSON.stringify(scope),
      TOOLS_CALLS: JSON.stringify(calls),
    },
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

test('the tools load and run in a separate process with no web module, alias or react-server condition', async () => {
  const c = await setupTools();
  try {
    const conv = await pushInbound(c, { wamid: 'wamid.outside.1', text: 'hola', profileName: 'Juan Pérez' });
    assert.ok(conv.contactId, 'the inbound push created the sender');
    const from = `${c.d0}T00:00:00-05:00`;
    const to = `${c.d0}T23:59:59-05:00`;
    const cases: Array<{ fn: string; input: unknown; route: RouteName; query: Record<string, string> }> = [
      { fn: 'servicesTool', input: { site_id: c.s.siteId }, route: 'services', query: { site_id: c.s.siteId } },
      { fn: 'staffTool', input: { site_id: c.s.siteId, bookable: 'true' }, route: 'staff', query: { site_id: c.s.siteId, bookable: 'true' } },
      {
        fn: 'availabilityTool',
        input: { site_id: c.s.siteId, service: 'Haircut', staff: 'Ana', from, to, compact: 'true', explain: 'true' },
        route: 'availability',
        query: { site_id: c.s.siteId, service: 'Haircut', staff: 'Ana', from, to, compact: 'true', explain: 'true' },
      },
      { fn: 'lookupContactTool', input: { phone: WA_E164, compact: 'true' }, route: 'lookup', query: { phone: WA_E164, compact: 'true' } },
      { fn: 'listAppointmentsTool', input: { active: 'true', compact: 'true', phone: WA_E164 }, route: 'appointments', query: { active: 'true', compact: 'true', phone: WA_E164 } },
      // a refusal travels the same way: its kind maps to the route's status
      { fn: 'servicesTool', input: { site_id: 'not-a-uuid' }, route: 'services', query: { site_id: 'not-a-uuid' } },
    ];
    const outcomes = await callOutsideWeb(
      { tenantId: c.s.tenantId, clientId: c.s.clientId, workflowRef: WF },
      cases.map(({ fn, input }) => ({ fn, input })),
    );
    assert.equal(outcomes.length, cases.length);
    const STATUS: Record<string, number> = { bad_request: 400, forbidden: 403, not_found: 404, conflict: 409, unprocessable: 422, unavailable: 503 };
    for (const [i, k] of cases.entries()) {
      const web = await raw(c, k.route, { query: k.query });
      const o = outcomes[i];
      assert.equal(o.ok ? (o.created ? 201 : 200) : STATUS[o.kind!], web.status, `${k.fn}: status`);
      assert.equal(JSON.stringify(o.body), JSON.stringify(web.json), `${k.fn}: the body differs from the route's`);
    }
    assert.equal(outcomes[0].ok, true);
    assert.equal(outcomes.at(-1)!.ok, false);
  } finally {
    await cleanupTenant(c.s.tenantId);
  }
});
