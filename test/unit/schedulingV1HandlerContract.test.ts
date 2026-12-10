import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * SOURCE-LEVEL CONTRACT TEST (no HTTP, no DB). The v1 route handlers use
 * server-only + `@/`/`@worker/` aliases and can't be invoked from the root
 * runner, so the REAL security semantics are proven by the PostgreSQL
 * machineScope + domain gate tests. THIS guards the wiring those can't reach:
 *  - every handler calls authenticateScheduling BEFORE it reads body/query, so a
 *    request without valid credentials never gets body/query validation errors;
 *  - every data route propagates the RESOLVED scope (auth.auth.clientId /
 *    auth.auth.workflowRef) instead of trusting the request.
 * It is a wiring/order regression guard — NOT a claim that it executes the routes.
 */

const v1 = fileURLToPath(new URL('../../web/app/api/scheduling/v1/', import.meta.url));
const read = (rel: string): string => readFileSync(`${v1}${rel}`, 'utf8');

/**
 * saas-3.1: the bot's tool routes are thin adapters over src/tools — the route authenticates and
 * passes the RESOLVED scope (auth.auth) to its tool, which holds the logic and only ever reads that
 * scope (`scope.clientId`, `scope.workflowRef`). `logic(route)` is that tool function's source.
 */
const TOOL: Record<string, [file: string, fn: string, logicFrom?: string]> = {
  'services/route.ts': ['scheduling/services.ts', 'servicesTool'],
  'staff/route.ts': ['scheduling/staff.ts', 'staffTool'],
  'staff/status/route.ts': ['scheduling/staffStatus.ts', 'staffStatusTool'],
  'availability/route.ts': ['scheduling/availability.ts', 'availabilityTool'],
  'appointments/route.ts#GET': ['scheduling/appointments.ts', 'listAppointmentsTool'],
  'appointments/route.ts#POST': ['scheduling/appointments.ts', 'createAppointmentTool'],
  'appointments/[id]/cancel/route.ts': ['scheduling/changes.ts', 'cancelAppointmentTool'],
  'appointments/[id]/reschedule/route.ts': ['scheduling/changes.ts', 'rescheduleAppointmentTool'],
  // saas-3.4-0: the reminder's «Confirmo» moved too (the engine confirms through the same function).
  // The route calls confirmFromN8nTool (confirm, or defer to the engine while the bridge is active);
  // the confirmation logic checked below is validateConfirmInput + confirmAppointmentTool.
  'appointments/[id]/confirm/route.ts': ['scheduling/confirm.ts', 'confirmFromN8nTool', 'function validateConfirmInput('],
};
function logic(key: string): string {
  const [file, fn, logicFrom] = TOOL[key];
  const src = readFileSync(fileURLToPath(new URL(`../../src/tools/${file}`, import.meta.url)), 'utf8');
  assert.ok(src.includes(`export async function ${fn}(`), `${file}: ${fn} exists`);
  if (logicFrom) {
    const from = src.indexOf(logicFrom);
    assert.ok(from >= 0, `${file}: ${logicFrom} exists`);
    return src.slice(from);
  }
  const start = src.indexOf(`export async function ${fn}(`);
  const end = src.indexOf('\nexport ', start + 1);
  return src.slice(start, end < 0 ? undefined : end);
}
function assertLogicContains(key: string, needle: string): void {
  assert.ok(logic(key).includes(needle), `${TOOL[key][1]}: expected to contain ${JSON.stringify(needle)}`);
}
function assertLogicBefore(key: string, a: string, b: string): void {
  const src = logic(key);
  const ia = src.indexOf(a);
  const ib = src.indexOf(b);
  assert.ok(ia >= 0, `${TOOL[key][1]}: expected ${JSON.stringify(a)}`);
  assert.ok(ib >= 0, `${TOOL[key][1]}: expected ${JSON.stringify(b)}`);
  assert.ok(ia < ib, `${TOOL[key][1]}: ${JSON.stringify(a)} must precede ${JSON.stringify(b)}`);
}

test('each tool route hands its tool the RESOLVED scope (auth.auth), never request data', () => {
  for (const [key, [, fn]] of Object.entries(TOOL)) {
    assertContains(key.split('#')[0], `${fn}(auth.auth, `);
  }
});

/** Per-handler segments (one per `export async function GET/POST`). */
function handlerSegments(src: string): string[] {
  return src.split(/export async function /).slice(1);
}

const INPUT_TOKENS = ['req.json(', 'req.url', '.searchParams'];

/** In every handler that reads body/query, authenticateScheduling must come first. */
function assertAuthBeforeInput(rel: string): void {
  for (const seg of handlerSegments(read(rel))) {
    const auth = seg.indexOf('authenticateScheduling(');
    assert.ok(auth >= 0, `${rel}: a handler is missing authenticateScheduling`);
    for (const tok of INPUT_TOKENS) {
      const i = seg.indexOf(tok);
      if (i >= 0) assert.ok(auth < i, `${rel}: authenticateScheduling must precede ${JSON.stringify(tok)}`);
    }
  }
}

