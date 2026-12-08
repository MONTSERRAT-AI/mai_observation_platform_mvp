/**
 * saas-2.7 — what may leave MAI in a Sentry event (design saas-1 §12.2: errors and stack traces
 * only, never customer data). Dependency-free and pure, so it is tested on its own.
 *
 * The approach is an ALLOW-LIST of event parts plus redaction of free text:
 *  - KEPT: the exception type, the scrubbed exception message, stack frames (file, function, line —
 *    our code, never local variables), level, timestamps, environment, release, the service tag and
 *    a short list of safe tags (route pattern, HTTP method, the code location).
 *  - DROPPED ENTIRELY: request (body, headers, cookies, query, full URL), user, breadcrumbs, extra,
 *    contexts other than runtime/os, every other tag, frame variables, server_name, modules.
 *  - REDACTED in the message texts that remain: anything quoted (customer text and names usually
 *    appear quoted in error messages), anything in parentheses, runs of Capitalised words (names),
 *    Postgres «Key (col)=(value)» values, e-mail addresses, phone numbers and any run of 7+ digits,
 *    bearer tokens, JWTs, API-key shapes, long hex/base64 strings and URL query strings.
 */

export const REDACTED = '[redactado]';

const PATTERNS: Array<[RegExp, string]> = [
  // Quoted free text: "…", '…', «…», “…”, `…`.
  [/"[^"\n]{1,2000}"/g, `"${REDACTED}"`],
  [/'[^'\n]{1,2000}'/g, `'${REDACTED}'`],
  [/«[^»\n]{1,2000}»/g, `«${REDACTED}»`],
  [/“[^”\n]{1,2000}”/g, `“${REDACTED}”`],
  [/`[^`\n]{1,2000}`/g, `\`${REDACTED}\``],
  // Postgres: Key (phone)=(+573001234567) already exists.
  [/=\([^)\n]{0,2000}\)/g, `=(${REDACTED})`],
  // URL query strings (tokens, ids, search terms).
  [/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, `$1?${REDACTED}`],
  // Credentials.
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, REDACTED],
  [/\b(?:sk|pk|rk|re|whsec|EAA)[A-Za-z0-9_-]{12,}/g, REDACTED],
  [/\b[A-Fa-f0-9]{32,}\b/g, REDACTED],
  [/\b[A-Za-z0-9+/]{40,}={0,2}/g, REDACTED],
  // People.
  [/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}/g, REDACTED],
  [/\+?\d[\d\s().-]{5,}\d/g, REDACTED],
  [/\d{7,}/g, REDACTED],
  // Names (heuristic): anything in parentheses that has a letter, and two or more Capitalised words
  // in a row («Mariana Gómez»). Over-redacts some code words; that is the safe side.
  [/\((?=[^)\n]*\p{L})[^)\n]{1,300}\)/gu, `(${REDACTED})`],
  [/\p{Lu}[\p{Ll}'’-]+(?:\s+(?:de\s+|del\s+|la\s+)?\p{Lu}[\p{Ll}'’-]+)+/gu, REDACTED],
];

export function scrubText(input: unknown, max = 1000): string {
  let s = typeof input === 'string' ? input : input === undefined || input === null ? '' : String(input);
  for (const [re, rep] of PATTERNS) s = s.replace(re, rep);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

const SAFE_TAGS = new Set(['service', 'where', 'route', 'route_type', 'method', 'runtime']);
const SAFE_CONTEXTS = new Set(['runtime', 'os']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function scrubFrames(stacktrace: unknown): Obj | undefined {
  if (!isObj(stacktrace) || !Array.isArray(stacktrace.frames)) return undefined;
  return {
    frames: stacktrace.frames.filter(isObj).slice(-60).map((f) => ({
      filename: typeof f.filename === 'string' ? scrubText(f.filename, 300) : undefined,
      function: typeof f.function === 'string' ? f.function.slice(0, 200) : undefined,
      module: typeof f.module === 'string' ? f.module.slice(0, 200) : undefined,
      lineno: typeof f.lineno === 'number' ? f.lineno : undefined,
      colno: typeof f.colno === 'number' ? f.colno : undefined,
      in_app: typeof f.in_app === 'boolean' ? f.in_app : undefined,
    })),
  };
}

/**
 * Returns a NEW event holding only the allowed parts (see the header). Typed loosely on purpose:
 * it must not depend on the SDK, and it must survive any shape.
 */
export function scrubEvent<T>(event: T): T {
  if (!isObj(event)) return event;
  const e = event as Obj;
  const out: Obj = {};
  for (const k of ['event_id', 'timestamp', 'start_timestamp', 'platform', 'level', 'environment', 'release', 'dist', 'sdk', 'type', 'fingerprint']) {
    if (e[k] !== undefined) out[k] = e[k];
  }
  if (Array.isArray(out.fingerprint)) out.fingerprint = (out.fingerprint as unknown[]).map((x) => scrubText(x, 200));
  if (e.message !== undefined) out.message = scrubText(e.message);
  if (isObj(e.logentry)) out.logentry = { message: scrubText(e.logentry.message) };
  if (isObj(e.exception) && Array.isArray(e.exception.values)) {
    out.exception = {
      values: e.exception.values.filter(isObj).slice(0, 10).map((v) => ({
        type: typeof v.type === 'string' ? v.type.slice(0, 120) : undefined,
        value: scrubText(v.value),
        module: typeof v.module === 'string' ? v.module.slice(0, 200) : undefined,
        mechanism: isObj(v.mechanism) ? { type: String(v.mechanism.type ?? 'generic').slice(0, 60), handled: v.mechanism.handled } : undefined,
        stacktrace: scrubFrames(v.stacktrace),
      })),
    };
  }
  if (isObj(e.tags)) {
    const tags: Obj = {};
    for (const [k, v] of Object.entries(e.tags)) if (SAFE_TAGS.has(k)) tags[k] = scrubText(v, 200);
    out.tags = tags;
  }
  if (isObj(e.contexts)) {
    const ctx: Obj = {};
    for (const [k, v] of Object.entries(e.contexts)) {
      if (SAFE_CONTEXTS.has(k) && isObj(v)) ctx[k] = { name: v.name, version: v.version };
    }
    out.contexts = ctx;
  }
  return out as T;
}
