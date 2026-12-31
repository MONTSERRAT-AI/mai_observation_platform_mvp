import { coreOf, packOf } from './registry.js';
import { parseProfilePayload, type ProfilePayload } from './schema.js';
import { STEP_ISSUE_TEXT, validateSteps, type StepIssue } from './steps.js';

/**
 * saas-3.3 — the check a configuration passes before it can be published (and that the assembly runs
 * again): the payload schema, the step order (appendix G) and what the target core can render. The
 * report is stored with the version (validation_report) and returned to whoever tried to publish.
 */

export interface ValidationReport {
  ok: boolean;
  core_version: string;
  pack_version: string;
  active_sites: number;
  schema: Array<{ path: string; message: string }>;
  steps: Array<StepIssue & { message: string }>;
  core: Array<{ code: string; message: string }>;
}

export type Validated =
  | { ok: true; payload: ProfilePayload; report: ValidationReport }
  | { ok: false; payload: ProfilePayload | null; report: ValidationReport };

export function validateProfile(
  input: unknown,
  opts: { coreVersion: string; packVersion: string; activeSites: number },
): Validated {
  const report: ValidationReport = {
    ok: false, core_version: opts.coreVersion, pack_version: opts.packVersion, active_sites: opts.activeSites,
    schema: [], steps: [], core: [],
  };
  const parsed = parseProfilePayload(input);
  if (!parsed.ok) {
    report.schema = parsed.issues;
    return { ok: false, payload: null, report };
  }
  const pack = packOf(opts.packVersion);
  if (pack.vertical !== parsed.payload.vertical) {
    report.schema.push({ path: 'vertical', message: `El paquete ${opts.packVersion} no es del rubro ${parsed.payload.vertical}.` });
  }
  const steps = validateSteps(parsed.payload.steps, { activeSites: opts.activeSites, availabilityFirst: pack.availabilityFirst });
  if (!steps.ok) report.steps = steps.issues.map((i) => ({ ...i, message: STEP_ISSUE_TEXT[i.code] }));
  report.core = coreOf(opts.coreVersion).support(parsed.payload, { activeSites: opts.activeSites, pack });
  report.ok = report.schema.length === 0 && report.steps.length === 0 && report.core.length === 0;
  return report.ok ? { ok: true, payload: parsed.payload, report } : { ok: false, payload: parsed.payload, report };
}
