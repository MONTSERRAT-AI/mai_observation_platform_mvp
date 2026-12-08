import { z } from "zod";
import {
  authenticateHandoffRequest,
  formatConversation,
  handoffError,
  resolveWorkflowOr404,
} from "@/lib/handoffApi";
import {
  checkRegistrationIdentifiers,
  registerInboundMessage,
  type RegistrationRefusalCode,
} from "@worker/messaging/register.js";
import { identitiesSchema } from "@/lib/identities";
import { bridgedMode } from "@worker/assistant/bridge.js";

/**
 * POST /api/handoff/v1/messages — record an inbound conversation message.
 *
 * MACHINE endpoint: Bearer token only (no session/cookie). The token authorizes
 * ONLY workflows under its own connection; any other workflow_ref → 404. sender is
 * 'user' | 'bot' — a 'human_agent' message never arrives this way (→ 422). Dedup by
 * (conversation, external_message_id): a repeat returns 200 with the SAME message_id,
 * a fresh insert returns 201.
 *
 * saas-2.3: a THIN ADAPTER. It parses, authenticates, scopes the workflow and maps the result; the
 * message and all its effects (contact, identities, ad attribution, origin, WhatsApp username,
 * sale, the 24-hour mark) are registered by src/messaging/register.ts — the one function the native
 * Meta entry will also use. Its responses are pinned by test/integration/handoffMessagesContract.
 *
 * saas-2.6 — the n8n bridge: while the conversation's client is on 'mai', the message is registered
 * exactly the same, and `conversation.mode` in the response says 'human' so n8n's gate does not reply
 * (src/assistant/bridge.ts). The stored mode is never changed. Client on 'n8n' → byte-identical.
 */

// 64 KiB text ceiling (chars ≈ bytes for the ASCII/UTF-8 body we expect; a generous
// bound that still rejects obviously abusive payloads).
const MAX_TEXT = 64 * 1024;

const Body = z
  .object({
    workflow_ref: z.string().min(1),
    conversation_ref: z.string().min(1).max(256),
    // 'human_agent' is intentionally NOT accepted here — inbound machine traffic is
    // only ever the end user or the bot. Agent messages come from the platform.
    sender: z.enum(["user", "bot"]),
    text: z.string().max(MAX_TEXT).optional(),
    content_type: z.string().min(1).optional().default("text"),
    content_detail: z.string().optional(),
    external_message_id: z.string().min(1).optional(),
    occurred_at: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    // D-2 (additive to handoff contract v1): a free-text SOURCE hint for an auto-created
    // contact ("whatsapp", "instagram", "webchat"). Stored as the identity label + the
    // contact's channel; DISPLAYED, never branched on. Absent → a neutral "conversation".
    identity_label: z.string().min(1).max(64).optional(),
    // I-1 (additive to handoff contract v1): every identity the workflow knows for this
    // person — [{kind, value, label}]. conversation_ref is UNCHANGED (still identifies the
    // CONVERSATION); these ADD to the resolved contact. Absent → exactly today's behavior.
    identities: identitiesSchema,
    // JP-3: the customer's visible WhatsApp username (contacts[0].profile.username). Stored on the
    // resolved contact as a DISPLAY/contact-point attribute — NEVER a match key. The RECOMMENDED
    // place to send it (it rides every inbound message, so a change is caught and timelined).
    whatsapp_username: z.string().min(1).max(100).optional(),
  })
  .refine(
    (d) => {
      // text is required when the content is textual (the default).
      const ct = d.content_type ?? "text";
      return ct !== "text" || (typeof d.text === "string" && d.text.length > 0);
    },
    { message: "text is required when content_type is 'text'", path: ["text"] },
  );

export async function POST(req: Request): Promise<Response> {
  const auth = await authenticateHandoffRequest(req, "handoff");
  if (!auth.ok) return auth.response;

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return handoffError(422, "invalid_body", "Request body must be valid JSON.");
  }

  const parsed = Body.safeParse(json);
  if (!parsed.success) {
    return handoffError(422, "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
  }
  const b = parsed.data;

  // ID-H §1: refuse a garbage conversation_ref (empty/"undefined"/unrendered expression) or a
  // quarantined ref BEFORE any write — keying a conversation on one collapses every no-phone
  // stranger into a single thread. Fail LOUD (422 + stable code), never a silent 2xx. Each DECLARED
  // identity value must be real too (one bad identity fails the push visibly). Same point as always:
  // before the date check and the workflow scope.
  const refusal = checkRegistrationIdentifiers({ conversationRef: b.conversation_ref, identities: b.identities });
  if (refusal) return refused(refusal);

  // occurred_at: optional ISO-8601 → Date (default now). Invalid → 422. (We validate
  // manually rather than with zod's .datetime(), which is stricter than we want.)
  let occurredAt = new Date();
  if (b.occurred_at !== undefined) {
    const d = new Date(b.occurred_at);
    if (Number.isNaN(d.getTime())) {
      return handoffError(422, "invalid_body", "occurred_at must be an ISO-8601 datetime.");
    }
    occurredAt = d;
  }

  const wf = await resolveWorkflowOr404(auth.auth, b.workflow_ref);
  if (!wf.ok) return wf.response;

  const result = await registerInboundMessage({
    tenantId: auth.auth.tenantId,
    clientId: wf.clientId,
    threadNamespace: b.workflow_ref,
    conversationRef: b.conversation_ref,
    sender: b.sender,
    text: b.text ?? null,
    contentType: b.content_type,
    contentDetail: b.content_detail ?? null,
    externalMessageId: b.external_message_id ?? null,
    occurredAt,
    metadata: b.metadata ?? null,
    identityLabel: b.identity_label,
    identities: b.identities,
    whatsappUsername: b.whatsapp_username,
  });
  if (!result.ok) return refused(result.refusal); // unreachable: checked above, kept for the types

  const conversation = await formatConversation(result.conversation);
  return Response.json(
    { message_id: result.message.id, conversation: { ...conversation, mode: bridgedMode(conversation.mode, result.assistant.routing) } },
    { status: result.deduped ? 200 : 201 },
  );
}

function refused(code: RegistrationRefusalCode): Response {
  return code === "invalid_conversation_ref"
    ? handoffError(422, "invalid_conversation_ref", "conversation_ref is empty or a placeholder (e.g. \"undefined\"). Send the customer's wa_id, or their user_id when there is no phone.")
    : handoffError(422, "invalid_identity", "identities: a value is empty or a placeholder, not a real identifier.");
}
