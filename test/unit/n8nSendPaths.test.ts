import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/**
 * saas-3.4-0 — EVERY WhatsApp send in Gallery's n8n workflow, and what keeps it quiet on MAI.
 *
 * test/fixtures/n8nModeChecks.json («sends», extracted read-only by scripts/saas/n8n-mode-checks.mjs
 * from the current workflow) lists each node that posts to WhatsApp's /messages, the four mode checks
 * found on every path to it, and — for a path with none — the real gates on that path.
 *
 * The 2.6 bridge silences n8n through the four checks. Since 2026-12-07 the workflow also answers the
 * reminder's «Confirmo» button WITHOUT any of them: it sends its fixed text only when
 * POST /api/scheduling/v1/appointments/:id/confirm answers exactly 200. That is the one other place
 * the bridge must act (piece 3.4-0: while the client is on MAI that route does not answer 200, so the
 * run falls to the branch that reaches check ①). This file fails if a NEW send skips the checks, or
 * if the confirm gate stops hinging on that route's status.
 */

type Cond = { leftValue: string; rightValue: unknown; operator: { type: string; operation: string } };
type Gate = {
  node: string; kind: 'if' | 'switch'; branch: string; typeValidation?: string; combinator?: string; conditions: Cond[] | string;
  reads: { node: string; method: string; path: string; fullResponse: boolean; neverError: boolean; onError: string } | null;
  otherBranches: Array<{ branch: string; to: string[]; firstModeChecks: string[]; sendsBeforeAnyCheck: string[] }>;
};
type Send = { node: string; kind: 'message' | 'receipt'; paths: number; modeChecksOnEveryPath: string[]; pathsWithoutAnyCheck: number; uncheckedGates: Gate[][] };
const FIXTURE = JSON.parse(readFileSync(new URL('../fixtures/n8nModeChecks.json', import.meta.url), 'utf8')) as {
  checks: Array<{ node: string }>;
  sends: Send[];
};

const FOUR = ['Conserva control bot?', 'Contexto listo para bot?', 'IF gate: ¿modo == bot?', 'IF re-check: ¿sigue en bot?'];
const GATE_1 = 'IF gate: ¿modo == bot?';
/** The only sends allowed to skip the four checks, and why the bridge still covers them. */
const KNOWN_UNCHECKED = new Set(['Enviar confirmación MAI', 'Enviar confirmación GALLERY']);
const CONFIRM_GATE = '¿Cita confirmada?';
const CONFIRM_ROUTE = '/api/scheduling/v1/appointments/:param/confirm';

/** n8n's expression, evaluated as written («={{ … }}» → plain JS over $json). */
const evaluate = (expression: string, $json: unknown): unknown =>
  new Function('$json', `return (${expression.replace(/^=\{\{\s*/, '').replace(/\s*\}\}$/, '')});`)($json);
/** An n8n IF/Switch rule with one strict boolean «is true» condition: passes only on exactly true. */
const passes = (gate: Gate, $json: unknown): boolean => {
  assert.ok(Array.isArray(gate.conditions) && gate.conditions.length === 1, `${gate.node}: one condition expected`);
  const [c] = gate.conditions as Cond[];
  assert.equal(gate.typeValidation, 'strict');
  assert.deepEqual([c.operator.type, c.operator.operation], ['boolean', 'true']);
  return evaluate(c.leftValue, $json) === true;
};

const messages = () => FIXTURE.sends.filter((s) => s.kind === 'message');
const confirmPath = (send: Send): Gate[] => { assert.equal(send.uncheckedGates.length, 1, `${send.node}: one unchecked path`); return send.uncheckedGates[0]; };

test('every message send either passes all four mode checks on every path, or is a known reminder confirmation', () => {
  assert.ok(messages().length >= 2, 'the fixture lists the sends');
  for (const s of messages()) {
    if (KNOWN_UNCHECKED.has(s.node)) continue;
    assert.equal(s.pathsWithoutAnyCheck, 0, `«${s.node}» can send without a mode check: the bridge does not cover it`);
    assert.deepEqual(s.modeChecksOnEveryPath, FOUR, `«${s.node}» must pass all four checks on every path`);
  }
  assert.deepEqual(messages().filter((s) => s.pathsWithoutAnyCheck > 0).map((s) => s.node).sort(), [...KNOWN_UNCHECKED].sort(),
    'a NEW send skips the mode checks — cover it in the bridge before accepting this workflow version');
});

