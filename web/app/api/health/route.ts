import { computeHealth } from "@worker/health/signals.js";

/**
 * GET /api/health — public, unauthenticated liveness/readiness probe for the external uptime monitor.
 *
 * The signals and the 503 rules live in src/health/signals.ts (shared with the worker's health
 * monitor, which raises the `health_failing` alert). In short — 503 when:
 *   - the DB does not answer `SELECT 1` within ~2 s;
 *   - INGESTION went stale (an active n8n connection stopped ingesting) — production only: staging
 *     cannot reach n8n by design, so there the signal is reported with `ingestion_enforced: false`;
 *   - the engine's turn queue is more than 2 minutes late (empty until piece 3.4);
 *   - the entry watcher saw a number's override or the app's subscription go wrong, or stopped
 *     running while configured.
 * The body names the failing subsystem(s) so an operator can tell them apart; no internals, ids or
 * client data are leaked. Fresh installs (no connections yet) are healthy.
 */
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const report = await computeHealth();
  return Response.json(report.body, { status: report.httpStatus });
}
