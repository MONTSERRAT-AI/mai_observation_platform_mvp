/**
 * Runs once when a Next.js server instance starts, before it serves requests. Next calls it in
 * every runtime, so Node-only work is imported ONLY inside the nodejs branch (the documented
 * pattern — anything else gets bundled for the edge runtime too).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./instrumentation-node");
  }
}

/**
 * saas-2.7: a server-side request error (route handler, server component, server action, middleware)
 * goes to Sentry — a no-op unless SENTRY_DSN is set. Only the route PATTERN (e.g.
 * /clients/[clientId]/inbox), its kind and the HTTP method are attached; never the real path, the
 * query, headers or the body. The error itself is scrubbed (src/observability/sentryScrub.ts).
 */
export async function onRequestError(
  err: unknown,
  request: { method?: string },
  context: { routePath?: string; routeType?: string },
): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { reportError } = await import("@worker/observability/sentry.js");
  reportError(err, { where: "request", route: context.routePath, route_type: context.routeType, method: request.method });
}
