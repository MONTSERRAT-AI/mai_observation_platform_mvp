/**
 * hooks-2 — the «Nueva automatización» stepper's state, as a PURE reducer (no React, no fetch), so
 * every rule — which step is reachable, what blocks «Siguiente», when a test still counts, what is
 * sent on create vs. edit — is unit-tested without a DOM.
 *
 * hooks-3 adds, without renumbering the hooks-2 steps:
 *  - the SCHEDULED path in step 1 (an anchor + «¿Cuánto tiempo?» + «Más opciones»): `kind`, `schedule`;
 *  - the optional step 6 «Mensaje de WhatsApp», shown between «¿Qué datos?» and «Probar y activar»
 *    for appointment triggers (STEP_ORDER is the display order; stepsFor() hides it otherwise);
 *  - «Plantillas listas» (applyPreset) that prefill everything but the destination and the template text.
 */
import { bookingChannelLabel } from "./labels";
import { cleanFilters, defaultTriggerName, asFilters } from "./sentence";
import type { TriggerInput, UnsavedTrigger } from "./client";
import type {
  DeliveryView,
  OutboundCatalog,
  OutboundFilterKey,
  OutboundPreset,
  QuietHours,
  Registry,
  RegistryAnchor,
  RegistryEvent,
  Schedule,
  TriggerFilters,
  TriggerView,
  WhatsappTemplate,
  MetaButton,
  MetaTemplateView,
  MetaVariable,
} from "./types";

export type StepId = 1 | 2 | 3 | 4 | 5 | 6;
/** The WhatsApp step's id (kept after «Probar y activar»'s 5 so hooks-2 ids do not move). */
export const WA_STEP = 6 as const;
/** Display order. */
export const STEP_ORDER: readonly StepId[] = [1, 2, 3, 4, 6, 5];
/** hooks-2 name, kept: every step in display order. */
export const STEPS = STEP_ORDER;

export const STEP_LABEL: Record<StepId, string> = {
  1: "¿Cuándo?",
  2: "¿Para cuáles?",
  3: "¿A dónde?",
  4: "¿Qué datos?",
  5: "Probar y activar",
  6: "Mensaje de WhatsApp",
};

export const STEP_HINT: Record<StepId, string> = {
  1: "Elige qué tiene que pasar en MAI para que avisemos.",
  2: "Si quieres, avisa solo en algunos casos.",
  3: "Elige a qué automatización enviamos los datos.",
  4: "Envía solo los datos que tu automatización necesita.",
  5: "Ponle un nombre, envía una prueba y actívala.",
  6: "Opcional: el mensaje de WhatsApp listo para que tu automatización solo lo envíe.",
};

export const NAME_MAX = 120;

export const REASON = {
  event: "Elige qué evento quieres avisar.",
  destination: "Elige un destino o crea uno nuevo.",
  fields: "Elige al menos un dato para enviar.",
  name: "Escribe un nombre (hasta 120 caracteres).",
  amount: "Escribe cuánto tiempo, entre 5 minutos y 7 días.",
  quiet: "Elige el inicio y el fin del horario de silencio (deben ser distintos).",
  waName: "Escribe el nombre de la plantilla como la aprobó Meta (minúsculas, números y guiones bajos).",
  waLanguage: "Elige el idioma de la plantilla.",
  waBody: "Pega el texto de la plantilla.",
  waGap: (n: number) => `Las variables deben ir de {{1}} en adelante, sin saltos (falta {{${n}}}).`,
  waField: (n: number | string) => `Elige un dato para {{${n}}}.`,
  waButton: (n: number) => `Escribe el contenido del botón ${n} o quítalo.`,
  waButtonToken: (n: number) => `El botón ${n} solo admite {appointment.id} y {contact.id}.`,
  waPick: "Elige una plantilla de la lista.",
  waHeaderField: "Elige un dato para la variable del encabezado.",
  waAction: (label: string) => `Elige qué hace el botón «${label}».`,
} as const;

export interface LastTest {
  delivery: DeliveryView;
  /** What was tested (destination + event + fields + schedule + message); a change makes it stale. */
  key: string;
}

export type OffsetUnit = "minutes" | "hours" | "days";
export const UNIT_MINUTES: Record<OffsetUnit, number> = { minutes: 1, hours: 60, days: 1440 };
export const UNIT_LABEL: Record<OffsetUnit, string> = { minutes: "minutos", hours: "horas", days: "días" };

