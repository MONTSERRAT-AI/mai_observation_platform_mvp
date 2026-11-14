import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * SIGNING (Stripe-style). THE RECEIVER CONTRACT — paste into the n8n docs:
 *
 *   Header:  MAI-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>]
 *   v1    =  hex( HMAC-SHA256( key = the whole secret string "whsec_…", message = "<t>.<raw body>" ) )
 *
 *   To verify:
 *     1. Read the RAW request body bytes (before any JSON parsing / re-serialization).
 *     2. Split the header on ","; take t and EVERY v1 value.
 *     3. Reject if |now − t| > 300 seconds (replay window).
 *     4. Compute HMAC-SHA256(secret, `${t}.${rawBody}`) as lowercase hex.
 *     5. Accept if it equals ANY v1, comparing in CONSTANT TIME.
 *
 *   During a secret ROTATION (24 h) the header carries two v1 values — one per secret — so a
 *   receiver holding either the new or the previous secret verifies without downtime.
 *
 * Secrets are 32 random bytes, base64url, prefixed `whsec_`; shown ONLY in the create/rotate
 * response. They are never logged, never returned again, never in the audit log or an error.
 */

export const SECRET_PREFIX = 'whsec_';
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export function generateSecret(): string {
  return SECRET_PREFIX + randomBytes(32).toString('base64url');
}

export function computeSignature(secret: string, timestamp: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');
}

/** The MAI-Signature header value: one v1 per valid secret (current first). */
export function signatureHeader(rawBody: string, secrets: readonly string[], timestamp: number): string {
  if (secrets.length === 0) throw new Error('signatureHeader: no secret');
  return [`t=${timestamp}`, ...secrets.map((s) => `v1=${computeSignature(s, timestamp, rawBody)}`)].join(',');
}

/** Reference RECEIVER implementation (also what the tests use to prove the contract). */
export function verifySignature(input: {
  header: string;
  rawBody: string;
  secret: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): boolean {
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of input.header.split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't' && /^\d+$/.test(v)) t = Number(v);
    else if (k === 'v1') v1.push(v);
  }
  if (t === null || v1.length === 0) return false;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - t) > (input.toleranceSeconds ?? SIGNATURE_TOLERANCE_SECONDS)) return false;
  const expected = Buffer.from(computeSignature(input.secret, t, input.rawBody), 'utf8');
  return v1.some((candidate) => {
    const got = Buffer.from(candidate, 'utf8');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}
