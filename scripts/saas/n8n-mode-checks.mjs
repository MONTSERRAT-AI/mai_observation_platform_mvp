#!/usr/bin/env node
/**
 * saas-2.6 — extract the «who is answering?» checks from an n8n workflow export, READ-ONLY.
 * saas-3.4-0 — and every WhatsApp SEND, with the mode checks on its paths (see «sends» below).
 *
 *   node scripts/saas/n8n-mode-checks.mjs "<path to Gallery - Visto y escribiendo.json>"           # print
 *   node scripts/saas/n8n-mode-checks.mjs "<export>" --write                                         # refresh the fixture
 *   node scripts/saas/n8n-mode-checks.mjs "<export>" --compare                                       # exit 1 on drift
 *
 * Output = only the CONDITIONS the bridge tests replay (test/fixtures/n8nModeChecks.json): for each
 * check, the IF node's expression, operator and type validation, the HTTP node it reads (route +
 * method, never its URL host, headers or credentials), the HTTP node's error behavior and where the
 * «true» branch goes. No secrets, no URLs, no workflow file in the repo (n8n/exports/ is gitignored).
 *
 * «sends» (saas-3.4-0): every node that posts to WhatsApp's /messages (a message, or a read/typing
 * receipt), the mode checks found on EVERY path from the trigger to it, and — for a path with no
 * check at all — the real gates on that path (IF/Switch conditions, the MAI route each one reads,
 * that route's error behavior) and where each gate's other branches lead (the first mode check, or
 * another unchecked send). The bridge tests replay these conditions, so a new send that skips the
 * checks, or a changed gate, is caught. Long digit strings (Meta number ids) are masked.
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
// ── sends (saas-3.4-0) ─────────────────────────────────────────────────────────────────────────
const CHECK_NAMES = new Set(checks.map((c) => c.node));
const outputs = (name) => (wf.connections[name]?.main ?? []).map((list) => (list ?? []).map((c) => c.node));
const incoming = new Set(Object.values(wf.connections).flatMap((o) => (o.main ?? []).flat().filter(Boolean).map((c) => c.node)));
const triggers = wf.nodes.filter((n) => !n.disabled && /trigger/i.test(n.type) && !incoming.has(n.name)).map((n) => n.name);
const maskIds = (v) => (typeof v === 'string' ? v.replace(/\b\d{10,}\b/g, '<meta-id>') : v);
const isGraphMessages = (n) => n.type === 'n8n-nodes-base.httpRequest' && /graph\.facebook\.com\/v[\d.]+\/.*\/messages\b/.test(String(n.parameters?.url ?? ''))
  && String(n.parameters?.method ?? 'GET') === 'POST';
const isReceipt = (n) => /typing_indicator|status\s*:\s*['"]read['"]|"status"\s*:\s*"read"/.test(String(n.parameters?.jsonBody ?? ''));
/** A MAI route, normalized: host dropped, every {{ expression }} becomes :param. Other hosts: 'external'. */
const maiRoute = (n) => {
  const url = String(n.parameters?.url ?? '').replace(/^=/, '').replace(/\{\{[^}]*\}\}/g, ':param');
  const m = /^https?:\/\/[^/]+(\/api\/[^?\s]*)/.exec(url);
  const opts = n.parameters?.options?.response?.response ?? {};
  return { node: n.name, method: n.parameters?.method ?? 'GET', path: m ? m[1] : 'external', fullResponse: !!opts.fullResponse, neverError: !!opts.neverError, onError: n.onError ?? 'stopWorkflow' };
};
/** The conditions of the output a path takes through an IF or a Switch. */
const gateOf = (name, out) => {
  const n = byName.get(name);
  if (n.type === 'n8n-nodes-base.if') {
    const c = n.parameters.conditions;
    return { node: name, kind: 'if', branch: out === 0 ? 'true' : 'false', typeValidation: c.options?.typeValidation ?? 'strict', combinator: c.combinator ?? 'and',
      conditions: (c.conditions ?? []).map((x) => ({ leftValue: x.leftValue, rightValue: maskIds(x.rightValue), operator: x.operator })) };
  }
  const rules = n.parameters?.rules?.values ?? [];
  const r = rules[out];
  if (!r) return { node: name, kind: 'switch', branch: n.parameters?.options?.renameFallbackOutput ?? 'fallback', conditions: 'none of the rules' };
  return { node: name, kind: 'switch', branch: r.outputKey ?? String(out), typeValidation: r.conditions.options?.typeValidation ?? 'strict', combinator: r.conditions.combinator ?? 'and',
    conditions: (r.conditions.conditions ?? []).map((x) => ({ leftValue: x.leftValue, rightValue: maskIds(x.rightValue), operator: x.operator })) };
};
const isGate = (name) => ['n8n-nodes-base.if', 'n8n-nodes-base.switch'].includes(byName.get(name)?.type);
/** Every simple path trigger → target, as [{ node, out }] steps (out = the output index taken). */
function pathsTo(target) {
  const found = [];
  const walk = (name, path, seen) => {
    if (seen.has(name)) return;
    const n = byName.get(name);
    if (!n || n.disabled) return;
    if (name === target) { found.push(path); return; }
    const s2 = new Set(seen).add(name);
    outputs(name).forEach((list, out) => list.forEach((to) => walk(to, [...path, { node: name, out }], s2)));
  };
  for (const t of triggers) walk(t, [], new Set());
  return found;
}
/** From a node, the first mode checks reached (BFS that stops at a check), and any send reached first. */
function leadsTo(start) {
  const firstChecks = new Set(), sendsFirst = new Set(), seen = new Set(), q = [start];
  while (q.length) {
    const name = q.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    const n = byName.get(name);
    if (!n || n.disabled) continue;
    if (CHECK_NAMES.has(name)) { firstChecks.add(name); continue; }
    if (isGraphMessages(n)) sendsFirst.add(name);
    outputs(name).flat().forEach((to) => q.push(to));
  }
  return { firstModeChecks: [...firstChecks].sort(), sendsBeforeAnyCheck: [...sendsFirst].sort() };
}
const sends = wf.nodes.filter((n) => !n.disabled && isGraphMessages(n)).map((n) => {
  const paths = pathsTo(n.name);
  const checksPer = paths.map((p) => p.map((s) => s.node).filter((x) => CHECK_NAMES.has(x)));
  const onEvery = [...CHECK_NAMES].filter((c) => checksPer.length > 0 && checksPer.every((cs) => cs.includes(c))).sort();
  const unchecked = paths.filter((_, i) => checksPer[i].length === 0);
  const uncheckedPaths = unchecked.map((p) => p.filter((s) => isGate(s.node)).map((s) => {
    const idx = p.findIndex((x) => x.node === s.node);
    // what the gate reads: the HTTP node right before it, when its conditions read that node's $json
    const prev = idx > 0 ? byName.get(p[idx - 1].node) : null;
    const g = gateOf(s.node, s.out);
    const readsJson = JSON.stringify(g.conditions).includes('$json');
    const feeder = prev && prev.type === 'n8n-nodes-base.httpRequest' && readsJson ? prev : null;
    const others = outputs(s.node).map((list, out) => ({ out, list })).filter((o) => o.out !== s.out)
      .map((o) => ({ branch: gateOf(s.node, o.out).branch, to: o.list, ...leadsTo(o.list[0]) }))
      .filter((o) => o.to.length > 0);
    return { ...g, reads: feeder ? maiRoute(feeder) : null, otherBranches: others };
  }));
  // identical gate sequences (one per trigger path) collapse to one
  const distinct = [...new Map(uncheckedPaths.map((g) => [JSON.stringify(g), g])).values()];
  return { node: n.name, kind: isReceipt(n) ? 'receipt' : 'message', paths: paths.length, modeChecksOnEveryPath: onEvery, pathsWithoutAnyCheck: unchecked.length, uncheckedGates: distinct };
}).sort((a, b) => a.node.localeCompare(b.node));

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
  sends,
};

const json = `${JSON.stringify(out, null, 2)}\n`;
const unchecked = sends.filter((x) => x.pathsWithoutAnyCheck > 0).map((x) => x.node);
if (flag === '--write') { fs.writeFileSync(FIXTURE, json); console.error(`wrote ${FIXTURE.pathname} (${checks.length} checks, ${sends.length} sends, unchecked: ${unchecked.join(', ') || 'none'})`); }
else if (flag === '--compare') {
  const committed = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const same = JSON.stringify(committed.checks) === JSON.stringify(out.checks) && committed.agentThrowsUnlessContextModeIsBot === agentGuard
    && JSON.stringify(committed.sends) === JSON.stringify(out.sends);
  console.log(same ? `same conditions as the fixture (${checks.length} checks, ${sends.length} sends, unchecked: ${unchecked.join(', ') || 'none'})` : 'DRIFT: the workflow\'s checks or sends differ from the fixture — re-run with --write and review the bridge tests');
  process.exit(same ? 0 : 1);
} else process.stdout.write(json);