export interface ScheduleState {
  anchor: string;
  direction: "before" | "after";
  /** The text box: kept as typed so a half-typed number is not reset. */
  amount: string;
  unit: OffsetUnit;
  skipIfCreatedAfterFire: boolean;
  quietHours: QuietHours | null;
}

export interface WaParam {
  field: string;
  fallback: string;
}

/** WA-1 — the template chosen from Meta, as the step needs it (from the catalog, or rebuilt from a
 *  saved linked config before the catalog loads). */
export interface MetaPick {
  id: string;
  name: string;
  language: string;
  category: string | null;
  status: string | null;
  parameter_format: "POSITIONAL" | "NAMED";
  structure_hash: string;
  header_text: string | null;
  header_var: MetaVariable | null;
  body_text: string;
  /** In the template's order; position i ↔ params[i + 1]. */
  body_vars: MetaVariable[];
  /** Every button, Meta's order (only QUICK_REPLY ones take an action). */
  buttons: MetaButton[];
  footer: string;
  usable: boolean;
  reason: string | null;
}

export interface WhatsappState {
  /** WA-1: «meta» = chosen from the approved templates; «manual» = hooks-3, typed by hand. */
  mode: "meta" | "manual";
  /** Manual config saved as `source: 'manual'` (the owner chose it; never linked automatically). A
   *  hooks-3 config loaded as is keeps false, so a later catalog refresh may still link it. */
  manualExplicit: boolean;
  name: string;
  language: string;
  body: string;
  header: string;
  /** By placeholder index (manual) or by variable POSITION 1..n (meta). */
  params: Record<number, WaParam>;
  quickReplies: string[];
  /** WA-1 (mode meta). */
  meta: MetaPick | null;
  headerParam: WaParam;
  /** One action key per QUICK_REPLY button of `meta`, in Meta's order ("" = not chosen yet). */
  buttonActions: string[];
}

const EMPTY_PARAM: WaParam = { field: "", fallback: "" };

/** hooks-3 payloads the presets/manual configs use → the WA-1 action that produces them. */
const PAYLOAD_ACTION: Record<string, string> = { "confirm:{appointment.id}": "confirm", "change:{appointment.id}": "change" };

export function emptyWhatsapp(mode: "meta" | "manual", language: string, seed?: { params?: Record<number, WaParam>; quickReplies?: string[] }): WhatsappState {
  return {
    mode,
    manualExplicit: false,
    name: "",
    language,
    body: "",
    header: "",
    params: { ...(seed?.params ?? {}) },
    quickReplies: [...(seed?.quickReplies ?? [])],
    meta: null,
    headerParam: { ...EMPTY_PARAM },
    buttonActions: [],
  };
}

/** A catalog entry → the pick. */
export function pickFromView(v: MetaTemplateView): MetaPick {
  return {
    id: v.id,
    name: v.name,
    language: v.language,
    category: v.category,
    status: v.status,
    parameter_format: v.parameter_format,
    structure_hash: v.structure_hash,
    header_text: v.header.kind === "text" ? v.header.text || null : null,
    header_var: v.header.kind === "text" ? v.header.variable : null,
    body_text: v.body.text,
    body_vars: v.body.variables,
    buttons: v.buttons,
    footer: v.footer,
    usable: v.usable,
    reason: v.reason,
  };
}

/** A saved linked config → the pick (no examples until the catalog loads). */
function pickFromConfig(t: WhatsappTemplate): MetaPick {
  const named = t.parameter_format === "NAMED";
  return {
    id: t.template_id ?? "",
    name: t.name,
    language: t.language,
    category: null,
    status: null,
    parameter_format: named ? "NAMED" : "POSITIONAL",
    structure_hash: t.structure_hash ?? "",
    header_text: t.header_text,
    header_var: t.header_param ? { index: named ? (t.header_param.name ?? "") : "1", example: "" } : null,
    body_text: t.body_text,
    body_vars: t.body_params.map((p) => ({ index: named ? (p.name ?? "") : String(p.index), example: "" })),
    buttons: (t.buttons ?? []).map((b) => ({ index: b.index, type: b.type, text: b.text })),
    footer: "",
    usable: true,
    reason: null,
  };
}

export const quickReplyButtons = (p: Pick<MetaPick, "buttons">) => p.buttons.filter((b) => b.type === "QUICK_REPLY");

