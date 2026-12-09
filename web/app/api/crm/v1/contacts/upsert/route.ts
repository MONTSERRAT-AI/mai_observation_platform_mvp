import { authenticateCrm } from "@/lib/crmApi";
import { readJsonBody, toolResponse } from "@/lib/toolHttp";
import { upsertContactTool } from "@worker/tools/crm/upsert.js";

/**
 * POST /api/crm/v1/contacts/upsert   [crm.write]
 *
 * The ONE path that may create a contact — through C-2's resolveContactByIdentity
 * chokepoint (normalizes phone/email/external so the same person can't fork into two
 * contacts; records duplicate candidates rather than silently merging). Profile fields
 * are FILL-EMPTY (a non-empty name is never overwritten with a worse one); consent, when
 * supplied, OVERWRITES (an explicit opt-out must stick). Naturally idempotent — resolving
 * the same identity returns the same contact — and it still accepts an Idempotency-Key.
 * Channel-blind: identities are phone/email/external; `source_label` is just a free label.
 */
export const dynamic = "force-dynamic";

// saas-3.1: a thin adapter — the logic is upsertContactTool (src/tools), shared with the engine.
export async function POST(req: Request): Promise<Response> {
  const auth = await authenticateCrm(req, "crm.write");
  if (!auth.ok) return auth.response;
  return toolResponse(await upsertContactTool(auth.auth, { body: await readJsonBody(req) }));
}