function assertContains(rel: string, needle: string): void {
  assert.ok(read(rel).includes(needle), `${rel}: expected to contain ${JSON.stringify(needle)}`);
}

const ALL = [
  'sites/route.ts',
  'services/route.ts',
  'staff/route.ts',
  'staff/status/route.ts',
  'availability/route.ts',
  'appointments/route.ts',
  'appointments/[id]/cancel/route.ts',
  'appointments/[id]/confirm/route.ts',
  'appointments/[id]/complete/route.ts',
  'appointments/[id]/no-show/route.ts',
  'appointments/[id]/reschedule/route.ts',
  'appointments/[id]/review-link/route.ts',
];

test('every v1 handler authenticates before reading body/query', () => {
  for (const rel of ALL) assertAuthBeforeInput(rel);
});

test('sites lists ONLY the resolved client', () => {
  assertContains('sites/route.ts', 'clientId: auth.auth.clientId');
});

test('services/staff/availability resolve the site as OWNED by the client', () => {
  for (const rel of ['services/route.ts', 'staff/route.ts', 'availability/route.ts', 'staff/status/route.ts']) {
    assertLogicContains(rel, 'resolveOwnedSite(scope');
  }
});

test('appointments GET forces the client filter; POST pins scope + uses header workflowRef, never a body field', () => {
  const rel = 'appointments/route.ts';
  assertLogicContains(`${rel}#GET`, 'clientId: scope.clientId, // MANDATORY'); // GET mandatory filter
  assertLogicContains(`${rel}#POST`, 'scopeClientId: scope.clientId'); // POST scope
  assertLogicContains(`${rel}#POST`, 'workflowRef: scope.workflowRef'); // POST provenance = the scope (header)
  // No BODY provenance: neither a schema field nor a read of it (a prose comment
  // mentioning the removed field is fine — we check the code shapes precisely).
  const tool = readFileSync(fileURLToPath(new URL('../../src/tools/scheduling/appointments.ts', import.meta.url)), 'utf8');
  for (const src of [read(rel), tool]) {
    assert.ok(!src.includes('workflow_ref:'), 'not a zod schema field');
    assert.ok(!src.includes('.workflow_ref'), 'not read off the parsed body');
  }
});

test('every transition/reschedule route pins scopeClientId to the resolved client', () => {
  for (const rel of [
    'appointments/[id]/complete/route.ts',
    'appointments/[id]/no-show/route.ts',
  ]) {
    assertContains(rel, 'scopeClientId: auth.auth.clientId');
  }
  for (const key of ['appointments/[id]/cancel/route.ts', 'appointments/[id]/reschedule/route.ts', 'appointments/[id]/confirm/route.ts']) {
    assertLogicContains(key, 'scopeClientId: scope.clientId');
  }
});

/** Assert `a` precedes `b` in the source (both must be present). */
function assertBefore(rel: string, a: string, b: string): void {
  const src = read(rel);
  const ia = src.indexOf(a);
  const ib = src.indexOf(b);
  assert.ok(ia >= 0, `${rel}: expected ${JSON.stringify(a)}`);
  assert.ok(ib >= 0, `${rel}: expected ${JSON.stringify(b)}`);
  assert.ok(ia < ib, `${rel}: ${JSON.stringify(a)} must precede ${JSON.stringify(b)}`);
}

test('confirm/complete/no-show validate the id (isUuid) BEFORE calling the domain', () => {
  // These have no semantic alternative, so the id must still be a UUID validated up front.
  assertLogicBefore('appointments/[id]/confirm/route.ts', 'isUuid(input.appointmentId)', 'transitionStatus(');
  assertBefore('appointments/[id]/complete/route.ts', 'isUuid(id)', 'transitionStatus(');
  assertBefore('appointments/[id]/no-show/route.ts', 'isUuid(id)', 'transitionStatus(');
});

test('saas-3.4-0: the n8n /confirm validates first, then either defers (bridge) or runs the shared confirmation', () => {
  const src = readFileSync(fileURLToPath(new URL('../../src/tools/scheduling/confirm.ts', import.meta.url)), 'utf8');
  const fn = src.slice(src.indexOf('export async function confirmFromN8nTool('));
  const iv = fn.indexOf('validateConfirmInput(input)');
  const ir = fn.indexOf('assistantRoutingForNamespace(scope.tenantId, scope.workflowRef)');
  const id = fn.indexOf('recordReminderTap(scope, input.appointmentId)');
  const ic = fn.indexOf('return confirmAppointmentTool(scope, input)');
  assert.ok(iv >= 0 && ir > iv && id > ir && ic > id, 'validate → routing → defer | confirm');
  // the engine's entry never defers
  const engine = src.slice(src.indexOf('export async function confirmAppointmentTool('), src.indexOf('export const DEFERRED_TO_ASSISTANT'));
  assert.ok(!engine.includes('assistantRoutingFor') && !engine.includes('recordReminderTap'), 'confirmAppointmentTool always confirms');
});

