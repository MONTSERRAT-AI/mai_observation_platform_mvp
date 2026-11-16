// «Dedupe» — ¿este envío (delivery_id) ya salió? Aquí NO se registra nada: el id se guarda
// solo después de un envío exitoso («Registrar envío»), así un envío fallido lo reintenta MAI.
// Sale un ítem con action:
//   'send'      → { delivery_id, message, test }            → «Send WhatsApp»
//   'duplicate' → { delivery_id, external_id }              → 200 {"status":"duplicate", …}
//   'invalid'   → { error_code, error_message }             → 422 (MAI no reintenta)
const envelope = $input.first().json.envelope || {};
const deliveryId = typeof envelope.delivery_id === 'string' ? envelope.delivery_id : '';
const whatsapp = envelope.data && envelope.data.whatsapp;
const message = whatsapp && whatsapp.message;

if (!deliveryId || !message || typeof message !== 'object') {
  return [{ json: { action: 'invalid', error_code: 'no_whatsapp_message', error_message: 'El aviso no trae data.whatsapp.message: el disparador necesita una plantilla de WhatsApp.' } }];
}

const store = pruneSent(sentStore(), Date.now());
const seen = store[deliveryId];
if (seen) {
  const externalId = seen && typeof seen === 'object' && typeof seen.external_id === 'string' ? seen.external_id : null;
  return [{ json: { action: 'duplicate', delivery_id: deliveryId, external_id: externalId } }];
}
return [{ json: { action: 'send', delivery_id: deliveryId, message, test: envelope.test === true } }];
