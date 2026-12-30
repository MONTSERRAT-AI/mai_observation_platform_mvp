/**
 * saas-5a — where an alert about the assistant's turns leads: straight to the turn
 * («Turnos del asistente», /clients/{client}/asistente/turnos/{turn}), or to the list filtered by
 * what the alert is about. MAI staff only: the page is a 404 for anyone else, so the link goes only in
 * the MAI-team email (and the MAI-staff /alertas panel), never in a client-audience email.
 *
 * Ids only — never customer data. A repeated alert keeps the LAST turn in `detail` (the store
 * overwrites detail on repeats), so the link opens the most recent case.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TURN_KINDS = new Set(['turn_failed', 'turn_stale', 'bot_send_failed']);

const bogotaDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' });

export interface AlertLink { path: string; label: string }

export function alertTurnLink(a: { kind: string; client_id: string | null; detail?: Record<string, unknown> | null; last_at?: Date | null }): AlertLink | null {
  if (!a.client_id || !UUID.test(a.client_id)) return null;
  const base = `/clients/${a.client_id}/asistente/turnos`;
  const turn = a.detail && typeof a.detail.turn === 'string' && UUID.test(a.detail.turn) ? a.detail.turn : null;
  if (TURN_KINDS.has(a.kind)) {
    if (turn) return { path: `${base}/${turn}`, label: 'Ver el turno' };
    if (a.kind === 'turn_failed') return { path: `${base}?resultado=fallidos${a.last_at ? `&desde=${bogotaDay.format(a.last_at)}` : ''}`, label: 'Ver los turnos fallidos' };
    return null;
  }
  if (a.kind === 'slow_response') return { path: `${base}?resultado=lentos${a.last_at ? `&desde=${bogotaDay.format(a.last_at)}` : ''}`, label: 'Ver los turnos lentos' };
  return null;
}
