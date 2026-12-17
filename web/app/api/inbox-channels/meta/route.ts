import { timingSafeEqual } from 'node:crypto';
import { readMetaBaseConfiguration } from '@worker/inboxChannels/meta.js';
import { verifyMetaWebhookSignature } from '@worker/inboxChannels/webhook.js';
import { ingestMetaPayload } from '@worker/inboxChannels/ingress.js';
import { recordNativeEntry } from '@worker/inboxChannels/entryLog.js';
import { parseMetaCoexistenceEvents } from '@worker/inboxChannels/coexistenceWebhook.js';
import { ingestMetaCoexistenceEvent } from '@worker/inboxChannels/coexistenceIngress.js';

/**
 * The single native WhatsApp entry (saas-2.5, design saas-1 §2 and §13.2). Meta calls it for every
 * number whose webhook points here; today none does in production (no phone override is set).
 *
 *   - Configuration: the Meta BASE config (app id + secret + verify token + Graph version). Embedded
 *     Signup is not required for receiving.
 *   - GET answers Meta's subscription challenge with the verify token (constant-time compare).
 *   - POST: a 16 MB bound before reading, the HMAC-SHA256 signature over the RAW bytes before any
 *     parsing, then every event is registered through the single registration function.
 *   - 200 for everything Meta should not resend — including payloads for unknown numbers, which are
 *     recorded (src/inboxChannels/entryLog.ts) instead of retried for 7 days.
 *   - 503 when anything failed internally, so Meta delivers again; every effect is idempotent.
 */
export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'no-store' };
const MAX_BYTES = 16 * 1_048_576; // history chunks can be large; Meta's live payloads are ≤ 3 MB

const sameSecret = (a: string, b: string): boolean => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Meta's challenge proves endpoint control; it never authorizes a business/account. */
export async function GET(req: Request) {
  const config = readMetaBaseConfiguration();
  if (!config) return new Response('Not configured', { status: 503, headers });
  const params = new URL(req.url).searchParams;
  if (params.get('hub.mode') !== 'subscribe' || !sameSecret(params.get('hub.verify_token') ?? '', config.webhookVerifyToken)) {
    return new Response('Forbidden', { status: 403, headers });
  }
  const challenge = params.get('hub.challenge');
  return challenge && /^\d{1,100}$/.test(challenge) ? new Response(challenge, { headers }) : new Response('Bad challenge', { status: 400, headers });
}

export async function POST(req: Request) {
  const config = readMetaBaseConfiguration();
  if (!config) return new Response('Not configured', { status: 503, headers });
  if (Number(req.headers.get('content-length')) > MAX_BYTES) return new Response('Too large', { status: 413, headers });
  const reader = req.body?.getReader(), chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) for (;;) {
    const part = await reader.read();
    if (part.done) break;
    length += part.value.byteLength;
    if (length > MAX_BYTES) { await reader.cancel(); return new Response('Too large', { status: 413, headers }); }
    chunks.push(part.value);
  }
  const body = Buffer.concat(chunks, length);
  if (!verifyMetaWebhookSignature(body, req.headers.get('x-hub-signature-256'), config.appSecret)) {
    recordNativeEntry('invalid_signature');
    return new Response('Forbidden', { status: 403, headers });
  }
  let payload: unknown;
  try { payload = JSON.parse(body.toString('utf8')); } catch { return new Response('Bad JSON', { status: 400, headers }); }
  try {
    // Lifecycle (disconnection) and coexistence imports first, so a revocation lands before messages.
    // A coexistence number is live seconds before its signup saves the connection: «retry» = Meta delivers again.
    let coexistenceRetry = false;
    for (const event of parseMetaCoexistenceEvents(payload)) if ((await ingestMetaCoexistenceEvent(event)) === 'retry') coexistenceRetry = true;
    const result = await ingestMetaPayload(payload);
    if (result.retry || coexistenceRetry) return new Response('Try again', { status: 503, headers });
    return Response.json({ received: true }, { headers });
  } catch {
    recordNativeEntry('processing_failed', { item: 'payload' });
    return new Response('Try again', { status: 503, headers });
  }
}
