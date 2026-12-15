import { authenticateCrm } from "@/lib/crmApi";
import { toolResponse } from "@/lib/toolHttp";
import { lookupContactTool } from "@worker/tools/crm/lookup.js";

/**
 * GET /api/crm/v1/contacts/lookup?phone=&email=&external_id=   [crm.read]
 *
 * Read-only identity resolution (C-2 model): the query value is normalized (E.164 phone
 * / lowercased email / opaque external) before lookup. Creates NOTHING — a 404 lets an
 * agent ask "do we know this person?" and branch to upsert. Channel-blind.
 */
export const dynamic = "force-dynamic";

// saas-3.1: a thin adapter — the logic is lookupContactTool (src/tools), shared with the engine.
export async function GET(req: Request): Promise<Response> {
  const auth = await authenticateCrm(req, "crm.read");
  if (!auth.ok) return auth.response;
  const p = new URL(req.url).searchParams;
  return toolResponse(
    await lookupContactTool(auth.auth, {
      phone: p.get("phone"), email: p.get("email"), external_id: p.get("external_id"), compact: p.get("compact"), tz: p.get("tz"), locale: p.get("locale"),
    }),
  );
}
