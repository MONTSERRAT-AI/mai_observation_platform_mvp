// ── Envíos ya hechos (compartido por «Dedupe» y «Registrar envío») ──────────────
// Guardado en los datos estáticos del flujo: { [delivery_id]: { at: <ms>, external_id: "wamid…" } }.
// Se conservan 72 h (MAI deja de reintentar mucho antes). Una entrada antigua de solo número
// (un timestamp) también se entiende.
const SENT_TTL_MS = 72 * 60 * 60 * 1000;

function sentStore() {
  const data = $getWorkflowStaticData('global');
  if (!data.maiSent || typeof data.maiSent !== 'object') data.maiSent = {};
  return data.maiSent;
}

function pruneSent(store, nowMs) {
  for (const id of Object.keys(store)) {
    const v = store[id];
    const at = typeof v === 'number' ? v : v && typeof v.at === 'number' ? v.at : 0;
    if (!(nowMs - at < SENT_TTL_MS)) delete store[id];
  }
  return store;
}