export interface StepperState {
  mode: "create" | "edit";
  triggerId: string | null;
  step: StepId;
  /** The furthest step (in display order) the owner may jump to from the nav. */
  reach: StepId;
  kind: "event" | "scheduled";
  /** The PAYLOAD type: an event type, or the anchor's (`appointment.reminder`, …). */
  eventType: string | null;
  schedule: ScheduleState | null;
  filters: TriggerFilters;
  destinationId: string | null;
  destinationName: string | null;
  fields: string[];
  /** null = no WhatsApp message (the step is optional). */
  whatsapp: WhatsappState | null;
  /** hooks-3: the preset this was started from. */
  templateKey: string | null;
  name: string;
  /** Once the owner types a name we stop replacing it with the default. */
  nameTouched: boolean;
  lastTest: LastTest | null;
}

export type StepperAction =
  | { type: "selectEvent"; event: Pick<RegistryEvent, "type" | "default_fields" | "filter_keys"> }
  | { type: "selectAnchor"; anchor: RegistryAnchor }
  | { type: "setAmount"; amount: string }
  | { type: "setUnit"; unit: OffsetUnit }
  | { type: "setSkipIfCreatedAfterFire"; value: boolean }
  | { type: "setQuietHours"; value: QuietHours | null }
  | { type: "toggleFilter"; key: OutboundFilterKey; value: string }
  | { type: "clearFilter"; key: OutboundFilterKey }
  | { type: "selectDestination"; id: string; name: string }
  | { type: "clearDestination" }
  | { type: "toggleField"; key: string }
  | { type: "setFields"; fields: string[] }
  | { type: "enableWhatsapp"; language: string; mode?: "meta" | "manual"; params?: Record<number, WaParam>; quickReplies?: string[] }
  /** WA-1 */
  | { type: "waUseManual" }
  | { type: "waUseMeta" }
  | { type: "waPickTemplate"; view: MetaTemplateView }
  | { type: "waRefreshPick"; view: MetaTemplateView }
  | { type: "setWaHeaderParam"; patch: Partial<WaParam> }
  | { type: "setWaButtonAction"; index: number; action: string }
  | { type: "disableWhatsapp" }
  | { type: "setWhatsapp"; patch: Partial<Omit<WhatsappState, "params">> }
  | { type: "setWaParam"; index: number; patch: Partial<WaParam> }
  | { type: "applyPreset"; preset: OutboundPreset; anchor: RegistryAnchor }
  | { type: "setName"; name: string }
  | { type: "goTo"; step: StepId }
  | { type: "next" }
  | { type: "back" }
  /** `key` = testKey() of what was SENT (captured before the await), not of the state on reply. */
  | { type: "testDone"; delivery: DeliveryView; key: string }
  | { type: "loadTrigger"; trigger: TriggerView; destinationName?: string | null; anchor?: RegistryAnchor | null };

export function initialState(
  mode: "create" | "edit" = "create",
  trigger?: TriggerView | null,
  destinationName?: string | null,
  anchor?: RegistryAnchor | null,
): StepperState {
  const base: StepperState = {
    mode,
    triggerId: null,
    step: 1,
    reach: 1,
    kind: "event",
    eventType: null,
    schedule: null,
    filters: {},
    destinationId: null,
    destinationName: null,
    fields: [],
    whatsapp: null,
    templateKey: null,
    name: "",
    nameTouched: false,
    lastTest: null,
  };
  return trigger ? stepperReducer(base, { type: "loadTrigger", trigger, destinationName, anchor }) : base;
}

// ── step order ────────────────────────────────────────────────────────────────

/** WhatsApp templates exist for appointment triggers only (event or scheduled). */
export const DIRECT_REMINDER = "mai-whatsapp";
export const offersWhatsapp = (eventType: string | null | undefined) => !!eventType && eventType.startsWith("appointment.");

/** The steps this trigger shows, in display order. */
export function stepsFor(s: Pick<StepperState, "eventType">): StepId[] {
  return STEP_ORDER.filter((n) => n !== WA_STEP || offersWhatsapp(s.eventType));
}

const pos = (n: StepId) => STEP_ORDER.indexOf(n);
/** a is at or before b in display order. */
export const stepAtOrBefore = (a: StepId, b: StepId) => pos(a) <= pos(b);

function nextStep(s: StepperState): StepId {
  const list = stepsFor(s);
  const i = list.indexOf(s.step);
  return list[Math.min(i + 1, list.length - 1)];
}
function prevStep(s: StepperState): StepId {
  const list = stepsFor(s);
  const i = list.indexOf(s.step);
  return list[Math.max(i - 1, 0)];
}

