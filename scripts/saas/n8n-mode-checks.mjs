#!/usr/bin/env node
/**
 * saas-2.6 — extract the «who is answering?» checks from an n8n workflow export, READ-ONLY.
 *
 *   node scripts/saas/n8n-mode-checks.mjs "<path to Gallery - Visto y escribiendo.json>"           # print
 *   node scripts/saas/n8n-mode-checks.mjs "<export>" --write                                         # refresh the fixture
 *   node scripts/saas/n8n-mode-checks.mjs "<export>" --compare                                       # exit 1 on drift
 *
 * Output = only the CONDITIONS the bridge tests replay (test/fixtures/n8nModeChecks.json): for each
 * check, the IF node's expression, operator and type validation, the HTTP node it reads (route +
 * method, never its URL host, headers or credentials), the HTTP node's error behavior and where the
 * «true» branch goes. No secrets, no URLs, no workflow file in the repo (n8n/exports/ is gitignored).
 */
import fs from 'node:fs';

const FIXTURE = new URL('../../test/fixtures/n8nModeChecks.json', import.meta.url);
const [file, flag] = process.argv.slice(2);
if (!file) { console.error('usage: n8n-mode-checks.mjs <export.json> [--write|--compare]'); process.exit(2); }
const wf = JSON.parse(fs.readFileSync(file, 'utf8'));
const byName = new Map(wf.nodes.map((n) => [n.name, n]));
const next = (name, branch = 0) => (wf.connections[name]?.main?.[branch] ?? []).map((c) => c.node);

/** Each mode-reading IF node: the HTTP node that feeds it decides the route. */
const routeOf = (http) => {
  const url = String(http.parameters?.url ?? '');
  const m = /\/api\/handoff\/v1\/([a-z]+)/.exec(url);
  return { method: http.parameters?.method ?? 'GET', path: m ? `/api/handoff/v1/${m[1]}` : null };
};

const checks = [];
for (const node of wf.nodes) {
  if (node.type !== 'n8n-nodes-base.if') continue;
  const conds = node.parameters?.conditions?.conditions ?? [];
  if (!conds.some((c) => /mode/.test(String(c.leftValue)))) continue;
  const feeder = wf.nodes.find((n) => next(n.name).includes(node.name));
  if (!feeder || feeder.type !== 'n8n-nodes-base.httpRequest') continue;
  checks.push({
    node: node.name,
    reads: { node: feeder.name, ...routeOf(feeder), onError: feeder.onError ?? 'stopWorkflow' },
    typeValidation: node.parameters.conditions.options?.typeValidation ?? 'strict',
    combinator: node.parameters.conditions.combinator ?? 'and',
    conditions: conds.map((c) => ({ leftValue: c.leftValue, rightValue: c.rightValue, operator: c.operator })),
    trueBranch: next(node.name, 0),
    falseBranch: next(node.name, 1),
  });
}
// The agent node re-validates the context itself and throws (no reply) when it is not the bot's.
const agent = byName.get('AI Agent');
const agentGuard = /context\.mode !== 'bot'/.test(String(agent?.parameters?.text ?? ''));

const out = {
  source: {
    workflow: wf.name, id: wf.id ?? null, versionId: wf.versionId ?? null,
    note: 'Conditions only, extracted by scripts/saas/n8n-mode-checks.mjs. No URLs, headers, credentials or workflow file.',
  },
  checks: checks.sort((a, b) => a.node.localeCompare(b.node)),
  agentThrowsUnlessContextModeIsBot: agentGuard,
};

const json = `${JSON.stringify(out, null, 2)}\n`;
if (flag === '--write') { fs.writeFileSync(FIXTURE, json); console.error(`wrote ${FIXTURE.pathname} (${checks.length} checks)`); }
else if (flag === '--compare') {
  const committed = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const same = JSON.stringify(committed.checks) === JSON.stringify(out.checks) && committed.agentThrowsUnlessContextModeIsBot === agentGuard;
  console.log(same ? `same conditions as the fixture (${checks.length} checks)` : 'DRIFT: the workflow\'s checks differ from the fixture — re-run with --write and review the bridge tests');
  process.exit(same ? 0 : 1);
} else process.stdout.write(json);
