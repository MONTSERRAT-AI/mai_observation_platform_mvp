/**
 * hooks-2 — the plain sentences that describe a trigger. Pure (no React), so both the list row
 * ("Cuando se crea una cita · solo WhatsApp") and the stepper's live summary ("Citas creadas por
 * WhatsApp, de cualquier servicio") come from the same rules and tests pin them.
 */
import { EVENT_NOUN, EVENT_SHORT, EVENT_WHEN, SCHEDULE_COPY, bookingChannelLabel, shortOffset } from "./labels";
import type { CatalogOption, OutboundCatalog, OutboundFilterKey, TriggerFilters, TriggerView } from "./types";

/** Normalises a stored `filters` jsonb into the typed shape, dropping anything unknown/empty. */
export function asFilters(raw: Record<string, unknown> | null | undefined): TriggerFilters {
  const out: TriggerFilters = {};
  if (!raw || typeof raw !== "object") return out;
  for (const k of ["booking_channel", "service_id", "staff_id", "site_id"] as const) {
    const v = raw[k];
    if (Array.isArray(v)) {
      const vals = v.filter((x): x is string => typeof x === "string" && x.length > 0);
      if (vals.length) out[k] = vals;
    }
  }
  return out;
}

/** Drops empty keys so the API receives "absent = any" (it refuses an empty array). */
export function cleanFilters(f: TriggerFilters): TriggerFilters {
  const out: TriggerFilters = {};
  for (const [k, v] of Object.entries(f) as [OutboundFilterKey, string[] | undefined][]) {
    if (v && v.length) out[k] = [...new Set(v)];
  }
  return out;
}

const nameIn = (list: readonly CatalogOption[], id: string) => list.find((o) => o.id === id)?.name ?? "uno que ya no existe";

/** Display names of a filter's values, in the order stored. */
export function filterValueNames(key: OutboundFilterKey, values: readonly string[], catalog: OutboundCatalog): string[] {
  switch (key) {
    case "booking_channel":
      return values.map(bookingChannelLabel);
    case "service_id":
      return values.map((v) => nameIn(catalog.services, v));
    case "staff_id":
      return values.map((v) => nameIn(catalog.staff, v));
    case "site_id":
      return values.map((v) => nameIn(catalog.sites, v));
  }
}

/** "A", "A o B", "A, B o C", then "A, B y 3 más". */
export function orList(names: readonly string[], max = 3): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  if (names.length <= max) return `${names.slice(0, -1).join(", ")} o ${names[names.length - 1]}`;
  return `${names.slice(0, max - 1).join(", ")} y ${names.length - (max - 1)} más`;
}

const FILTER_ORDER: readonly OutboundFilterKey[] = ["booking_channel", "service_id", "staff_id", "site_id"];

/** Row sentence: "Cuando se crea una cita · solo WhatsApp · solo Corte o Barba". */
export function whenSentence(eventType: string | null, filters: TriggerFilters, catalog: OutboundCatalog): string {
  const head = (eventType && EVENT_WHEN[eventType]) || "Cuando pase el evento elegido";
  const parts = FILTER_ORDER.filter((k) => filters[k]?.length).map((k) => `solo ${orList(filterValueNames(k, filters[k]!, catalog))}`);
  return [head, ...parts].join(" · ");
}

/** Stepper live summary: "Citas creadas por WhatsApp, de cualquier servicio". Channel and service
 *  are always named (the two choices owners make most); staff and site only when narrowed, and site
 *  only matters when the business has more than one. */
export function summarySentence(
  eventType: string,
  filterKeys: readonly OutboundFilterKey[],
  filters: TriggerFilters,
  catalog: OutboundCatalog,
): string {
  const noun = EVENT_NOUN[eventType] ?? EVENT_SHORT[eventType] ?? "Eventos";
  if (filterKeys.length === 0) return `${noun}, todos`;
  const names = (k: OutboundFilterKey) => (filters[k]?.length ? orList(filterValueNames(k, filters[k]!, catalog)) : null);
  const bits: string[] = [];
  if (filterKeys.includes("booking_channel")) bits.push(names("booking_channel") ? `por ${names("booking_channel")}` : "por cualquier canal");
  if (filterKeys.includes("service_id")) bits.push(names("service_id") ? `de ${names("service_id")}` : "de cualquier servicio");
  if (filterKeys.includes("staff_id") && names("staff_id")) bits.push(`con ${names("staff_id")}`);
  if (filterKeys.includes("site_id") && names("site_id")) bits.push(`en ${names("site_id")}`);
  const [first, ...rest] = bits;
  return [`${noun} ${first}`, ...rest].join(", ");
}

const WEEKDAY_SHORT: Record<string, string> = { Sun: "dom", Mon: "lun", Tue: "mar", Wed: "mié", Thu: "jue", Fri: "vie", Sat: "sáb" };

/** "vie 2:30 p. m." in the site timezone (same 12-hour Spanish form as the payload times). */
export function weekdayTime(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const h = Number(get("hour")) % 24;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${WEEKDAY_SHORT[get("weekday")] ?? ""} ${h12}:${get("minute")} ${h < 12 ? "a. m." : "p. m."}`.trim();
}

/** hooks-3 row sentence of a scheduled trigger: "60 min antes · próximo envío vie 2:30 p. m. (Juan)"
 *  (+ its filters). The next send comes from the API (`next_occurrence`), in the site timezone. */
export function scheduledSentence(
  t: Pick<TriggerView, "schedule" | "next_occurrence" | "filters">,
  catalog: OutboundCatalog,
  timeZone: string,
): string {
  if (!t.schedule) return "Programado";
  const head = shortOffset(t.schedule.offset_minutes);
  const n = t.next_occurrence;
  const next =
    n === undefined
      ? null
      : n
        ? `${SCHEDULE_COPY.nextSend} ${weekdayTime(n.send_at, timeZone)}${n.first_name ? ` (${n.first_name})` : ""}`
        : SCHEDULE_COPY.noUpcoming;
  const filters = whenSentence(null, asFilters(t.filters), catalog).split(" · ").slice(1);
  return [head, next, ...filters].filter(Boolean).join(" · ");
}

/** Default trigger name: "Cita creada → n8n". */
export function defaultTriggerName(eventType: string | null, destinationName: string | null): string {
  const ev = (eventType && EVENT_SHORT[eventType]) || "Evento";
  const dest = (destinationName ?? "").trim();
  return (dest ? `${ev} → ${dest}` : ev).slice(0, 120);
}
