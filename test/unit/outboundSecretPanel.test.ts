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
