/**
 * hooks-2 — the receiver-side code shown in «Cómo conectarlo» (Destinos → detail), as plain strings
 * so they are pure, copyable, and TESTED: test/unit/outboundSnippets.test.ts executes both snippets
 * against signatures made by src/outbound/signing.ts, so the docs cannot drift from the signer.
 *
 * The contract (src/outbound/signing.ts):
 *   MAI-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>]
 *   v1 = hex(HMAC-SHA256(key = the WHOLE secret string "whsec_…" as UTF-8 — NOT base64-decoded,
 *                        message = "<t>.<raw body>"))
 *   accept if |now − t| ≤ 300 s and the HMAC equals ANY v1 (constant-time compare).
 */

/** Seconds of clock difference the receiver accepts (src/outbound/signing.ts SIGNATURE_TOLERANCE_SECONDS). */
export const SNIPPET_TOLERANCE_SECONDS = 300;

/** The request headers MAI sends, with a plain-Spanish note each. */
export const REQUEST_HEADERS: readonly { name: string; value: string; note: string }[] = [
  { name: "Content-Type", value: "application/json", note: "Los datos van en JSON." },
  { name: "User-Agent", value: "MAI-Webhooks/1.0", note: "Identifica a MAI." },
  { name: "MAI-Event-Id", value: "evt_…", note: "Lo que pasó. Igual en reintentos y reenvíos." },
  { name: "MAI-Delivery-Id", value: "dlv_…", note: "Este envío. Igual en reintentos; nuevo si lo reenvías a mano." },
  { name: "MAI-Event-Type", value: "appointment.created", note: "El tipo de aviso." },
  {
    name: "MAI-Signature",
    value: "t=<unix>,v1=<hex>",
    note: "La firma. Durante las 24 h de una rotación de clave trae dos v1 (t=…,v1=…,v1=…).",
  },
];

/** The envelope every delivery carries (data holds only the fields the automation selected). */
export const ENVELOPE_EXAMPLE = `{
  "id": "evt_0f8fad5bd9cb469fa16570867728950e",
  "delivery_id": "dlv_7c9e6679742540de944be07fc1f90ae7",
  "type": "appointment.created",
  "api_version": "2026-11-01",
  "occurred_at": "2026-11-13T20:04:11.512Z",
  "test": false,
  "client": { "id": "…", "name": "Tu negocio" },
  "trigger": { "id": "…", "name": "Cita creada → n8n" },
  "data": {
    "appointment": {
      "id": "…",
      "starts_at": "2026-11-14T15:00:00-05:00",
      "starts_at_local_text": "viernes 14 de noviembre a las 3:00 p. m."
    },
    "service": { "name": "Corte" },
    "contact": { "first_name": "María", "phone": "+573001234567" }
  }
}`;

/** The signature formula, for the technical reader. */
export const SIGNATURE_FORMULA = `v1 = hex( HMAC-SHA256(
  clave   = tu clave completa "whsec_…" (texto, tal cual),
  mensaje = "<t>.<cuerpo crudo>"
) )`;

/**
 * Node.js (Express or any server). Defines `verifyMaiSignature(rawBody, header, secret, nowSeconds?)`.
 * The test executes this exact string.
 */
export const NODE_VERIFY_SNIPPET = `const crypto = require('crypto');

// rawBody: el cuerpo EXACTO que llegó (Buffer o texto), antes de JSON.parse.
// header:  el valor del encabezado MAI-Signature.
// secret:  tu clave completa, incluido "whsec_" (no la decodifiques).
function verifyMaiSignature(rawBody, header, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  let t = null;
  const signatures = [];
  for (const part of String(header || '').split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === 't' && /^\\d+$/.test(value)) t = Number(value);
    else if (key === 'v1') signatures.push(value);
  }
  if (t === null || signatures.length === 0) return false;
  // Rechaza firmas de hace más de 5 minutos (o del futuro).
  if (Math.abs(nowSeconds - t) > ${SNIPPET_TOLERANCE_SECONDS}) return false;
  const expected = Buffer.from(
    crypto.createHmac('sha256', secret).update(t + '.', 'utf8').update(rawBody).digest('hex'),
    'utf8',
  );
  // Durante una rotación llegan dos v1: basta con que coincida uno.
  return signatures.some((sig) => {
    const got = Buffer.from(sig, 'utf8');
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  });
}

// Express: lee el cuerpo crudo con express.raw (no express.json).
// app.post('/mai', express.raw({ type: 'application/json' }), (req, res) => {
//   if (!verifyMaiSignature(req.body, req.get('MAI-Signature'), process.env.MAI_SECRET)) {
//     return res.sendStatus(400);
//   }
//   const event = JSON.parse(req.body.toString('utf8'));
//   res.sendStatus(200); // responde rápido; haz lo lento después
// });
`;

/**
 * n8n Code node (JavaScript, «Run Once for All Items»), placed right after a Webhook node with the
 * «Raw Body» option on. Returns the parsed envelope as one item, or throws (the run stops) when the
 * signature is wrong. The test executes this exact string with a stubbed `$input` / `this.helpers`.
 */
export const N8N_VERIFY_SNIPPET = `// Nodo Code (JavaScript), modo "Run Once for All Items", justo después del nodo Webhook.
// En el nodo Webhook: Options → Raw Body: activado.
// n8n en tu propio servidor: permite crypto con NODE_FUNCTION_ALLOW_BUILTIN=crypto.
const crypto = require('crypto');

const SECRET = 'whsec_PEGA_AQUI_TU_CLAVE'; // la clave completa, incluido "whsec_"

const item = $input.first();
const header = String((item.json.headers || {})['mai-signature'] || '');

// El cuerpo CRUDO, tal como lo envió MAI (nunca JSON.stringify del body ya leído).
const bin = item.binary && item.binary.data;
if (!bin) throw new Error('Activa "Raw Body" en el nodo Webhook.');
const raw = bin.id
  ? await this.helpers.getBinaryDataBuffer(0, 'data') // binarios guardados en disco
  : Buffer.from(bin.data, 'base64'); // binarios en memoria: vienen en base64

let t = null;
const signatures = [];
for (const part of header.split(',')) {
  const i = part.indexOf('=');
  if (i <= 0) continue;
  const key = part.slice(0, i).trim();
  const value = part.slice(i + 1).trim();
  if (key === 't' && /^\\d+$/.test(value)) t = Number(value);
  else if (key === 'v1') signatures.push(value);
}
const now = Math.floor(Date.now() / 1000);
if (t === null || signatures.length === 0 || Math.abs(now - t) > ${SNIPPET_TOLERANCE_SECONDS}) {
  throw new Error('Firma de MAI ausente o vencida.');
}
const expected = Buffer.from(
  crypto.createHmac('sha256', SECRET).update(t + '.', 'utf8').update(raw).digest('hex'),
  'utf8',
);
const valid = signatures.some((sig) => {
  const got = Buffer.from(sig, 'utf8');
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
});
if (!valid) throw new Error('La firma de MAI no coincide.');

return [{ json: JSON.parse(raw.toString('utf8')) }];
`;

/** The one-sentence duplicates rule (fixed wording). */
export const DUPLICATES_RULE =
  "Si tu automatización hace algo que no se puede deshacer, como enviar un mensaje, ignora un MAI-Delivery-Id que ya procesaste.";
