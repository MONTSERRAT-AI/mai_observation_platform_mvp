// ══ PEGA AQUÍ LA CLAVE QUE MAI TE MOSTRÓ UNA SOLA VEZ (empieza por whsec_) ══
const MAI_SECRET = 'PEGA_AQUI_LA_CLAVE_whsec_...';
// ═════════════════════════════════════════════════════════════════════════════

// «Verify signature» — la misma verificación de «Cómo conectarlo» en MAI:
// HMAC-SHA256(clave completa "whsec_…", "<t>.<cuerpo crudo>") contra CADA v1, en tiempo
// constante, y la firma vale 300 s. Necesita «Raw Body» activado en el nodo Webhook.
// Sale un solo ítem: { valid: true, envelope } o { valid: false } (→ 401).
const crypto = require('crypto');
const TOLERANCE_SECONDS = 300;

const item = $input.first();
const headers = item.json.headers || {};
const header = String(headers['mai-signature'] || '');

let valid = false;
let raw = null;
if (MAI_SECRET.startsWith('whsec_') && item.binary && item.binary.data) {
  raw = await this.helpers.getBinaryDataBuffer(0, 'data');
  let t = null;
  const signatures = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === 't' && /^\d+$/.test(value)) t = Number(value);
    else if (key === 'v1') signatures.push(value);
  }
  const now = Math.floor(Date.now() / 1000);
  if (t !== null && signatures.length > 0 && Math.abs(now - t) <= TOLERANCE_SECONDS) {
    const expected = Buffer.from(
      crypto.createHmac('sha256', MAI_SECRET).update(t + '.', 'utf8').update(raw).digest('hex'),
      'utf8',
    );
    valid = signatures.some((sig) => {
      const got = Buffer.from(sig, 'utf8');
      return got.length === expected.length && crypto.timingSafeEqual(got, expected);
    });
  }
}

if (!valid) return [{ json: { valid: false } }];
let envelope = null;
try {
  envelope = JSON.parse(raw.toString('utf8'));
} catch (e) {
  return [{ json: { valid: false } }];
}
return [{ json: { valid: true, envelope } }];
