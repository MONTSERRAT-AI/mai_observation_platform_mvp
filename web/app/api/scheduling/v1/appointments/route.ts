import { authenticateScheduling, schedulingError } from "@/lib/schedulingApi";
import { readJsonBody, toolResponse } from "@/lib/toolHttp";
import { createAppointmentTool, listAppointmentsTool } from "@worker/tools/scheduling/appointments.js";

/**
 * /api/scheduling/v1/appointments
 *
 * GET  — appointments of the RESOLVED client only (clientId is ALWAYS applied and
 *        can't be dropped by other filters). Optional site_id must belong to the
 *        client; id filters are UUID-validated to avoid a 22P02 and never widen
 *        past the client.
 *
 *        C-7 param discipline — a filter the caller asked for must NEVER be
 *        silently ignored (that is how a scoped query widened to the whole
 *        client). So: an UNKNOWN param → 400 naming it; a recognized param with
 *        an EMPTY value → 400 (previously `?contact_id=` dropped the filter); an
 *        invalid status / from / to / active value → 400 (previously silently
 *        dropped). Identity filters (phone/email/external_id) resolve through the
 *        C-2 identity spine to a contact-id set; an identity that matches NObody
 *        yields 0 rows (never the whole client) and excludes walk-ins (NULL
 *        contact_id). `status` accepts one-or-more values, WITHOUT any time bound
 *        (status=scheduled returns past scheduled rows too). `active=true` is the
 *        DIFFERENT "still actionable" filter: status IN (scheduled, confirmed) AND
 *        service_end_at >= now — so it never returns appointments that already ended.
 * POST — create an appointment for the resolved client. Requires Idempotency-Key.
 *        Provenance is the X-Workflow-Ref header (auth.workflowRef), NEVER a body
 *        field. scopeClientId pins the booking to the resolved client.
 */
export const dynamic = "force-dynamic";

// The exhaustive set of query params GET understands. Anything else → 400 (a typo'd
// or unsupported param like `?phone` on an old build must be LOUD, never ignored).
const ALLOWED_PARAMS = new Set([
  "status", "active", "from", "to", "site_id", "staff_id", "contact_id",
  "conversation_id", "phone", "email", "external_id", "tz", "locale", "compact",
]);

// saas-3.1: thin adapters — the logic is listAppointmentsTool / createAppointmentTool (src/tools).
// The query-shape checks stay here: they exist only because a URL can carry unknown/empty params.
export async function GET(req: Request): Promise<Response> {
  const auth = await authenticateScheduling(req, "scheduling.read");
  if (!auth.ok) return auth.response;
  const p = new URL(req.url).searchParams;

  // (1) Reject UNKNOWN params — never silently ignore a filter the caller sent.
  const unknown = [...new Set([...p.keys()].filter((k) => !ALLOWED_PARAMS.has(k)))];
  if (unknown.length) {
    return schedulingError(400, "unknown_parameter", `Unknown query parameter(s): ${unknown.join(", ")}.`);
  }
  // (2) Reject EMPTY-valued recognized params — an empty value is an unfinished
  // filter, and treating it as "absent" is exactly what widened the query.
  const empty = [...new Set([...p.keys()].filter((k) => (p.get(k) ?? "").trim() === ""))];
  if (empty.length) {
    return schedulingError(400, "empty_parameter", `Parameter(s) sent with an empty value: ${empty.join(", ")}.`);
  }

  return toolResponse(
    await listAppointmentsTool(auth.auth, {
      status: p.getAll("status"),
      active: p.get("active"),
      from: p.get("from"),
      to: p.get("to"),
      site_id: p.get("site_id"),
      staff_id: p.get("staff_id"),
      contact_id: p.get("contact_id"),
      conversation_id: p.get("conversation_id"),
      phone: p.get("phone"),
      email: p.get("email"),
      external_id: p.get("external_id"),
      tz: p.get("tz"),
      locale: p.get("locale"),
      compact: p.get("compact"),
    }),
  );
}

export async function POST(req: Request): Promise<Response> {
  const auth = await authenticateScheduling(req, "scheduling.write");
  if (!auth.ok) return auth.response;
  const p = new URL(req.url).searchParams;
  return toolResponse(
    await createAppointmentTool(auth.auth, {
      idempotencyKey: req.headers.get("idempotency-key"),
      body: await readJsonBody(req),
      tz: p.get("tz"),
      locale: p.get("locale"),
    }),
  );
}
