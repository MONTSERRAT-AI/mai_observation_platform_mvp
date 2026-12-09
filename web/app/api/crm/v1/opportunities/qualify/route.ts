import { authenticateCrm } from "@/lib/crmApi";
import { readJsonBody, toolResponse } from "@/lib/toolHttp";
import { qualifyOpportunityTool } from "@worker/tools/crm/qualify.js";

/**
 * POST /api/crm/v1/opportunities/qualify   [pipeline.write]
 *
 * THE BOT QUALIFIES. The n8n agent marks the CURRENT conversation's sale as qualified, with the
 * evidence it gathered — WHAT service the customer wants and WHEN (a day or a near range like
 * "hoy" / "mañana" / "el sábado" / "esta semana"; vague timing does not qualify). The decision is
 * the bot's; this records it through the SAME PL-1 engine the Setter's UI uses (actor = bot), so a
 * person can still correct it in the pipeline board.
 *
 * Identity is channel-blind and id-free, exactly like the other machine endpoints: the token
 * (Bearer) + X-Workflow-Ref fix the tenant + client; `conversation_ref` (+ optional `identities`)
 * resolves the conversation and its contact (the sender). The caller NEVER sends a tenant, client,
 * contact or opportunity id. Naturally idempotent: a repeat writes no event and never overwrites
 * earlier evidence. Fail-safe — it only ever touches opportunities, never messages or bookings.
 */
export const dynamic = "force-dynamic";

// saas-3.1: a thin adapter — the logic is qualifyOpportunityTool (src/tools), shared with the engine.
export async function POST(req: Request): Promise<Response> {
  // Bearer + SHA-256 token, the `pipeline.write` capability gate, X-Workflow-Ref → client
  // resolution (foreign ref → 404), and the CRM module gate (off / default client → 403) — all
  // here. A token without `pipeline.write` is refused with the same 401 as a bad token.
  const auth = await authenticateCrm(req, "pipeline.write");
  if (!auth.ok) return auth.response;
  return toolResponse(await qualifyOpportunityTool(auth.auth, { body: await readJsonBody(req) }));
}
