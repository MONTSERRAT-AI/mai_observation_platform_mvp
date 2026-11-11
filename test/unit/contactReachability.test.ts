import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { reachableContact } from '../../web/lib/contactName.ts';
import { dataAuthorizationLabel } from '../../web/lib/contactLabels.ts';

/** PHASE 2 §3 (G-11) + §4 (B-02) — the pure display helpers. */

test('§3 reachableContact: phone → email → @username → "Solo WhatsApp" → "Sin contacto"', () => {
  assert.equal(reachableContact({ phoneE164: '+573001234567', email: 'a@b.com', whatsappUsername: 'ana', channelUserId: 'x' }), '+573001234567');
  assert.equal(reachableContact({ phoneE164: null, email: 'a@b.com', whatsappUsername: 'ana' }), 'a@b.com');
  assert.equal(reachableContact({ phoneE164: null, email: null, whatsappUsername: 'ana' }), '@ana');
  assert.equal(reachableContact({ phoneE164: null, email: null, whatsappUsername: null, channelUserId: 'ctwa_abc123' }), 'Solo WhatsApp (sin número visible)');
  assert.equal(reachableContact({ phoneE164: '  ', email: '', whatsappUsername: '  ', channelUserId: '' }), 'Sin contacto');
  // The last resort never reveals the raw channel id / ctwa_clid.
  assert.ok(!reachableContact({ channelUserId: 'ctwa_abc123' }).includes('ctwa_abc123'));
});

test('§4 dataAuthorizationLabel: "No aplica" when absent, "Sí · página de reservas · <date>" when set, marks reconstructed', () => {
  assert.equal(dataAuthorizationLabel({ data_authorization_at: null, data_authorization_source: null, data_authorization_reconstructed: false }), 'No aplica');
  const live = dataAuthorizationLabel({ data_authorization_at: '2026-11-03T15:00:00Z', data_authorization_source: 'booking_page', data_authorization_reconstructed: false });
  assert.ok(live.startsWith('Sí · página de reservas · '), live);
  assert.ok(!/reconstruida/.test(live));
  const recon = dataAuthorizationLabel({ data_authorization_at: '2026-11-03T15:00:00Z', data_authorization_source: 'booking_page', data_authorization_reconstructed: true });
  assert.ok(recon.endsWith('(reconstruida)'), recon);
});
