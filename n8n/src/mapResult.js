// «Map result» — qué significa la respuesta de Meta para MAI:
//   2xx con messages[0].id                            → success   → 200 {"external_id": "<wamid>"}
//   HTTP 5xx, sin respuesta (timeout / red), o código
//   130429, 131000, 131016, 131048                    → transient → 503 (MAI reintenta)
//   cualquier otra cosa (131026 no entregable,
//   132000 parámetros, 132001 plantilla inexistente…) → permanent → 422 (MAI lo muestra, sin reintento)
const TRANSIENT_CODES = [130429, 131000, 131016, 131048];

const res = $input.first().json || {};
const deliveryId = $('Dedupe').first().json.delivery_id;

let body = res.body;
if (typeof body === 'string') {
  try {
    body = JSON.parse(body);
  } catch (e) {
    // texto plano (p. ej. una página de error): se queda como texto
  }
}
const status = typeof res.statusCode === 'number' ? res.statusCode : Number(res.statusCode) || null;
const err = body && typeof body === 'object' && body.error && typeof body.error === 'object' ? body.error : null;
const code = err && err.code !== undefined && err.code !== null ? Number(err.code) : null;
const detail = err && err.error_data && typeof err.error_data.details === 'string' ? err.error_data.details : '';
const message = String((err && (err.message || err.error_user_msg)) || detail || (typeof body === 'string' ? body : '') || (res.error && (res.error.message || res.error)) || 'Sin respuesta de Meta').slice(0, 500);
const wamid =
  body && typeof body === 'object' && Array.isArray(body.messages) && body.messages[0] && typeof body.messages[0].id === 'string'
    ? body.messages[0].id
    : null;

let outcome;
if (status !== null && status >= 200 && status < 300 && wamid) outcome = 'success';
else if (status === null || status >= 500 || (code !== null && TRANSIENT_CODES.includes(code))) outcome = 'transient';
else outcome = 'permanent';

if (outcome === 'success') return [{ json: { outcome, delivery_id: deliveryId, external_id: wamid } }];
const okWithoutId = status !== null && status >= 200 && status < 300;
return [{
  json: {
    outcome,
    delivery_id: deliveryId,
    http_status: status,
    error_code: code !== null ? code : okWithoutId ? 'no_message_id' : status,
    error_message: okWithoutId && !err ? 'Meta respondió sin id de mensaje.' : message,
  },
}];
