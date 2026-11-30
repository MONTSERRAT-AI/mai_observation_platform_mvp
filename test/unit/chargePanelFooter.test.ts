import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { amountGrouped, groupAmountTyping, parseAmount, toDraftInput, type ChargeForm } from '../../web/lib/chargeDraft.ts';

/**
 * ux-4 — the «Completar cita» panel: one name per action, a footer whose labels are never
 * clipped, sentence-case titles, and an amount grouped es-CO as it is typed but saved plain.
 *
 * There is no browser in CI, so the no-clipping guarantee is pinned as the CSS that makes it
 * impossible: each column is at least its label's max-content width, and below the panel's
 * narrow widths (the 24rem dock, a 390 px phone) the buttons stack full width and may wrap.
 * The real widths were measured in Chrome when this changed (see the PR).
 */
const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
const panel = r('web/components/scheduling/agenda/ChargePanel.tsx');
const css = r('web/app/globals.css');

test('one name per action: «Completar y cobrar», as on the appointment ficha', () => {
  assert.ok(panel.includes('props.mode === "complete" ? "Completar y cobrar" : "Guardar cobro"'));
  assert.ok(!panel.includes('Completar y registrar cobro'));
  assert.ok(r('web/lib/ficha/build.ts').includes('"Completar y cobrar"'), 'the ficha footer uses the same name');
});

test('footer: two equal columns that never clip a label; stacked with the primary on top when narrow', () => {
  assert.ok(panel.includes('<div className="c5-actions">\n      <div className="c5-actions-row">'), 'the buttons sit in the footer container');
  assert.ok(css.includes('.c5-actions { container-type: inline-size; }'), 'it measures the footer, not the window');
  // Side by side: equal (1fr) columns, but never narrower than the label (max-content): no clip.
  assert.ok(css.includes('.c5-actions-row { display: grid; grid-template-columns: repeat(2, minmax(max-content, 1fr)); gap: 8px; }'));
  // The footer at the panel's narrowest is 336 px (24rem dock − 2×24 px) and 358 px on a 390 px
  // phone (− 2×16 px): both are under the breakpoint, so the buttons stack there.
  const own = css.slice(css.indexOf('.c5-actions { container-type'));
  const bp = Number(/@container \(max-width: ([\d.]+)px\)/.exec(own)?.[1]);
  assert.ok(bp > 358 && bp < 400, `stacks at the 24rem dock and 390 px, side by side at the 28rem dock (400 px): ${bp}`);
  const stacked = own.slice(own.indexOf('@container (max-width: '), own.indexOf('}\n}') + 3);
  assert.ok(stacked.includes('.c5-actions-row { grid-template-columns: minmax(0, 1fr); }'), 'one full-width column');
  assert.ok(stacked.includes('.c5-actions-row > [data-kind="primary"] { order: -1; }'), 'the primary on top');
  assert.ok(stacked.includes('white-space: normal') && stacked.includes('height: auto'), 'a stacked label wraps instead of being cut');
});

test('section titles are sentence case and the helper under the total is one short line', () => {
  for (const t of ['Productos · opcional', 'Método de pago', 'Resumen']) assert.ok(panel.includes(t), t);
  const cap = /\.c5-cap \{[^}]*\}/.exec(css)?.[0] ?? '';
  assert.ok(cap && !/uppercase|text-transform|letter-spacing/.test(cap), `no ALL-CAPS: ${cap}`);
  assert.ok(panel.includes('<span className="c5-note">«Completar sin cobro» deja el cobro pendiente.</span>'));
  assert.ok(!panel.includes('completada no significa cobrada.</span>'));
});

test('the amount groups thousands as it is typed (es-CO) and keeps the caret after the same digit', () => {
  const typed = (s: string) => groupAmountTyping(s).value;
  assert.equal(typed('1'), '1');
  assert.equal(typed('1500'), '1.500');
  assert.equal(typed('150000'), '150.000');
  assert.equal(typed('1500000'), '1.500.000');
  assert.equal(typed('150.0000'), '1.500.000', 'typing after a grouped value regroups');
  assert.equal(typed('12,5'), '12,5');
  assert.equal(typed('45000,505'), '45.000,50', 'two decimals at most');
  assert.equal(typed(',5'), '0,5');
  assert.equal(typed('0'), '0', 'a free service is a real 0');
  assert.equal(typed('007'), '7');
  assert.equal(typed('$ 45 000'), '45.000');
  assert.equal(typed(''), '', 'empty stays unknown');
  // The caret: typing «0» at the end of «15.000» → «150.000», caret at the end.
  assert.deepEqual(groupAmountTyping('15.0000', 7), { value: '150.000', caret: 7 });
  // Typing «9» after «1» in «1.500» → «19.500»: the caret stays right after the 9.
  assert.deepEqual(groupAmountTyping('19.500', 2), { value: '19.500', caret: 2 });
  // Backspace on the «.» of «1.500» removes the «1» before it.
  assert.deepEqual(groupAmountTyping('1500', 1, '1.500'), { value: '500', caret: 0 });
  // A typed «,» first becomes «0,» with the caret after the comma.
  assert.deepEqual(groupAmountTyping(',', 1), { value: '0,', caret: 2 });
});

test('the amount saves as the plain number, whatever the separators', () => {
  assert.equal(amountGrouped('150000.00'), '150.000', 'the stored price opens grouped');
  assert.equal(amountGrouped('45000.50'), '45.000,5');
  assert.equal(amountGrouped(null), '', 'unknown price is empty, not $0');
  for (const [shown, saved] of [['150.000', 150000], ['1.500.000', 1500000], ['45.000,50', 45000.5], ['0', 0], ['500', 500]] as const) {
    assert.equal(parseAmount(shown), saved, shown);
    const form: ChargeForm = { methodKey: 'efectivo', service: { listPrice: '150000.00', amount: shown, reason: 'cortesia', note: '' }, products: [], note: '' };
    assert.equal(toDraftInput(form, null).service.unitCharged, saved, `${shown} is sent as ${saved}`);
  }
  // Every grouped value reads back as exactly the digits typed.
  for (const n of [1, 12, 999, 1000, 45000, 150000, 1234567, 98765432]) assert.equal(parseAmount(groupAmountTyping(String(n)).value), n);
});