// ── schedule helpers ──────────────────────────────────────────────────────────

/** The offset (signed minutes) the schedule state describes, or null when the box is not a whole number. */
export function offsetMinutes(sc: ScheduleState): number | null {
  if (!/^\d+$/.test(sc.amount.trim())) return null;
  const n = Number(sc.amount.trim()) * UNIT_MINUTES[sc.unit];
  return sc.direction === "before" ? -n : n;
}

/** Signed minutes → the friendliest box (60 → 60 minutos, 120 → 2 horas, 1440 → 1 día). */
export function splitOffset(offset: number): { amount: string; unit: OffsetUnit } {
  const abs = Math.abs(offset);
  if (abs % 1440 === 0) return { amount: String(abs / 1440), unit: "days" };
  if (abs % 60 === 0 && abs >= 120) return { amount: String(abs / 60), unit: "hours" };
  return { amount: String(abs), unit: "minutes" };
}

function scheduleFromAnchor(a: RegistryAnchor): ScheduleState {
  return {
    anchor: a.key,
    direction: a.direction,
    ...splitOffset(a.default_offset_minutes),
    skipIfCreatedAfterFire: a.default_skip_if_created_after_fire,
    quietHours: a.default_quiet_hours ? { ...a.default_quiet_hours } : null,
  };
}

export function toSchedule(sc: ScheduleState): Schedule | null {
  const off = offsetMinutes(sc);
  if (off === null) return null;
  return {
    anchor: sc.anchor as Schedule["anchor"],
    offset_minutes: off,
    skip_if_created_after_fire: sc.skipIfCreatedAfterFire,
    quiet_hours: sc.quietHours,
  };
}

/** "60 minutos" / "2 horas" / "1 día" for the box as typed. */
export function amountLabel(sc: Pick<ScheduleState, "amount" | "unit">): string {
  const n = Number(sc.amount);
  if (sc.unit === "days") return `${sc.amount} ${n === 1 ? "día" : "días"}`;
  if (sc.unit === "hours") return `${sc.amount} ${n === 1 ? "hora" : "horas"}`;
  return `${sc.amount} ${n === 1 ? "minuto" : "minutos"}`;
}

/** Live summary: "60 minutos antes de que empiece la cita". */
export function scheduleSummary(sc: ScheduleState | null, anchorLabel: string | null | undefined): string {
  if (!sc || offsetMinutes(sc) === null) return "";
  return `${amountLabel(sc)} ${anchorLabel ?? ""}`.trim();
}

// ── WhatsApp helpers ──────────────────────────────────────────────────────────

const PLACEHOLDER_RE = /\{\{\s*(\d+)\s*\}\}/g;

/** Distinct {{n}} in the pasted body, ascending (mirrors src/outbound/whatsapp.ts). */
export function placeholders(body: string): number[] {
  const set = new Set<number>();
  for (const m of body.matchAll(PLACEHOLDER_RE)) set.add(Number(m[1]));
  return [...set].sort((a, b) => a - b);
}

const cleanFallback = (p: WaParam | undefined) => (p?.fallback.trim() ? p.fallback.trim() : null);

export function toWhatsappTemplate(w: WhatsappState): WhatsappTemplate {
  if (w.mode === "meta") {
    const m = w.meta;
    const named = m?.parameter_format === "NAMED";
    let q = 0;
    return {
      source: "meta",
      template_id: m?.id ?? "",
      name: m?.name ?? "",
      language: m?.language ?? w.language,
      parameter_format: named ? "NAMED" : "POSITIONAL",
      structure_hash: m?.structure_hash ?? "",
      header_text: m?.header_text ?? null,
      header_param: m?.header_var
        ? { index: 1, field: w.headerParam.field, fallback: cleanFallback(w.headerParam), ...(named ? { name: m.header_var.index } : {}) }
        : null,
      body_text: m?.body_text ?? "",
      body_params: (m?.body_vars ?? []).map((v, i) => ({
        index: named ? i + 1 : Number(v.index),
        field: w.params[i + 1]?.field ?? "",
        fallback: cleanFallback(w.params[i + 1]),
        ...(named ? { name: v.index } : {}),
      })),
      buttons: (m?.buttons ?? []).map((b) => (b.type === "QUICK_REPLY" ? { index: b.index, type: b.type, text: b.text, action: w.buttonActions[q++] ?? "" } : { index: b.index, type: b.type, text: b.text })),
      quick_reply_payloads: [],
    };
  }
  return {
    ...(w.manualExplicit ? { source: "manual" as const } : {}),
    name: w.name.trim(),
    language: w.language,
    body_text: w.body,
    header_text: w.header.trim() ? w.header.trim() : null,
    body_params: placeholders(w.body).map((index) => ({
      index,
      field: w.params[index]?.field ?? "",
      fallback: cleanFallback(w.params[index]),
    })),
    quick_reply_payloads: w.quickReplies.map((q) => q.trim()),
  };
}

