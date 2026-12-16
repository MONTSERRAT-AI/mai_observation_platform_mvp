/**
 * saas-5a — the links of «Turnos del asistente», pure (no server imports, so the components and the
 * tests share them).
 *
 * THE LIST'S STATE TRAVELS WITH THE TURN. A row links to its turn WITH the list's query (dates,
 * result, real/shadow, conversation and the page cursor), and the turn's «volver» rebuilds exactly
 * that list, plus `#turno-<id>` so the list scrolls back to the row it came from. A turn opened
 * from anywhere else (an alert email, the Inbox) carries no list state: «volver» shows the turn's
 * own day.
 */

export const LIST_KEYS = ["desde", "hasta", "resultado", "tipo", "conversacion", "despues"] as const;
export type ListKey = (typeof LIST_KEYS)[number];
export type ListQuery = Partial<Record<ListKey, string>>;

function query(q: Record<string, string | null | undefined>): string {
  const s = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]).toString();
  return s ? `?${s}` : "";
}

export function turnsHref(clientId: string, q: Record<string, string | null | undefined>): string {
  return `/clients/${clientId}/asistente/turnos${query(q)}`;
}

/** The turn, carrying the list it was opened from. */
export function turnHref(clientId: string, turnId: string, list: ListQuery = {}): string {
  return `/clients/${clientId}/asistente/turnos/${turnId}${query(pickList(list))}`;
}

/** The row's anchor in the list (`<li id>` and the «volver» hash). */
export const rowAnchor = (turnId: string): string => `turno-${turnId}`;

/** Only the list's own keys, first value, bounded — whatever else is in the URL is ignored. */
export function listQueryFrom(sp: Record<string, string | string[] | undefined>): ListQuery {
  const out: ListQuery = {};
  for (const k of LIST_KEYS) {
    const raw = sp[k];
    const v = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (v && v.length <= 300) out[k] = v;
  }
  return out;
}

function pickList(list: ListQuery): ListQuery {
  const out: ListQuery = {};
  for (const k of LIST_KEYS) if (list[k]) out[k] = list[k];
  return out;
}

/** «Volver»: the list the turn was opened from, back at its row; otherwise the turn's day. */
export function backToListHref(clientId: string, turnId: string, list: ListQuery, turnDay: string): string {
  const kept = pickList(list);
  const q = Object.keys(kept).length ? kept : { desde: turnDay, hasta: turnDay };
  return `${turnsHref(clientId, q)}#${rowAnchor(turnId)}`;
}
