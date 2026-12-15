import "server-only";
import { INVALID_JSON, type JsonBody, type ToolFailure, type ToolFailureKind, type ToolOutcome } from "@worker/tools/outcome.js";

/**
 * saas-3.1 — the HTTP side of the shared tools layer (src/tools). A tool returns an outcome (the
 * exact JSON body + a semantic kind); the web route turns it into the Response n8n has always
 * received. This mapping is the ONLY place a kind becomes a status code.
 */
export const KIND_STATUS: Record<ToolFailureKind, number> = {
  bad_request: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  unprocessable: 422,
  unavailable: 503,
};

export function toolFailureResponse(f: ToolFailure): Response {
  return Response.json(f.body, { status: KIND_STATUS[f.kind] });
}

/** Success → 200 (201 when the tool wrote a new resource, 202 when it was accepted for later);
 *  refusal → its status. */
export function toolResponse(o: ToolOutcome): Response {
  if (!o.ok) return toolFailureResponse(o);
  return Response.json(o.body, { status: o.created ? 201 : o.accepted ? 202 : 200 });
}

/** The request's JSON body, or INVALID_JSON when it isn't valid JSON (the tool decides when that
 *  matters, so the order of the checks is unchanged). */
export async function readJsonBody(req: Request): Promise<JsonBody> {
  try {
    return await req.json();
  } catch {
    return INVALID_JSON;
  }
}
