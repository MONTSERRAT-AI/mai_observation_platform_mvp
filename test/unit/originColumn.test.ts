import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { originColumnChip, originColumnDetail } from '../../web/lib/originDisplay.js';

test('originColumnChip: label + categorical tone per origin_kind (§1)', () => {
  assert.deepEqual(originColumnChip('meta_ad'), { label: 'Anuncio', tone: 'bg-origin-ad-bg text-origin-ad-fg' });
  assert.deepEqual(originColumnChip('meta_post'), { label: 'Anuncio', tone: 'bg-origin-ad-bg text-origin-ad-fg' });
  assert.deepEqual(originColumnChip('organic_whatsapp'), { label: 'WhatsApp', tone: 'bg-origin-whatsapp-bg text-origin-whatsapp-fg' });
  // booked_by_contact rides the organic/WhatsApp tone with its own label.
  assert.deepEqual(originColumnChip('booked_by_contact'), { label: 'Orgánico', tone: 'bg-origin-whatsapp-bg text-origin-whatsapp-fg' });
  assert.deepEqual(originColumnChip('booking_page'), { label: 'Página de reservas', tone: 'bg-origin-booking-bg text-origin-booking-fg' });
  assert.deepEqual(originColumnChip('manual'), {
    label: 'Asignado manualmente',
    tone: 'bg-origin-manual-bg text-origin-manual-fg border border-origin-manual-border',
  });
  for (const k of ['import', 'unknown', null] as const) {
    assert.deepEqual(originColumnChip(k), { label: 'Desconocido', tone: 'bg-origin-unknown-bg text-origin-unknown-fg' });
  }
  // §1: origin is CATEGORICAL — its tones must never reuse a SEMANTIC token (money/alert/attention),
  // so "Anuncio" never reads as an alert and "Página de reservas" never reads as money.
  for (const k of ['meta_ad', 'organic_whatsapp', 'booked_by_contact', 'booking_page', 'manual', 'unknown', null] as const) {
    const tone = originColumnChip(k).tone;
    assert.ok(!/\b(accent|success|danger|brand|warn)\b/.test(tone), `${k ?? 'null'} must not reuse a semantic token: ${tone}`);
  }
});

test('originColumnDetail: the quiet second line per origin_kind', () => {
  assert.equal(originColumnDetail({ originKind: 'meta_ad', adName: 'Factos', adHeadline: 'H', adIsTest: false, campaignName: 'Camp' }), 'Factos · Camp');
  assert.equal(originColumnDetail({ originKind: 'meta_ad', adName: null, adHeadline: 'Headline', adIsTest: false, campaignName: null }), 'Headline', 'ad name falls back to headline');
  assert.equal(originColumnDetail({ originKind: 'meta_ad', adName: 'X', adHeadline: 'H', adIsTest: true, campaignName: 'Camp' }), 'Anuncio de prueba', 'a test ad wins the line');
  assert.equal(originColumnDetail({ originKind: 'organic_whatsapp', adName: null, adHeadline: null, adIsTest: null, campaignName: null }), 'WhatsApp');
  assert.equal(originColumnDetail({ originKind: 'booked_by_contact', adName: null, adHeadline: null, adIsTest: null, campaignName: null }), 'Reservado por otra persona');
  assert.equal(originColumnDetail({ originKind: 'manual', adName: null, adHeadline: null, adIsTest: null, campaignName: 'Camp' }), 'Camp');
  assert.equal(originColumnDetail({ originKind: 'manual', adName: null, adHeadline: null, adIsTest: null, campaignName: null }), null);
  assert.equal(originColumnDetail({ originKind: 'booking_page', adName: null, adHeadline: null, adIsTest: null, campaignName: null }), null);
  assert.equal(originColumnDetail({ originKind: null, adName: null, adHeadline: null, adIsTest: null, campaignName: null }), null);
});