function waFromTemplate(t: WhatsappTemplate): WhatsappState {
  const params: Record<number, WaParam> = {};
  if (t.source === "meta") {
    t.body_params.forEach((p, i) => (params[i + 1] = { field: p.field, fallback: p.fallback ?? "" }));
    return {
      ...emptyWhatsapp("meta", t.language),
      params,
      meta: pickFromConfig(t),
      headerParam: t.header_param ? { field: t.header_param.field, fallback: t.header_param.fallback ?? "" } : { ...EMPTY_PARAM },
      buttonActions: (t.buttons ?? []).filter((b) => b.type === "QUICK_REPLY").map((b) => b.action ?? ""),
    };
  }
  for (const p of t.body_params) params[p.index] = { field: p.field, fallback: p.fallback ?? "" };
  return {
    ...emptyWhatsapp("manual", t.language),
    manualExplicit: t.source === "manual",
    name: t.name,
    body: t.body_text,
    header: t.header_text ?? "",
    params,
    quickReplies: [...t.quick_reply_payloads],
  };
}

/** Choosing a template: params by position and actions are kept where they still fit (a preset's
 *  defaults, or the previous choice of the same template); the rest start empty. */
function pickTemplate(w: WhatsappState, view: MetaTemplateView): WhatsappState {
  const pick = pickFromView(view);
  const same = w.meta?.id === pick.id;
  const params: Record<number, WaParam> = {};
  pick.body_vars.forEach((_, i) => (params[i + 1] = w.params[i + 1] ? { ...w.params[i + 1] } : { ...EMPTY_PARAM }));
  const actions = quickReplyButtons(pick).map((_, q) => (same ? (w.buttonActions[q] ?? "") : (PAYLOAD_ACTION[w.quickReplies[q]?.trim() ?? ""] ?? "")));
  return { ...w, mode: "meta", meta: pick, params, buttonActions: actions, headerParam: same ? w.headerParam : { ...EMPTY_PARAM } };
}

function checkMeta(w: WhatsappState): Check {
  const m = w.meta;
  if (!m || !m.id) return { ok: false, reason: REASON.waPick };
  if (!m.usable) return { ok: false, reason: m.reason ?? REASON.waPick };
  if (m.header_var && !w.headerParam.field) return { ok: false, reason: REASON.waHeaderField };
  for (let i = 0; i < m.body_vars.length; i += 1) if (!w.params[i + 1]?.field) return { ok: false, reason: REASON.waField(m.body_vars[i].index) };
  const qr = quickReplyButtons(m);
  for (let q = 0; q < qr.length; q += 1) if (!w.buttonActions[q]) return { ok: false, reason: REASON.waAction(qr[q].text) };
  return { ok: true };
}

function checkWhatsapp(w: WhatsappState): Check {
  if (w.mode === "meta") return checkMeta(w);

  if (!/^[a-z0-9_]{1,512}$/.test(w.name.trim())) return { ok: false, reason: REASON.waName };
  if (!w.language) return { ok: false, reason: REASON.waLanguage };
  if (!w.body.trim()) return { ok: false, reason: REASON.waBody };
  const idx = placeholders(w.body);
  for (let i = 0; i < idx.length; i += 1) if (idx[i] !== i + 1) return { ok: false, reason: REASON.waGap(i + 1) };
  for (const n of idx) if (!w.params[n]?.field) return { ok: false, reason: REASON.waField(n) };
  for (let i = 0; i < w.quickReplies.length; i += 1) {
    const q = w.quickReplies[i].trim();
    if (!q) return { ok: false, reason: REASON.waButton(i + 1) };
    if (/[{}]/.test(q.replace(/\{(appointment|contact)\.id\}/g, ""))) return { ok: false, reason: REASON.waButtonToken(i + 1) };
  }
  return { ok: true };
}

// ── reducer ───────────────────────────────────────────────────────────────────

function withDefaultName(s: StepperState): StepperState {
  return s.nameTouched ? s : { ...s, name: defaultTriggerName(s.eventType, s.destinationName) };
}