test('review-link validates the id, pins the client and only links COMPLETED appointments', () => {
  const rel = 'appointments/[id]/review-link/route.ts';
  assertContains(rel, 'authenticateScheduling(req, "scheduling.write")');
  assertBefore(rel, 'isUuid(id)', 'getAppointmentById(');
  assertContains(rel, 'appt.client_id !== clientId');
  assertBefore(rel, 'appt.client_id !== clientId', 'ensureReviewRequest(');
  assertBefore(rel, 'appt.status !== "completed"', 'ensureReviewRequest(');
  assertContains(rel, 'ensureReviewRequest(tenantId, clientId, id)');
});

test('cancel and reschedule resolve the appointment target (UUID or by-time) BEFORE the domain', () => {
  // E-1 §3: the id may be a UUID OR `by-time` (identity+day+time in the body), so the
  // target is resolved (and its failure returned) before any mutation.
  for (const [rel, domain] of [
    ['appointments/[id]/cancel/route.ts', 'transitionStatus('],
    ['appointments/[id]/reschedule/route.ts', 'rescheduleAppointment('],
  ] as const) {
    assertLogicBefore(rel, 'resolveAppointmentTarget(', domain);
    assertLogicBefore(rel, 'if (!target.ok) return target;', domain);
  }
});

test('staff/availability resolve service/staff (id OR name) before the engine', () => {
  // E-1: shape + membership + name resolution now live in the shared resolveServiceParam/
  // resolveStaffParam (which enforce the enabled-at-site / active-staff checks), and run
  // before the engine call.
  assertLogicContains('availability/route.ts', 'resolveServiceParam(');
  assertLogicContains('availability/route.ts', 'resolveStaffParam(');
  // prepareAvailability + computeAvailability IS loadAvailability (same reads, same engine).
  assertLogicBefore('availability/route.ts', 'resolveServiceParam(', 'prepareAvailability(');
  assertLogicBefore('availability/route.ts', 'resolveStaffParam(', 'prepareAvailability(');
  assertLogicContains('staff/route.ts', 'resolveServiceParam(');
  assertLogicBefore('staff/route.ts', 'resolveServiceParam(', 'listStaffForService(');
});

// ── C-7 wiring guards (the handler can't run here; guard the source shapes) ──────

test('appointments GET rejects unknown + empty params instead of silently dropping a filter', () => {
  const rel = 'appointments/route.ts';
  // The over-return bug: an unrecognized or empty-valued param used to widen the
  // query to the whole client. Both must now be LOUD 400s.
  assertContains(rel, 'unknown_parameter');
  assertContains(rel, 'empty_parameter');
  // The allowlist gate + the empty-value gate both run BEFORE the list (saas-3.1: the route
  // checks the URL's shape, then calls the tool that lists).
  assertBefore(rel, 'unknown_parameter', 'listAppointmentsTool(');
  assertBefore(rel, 'empty_parameter', 'listAppointmentsTool(');
});

test('appointments GET resolves identity filters through the C-2 spine (never trusts a raw filter)', () => {
  const key = 'appointments/route.ts#GET';
  // phone/email/external_id resolve to a contact-id SET; an empty set → 0 rows.
  assertLogicContains(key, 'findContactIdsByIdentity(');
  assertLogicContains(key, 'contactIds');
  // resolution feeds the mandatory-client list (clientId is still forced).
  assertLogicBefore(key, 'findContactIdsByIdentity(', 'listAppointments(');
  assertLogicContains(key, 'clientId: scope.clientId');
});

test('every appointment-returning route projects the contact identity + staff_name (Task 2 / E-4)', () => {
  // The list builds the contact inline from its join (and passes r.staff_name); the
  // single-appointment routes go through projectSingleAppointment, which resolves the
  // contact card AND the staff name in one lookup each. Either way the caller gets both.
  assertLogicContains('appointments/route.ts#GET', 'primary_identity');
  for (const rel of [
    'appointments/[id]/complete/route.ts',
    'appointments/[id]/no-show/route.ts',
  ]) {
    assertContains(rel, 'projectSingleAppointment(');
  }
  for (const key of ['appointments/[id]/cancel/route.ts', 'appointments/[id]/reschedule/route.ts', 'appointments/[id]/confirm/route.ts']) {
    assertLogicContains(key, 'projectSingleAppointment(scope, result.value');
  }
  // Create also uses it; the list passes the row's staff_name (no per-row lookup).
  assertLogicContains('appointments/route.ts#POST', 'projectSingleAppointment(scope, result.value');
  assertLogicContains('appointments/route.ts#GET', 'r.staff_name');
});
