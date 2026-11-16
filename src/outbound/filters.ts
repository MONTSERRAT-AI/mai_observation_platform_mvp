import { BOOKING_CHANNELS, outboundEventDef, type OutboundFilterKey } from './registry.js';
import type { Snapshot } from './snapshot.js';

/**
 * TRIGGER FILTERS — a small TYPED evaluator, nothing more. No expression language, no eval.
 *
 *   { "booking_channel": ["whatsapp","booking_page"], "staff_id": ["<uuid>"] }
 *
 * AND between keys, OR within a key. A key that is absent places no constraint. Evaluated by the
 * fan-out against the event's SNAPSHOT (the values at the moment it happened). Fails CLOSED: an
 * unknown key, or an empty list, matches nothing.
 */

export type OutboundFilters = Partial<Record<OutboundFilterKey, string[]>>;

/** Which snapshot field each filter key reads. */
export const FILTER_FIELD: Record<OutboundFilterKey, string> = {
  booking_channel: 'appointment.booking_channel',
  service_id: 'service.id',
  staff_id: 'staff.id',
  site_id: 'site.id',
};

const MAX_VALUES_PER_KEY = 50;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function matchesFilters(filters: Record<string, unknown> | null | undefined, snapshot: Snapshot): boolean {
  if (!filters) return true;
  for (const [key, values] of Object.entries(filters)) {
    const field = FILTER_FIELD[key as OutboundFilterKey];
    if (!field) return false; // unknown key → fail closed
    if (!Array.isArray(values)) return false;
    const actual = snapshot[field];
    if (actual == null) return false;
    if (!values.some((v) => v === String(actual))) return false;
  }
  return true;
}

export interface ParsedFilters {
  filters: OutboundFilters;
  /** The ids per table the caller must prove belong to THIS client (service.ts does). */
  idsToCheck: { services: string[]; staff: string[]; sites: string[] };
}

/** Shape-validate a trigger's filters for its event type. Ownership of the ids is checked by the
 *  caller against the database (they must belong to the trigger's client). */
export function parseFilters(eventType: string, raw: unknown): { ok: true; value: ParsedFilters } | { ok: false; error: string } {
  const def = outboundEventDef(eventType);
  if (!def) return { ok: false, error: 'Tipo de evento desconocido.' };
  const value: ParsedFilters = { filters: {}, idsToCheck: { services: [], staff: [], sites: [] } };
  if (raw == null) return { ok: true, value };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Los filtros no tienen un formato válido.' };
  const allowed = new Set<string>(def.filterKeys);
  for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!allowed.has(key)) return { ok: false, error: `Este evento no admite el filtro «${key.slice(0, 40)}».` };
    if (!Array.isArray(v) || v.length === 0) return { ok: false, error: `El filtro «${key}» necesita al menos un valor.` };
    if (v.length > MAX_VALUES_PER_KEY) return { ok: false, error: `El filtro «${key}» admite hasta ${MAX_VALUES_PER_KEY} valores.` };
    const values: string[] = [];
    for (const item of v) {
      if (typeof item !== 'string') return { ok: false, error: `Valor no válido en el filtro «${key}».` };
      if (key === 'booking_channel') {
        if (!(BOOKING_CHANNELS as readonly string[]).includes(item)) return { ok: false, error: `Canal de reserva desconocido: ${item.slice(0, 40)}` };
      } else if (!UUID_RE.test(item)) {
        return { ok: false, error: `Valor no válido en el filtro «${key}».` };
      }
      const norm = key === 'booking_channel' ? item : item.toLowerCase();
      if (!values.includes(norm)) values.push(norm);
    }
    const k = key as OutboundFilterKey;
    value.filters[k] = values;
    if (k === 'service_id') value.idsToCheck.services = values;
    if (k === 'staff_id') value.idsToCheck.staff = values;
    if (k === 'site_id') value.idsToCheck.sites = values;
  }
  return { ok: true, value };
}