function keepFilters(filters: TriggerFilters, keys: readonly OutboundFilterKey[]): TriggerFilters {
  const keep = new Set(keys);
  const out: TriggerFilters = {};
  for (const [k, v] of Object.entries(filters) as [OutboundFilterKey, string[]][]) if (keep.has(k)) out[k] = v;
  return out;
}

function patchSchedule(s: StepperState, patch: Partial<ScheduleState>): StepperState {
  return s.schedule ? { ...s, schedule: { ...s.schedule, ...patch } } : s;
}

export function stepperReducer(s: StepperState, a: StepperAction): StepperState {
  switch (a.type) {
    case "selectEvent": {
      if (s.mode === "edit" || (s.kind === "event" && a.event.type === s.eventType)) return s;
      // A new event = new fields and filters: the later steps must be walked again.
      return withDefaultName({
        ...s,
        kind: "event",
        schedule: null,
        eventType: a.event.type,
        filters: keepFilters(s.filters, a.event.filter_keys),
        fields: [...a.event.default_fields],
        whatsapp: offersWhatsapp(a.event.type) ? s.whatsapp : null,
        reach: s.step,
      });
    }
    case "selectAnchor": {
      if (s.mode === "edit" || (s.kind === "scheduled" && s.schedule?.anchor === a.anchor.key)) return s;
      return withDefaultName({
        ...s,
        kind: "scheduled",
        schedule: scheduleFromAnchor(a.anchor),
        eventType: a.anchor.type,
        filters: keepFilters(s.filters, a.anchor.filter_keys),
        fields: [...a.anchor.default_fields],
        reach: s.step,
      });
    }
    case "setAmount":
      return patchSchedule(s, { amount: a.amount.replace(/[^\d]/g, "").slice(0, 5) });
    case "setUnit":
      return patchSchedule(s, { unit: a.unit });
    case "setSkipIfCreatedAfterFire":
      return patchSchedule(s, { skipIfCreatedAfterFire: a.value });
    case "setQuietHours":
      return patchSchedule(s, { quietHours: a.value });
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
    case "enableWhatsapp":
      return s.whatsapp ? s : { ...s, whatsapp: emptyWhatsapp(a.mode ?? "manual", a.language, { params: a.params, quickReplies: a.quickReplies }) };
    case "disableWhatsapp":
      return { ...s, whatsapp: null };
    case "setWhatsapp":
      return s.whatsapp ? { ...s, whatsapp: { ...s.whatsapp, ...a.patch } } : s;
    case "setWaParam": {
      if (!s.whatsapp) return s;
      const cur = s.whatsapp.params[a.index] ?? { field: "", fallback: "" };
      return { ...s, whatsapp: { ...s.whatsapp, params: { ...s.whatsapp.params, [a.index]: { ...cur, ...a.patch } } } };
    }
    case "waUseManual": {
      if (!s.whatsapp) return s;
      // From a chosen template, the hand form starts from what Meta approved (name, language, texts).
      const m = s.whatsapp.meta;
      const seeded = s.whatsapp.mode === "meta" && m && m.parameter_format === "POSITIONAL" && !m.header_var;
      return {
        ...s,
        whatsapp: {
          ...s.whatsapp,
          mode: "manual",
          manualExplicit: true,
          ...(seeded && !s.whatsapp.name ? { name: m.name, language: m.language, body: m.body_text, header: m.header_text ?? "" } : {}),
        },
      };
    }
    case "waUseMeta":
      return s.whatsapp ? { ...s, whatsapp: { ...s.whatsapp, mode: "meta" } } : s;
    case "waPickTemplate":
      return s.whatsapp ? { ...s, whatsapp: pickTemplate(s.whatsapp, a.view) } : s;
    case "waRefreshPick": {
      // The catalog loaded: a saved pick gets Meta's examples/status. A pick whose structure changed
      // is NOT silently re-mapped: it keeps the saved snapshot until the owner picks it again.
      const w = s.whatsapp;
      if (!w || !w.meta || w.meta.id !== a.view.id) return s;
      const fresh = pickFromView(a.view);
      if (fresh.structure_hash !== w.meta.structure_hash) return { ...s, whatsapp: { ...w, meta: { ...w.meta, status: fresh.status, category: fresh.category } } };
      return { ...s, whatsapp: { ...w, meta: fresh } };
    }
    case "setWaHeaderParam":
      return s.whatsapp ? { ...s, whatsapp: { ...s.whatsapp, headerParam: { ...s.whatsapp.headerParam, ...a.patch } } } : s;
    case "setWaButtonAction": {
      if (!s.whatsapp) return s;
      const next = [...s.whatsapp.buttonActions];
      next[a.index] = a.action;
      return { ...s, whatsapp: { ...s.whatsapp, buttonActions: next } };
    }

    case "applyPreset": {
      if (s.mode === "edit") return s;
      const p = a.preset;
      const sc = scheduleFromAnchor(a.anchor);
      const params: Record<number, WaParam> = {};
      for (const bp of p.whatsapp.body_params) params[bp.index] = { field: bp.field, fallback: bp.fallback ?? "" };
      return {
        ...s,
        kind: "scheduled",
        eventType: a.anchor.type,
        schedule: {
          ...sc,
          ...splitOffset(p.schedule.offset_minutes),
          skipIfCreatedAfterFire: p.schedule.skip_if_created_after_fire,
          quietHours: p.schedule.quiet_hours ? { ...p.schedule.quiet_hours } : null,
        },
        filters: {},
        fields: [...p.fields],
        whatsapp: emptyWhatsapp("meta", p.whatsapp.language, { params, quickReplies: p.whatsapp.quick_reply_payloads }),
        templateKey: p.key,
        name: p.name,
        nameTouched: true,
        step: 1,
        reach: 1,
        lastTest: null,
      };
    }
    case "setName":
      return { ...s, name: a.name, nameTouched: true };
    case "goTo":
      return stepAtOrBefore(a.step, s.reach) && stepsFor(s).includes(a.step) ? { ...s, step: a.step } : s;
    case "next": {
      if (s.step === 5 || !canAdvance(s.step, s).ok) return s;
      const step = nextStep(s);
      return { ...s, step, reach: stepAtOrBefore(s.reach, step) ? step : s.reach };
    }
    case "back":
      return { ...s, step: prevStep(s) };
    case "testDone":
      return { ...s, lastTest: { delivery: a.delivery, key: a.key } };
    case "loadTrigger": {
      const t = a.trigger;
      const scheduled = t.kind === "scheduled" && !!t.schedule;
      return {
        ...s,
        mode: "edit",
        triggerId: t.id,
        reach: 5,
        kind: scheduled ? "scheduled" : "event",
        eventType: scheduled ? (t.payload_type ?? a.anchor?.type ?? null) : t.event_type,
        schedule:
          scheduled && t.schedule
            ? {
                anchor: t.schedule.anchor,
                direction: a.anchor?.direction ?? (t.schedule.offset_minutes < 0 ? "before" : "after"),
                ...splitOffset(t.schedule.offset_minutes),
                skipIfCreatedAfterFire: t.schedule.skip_if_created_after_fire,
                quietHours: t.schedule.quiet_hours,
              }
            : null,
        filters: asFilters(t.filters),
        destinationId: t.destination_id ?? DIRECT_REMINDER,
        destinationName: t.destination_id == null ? "WhatsApp de MAI" : a.destinationName ?? null,
        fields: [...t.fields],
        whatsapp: t.whatsapp_template ? waFromTemplate(t.whatsapp_template) : null,
        templateKey: t.template_key ?? null,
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
    case 1: {
      if (!s.eventType) return { ok: false, reason: REASON.event };
      if (s.kind !== "scheduled") return { ok: true };
      if (!s.schedule) return { ok: false, reason: REASON.event };
      const off = offsetMinutes(s.schedule);
      if (off === null || Math.abs(off) < 5 || Math.abs(off) > 7 * 1440) return { ok: false, reason: REASON.amount };
      const q = s.schedule.quietHours;
      if (q && (!/^\d{2}:\d{2}$/.test(q.start) || !/^\d{2}:\d{2}$/.test(q.end) || q.start === q.end)) return { ok: false, reason: REASON.quiet };
      return { ok: true };
    }
    case 2:
      return { ok: true };
    case 3:
      if (s.destinationId === DIRECT_REMINDER && (s.kind !== "scheduled" || !offersWhatsapp(s.eventType))) return { ok: false, reason: REASON.destination };
      return s.destinationId ? { ok: true } : { ok: false, reason: REASON.destination };
    case 4:
      return s.fields.length > 0 ? { ok: true } : { ok: false, reason: REASON.fields };
    case 6:
      if (s.destinationId === DIRECT_REMINDER && !s.whatsapp) return { ok: false, reason: "Elige una plantilla de WhatsApp para el envío directo." };
      return !s.whatsapp || !offersWhatsapp(s.eventType) ? { ok: true } : checkWhatsapp(s.whatsapp);
    case 5: {
      const n = s.name.trim().length;
      return n >= 1 && n <= NAME_MAX ? { ok: true } : { ok: false, reason: REASON.name };
    }
  }
}

/** The first step that blocks saving, or null when everything is ready. */
export function firstBlockingStep(s: StepperState): { step: StepId; reason: string } | null {
  for (const step of stepsFor(s)) {
    const c = canAdvance(step, s);
    if (!c.ok) return { step, reason: c.reason };
  }
  return null;
}

/** The template to send, or null (no message / not offered for this trigger). */
export function activeTemplate(s: Pick<StepperState, "whatsapp" | "eventType">): WhatsappTemplate | null {
  return s.whatsapp && offersWhatsapp(s.eventType) ? toWhatsappTemplate(s.whatsapp) : null;
}

/** What the unsaved trigger is, for the preview and the test send. */
export function toUnsaved(s: StepperState): UnsavedTrigger {
  const base = { fields: [...s.fields], filters: cleanFilters(s.filters), whatsapp_template: activeTemplate(s) };
  if (s.kind === "scheduled" && s.schedule) {
    const sch = toSchedule(s.schedule);
    return sch ? { kind: "scheduled", schedule: sch, ...base } : { kind: "scheduled", ...base };
  }
  return { event_type: s.eventType ?? "", ...base };
}

/** Identity of what a test send covers. */
export function testKey(s: Pick<StepperState, "destinationId" | "eventType" | "fields"> & Partial<Pick<StepperState, "schedule" | "whatsapp" | "kind">>): string {
  const wa = s.whatsapp && offersWhatsapp(s.eventType) ? toWhatsappTemplate(s.whatsapp) : null;
  const sch = s.kind === "scheduled" && s.schedule ? toSchedule(s.schedule) : null;
  const base: unknown[] = [s.destinationId, s.eventType, [...s.fields].sort()];
  if (sch || wa) base.push(sch, wa);
  return JSON.stringify(base);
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
  const common = {
    name: s.name.trim(),
    destination_id: s.destinationId === DIRECT_REMINDER ? null : s.destinationId ?? "",
    fields: [...s.fields],
    filters: cleanFilters(s.filters),
    enabled: true,
  };
  const wa = activeTemplate(s);
  if (s.kind === "scheduled" && s.schedule) {
    return {
      ...common,
      kind: "scheduled",
      schedule: toSchedule(s.schedule) ?? undefined,
      ...(wa ? { whatsapp_template: wa } : {}),
      ...(s.templateKey ? { template_key: s.templateKey } : {}),
    };
  }
  return { ...common, event_type: s.eventType ?? "", ...(wa ? { whatsapp_template: wa } : {}) };
}

/** PATCH body: never `event_type` (fixed for a trigger's life) nor `enabled`; `filters: {}` clears.
 *  hooks-3: scheduled → `schedule`; appointment triggers → `whatsapp_template` (null removes it). */
export function toUpdateInput(s: StepperState): {
  name: string;
  destination_id: string | null;
  fields: string[];
  filters: TriggerFilters;
  schedule?: Schedule;
  whatsapp_template?: WhatsappTemplate | null;
} {
  const out: ReturnType<typeof toUpdateInput> = {
    name: s.name.trim(),
    destination_id: s.destinationId === DIRECT_REMINDER ? null : s.destinationId ?? "",
    fields: [...s.fields],
    filters: cleanFilters(s.filters),
  };
  if (s.kind === "scheduled" && s.schedule) {
    const sch = toSchedule(s.schedule);
    if (sch) out.schedule = sch;
  }
  if (offersWhatsapp(s.eventType)) out.whatsapp_template = activeTemplate(s);
  return out;
}

/** Which step a server refusal is about, so the UI can offer to jump back there. */
export function stepForServerError(message: string): StepId | null {
  if (/nombre de la plantilla|plantilla|whatsapp|variable|bot[oó]n|\{\{/i.test(message)) return WA_STEP;
  if (/nombre/i.test(message)) return 5;
  if (/filtro|canal|servicio|profesional|sede/i.test(message)) return 2;
  if (/dato/i.test(message)) return 4;
  if (/destino/i.test(message)) return 3;
  if (/evento|momento|minutos|silencio|tiempo/i.test(message)) return 1;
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
