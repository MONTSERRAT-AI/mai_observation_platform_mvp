/**
 * saas-3.3 — the conversation steps of a client's configuration and THE validator of their order
 * (design saas-1 §8.2, appendix G). The order of the steps is the order in which the bot asks for
 * what is missing; it never forces a question the customer already answered (the core's «responder
 * antes de preguntar» always wins).
 *
 * Version 1 of every client uses the fixed order of today (DEFAULT_STEPS_BARBERIA). Making the order
 * editable is version 2; the model and this validator already support it. Pure, no I/O.
 */

export const STEP_KEYS = [
  'saludo', 'sede', 'servicio', 'profesional', 'fecha_hora', 'nombre', 'confirmacion', 'correo', 'despedida',
] as const;
export type StepKey = (typeof STEP_KEYS)[number];

export interface Step {
  key: StepKey;
  enabled: boolean;
}

/** Always on. `sede` is on top of these when the client has more than one active site. */
export const MANDATORY_STEPS: readonly StepKey[] = ['saludo', 'servicio', 'fecha_hora', 'nombre', 'despedida'];

/**
 * A < B means «A before B». Only ENABLED steps take part. `saludo` before everything and everything
 * before `despedida` are checked separately (they hold for every other step).
 */
export const STEP_PRECEDENCE: ReadonlyArray<readonly [StepKey, StepKey]> = [
  ['sede', 'servicio'],
  ['servicio', 'profesional'],
  ['profesional', 'fecha_hora'],
  ['servicio', 'fecha_hora'],
  ['nombre', 'confirmacion'],
  ['fecha_hora', 'confirmacion'],
  ['correo', 'confirmacion'],
];

export type StepIssue =
  | { code: 'not_a_list' }
  | { code: 'unknown_step'; key: string }
  | { code: 'duplicate_step'; key: StepKey }
  | { code: 'missing_step'; key: StepKey }
  | { code: 'mandatory_off'; key: StepKey }
  | { code: 'order'; before: StepKey; after: StepKey };

export type StepsValidation = { ok: true } | { ok: false; issues: StepIssue[] };

export const STEP_ISSUE_TEXT: Record<StepIssue['code'], string> = {
  not_a_list: 'Los pasos deben ser una lista.',
  unknown_step: 'Hay un paso que no existe.',
  duplicate_step: 'Un paso aparece dos veces.',
  missing_step: 'Falta un paso en la lista (apagado también cuenta: debe estar).',
  mandatory_off: 'Un paso obligatorio está apagado.',
  order: 'Un paso está antes de otro que debe ir primero.',
};

/**
 * Validates a list of steps. Every one of the nine keys must appear exactly once (on or off). With
 * more than one active site `sede` is mandatory; with one it is automatic (it may be on or off).
 */
export function validateSteps(steps: unknown, opts: { activeSites: number; availabilityFirst?: boolean }): StepsValidation {
  if (!Array.isArray(steps)) return { ok: false, issues: [{ code: 'not_a_list' }] };
  const issues: StepIssue[] = [];
  const seen = new Set<StepKey>();
  const enabledOrder: StepKey[] = [];
  for (const raw of steps as unknown[]) {
    const key = (raw && typeof raw === 'object' ? (raw as { key?: unknown }).key : undefined) as string;
    if (!(STEP_KEYS as readonly string[]).includes(key)) {
      issues.push({ code: 'unknown_step', key: String(key) });
      continue;
    }
    const k = key as StepKey;
    if (seen.has(k)) {
      issues.push({ code: 'duplicate_step', key: k });
      continue;
    }
    seen.add(k);
    if ((raw as { enabled?: unknown }).enabled === true) enabledOrder.push(k);
  }
  for (const k of STEP_KEYS) if (!seen.has(k)) issues.push({ code: 'missing_step', key: k });
  const mandatory = opts.activeSites > 1 ? [...MANDATORY_STEPS, 'sede' as const] : MANDATORY_STEPS;
  for (const k of mandatory) if (seen.has(k) && !enabledOrder.includes(k)) issues.push({ code: 'mandatory_off', key: k });

  const pos = new Map(enabledOrder.map((k, i) => [k, i] as const));
  const before = (a: StepKey, b: StepKey) => {
    const pa = pos.get(a);
    const pb = pos.get(b);
    if (pa !== undefined && pb !== undefined && pa > pb) issues.push({ code: 'order', before: a, after: b });
  };
  for (const k of enabledOrder) {
    if (k !== 'saludo') before('saludo', k);
    if (k !== 'despedida') before(k, 'despedida');
  }
  for (const [a, b] of STEP_PRECEDENCE) {
    if (opts.availabilityFirst && a === 'profesional' && b === 'fecha_hora') before(b, a);
    else before(a, b);
  }
  return issues.length ? { ok: false, issues } : { ok: true };
}

/** Today's order (Gallery's bot): greeting → service → barber preference → day and time → name. */
export const DEFAULT_STEPS_BARBERIA: readonly Step[] = [
  { key: 'saludo', enabled: true },
  { key: 'sede', enabled: false },
  { key: 'servicio', enabled: true },
  { key: 'profesional', enabled: true },
  { key: 'fecha_hora', enabled: true },
  { key: 'nombre', enabled: true },
  { key: 'confirmacion', enabled: false },
  { key: 'correo', enabled: false },
  { key: 'despedida', enabled: true },
];

export function sameSteps(a: readonly Step[], b: readonly Step[]): boolean {
  return a.length === b.length && a.every((s, i) => s.key === b[i].key && s.enabled === b[i].enabled);
}
