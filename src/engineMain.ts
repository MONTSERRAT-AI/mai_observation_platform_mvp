import { closePool } from './db/client.js';
import { logger } from './logger.js';
import { installFetchGuard } from './egress.js';
import { flushSentry, initSentry, installProcessErrorReporting } from './observability/sentry.js';
import { engineClientIds, engineShadowClientIds } from './assistant/mode.js';
import { systemClock } from './engine/clock.js';
import { engineEscalationMailer } from './engine/escalate.js';
import { EngineRuntime } from './engine/runtime.js';
import { startHealthServer } from './engine/health.js';
import { EngineAgent } from './engine/engineAgent.js';
import { OpenAIResponsesProvider } from './engine/provider.js';
import { WhatsappReplySender } from './engine/sender.js';
import { readMetaBaseConfiguration } from './inboxChannels/meta.js';

/**
 * saas-3.4a — THE ENGINE SERVICE («Engine» on Railway; same repo and build as Web and Worker,
 * start command `npm run start:engine`). Its own process, so that if it hangs or runs out of memory
 * it cannot take ingestion, the watcher or the alerts down with it (plan maestro, 2026-12-09).
 *
 *   - Staging kill switch (src/egress.ts) before anything else, as in the worker.
 *   - Sentry with the same scrubbing as Web and Worker, tagged service=engine (off without SENTRY_DSN).
 *   - The loop (src/engine/runtime.ts) serves ONLY src/assistant/mode.ts engineClientIds(): none in
 *     production, MAI_ENGINE_TEST_CLIENT_IDS in staging — plus, saas-S, the SHADOW turns (drafts,
 *     never sent, writes simulated) of MAI_ENGINE_SHADOW_CLIENT_IDS, in any environment.
 *   - The agent (saas-3.4b, src/engine/engineAgent.ts) exists only when ENGINE_OPENAI_API_KEY is
 *     set: the engine's own OpenAI project key, with a spending limit (not the meetings key,
 *     OPENAI_API_KEY). Without it the service boots, answers /health («agent_not_built»), sweeps
 *     leases and takes no turn — as in 3.4a.
 *   - The sender (saas-3.4c, src/engine/sender.ts) exists only when Meta's base variables are set
 *     (META_APP_ID, META_APP_SECRET, META_WEBHOOK_VERIFY_TOKEN, META_GRAPH_VERSION + ENCRYPTION_KEY to
 *     read the connection's token). Without it every turn ends as a draft (writes simulated). In
 *     staging it sends only through STAGING_META_PHONE_ALLOW and only to STAGING_ENGINE_RECIPIENT_ALLOW.
 *   - GET /health on $PORT (Railway sets it).
 *   - SIGTERM/SIGINT: stop claiming, let turns finish for ENGINE_SHUTDOWN_GRACE_SECONDS (default 20),
 *     give the rest back, close the health server, flush Sentry, close the pool.
 */

installFetchGuard();
if (initSentry({ service: 'engine' })) {
  installProcessErrorReporting((err, kind) => logger.fatal({ err }, `engine ${kind}`));
}

const port = Number(process.env.PORT) || 8080;
const graceMs = (Number(process.env.ENGINE_SHUTDOWN_GRACE_SECONDS) || 20) * 1000;

const apiKey = (process.env.ENGINE_OPENAI_API_KEY ?? '').trim();
const agent = apiKey
  ? new EngineAgent({ provider: new OpenAIResponsesProvider({ apiKey }), sendEmail: engineEscalationMailer })
  : null;

const sender = readMetaBaseConfiguration() ? new WhatsappReplySender() : null;

const runtime = new EngineRuntime({
  clock: systemClock,
  agent,
  sender,
  sendEmail: engineEscalationMailer,
  clientIds: () => engineClientIds(),
  shadowClientIds: () => engineShadowClientIds(),
});

const server = startHealthServer({ port, health: () => runtime.health() });
runtime.start();
logger.info({ port, clients: engineClientIds().length, shadowClients: engineShadowClientIds().length, agent: agent !== null, sender: sender !== null }, 'engine started');

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'engine shutting down');
  try {
    await runtime.stop(graceMs);
    await new Promise<void>((res) => server.close(() => res()));
    await flushSentry();
    await closePool();
  } catch (err) {
    logger.error({ err }, 'error during engine shutdown');
  } finally {
    logger.info('engine shutdown complete');
    process.exit(0);
  }
}

process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
