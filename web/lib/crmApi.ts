import "server-only";
import { authenticateHandoffRequest } from "@/lib/handoffApi";
import type { Capability } from "@worker/db/repositories/handoffTokens.js";
import { parseWorkflowRef } from "@worker/scheduling/workflowRef.js";
import { resolveWorkflowForConnection } from "@worker/db/repositories/workflows.js";
import { isClientModuleEnabled } from "@worker/db/repositories/clientModules.js";
import { resolveContactTarget as resolveContactTargetTool } from "@worker/tools/crm/contacts.js";
import { toolFailureResponse } from "@/lib/toolHttp";

/**
 * Shared auth + scope for the n8n-facing CRM API (app/api/crm/v1/*). saas-3.1: the contact
 * projections, consent and by-identity resolution moved to src/tools/crm/contacts.ts (re-exported
 * below); this file keeps only the HTTP side.
 * MACHINE-only: Bearer token + an X-Workflow-Ref header — the SAME chain as the
 * scheduling API, so a token can only ever touch the ONE client its workflow ref
 * resolves to. tenant_id and client_id are NEVER accepted from the request. The
 * capability (crm.read | crm.write) is enforced in the chokepoint BEFORE scope, so a
 * token without it is refused with the identical 401 (indistinguishable from a bad
 * token). CHANNEL-BLIND: nothing here names a channel; identities are phone/email/
 * external as C-2 defined them.
 */

export interface CrmAuth {
  tenantId: string;
  connectionId: string;
  tokenId: string;
  workflowRef: string;
  /** The workflow's owning client — the ONLY client this request may touch. */
  clientId: string;
}
export type CrmAuthResult = { ok: true; auth: CrmAuth } | { ok: false; response: Response };

/** The one machine error shape: { error: { code, message } }. `message` is
 *  human-readable because the agent paraphrases it to a customer; never leak internals. */
export function crmError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

/**
 * Authenticate + capability-check + resolve the CRM scope. Failure modes mirror the
 * scheduling API exactly (byte-identical bodies where they overlap):
 *  - no/invalid/revoked token, OR a token WITHOUT `capability` → the handoff 401.
 *  - X-Workflow-Ref missing/blank → 400 workflow_ref_required.
 *  - unknown/wrong-connection/wrong-tenant workflow → 404 not_found.
 *  - workflow on the default client, or the crm module disabled → 403 module_disabled.
 */
export async function authenticateCrm(req: Request, capability: Capability): Promise<CrmAuthResult> {
  const result = await authenticateHandoffRequest(req, capability);
  if (!result.ok) return { ok: false, response: result.response };
  const { tenantId, connectionId, tokenId } = result.auth;

  const workflowRef = parseWorkflowRef(req.headers.get("x-workflow-ref"));
  if (!workflowRef) return { ok: false, response: crmError(400, "workflow_ref_required", "X-Workflow-Ref header is required.") };

  const wf = await resolveWorkflowForConnection(tenantId, connectionId, workflowRef);
  if (!wf) return { ok: false, response: crmError(404, "not_found", "Workflow not found.") };
  // Default client can't have modules; a non-default client must have crm enabled. Both
  // surface as module_disabled (the workflow DOES belong to the token — not a 404).
  if (wf.client_is_default || !(await isClientModuleEnabled(tenantId, wf.client_id, "crm"))) {
    return { ok: false, response: crmError(403, "module_disabled", "CRM module is disabled for this client.") };
  }
  return { ok: true, auth: { tenantId, connectionId, tokenId, workflowRef: wf.n8n_workflow_id, clientId: wf.client_id } };
}

/** The Idempotency-Key header (optional for CRM writes), trimmed, or null. */
export function idempotencyKey(req: Request): string | null {
  const v = (req.headers.get("idempotency-key") ?? "").trim();
  return v.length > 0 ? v : null;
}

// saas-3.1: the shared contact logic lives in the tool layer.
export {
  BY_IDENTITY,
  recordAutomationActivity,
  applyConsentAsAutomation,
  toCompactContact,
  loadMachineContact,
  loadEnrichmentContact,
  projectContact,
  type MachineContact,
  type CompactContact,
  type ContactLabelOpts,
  type EnrichmentContact,
} from "@worker/tools/crm/contacts.js";

/** §1 by-identity contact target (see src/tools/crm/contacts.ts), with the refusal as a Response. */
export async function resolveContactTarget(
  auth: CrmAuth,
  pathId: string,
  identity: { phone?: string | null; email?: string | null; externalId?: string | null },
): Promise<{ ok: true; contactId: string } | { ok: false; response: Response }> {
  const r = await resolveContactTargetTool(auth, pathId, identity);
  return r.ok ? r : { ok: false, response: toolFailureResponse(r) };
}
