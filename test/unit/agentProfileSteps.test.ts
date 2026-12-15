import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  DEFAULT_STEPS_BARBERIA, MANDATORY_STEPS, STEP_KEYS, STEP_PRECEDENCE, validateSteps, type Step, type StepKey,
} from '../../src/agentProfile/steps.js';

/**
 * saas-3.3 — the step validator (design saas-1 §8.2, appendix G). The exhaustive test walks all
 * 9! = 362.880 orders for every on/off combination of the optional steps, with one site and with
 * several, and requires the validator to accept EXACTLY the orders an independent oracle produces
 * (every valid order, enumerated as the linear extensions of the precedence rules).
 */

const OPTIONAL_ONE_SITE: StepKey[] = ['sede', 'profesional', 'confirmacion', 'correo'];

/** Oracle: every valid order of `enabled`, built by placing at each position a step whose prerequisites are placed. */
function validOrders(enabled: StepKey[]): Set<string> {
  const rules: Array<[StepKey, StepKey]> = [];
  for (const k of enabled) {
    if (k !== 'saludo' && enabled.includes('saludo')) rules.push(['saludo', k]);
    if (k !== 'despedida' && enabled.includes('despedida')) rules.push([k, 'despedida']);
  }
  for (const [a, b] of STEP_PRECEDENCE) if (enabled.includes(a) && enabled.includes(b)) rules.push([a, b]);
  const out = new Set<string>();
  const walk = (placed: StepKey[], left: StepKey[]) => {
    if (left.length === 0) { out.add(placed.join(',')); return; }
    for (const k of left) {
      if (rules.some(([a, b]) => b === k && left.includes(a))) continue;
      walk([...placed, k], left.filter((x) => x !== k));
    }
  };
  walk([], enabled);
  return out;
}

function* permutations<T>(items: T[]): Generator<T[]> {
  const a = [...items];
  const c = new Array(a.length).fill(0);
  yield [...a];
  let i = 0;
  while (i < a.length) {
    if (c[i] < i) {
      const j = i % 2 === 0 ? 0 : c[i];
      [a[j], a[i]] = [a[i], a[j]];
      yield [...a];
      c[i]++;
      i = 0;
    } else {
      c[i] = 0;
      i++;
    }
  }
}

function exhaustive(activeSites: number): { combos: number; orders: number; accepted: number } {
  const optional = activeSites > 1 ? OPTIONAL_ONE_SITE.filter((k) => k !== 'sede') : OPTIONAL_ONE_SITE;
  let orders = 0;
  let accepted = 0;
  const combos = 1 << optional.length;
  for (let mask = 0; mask < combos; mask++) {
    const on = new Set<StepKey>([...MANDATORY_STEPS, ...(activeSites > 1 ? ['sede' as const] : [])]);
    optional.forEach((k, i) => { if (mask & (1 << i)) on.add(k); });
    const oracle = validOrders(STEP_KEYS.filter((k) => on.has(k)));
    for (const perm of permutations([...STEP_KEYS])) {
      const steps: Step[] = perm.map((key) => ({ key, enabled: on.has(key) }));
      const ok = validateSteps(steps, { activeSites }).ok;
      const expected = oracle.has(perm.filter((k) => on.has(k)).join(','));
      if (ok !== expected) assert.fail(`sites=${activeSites} order ${perm.join('>')} on={${[...on].join(',')}}: validator ${ok}, oracle ${expected}`);
      orders++;
      if (ok) accepted++;
    }
  }
  return { combos, orders, accepted };
}

test('exhaustive: one site — 16 on/off combinations × 362.880 orders, accepted exactly when the oracle says so', () => {
  const r = exhaustive(1);
  assert.equal(r.combos, 16);
  assert.equal(r.orders, 16 * 362_880);
  assert.ok(r.accepted > 0);
});

test('exhaustive: several sites (sede mandatory) — 8 combinations × 362.880 orders', () => {
  const r = exhaustive(2);
  assert.equal(r.orders, 8 * 362_880);
  assert.ok(r.accepted > 0);
});

test("Gallery's order (today) is valid; the precedences of appendix G are enforced", () => {
  assert.deepEqual(validateSteps(DEFAULT_STEPS_BARBERIA, { activeSites: 1 }), { ok: true });
  const swap = (a: StepKey, b: StepKey) => {
    const s = DEFAULT_STEPS_BARBERIA.map((x) => ({ ...x }));
    const i = s.findIndex((x) => x.key === a);
    const j = s.findIndex((x) => x.key === b);
    [s[i], s[j]] = [s[j], s[i]];
    return s;
  };
  const r = validateSteps(swap('profesional', 'fecha_hora'), { activeSites: 1 });
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.issues.some((i) => i.code === 'order' && i.before === 'profesional' && i.after === 'fecha_hora'));
  assert.equal(validateSteps(swap('saludo', 'servicio'), { activeSites: 1 }).ok, false);
  assert.equal(validateSteps(swap('nombre', 'despedida'), { activeSites: 1 }).ok, false);
});

test('a disabled step takes no part; correo < confirmacion only when both are on', () => {
  // Today's list puts correo AFTER confirmacion (both off).
  const make = (on: Partial<Record<StepKey, boolean>>) =>
    DEFAULT_STEPS_BARBERIA.map((x) => ({ key: x.key, enabled: on[x.key] ?? x.enabled }));
  assert.equal(validateSteps(make({}), { activeSites: 1 }).ok, true);
  assert.equal(validateSteps(make({ correo: true }), { activeSites: 1 }).ok, true);
  assert.equal(validateSteps(make({ confirmacion: true }), { activeSites: 1 }).ok, true);
  assert.equal(validateSteps(make({ correo: true, confirmacion: true }), { activeSites: 1 }).ok, false);
});

test('mandatory steps, missing / duplicate / unknown keys, and sede with several sites', () => {
  const off = DEFAULT_STEPS_BARBERIA.map((x) => (x.key === 'nombre' ? { ...x, enabled: false } : x));
  const r1 = validateSteps(off, { activeSites: 1 });
  assert.ok(!r1.ok && r1.issues.some((i) => i.code === 'mandatory_off' && i.key === 'nombre'));
  const r2 = validateSteps(DEFAULT_STEPS_BARBERIA.slice(1), { activeSites: 1 });
  assert.ok(!r2.ok && r2.issues.some((i) => i.code === 'missing_step' && i.key === 'saludo'));
  const r3 = validateSteps([...DEFAULT_STEPS_BARBERIA, { key: 'nombre', enabled: true }], { activeSites: 1 });
  assert.ok(!r3.ok && r3.issues.some((i) => i.code === 'duplicate_step'));
  const r4 = validateSteps([...DEFAULT_STEPS_BARBERIA, { key: 'telefono', enabled: true }], { activeSites: 1 });
  assert.ok(!r4.ok && r4.issues.some((i) => i.code === 'unknown_step'));
  assert.deepEqual(validateSteps('x', { activeSites: 1 }), { ok: false, issues: [{ code: 'not_a_list' }] });
  // Gallery's order has sede off: fine with one site, refused with two.
  const r5 = validateSteps(DEFAULT_STEPS_BARBERIA, { activeSites: 2 });
  assert.ok(!r5.ok && r5.issues.some((i) => i.code === 'mandatory_off' && i.key === 'sede'));
});
