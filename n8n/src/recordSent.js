// «Registrar envío» — solo tras un envío exitoso: guarda delivery_id → { hora, wamid } para que
// un reintento de MAI del mismo envío no le escriba dos veces al cliente (y reciba el mismo wamid).
const r = $input.first().json;
const now = Date.now();
const store = pruneSent(sentStore(), now);
store[r.delivery_id] = { at: now, external_id: r.external_id };
return [{ json: { external_id: r.external_id } }];
