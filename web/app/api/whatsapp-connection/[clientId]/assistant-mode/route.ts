import { buildAssistantSwitchView, changeAssistantMode } from "@worker/assistant/switch.js";
import { getClientById } from "@worker/db/repositories/clients.js";
import { jsonNoStore, withWhatsappConnectionAccess } from "@/lib/whatsappConnectionAccess";

/**
 * saas-2.6 — who answers the client's WhatsApp (n8n / sombra / MAI). MAI STAFF ONLY: the client's
 * Dueño and every other role get the same 404 as an unknown client (gate: whatsappConnectionAccess).
 *   GET  → the switch card: current mode, last change, options with their prerequisites, history.
 *   POST {to, reason} → change it. The guard rails live in src/assistant/switch.ts (never only here):
 *        a refused change is audited and answered 409 with its reason; back to n8n is always allowed.
 */
export const dynamic = "force-dynamic";

async function view(tenantId: string, clientId: string) {
  const client = await getClientById({ tenantId, clientId });
  return buildAssistantSwitchView(tenantId, clientId, client?.name ?? "este cliente");
}

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withWhatsappConnectionAccess(req, clientId, { mutation: false, staffOnly: true }, async (ctx) =>
    jsonNoStore({ assistant: await view(ctx.tenantId, ctx.clientId) }),
  );
}

export async function POST(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withWhatsappConnectionAccess(req, clientId, { mutation: true, staffOnly: true }, async (ctx, b) => {
    const r = await changeAssistantMode({ tenantId: ctx.tenantId, clientId: ctx.clientId, actorUserId: ctx.actorUserId, to: b.to, reason: b.reason });
    const assistant = await view(ctx.tenantId, ctx.clientId);
    if (r.ok) return jsonNoStore({ changed: r.changed, assistant });
    if (r.code === "refused") return jsonNoStore({ error: r.error, code: r.code, refusal: r.refusal, assistant }, 409);
    return jsonNoStore({ error: r.error, code: r.code }, r.code === "not_found" ? 404 : 422);
  });
}
