import { z } from "zod";
import { INVALID_JSON, toolError, toolOk, type JsonBody, type ToolOutcome } from "../outcome.js";
import { formatConversation } from "./conversation.js";
import { alertOnEscalation, type EscalationMailer } from "./escalationAlert.js";
import { resolveWorkflowForConnection } from "../../db/repositories/workflows.js";
import {
  getOrCreateConversation,
  IllegalModeTransitionError,
  ModuleDisabledError,
  transitionMode,
} from "../../db/repositories/handoff.js";

/**
 * escalar_a_humano — POST /api/handoff/v1/escalations. The workflow REQUESTS human handoff for a
 * conversation. A request, not a command:
 *   - mode 'bot'     → transition bot → pending (source 'workflow') → created (audited), plus the
 *                      alert email and (inside transitionMode) the `conversation.escalated` event.
 *   - mode 'pending' → already requested → the current state, no transition/audit.
 *   - mode 'human'   → an agent is already on it → the current state, no transition.
 * We NEVER call transitionMode from 'human' (bot←human is agent-only).
 *
 * Unlike the scheduling/CRM tools this is scoped by the token's CONNECTION, and the workflow comes
 * from the body (`workflow_ref`), as the handoff API has always done: the workflow must be one synced
 * under that connection (else the same not_found for every miss).
 */
export interface HandoffScope {
  tenantId: string;
  /** The n8n connection the caller authenticated as (the handoff token's). */
  connectionId: string;
}

export const EscalationBody = z.object({
  workflow_ref: z.string().min(1),
  conversation_ref: z.string().min(1).max(256),
  reason_code: z.string().optional(),
  detail: z.string().optional(),
});

export interface EscalateInput {
  /** The JSON body (see EscalationBody), or INVALID_JSON. */
  body: JsonBody;
}

export async function escalateToHumanTool(
  scope: HandoffScope,
  input: EscalateInput,
  deps: { sendEmail: EscalationMailer },
): Promise<ToolOutcome> {
  if (input.body === INVALID_JSON) return toolError("unprocessable", "invalid_body", "Request body must be valid JSON.");
  const parsed = EscalationBody.safeParse(input.body);
  if (!parsed.success) {
    return toolError("unprocessable", "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
  }
  const b = parsed.data;

  // A SINGLE not_found for every workflow-scope miss (wrong tenant / connection / unknown ref).
  const wf = await resolveWorkflowForConnection(scope.tenantId, scope.connectionId, b.workflow_ref);
  if (!wf) return toolError("not_found", "not_found", "Workflow not found.");
  const clientId = wf.client_id;

  const conv = await getOrCreateConversation(scope.tenantId, b.workflow_ref, b.conversation_ref);

  // Only 'bot' → 'pending' is a real change. transitionMode is idempotent, so if two escalations
  // race, the loser sees changed:false (already pending).
  if (conv.mode === "bot") {
    try {
      const result = await transitionMode(scope.tenantId, conv.id, "pending", {
        source: "workflow",
        reasonCode: b.reason_code ?? null,
        detail: b.detail ?? null,
        // Race-safe INBOX gate: the client is derived from the scoped workflow (never a body
        // field). Disabled → module_disabled, no escalation.
        inboxGate: { clientId },
      });
      // PHASE 2 §1: the wait is safe — alert the people with inbox access (best-effort, one per
      // escalation, burst rate-limited, never from tests). Only on a real bot→pending transition.
      if (result.changed) {
        await alertOnEscalation(
          {
            tenantId: scope.tenantId,
            clientId,
            conversationId: result.conversation.id,
            reasonCode: b.reason_code ?? null,
            detail: b.detail ?? null,
          },
          deps.sendEmail,
        );
      }
      return toolOk({ conversation: await formatConversation(result.conversation) }, result.changed);
    } catch (err) {
      // The client's inbox module is off (or was disabled concurrently) → no handoff. The body is
      // the machine module_disabled shape ({ error, module }), not { error: { code, message } }.
      if (err instanceof ModuleDisabledError) return { ok: false, kind: "forbidden", body: { error: "module_disabled", module: "inbox" } };
      // TOCTOU: an agent took (or otherwise changed) the conversation between the mode read above
      // and transitionMode's row lock, so bot→pending is no longer legal. Not an error — the
      // escalation is moot. Re-read and return the current state.
      if (err instanceof IllegalModeTransitionError) {
        const current = await getOrCreateConversation(scope.tenantId, b.workflow_ref, b.conversation_ref);
        return toolOk({ conversation: await formatConversation(current) });
      }
      throw err;
    }
  }

  // Already 'pending' or 'human' → satisfied/moot. The current state, no transition, no audit row.
  return toolOk({ conversation: await formatConversation(conv) });
}
