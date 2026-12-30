import { listDeliveries, type DeliveryStatus } from "@worker/db/repositories/outbound.js";
import { deliveryView } from "@worker/outbound/service.js";
import { parsePublicId } from "@worker/outbound/constants.js";
import { json, uuidParam, withOutboundAccess } from "@/lib/outboundApi";

/**
 * GET /api/outbound/{clientId}/deliveries?status=&trigger_id=&destination_id=&from=&to=&include_tests=1|only&limit=&cursor=
 * Newest first, keyset-paginated: pass the response's `next_cursor` as `cursor`. Real deliveries
 * only unless include_tests=1 (real + tests) or include_tests=only (tests only).
 * status=retrying is virtual: pending/sending after at least one attempt.
 * Rows carry trigger_name / destination_name (kept after deletion), never the payload.
 */
export const dynamic = "force-dynamic";

const STATUSES: readonly DeliveryStatus[] = ["pending", "sending", "succeeded", "failed", "expired", "cancelled", "unconfirmed"];

const CURSOR_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function parseCursor(raw: string | null): { createdAt: string; id: string } | null | "bad" {
  if (!raw) return null;
  try {
    const [ts, id] = Buffer.from(raw, "base64url").toString("utf8").split("|");
    const uuid = parsePublicId("dlv", id ?? "");
    return !CURSOR_TS.test(ts ?? "") || !uuid ? "bad" : { createdAt: ts, id: uuid };
  } catch {
    return "bad";
  }
}

const date = (v: string | null) => (v && !Number.isNaN(new Date(v).getTime()) ? new Date(v) : undefined);

export async function GET(req: Request, { params }: { params: Promise<{ clientId: string }> }): Promise<Response> {
  const { clientId } = await params;
  return withOutboundAccess(req, clientId, { mutation: false }, async (ctx) => {
    const sp = new URL(req.url).searchParams;
    const status = sp.get("status");
    const retrying = status === "retrying";
    if (status && !retrying && !STATUSES.includes(status as DeliveryStatus)) return json({ error: "Estado no válido." }, 400);
    const cursor = parseCursor(sp.get("cursor"));
    if (cursor === "bad") return json({ error: "Cursor no válido." }, 400);
    const limit = Math.min(Math.max(Number(sp.get("limit")) || 50, 1), 200);
    const trig = sp.get("trigger_id");
    const dest = sp.get("destination_id");
    const rows = await listDeliveries(ctx.tenantId, ctx.clientId, {
      status: retrying ? undefined : (status as DeliveryStatus) || undefined,
      retrying,
      triggerId: trig ? (uuidParam(trig) ?? "00000000-0000-0000-0000-000000000000") : undefined,
      destinationId: dest ? (uuidParam(dest) ?? "00000000-0000-0000-0000-000000000000") : undefined,
      from: date(sp.get("from")),
      to: date(sp.get("to")),
      includeTests: sp.get("include_tests") === "1",
      onlyTests: sp.get("include_tests") === "only",
      before: cursor ?? undefined,
      limit,
    });
    const last = rows[rows.length - 1];
    const next = rows.length === limit && last ? Buffer.from(`${last.cursor_ts}|${last.id}`, "utf8").toString("base64url") : null;
    return json({ deliveries: rows.map(deliveryView), next_cursor: next });
  });
}
