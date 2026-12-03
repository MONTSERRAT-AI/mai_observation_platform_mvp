import { buildValueDashboard, valuePeriodParamsFrom } from "@/lib/valueDashboard";

/**
 * GET /api/analytics/{clientId}/value?period=this_month|last_month|YYYY-MM|this_week|last_7|last_30|last_90|custom&from&to
 * — the shared period params of every results screen (the old periodo/desde/hasta still work).
 *
 * The value dashboard for one period — what the page fetches when the period changes.
 * Access is the page's rule (lib/valueDashboard.ts: agency or this client's owner; 401
 * without a session, 404 otherwise), resolved from the SESSION; the payload is aggregates
 * only. Never cached: it is per user and per tenant, and a shared cache could leak it.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  const sp = new URL(req.url).searchParams;
  const result = await buildValueDashboard(
    clientId,
    valuePeriodParamsFrom({ period: sp.get("period"), from: sp.get("from"), to: sp.get("to"), periodo: sp.get("periodo"), desde: sp.get("desde"), hasta: sp.get("hasta") }),
  );
  const headers = { "Cache-Control": "private, no-store" };
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status, headers });
  return Response.json(result.data, { headers });
}
