import { LEGACY_BOT_VALUE, type BotValue } from "../scheduling/botValues.js";

/**
 * saas-3.1 — THE SHARED TOOLS LAYER: the logic behind the bot's 13 tools, callable from the web
 * routes (n8n's HTTP tools, while n8n lives) and from the engine (its own service, later). It knows
 * nothing about HTTP: no Request, no Response, no headers, no web-only module.
 *
 * Every tool takes
 *   - a SCOPE the caller already resolved (the web route: Bearer token → X-Workflow-Ref → client →
 *     module gate; the engine: its connection → client) — tenant and client are never input; and
 *   - its INPUT, shaped like the wire values (strings / the parsed JSON body), so validation and the
 *     exact error messages stay in ONE place;
 * and returns an OUTCOME: the exact JSON body the route sends today, plus a semantic kind. The web
 * adapter maps the kind to the HTTP status (web/lib/toolHttp.ts); the engine hands `body` to the
 * model. Bodies may hold Date values: JSON serialization renders them as ISO strings, as before.
 */

/** Who the call acts for — derived by the caller, NEVER taken from tool input. */
export interface ToolScope {
  /**
   * saas-3.4b — the value a write records as its origin / creator / actor (src/scheduling/botValues.ts):
   * the engine passes BOT_VALUE («bot»); absent = LEGACY_BOT_VALUE («n8n»), what n8n's routes write.
   */
  botValue?: BotValue;
  tenantId: string;
  /** The ONLY client this call may touch. */
  clientId: string;
  /** The workflow (thread namespace) the call comes from — the provenance of a booking. */
  workflowRef: string;
}

/** Why a call was refused. The web adapter maps each kind to one HTTP status. */
export type ToolFailureKind =
  | "bad_request" // 400
  | "forbidden" // 403
  | "not_found" // 404
  | "conflict" // 409
  | "unprocessable" // 422
  | "unavailable"; // 503

export type ToolBody = Record<string, unknown>;

export interface ToolSuccess<B extends ToolBody = ToolBody> {
  ok: true;
  /** A new resource was written (HTTP 201); false/absent = 200. */
  created?: boolean;
  /** Accepted, handled by someone else later (HTTP 202) — saas-3.4-0: a reminder tap deferred to
   *  the engine. Never set together with `created`. */
  accepted?: boolean;
  body: B;
}

export interface ToolFailure {
  ok: false;
  kind: ToolFailureKind;
  /** Usually `{ error: { code, message } }` (+ additive fields such as `alternatives`). */
  body: ToolBody;
}

export type ToolOutcome<B extends ToolBody = ToolBody> = ToolSuccess<B> | ToolFailure;

/** The one machine error body: `{ error: { code, message } }`, plus optional additive fields. */
/** The value a write by this caller records (absent = n8n's routes). */
export function writerValue(scope: { botValue?: BotValue }): BotValue {
  return scope.botValue ?? LEGACY_BOT_VALUE;
}

export function toolError(kind: ToolFailureKind, code: string, message: string, extra?: ToolBody): ToolFailure {
  return { ok: false, kind, body: { error: { code, message }, ...(extra ?? {}) } };
}

export function toolOk<B extends ToolBody>(body: B, created = false): ToolSuccess<B> {
  return created ? { ok: true, created: true, body } : { ok: true, body };
}

export function toolAccepted<B extends ToolBody>(body: B): ToolSuccess<B> {
  return { ok: true, accepted: true, body };
}

/** A step that either yields a value or the refusal to return as-is. */
export type Step<T> = { ok: true; value: T } | ToolFailure;

/** The tool input for a request body that was not valid JSON (the adapter parses; the tool decides
 *  WHEN that matters, so the order of the checks stays exactly as before). */
export const INVALID_JSON: unique symbol = Symbol("mai.tools.invalidJson");
export type JsonBody = unknown | typeof INVALID_JSON;
