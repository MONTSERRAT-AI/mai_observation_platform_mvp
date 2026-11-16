/**
 * hooks-2 — the «Nueva automatización» stepper's state, as a PURE reducer (no React, no fetch), so
 * every rule — which step is reachable, what blocks «Siguiente», when a test still counts, what is
 * sent on create vs. edit — is unit-tested without a DOM.
 */
import { bookingChannelLabel } from "./labels";
import { cleanFilters, defaultTriggerName, asFilters } from "./sentence";
import type { TriggerInput } from "./client";
import type { DeliveryView, OutboundCatalog, OutboundFilterKey, Registry, RegistryEvent, TriggerFilters, TriggerView } from "./types";

export type StepId = 1 | 2 | 3 | 4 | 5;
export const STEPS: readonly StepId[] = [1, 2, 3, 4, 5];

export const STEP_LABEL: Record<StepId, string> = {
  1: "¿Cuándo?",
  2: "¿Para cuáles?",
  3: "¿A dónde?",
  4: "¿Qué datos?",
  5: "Probar y activar",
};

export const STEP_HINT: Record<StepId, string> = {
  1: "Elige qué tiene que pasar en MAI para que avisemos.",
  2: "Si quieres, avisa solo en algunos casos.",
  3: "Elige a qué automatización enviamos los datos.",
  4: "Envía solo los datos que tu automatización necesita.",
  5: "Ponle un nombre, envía una prueba y actívala.",
};

export const NAME_MAX = 120;

export const REASON = {
  event: "Elige qué evento quieres avisar.",
  destination: "Elige un destino o crea uno nuevo.",
  fields: "Elige al menos un dato para enviar.",
  name: "Escribe un nombre (hasta 120 caracteres).",
} as const;

export interface LastTest {
  delivery: DeliveryView;
  /** What was tested (destination + event + fields); a change makes the result stale. */
  key: string;
}

export interface StepperState {
  mode: "create" | "edit";
  triggerId: string | null;
  step: StepId;
  /** The furthest step the owner may jump to from the nav. */
  reach: StepId;
  eventType: string | null;
  filters: TriggerFilters;
  destinationId: string | null;
  destinationName: string | null;
  fields: string[];
  name: string;
  /** Once the owner types a name we stop replacing it with the default. */
  nameTouched: boolean;
  lastTest: LastTest | null;
}

export type StepperAction =
  | { type: "selectEvent"; event: Pick<RegistryEvent, "type" | "default_fields" | "filter_keys"> }
  | { type: "toggleFilter"; key: OutboundFilterKey; value: string }
  | { type: "clearFilter"; key: OutboundFilterKey }
  | { type: "selectDestination"; id: string; name: string }
  | { type: "clearDestination" }
  | { type: "toggleField"; key: string }
  | { type: "setFields"; fields: string[] }
  | { type: "setName"; name: string }
  | { type: "goTo"; step: StepId }
  | { type: "next" }
  | { type: "back" }
  /** `key` = testKey() of what was SENT (captured before the await), not of the state on reply. */
  | { type: "testDone"; delivery: DeliveryView; key: string }
  | { type: "loadTrigger"; trigger: TriggerView; destinationName?: string | null };

export function initialState(mode: "create" | "edit" = "create", trigger?: TriggerView | null, destinationName?: string | null): StepperState {
  const base: StepperState = {
    mode,
    triggerId: null,
    step: 1,
    reach: 1,
    eventType: null,
    filters: {},
    destinationId: null,
    destinationName: null,
    fields: [],
    name: "",
    nameTouched: false,
    lastTest: null,
  };
  return trigger ? stepperReducer(base, { type: "loadTrigger", trigger, destinationName }) : base;
}

const clampStep = (n: number): StepId => Math.min(5, Math.max(1, n)) as StepId;

function withDefaultName(s: StepperState): StepperState {
  return s.nameTouched ? s : { ...s, name: defaultTriggerName(s.eventType, s.destinationName) };
}

export function stepperReducer(s: StepperState, a: StepperAction): StepperState {
  switch (a.type) {
    case "selectEvent": {
      if (s.mode === "edit" || a.event.type === s.eventType) return s;
      const keep = new Set(a.event.filter_keys);
      const filters: TriggerFilters = {};
      for (const [k, v] of Object.entries(s.filters) as [OutboundFilterKey, string[]][]) if (keep.has(k)) filters[k] = v;
      // A new event = new fields and filters: the later steps must be walked again.
      return withDefaultName({ ...s, eventType: a.event.type, filters, fields: [...a.event.default_fields], reach: s.step });
    }
    case "toggleFilter": {
      const cur = s.filters[a.key] ?? [];
      const next = cur.includes(a.value) ? cur.filter((v) => v !== a.value) : [...cur, a.value];
      const filters = { ...s.filters };
      if (next.length) filters[a.key] = next;
      else delete filters[a.key];
      return { ...s, filters };
    }
    case "clearFilter": {
      if (!s.filters[a.key]) return s;
      const filters = { ...s.filters };
      delete filters[a.key];
      return { ...s, filters };
    }
    case "selectDestination":
      return withDefaultName({ ...s, destinationId: a.id, destinationName: a.name });
    case "clearDestination":
      return withDefaultName({ ...s, destinationId: null, destinationName: null });
    case "toggleField":
      return { ...s, fields: s.fields.includes(a.key) ? s.fields.filter((f) => f !== a.key) : [...s.fields, a.key] };
    case "setFields":
      return { ...s, fields: [...new Set(a.fields)] };
    case "setName":
      return { ...s, name: a.name, nameTouched: true };
    case "goTo":
      return a.step <= s.reach ? { ...s, step: a.step } : s;
    case "next": {
      if (s.step === 5 || !canAdvance(s.step, s).ok) return s;
      const step = clampStep(s.step + 1);
      return { ...s, step, reach: step > s.reach ? step : s.reach };
    }
    case "back":
      return { ...s, step: clampStep(s.step - 1) };
    case "testDone":
      return { ...s, lastTest: { delivery: a.delivery, key: a.key } };
    case "loadTrigger": {
      const t = a.trigger;
      return {
        ...s,
        mode: "edit",
        triggerId: t.id,
        reach: 5,
        eventType: t.event_type,
        filters: asFilters(t.filters),
        destinationId: t.destination_id,
        destinationName: a.destinationName ?? null,
        fields: [...t.fields],
        name: t.name,
        nameTouched: true,
        lastTest: null,
      };
    }
  }
}

