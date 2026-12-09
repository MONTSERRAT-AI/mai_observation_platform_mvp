import "server-only";
import { createHmac } from "node:crypto";
import { rejectionDetail } from "./handoffDiagnostics";
import { STAGING_BLOCKED_MESSAGE, checkEgress } from "@worker/egress.js";

/**
 * THE single outbound chokepoint (docs/handoff-contract-v1.md §5 Exchange 4). Signs
 * the exact raw body bytes with HMAC-SHA256(secret) and POSTs to the customer URL
 * with a 10s timeout. Every non-200 / timeout / network / unparseable case collapses
 * to a SAFE generic 'failed' outcome — raw response bodies and errors are NEVER
 * surfaced to the UI.
 *
 * SSRF: the URL is customer-supplied. v1 enforces https (+ localhost http) at save
 * time and refuses redirects here; deeper egress filtering (block private ranges) is
 * a tracked scaling-todo — this function is the place to add it.
 */

/** The exact request body per the contract. */
export interface HandoffSendBody {
  type: "handoff.send_message";
  idempotency_key: string;
  workflow_ref: string;
  conversation_ref: string;
  text: string;
  agent: { id: string; name: string | null };
}

export type SendOutcome =
  | { kind: "sent"; externalMessageId: string | null }
  | { kind: "rejected"; code: string | null; detail: string | null }
  | { kind: "failed"; detail: string };

const TIMEOUT_MS = 10_000;

/**
 * saas-2.8: the workflow refused our SIGNATURE, so it sent nothing. Gallery's n8n answers this with
 * HTTP 200 and the plain text "invalid signature" (its «Responder: 401» node has no status code
 * set); a receiver that follows the contract answers 401. Either way the message is an explicit
 * rejection — status 'failed' with this code keeps «Reintentar» visible, which is how a reply that
 * falls in the seconds of a secret rotation gets resent (same idempotency key).
 */
export const INVALID_SIGNATURE_CODE = "INVALID_SIGNATURE";
export const INVALID_SIGNATURE_DETAIL =
  "El flujo rechazó la firma: la clave de n8n no coincide con la de MAI. No se envió; usa «Reintentar».";

function isInvalidSignature(status: number, text: string): boolean {
  if (status === 401) return true;
  return status === 200 && text.trim().toLowerCase() === "invalid signature";
}

export async function sendToWebhook(params: {
  url: string;
  secret: string;
  body: HandoffSendBody;
}): Promise<SendOutcome> {
  // Staging kill switch (src/egress.ts): never reaches n8n/Meta; the message is recorded as blocked.
  if (!checkEgress(params.url, "handoff_reply", { method: "POST" })) {
    return { kind: "rejected", code: "STAGING_BLOCKED", detail: STAGING_BLOCKED_MESSAGE };
  }
  // Sign the EXACT bytes we send (serialize once, sign that string, send that string).
  const raw = JSON.stringify(params.body);
  const signature = "sha256=" + createHmac("sha256", params.secret).update(raw, "utf8").digest("hex");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(params.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Handoff-Signature": signature,
      },
      body: raw,
      redirect: "error", // don't follow redirects (SSRF hygiene)
      signal: controller.signal,
    });

    // Read once as text: the invalid-signature answer is plain text, the contract's is JSON.
    let text = "";
    try {
      text = await res.text();
    } catch {
      text = "";
    }
    if (isInvalidSignature(res.status, text)) {
      return { kind: "rejected", code: INVALID_SIGNATURE_CODE, detail: INVALID_SIGNATURE_DETAIL };
    }
    if (res.status !== 200) {
      return { kind: "failed", detail: `Webhook returned HTTP ${res.status}.` };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { kind: "failed", detail: "Webhook returned an unreadable response." };
    }

    const obj = (parsed ?? {}) as Record<string, unknown>;
    if (obj.status === "sent") {
      const ext = typeof obj.external_message_id === "string" ? obj.external_message_id : null;
      return { kind: "sent", externalMessageId: ext };
    }
    if (obj.status === "rejected") {
      return {
        kind: "rejected",
        code: typeof obj.code === "string" ? obj.code : null,
        // The optional `provider` numbers (HTTP status, provider code) ride along in the
        // detail — allow-listed, never the provider's free text (handoffDiagnostics.ts).
        detail: rejectionDetail(typeof obj.detail === "string" ? obj.detail : null, obj.provider),
      };
    }
    return { kind: "failed", detail: "Webhook returned an unrecognized response." };
  } catch (err) {
    // Abort (timeout) vs any other network error — both a safe generic detail.
    const isAbort = err instanceof Error && err.name === "AbortError";
    return { kind: "failed", detail: isAbort ? "Delivery timed out." : "Delivery failed." };
  } finally {
    clearTimeout(timer);
  }
}
