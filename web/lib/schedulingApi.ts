import "server-only";
import { authenticateHandoffRequest } from "@/lib/handoffApi";
import type { Capability } from "@worker/db/repositories/handoffTokens.js";
import type { BookingError } from "@worker/scheduling/booking.js";
import { resolveMachineSchedulingScope } from "@worker/scheduling/machineScope.js";
import { parseWorkflowRef } from "@worker/scheduling/workflowRef.js";
import { appointmentFailure, resolveLabels } from "@worker/tools/scheduling/common.js";
import { toolFailureResponse } from "@/lib/toolHttp";

// saas-3.1: the scheduling logic the tools share lives in src/tools/scheduling/common.ts.
export { parseIsoDate, projectSingleAppointment, type AppointmentContact } from "@worker/tools/scheduling/common.js";

/**
 * Shared auth + scope for the n8n-facing scheduling API (app/api/scheduling/v1/*).
 * MACHINE-only: Bearer token + an X-Workflow-Ref header. The chain is:
 *
 *   Bearer token → tenant + n8n connection (handoff token)
 *   → X-Workflow-Ref → the workflow synced under THAT connection
 *   → its client_id → non-default client → scheduling enabled
 *
 * So a token can only ever act on the ONE client its X-Workflow-Ref resolves to;
 * it can never use another connection's workflow or reach another client's
 * sites/appointments/contacts/staff. tenant_id and client_id are NEVER accepted
 * from the request — they are derived here. Routes must NOT re-resolve tenant or
 * client on their own. (saas-3.1: this file is the HTTP side only; the logic the bot's tools share
 * moved to src/tools — see web/lib/toolHttp.ts for the outcome → Response mapping.)
 */

export interface SchedulingAuth {
  tenantId: string;
  connectionId: string;
  tokenId: string;
  /** The n8n workflow id from X-Workflow-Ref (authoritative provenance). */
  workflowRef: string;
  /** The workflow's owning client — the ONLY client this request may touch. */
  clientId: string;
}

export type SchedAuthResult = { ok: true; auth: SchedulingAuth } | { ok: false; response: Response };

/** The one error-body shape: { error: { code, message } }. */
export function schedulingError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

/**
 * THE auth + scope chokepoint. Authenticates FIRST (a request without valid
 * credentials never sees body/query validation), then requires X-Workflow-Ref and
 * resolves the machine scope:
 *  - no/invalid/revoked token, OR a token WITHOUT the required capability → the handoff
 *    401 (indistinguishable; capability is checked in the chokepoint before scope).
 *  - token ok but X-Workflow-Ref missing/blank → 400 workflow_ref_required.
 *  - unknown/wrong-connection/wrong-tenant workflow → 404 not_found (Workflow not found).
 *  - workflow on the default client, or scheduling absent/disabled → 403 module_disabled.
 *
 * `capability` is `scheduling.read` for reads and `scheduling.write` for mutations —
 * declared once per route.
 */
export async function authenticateScheduling(req: Request, capability: Capability): Promise<SchedAuthResult> {
  const result = await authenticateHandoffRequest(req, capability);
  if (!result.ok) return { ok: false, response: result.response };
  const { tenantId, connectionId, tokenId } = result.auth;

  const workflowRef = parseWorkflowRef(req.headers.get("x-workflow-ref"));
  if (!workflowRef) {
    return {
      ok: false,
      response: schedulingError(400, "workflow_ref_required", "X-Workflow-Ref header is required."),
    };
  }

  const scope = await resolveMachineSchedulingScope({ tenantId, connectionId, workflowRef });
  if (!scope.ok) {
    if (scope.reason === "workflow_not_found") {
      return { ok: false, response: schedulingError(404, "not_found", "Workflow not found.") };
    }
    return {
      ok: false,
      response: schedulingError(403, "module_disabled", "Scheduling module is disabled for this client."),
    };
  }

  return { ok: true, auth: { tenantId, connectionId, tokenId, workflowRef: scope.workflowRef, clientId: scope.clientId } };
}

/** A transition's engine error → its Response (confirm / complete / no-show; see appointmentFailure). */
export function appointmentErrorResponse(result: { error: BookingError; message: string }): Response {
  return toolFailureResponse(appointmentFailure(result));
}

/**
 * Resolve the optional `tz` + `locale` query params (C-6) — see resolveLabels. Returns the override
 * tz (or null = the context default) + the resolved locale, or the 400 naming the parameter.
 */
export function resolveLabelParams(req: Request): { ok: true; tzOverride: string | null; locale: string } | { ok: false; response: Response } {
  const p = new URL(req.url).searchParams;
  const r = resolveLabels(p.get("tz"), p.get("locale"));
  return r.ok ? { ok: true, ...r.value } : { ok: false, response: toolFailureResponse(r) };
}

// ── Lightweight in-memory rate limiter (per-process) ───────────────────────────
// Good enough for a single Railway web instance to blunt public-endpoint abuse.
// Documented as best-effort (resets on deploy; not shared across instances).
const buckets = new Map<string, { count: number; resetAt: number }>();

export function checkRateLimit(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (b.count >= limit) return false;
  b.count += 1;
  return true;
}

/** Best-effort client ip for rate-limit keying (behind Railway's proxy). */
export function clientIp(req: Request): string {
  const xf = req.headers.get("x-forwarded-for");
  return (xf?.split(",")[0] ?? "").trim() || req.headers.get("x-real-ip") || "unknown";
}