export type Check = { ok: true } | { ok: false; reason: string };

/** Whether the owner may leave `step` forward, with the reason in plain Spanish when not. */
export function canAdvance(step: StepId, s: StepperState): Check {
  switch (step) {
    case 1:
      return s.eventType ? { ok: true } : { ok: false, reason: REASON.event };
    case 2:
      return { ok: true };
    case 3:
      return s.destinationId ? { ok: true } : { ok: false, reason: REASON.destination };
    case 4:
      return s.fields.length > 0 ? { ok: true } : { ok: false, reason: REASON.fields };
    case 5: {
      const n = s.name.trim().length;
      return n >= 1 && n <= NAME_MAX ? { ok: true } : { ok: false, reason: REASON.name };
    }
  }
}

/** The first step that blocks saving, or null when everything is ready. */
export function firstBlockingStep(s: StepperState): { step: StepId; reason: string } | null {
  for (const step of STEPS) {
    const c = canAdvance(step, s);
    if (!c.ok) return { step, reason: c.reason };
  }
  return null;
}

/** Identity of what a test send covers. */
export function testKey(s: Pick<StepperState, "destinationId" | "eventType" | "fields">): string {
  return JSON.stringify([s.destinationId, s.eventType, [...s.fields].sort()]);
}

/** A successful test that still matches the current choices («Activar» vs «Activar sin probar»). */
export function testPassed(s: StepperState): boolean {
  return !!s.lastTest && s.lastTest.delivery.status === "succeeded" && s.lastTest.key === testKey(s);
}

/** True when a test result is on screen but the choices changed since. */
export function testStale(s: StepperState): boolean {
  return !!s.lastTest && s.lastTest.key !== testKey(s);
}

export function toCreateInput(s: StepperState): TriggerInput {
  return {
    name: s.name.trim(),
    event_type: s.eventType ?? "",
    destination_id: s.destinationId ?? "",
    fields: [...s.fields],
    filters: cleanFilters(s.filters),
    enabled: true,
  };
}

/** PATCH body: never `event_type` (fixed for a trigger's life) nor `enabled`; `filters: {}` clears. */
export function toUpdateInput(s: StepperState): { name: string; destination_id: string; fields: string[]; filters: TriggerFilters } {
  return {
    name: s.name.trim(),
    destination_id: s.destinationId ?? "",
    fields: [...s.fields],
    filters: cleanFilters(s.filters),
  };
}

/** Which step a server refusal is about, so the UI can offer to jump back there. */
export function stepForServerError(message: string): StepId | null {
  if (/nombre/i.test(message)) return 5;
  if (/filtro|canal|servicio|profesional|sede/i.test(message)) return 2;
  if (/dato/i.test(message)) return 4;
  if (/destino/i.test(message)) return 3;
  if (/evento/i.test(message)) return 1;
  return null;
}

// ── filter options ────────────────────────────────────────────────────────────

export interface FilterOption {
  value: string;
  label: string;
  inactive: boolean;
}

const MISSING = "Uno que ya no existe";

/** Options for one filter key: active first (catalog order), then inactive marked «(inactivo)»,
 *  then any saved value that no longer exists (so it can still be unchecked). */
export function filterOptions(
  key: OutboundFilterKey,
  registry: Pick<Registry, "booking_channels"> | null,
  catalog: OutboundCatalog,
  selected: readonly string[] = [],
): FilterOption[] {
  let base: FilterOption[];
  if (key === "booking_channel") {
    base = (registry?.booking_channels ?? []).map((c) => ({ value: c, label: bookingChannelLabel(c), inactive: false }));
  } else {
    const list = key === "service_id" ? catalog.services : key === "staff_id" ? catalog.staff : catalog.sites;
    const active = list.filter((o) => o.active).map((o) => ({ value: o.id, label: o.name, inactive: false }));
    const inactive = list.filter((o) => !o.active).map((o) => ({ value: o.id, label: `${o.name} (inactivo)`, inactive: true }));
    base = [...active, ...inactive];
  }
  const known = new Set(base.map((o) => o.value));
  const missing = selected.filter((v) => !known.has(v)).map((v) => ({ value: v, label: MISSING, inactive: true }));
  return [...base, ...missing];
}

/** The filter keys to show for an event: «Sede» is hidden when the business has ≤ 1 site and none
 *  is selected (a choice with one answer is noise). */
export function visibleFilterKeys(
  event: Pick<RegistryEvent, "filter_keys"> | null,
  catalog: OutboundCatalog,
  filters: TriggerFilters,
): OutboundFilterKey[] {
  if (!event) return [];
  return event.filter_keys.filter((k) => k !== "site_id" || catalog.sites.length > 1 || (filters.site_id?.length ?? 0) > 0);
}
