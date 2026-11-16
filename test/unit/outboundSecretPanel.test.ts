import { strict as assert } from 'node:assert';
import { test, after } from 'node:test';
import { dom } from './support/dom.js';

/**
 * hooks-2 — the ONE-TIME secret panel: shows the secret with a copy button and the warning, and can
 * only be dismissed by the explicit «Ya la guardé» (not Escape, not the backdrop).
 */
const d = await dom();
const { SecretPanel } = await import('../../web/components/outbound/kit.js');
after(() => d.cleanup());

test('secret panel: shows the secret once, copies it, and only «Ya la guardé» dismisses it', async () => {
  let done = 0;
  const host = await d.render(d.h(SecretPanel, { secret: 'whsec_abc123', destinationName: 'n8n', onDone: () => void done++ }));

  const dialog = host.querySelector('[role="alertdialog"]');
  assert.ok(dialog, 'an alertdialog');
  assert.equal(dialog!.getAttribute('aria-modal'), 'true');
  assert.equal((host.querySelector('input[readonly]') as HTMLInputElement).value, 'whsec_abc123');
  assert.match(d.textOf(host), /Guárdala ahora\. No la volveremos a mostrar\./);

  await d.click(d.getButton('Copiar clave', host));
  assert.deepEqual(d.copied, ['whsec_abc123']);
  assert.match(d.textOf(host), /Copiada ✓/);

  // Escape and a backdrop click do nothing.
  await d.act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    dialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await d.click(host.querySelector('[aria-hidden].absolute'));
  assert.equal(done, 0, 'not dismissed by Escape or backdrop');
  assert.equal(d.findButton(/Cerrar|Cancelar/, host), null, 'no other way out');

  await d.click(d.getButton('Ya la guardé', host));
  assert.equal(done, 1);
});

test('secret panel after a rotation explains the 24 h window', async () => {
  const host = await d.render(d.h(SecretPanel, { secret: 'whsec_new', destinationName: 'Make', rotated: true, onDone: () => {} }));
  assert.match(d.textOf(host), /Nueva clave para firmar/);
  assert.match(d.textOf(host), /sigue funcionando 24 horas/);
});

// ── other kit pieces (a11y review) ─────────────────────────────────────────────

const { InlineSwitch, StatusChip, RelTime, NextAttempt } = await import('../../web/components/outbound/kit.js');
const { exactTime } = await import('../../web/lib/outbound/format.js');

test('InlineSwitch while busy: stays enabled + focused, says aria-busy, ignores toggles', async () => {
  await d.cleanup();
  const seen: boolean[] = [];
  const host = await d.render(d.h(InlineSwitch, { checked: true, busy: true, label: 'Activar «X»', onChange: (n: boolean) => void seen.push(n) }));
  const sw = host.querySelector<HTMLInputElement>('input[role="switch"]')!;
  assert.equal(sw.disabled, false, 'never disabled while busy (that would drop focus to <body>)');
  assert.equal(sw.getAttribute('aria-busy'), 'true');
  assert.equal(sw.getAttribute('aria-disabled'), 'true');
  sw.focus();
  await d.click(sw);
  assert.deepEqual(seen, [], 'a toggle while busy is ignored');
  assert.equal(sw.checked, true, 'the native checkbox did not flip');
  assert.equal(document.activeElement, sw, 'focus stays on the switch');
  await d.cleanup();
});

test('InlineSwitch when idle toggles; an explicit `disabled` still disables', async () => {
  const seen: boolean[] = [];
  const host = await d.render(d.h(InlineSwitch, { checked: true, label: 'Activar «X»', onChange: (n: boolean) => void seen.push(n) }));
  const sw = host.querySelector<HTMLInputElement>('input[role="switch"]')!;
  assert.equal(sw.getAttribute('aria-busy'), null);
  await d.click(sw);
  assert.deepEqual(seen, [false]);
  await d.cleanup();
  const host2 = await d.render(d.h(InlineSwitch, { checked: true, disabled: true, label: 'Activar «X»', onChange: () => {} }));
  assert.equal(host2.querySelector<HTMLInputElement>('input[role="switch"]')!.disabled, true);
  await d.cleanup();
});

test('StatusChip success/error text uses the darker AA state inks, not the raw tokens', async () => {
  const host = await d.render(d.h('div', null, d.h(StatusChip, { tone: 'error' }, 'Fallida'), d.h(StatusChip, { tone: 'success' }, 'Exitosa')));
  const err = host.querySelector<HTMLElement>('[data-tone="error"]')!;
  const ok = host.querySelector<HTMLElement>('[data-tone="success"]')!;
  assert.match(err.className, /text-\[var\(--status-no_show-fg\)\]/);
  assert.doesNotMatch(err.className, /(^|\s)text-danger(\s|$)/);
  assert.match(ok.className, /text-\[var\(--status-confirmed-fg\)\]/);
  assert.doesNotMatch(ok.className, /(^|\s)text-success(\s|$)/);
  await d.cleanup();
});

test('RelTime past 60 days shows the date in the SITE timezone (same as its hover title)', async () => {
  const old = new Date(Date.now() - 70 * 86_400_000);
  const host = await d.render(d.h(RelTime, { iso: old.toISOString(), timeZone: 'Pacific/Kiritimati' }));
  assert.equal(d.textOf(host.querySelector('time')), exactTime(old, 'Pacific/Kiritimati', { withYear: true }));
  await d.cleanup();
});

test('NextAttempt: a future retry reads «en …»; one whose time passed reads «en un momento», never «hace …»', async () => {
  const future = new Date(Date.now() + 10 * 60_000).toISOString();
  const past = new Date(Date.now() - 3 * 60_000).toISOString();
  const host = await d.render(d.h('div', null, d.h(NextAttempt, { iso: future, timeZone: 'America/Bogota' }), d.h(NextAttempt, { iso: past, timeZone: 'America/Bogota' })));
  const [a, b] = Array.from(host.querySelectorAll('[data-testid="next-attempt"]')).map((n) => d.textOf(n));
  assert.match(a, /^Próximo intento en 10 min$/);
  assert.equal(b, 'Próximo intento en un momento');
  await d.cleanup();
});