test('read/typing receipts only go out after check ①', () => {
  for (const s of FIXTURE.sends.filter((x) => x.kind === 'receipt')) {
    assert.equal(s.pathsWithoutAnyCheck, 0, s.node);
    assert.ok(s.modeChecksOnEveryPath.includes(GATE_1), `«${s.node}» must come after ${GATE_1}`);
  }
});

test('the reminder confirmation is sent only when POST …/:id/confirm answers exactly 200 (the real condition)', () => {
  for (const s of messages().filter((x) => KNOWN_UNCHECKED.has(x.node))) {
    const gate = confirmPath(s).find((g) => g.node === CONFIRM_GATE);
    assert.ok(gate, `«${s.node}» hinges on ${CONFIRM_GATE}`);
    assert.equal(gate.branch, 'true');
    assert.deepEqual(gate.reads && [gate.reads.method, gate.reads.path], ['POST', CONFIRM_ROUTE]);
    // full response + never error + continue: every answer (or a failed call) reaches the IF as data
    assert.deepEqual(gate.reads && [gate.reads.fullResponse, gate.reads.neverError, gate.reads.onError], [true, true, 'continueRegularOutput']);
    assert.equal(passes(gate, { statusCode: 200, body: { appointment: {} } }), true, '200 → n8n sends its text');
    for (const statusCode of [201, 202, 204, 400, 404, 409, 500, 503])
      assert.equal(passes(gate, { statusCode, body: {} }), false, `${statusCode} → n8n does not send`);
    assert.equal(passes(gate, { error: { message: 'timeout' } }), false, 'a failed call → n8n does not send');
    assert.equal(passes(gate, { statusCode: '200' }), false, 'strict: a string status is not 200');
  }
});

test('when /confirm does not answer 200, the run reaches check ① before anything is sent', () => {
  for (const s of messages().filter((x) => KNOWN_UNCHECKED.has(x.node))) {
    const gate = confirmPath(s).find((g) => g.node === CONFIRM_GATE)!;
    assert.equal(gate.otherBranches.length, 1);
    const [other] = gate.otherBranches;
    assert.equal(other.branch, 'false');
    assert.deepEqual(other.firstModeChecks, [GATE_1], 'the not-confirmed branch registers through ① and stops at its check');
    assert.deepEqual(other.sendsBeforeAnyCheck, [], 'nothing is sent on the way');
  }
});

test('the confirm path starts only on a reminder «confirm:» button; every other message takes the checked paths', () => {
  for (const s of messages().filter((x) => KNOWN_UNCHECKED.has(x.node))) {
    const entry = confirmPath(s)[0];
    assert.equal(entry.kind, 'switch');
    assert.equal(entry.branch, 'confirmar');
    assert.equal(passes(entry, { messages: [{ type: 'button', button: { payload: 'confirm:3f1c', text: 'Confirmo' } }] }), true);
    for (const other of [{ messages: [{ type: 'text', text: { body: 'confirm:3f1c' } }] }, { messages: [{ type: 'button', button: { payload: 'change:3f1c' } }] }, { statuses: [{}] }, {}])
      assert.equal(passes(entry, other), false, JSON.stringify(other));
    for (const b of entry.otherBranches) {
      assert.deepEqual(b.firstModeChecks, [GATE_1], `branch «${b.branch}» reaches ① first`);
      assert.deepEqual(b.sendsBeforeAnyCheck, [], `branch «${b.branch}» sends nothing before a check`);
    }
  }
});

test('the fixture still carries the four checks the 2.6 bridge replays', () => {
  assert.deepEqual(FIXTURE.checks.map((c) => c.node).sort(), [...FOUR].sort());
});
