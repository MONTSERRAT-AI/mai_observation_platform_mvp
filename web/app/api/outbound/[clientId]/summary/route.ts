import { summarize } from "@worker/db/repositories/outbound.js";
import { json, withOutboundAccess } from "@/lib/outboundApi";

/**
 * GET /api/outbound/{clientId}/summary — per trigger and per destination: the last delivery (time +
 * status), the 7-day count / success rate and `failed_24h` (failed/expired or waiting for a retry,
 * created in the last 24 h). REAL deliveries only (tests excluded).
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: false }, async (ctx) => {
    const view = (rows: Awaited<ReturnType<typeof summarize>>) =>
      rows.map((r) => ({
        id: r.id,
        last_delivery_at: r.last_delivery_at ? new Date(r.last_delivery_at).toISOString() : null,
        last_status: r.last_status,
        total_7d: r.total_7d,
        succeeded_7d: r.succeeded_7d,
        failed_7d: r.failed_7d,
        failed_24h: r.failed_24h,
        success_rate_7d: r.succeeded_7d + r.failed_7d > 0 ? Math.round((r.succeeded_7d / (r.succeeded_7d + r.failed_7d)) * 1000) / 1000 : null,
      }));
    const [triggers, destinations] = await Promise.all([summarize(ctx.tenantId, ctx.clientId, "trigger"), summarize(ctx.tenantId, ctx.clientId, "destination")]);
    return json({ triggers: view(triggers), destinations: view(destinations) });
  });
}
