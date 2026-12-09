import { authenticateHandoffRequest } from "@/lib/handoffApi";
import { sendEmail } from "@/lib/email";
import { readJsonBody, toolResponse } from "@/lib/toolHttp";
import { escalateToHumanTool } from "@worker/tools/handoff/escalate.js";

/**
 * POST /api/handoff/v1/escalations — the workflow REQUESTS human handoff for a
 * conversation. This is a request, not a command:
 *   - mode 'bot'     → transition bot → pending (source 'workflow') → 201 (audited).
 *   - mode 'pending' → already requested → 200 current state, no transition/audit.
 *   - mode 'human'   → an agent is already on it → 200 current state, no transition.
 *
 * We NEVER call transitionMode from 'human' (bot←human is the only legal edge and it
 * is agent-only), so 'human' is handled at the endpoint without an illegal edge.
 *
 * MACHINE endpoint: Bearer token only; workflow_ref scoped to the token's connection.
 */
// saas-3.1: a thin adapter — the logic is escalateToHumanTool (src/tools), shared with the engine.
// The alert email goes through web/lib/email.ts (the one guarded door to Resend), passed in.
export async function POST(req: Request): Promise<Response> {
  const auth = await authenticateHandoffRequest(req, "handoff");
  if (!auth.ok) return auth.response;
  return toolResponse(await escalateToHumanTool(auth.auth, { body: await readJsonBody(req) }, { sendEmail }));
}
