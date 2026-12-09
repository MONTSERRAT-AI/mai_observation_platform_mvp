import { z } from "zod";
import { INVALID_JSON, toolError, toolOk, type JsonBody, type ToolOutcome, type ToolScope } from "../outcome.js";
import { identitiesSchema } from "../lib/identities.js";
import { isSentinelIdentifier, isQuarantinedRef } from "../../identity/sentinel.js";
import { getOrCreateConversation, findConversationMessageIdByExternalId } from "../../db/repositories/handoff.js";
import { ensureContactForInboundMessage } from "../../db/repositories/contactIdentities.js";
import { qualifyFromBot } from "../../pipeline/engine.js";
import { logger } from "../../logger.js";

/**
 * marcar_calificado — POST /api/crm/v1/opportunities/qualify. THE BOT QUALIFIES: it marks the CURRENT
 * conversation's sale as qualified, with the evidence it gathered (WHAT service + WHEN). Recorded
 * through the SAME PL-1 engine the Setter's UI uses (actor = bot), so a person can still correct it.
 *
 * Identity is channel-blind and id-free: the scope fixes tenant + client + workflow;
 * `conversation_ref` (+ optional `identities`) resolves the conversation and its contact. Naturally
 * idempotent. Fail-safe — it only ever touches opportunities, never messages or bookings.
 */
export const QualifyOpportunityBody = z
  .object({
    conversation_ref: z.string().trim().min(1).max(256),
    service: z.string().trim().min(1).max(120),
    timeframe: z.string().trim().min(1).max(120),
    // The inbound message (external/channel id) that carried the evidence. Stored only when it
    // resolves to a message of THIS conversation; otherwise ignored (never an error).
    message_ref: z.string().trim().min(1).max(256).optional(),
    identities: identitiesSchema,
  })
  .strict();

export interface QualifyOpportunityInput {
  /** The JSON body (see QualifyOpportunityBody), or INVALID_JSON. */
  body: JsonBody;
}

export async function qualifyOpportunityTool(scope: ToolScope, input: QualifyOpportunityInput): Promise<ToolOutcome> {
  const { tenantId, clientId, workflowRef } = scope;
  if (input.body === INVALID_JSON) return toolError("unprocessable", "invalid_body", "Request body must be valid JSON.");
  const parsed = QualifyOpportunityBody.safeParse(input.body);
  if (!parsed.success) return toolError("unprocessable", "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
  const b = parsed.data;

  // ID-H §1: refuse placeholder/unrendered values BEFORE any write. A garbage conversation_ref
  // would collapse strangers into one thread; garbage evidence is not evidence.
  if (isSentinelIdentifier(b.conversation_ref) || isQuarantinedRef(b.conversation_ref)) {
    return toolError("unprocessable", "invalid_conversation_ref", "conversation_ref is empty or a placeholder (e.g. \"undefined\"). Send the customer's wa_id, or their user_id when there is no phone.");
  }
  if (isSentinelIdentifier(b.service) || isSentinelIdentifier(b.timeframe)) {
    return toolError("unprocessable", "invalid_body", "service and timeframe must be the real evidence (what + when), not a placeholder.");
  }
  for (const it of b.identities ?? []) {
    if (isSentinelIdentifier(it.value)) return toolError("unprocessable", "invalid_identity", "identities: a value is empty or a placeholder, not a real identifier.");
  }

  try {
    // Resolve the conversation + its contact (the sender) exactly as an inbound message does.
    const conv = await getOrCreateConversation(tenantId, workflowRef, b.conversation_ref);
    let contactId = conv.contact_id;
    if (contactId === null || (b.identities && b.identities.length > 0)) {
      const resolved = await ensureContactForInboundMessage(tenantId, clientId, conv.id, b.conversation_ref, "conversation", b.identities);
      contactId = resolved.contactId;
    }
    if (!contactId) return toolError("not_found", "contact_not_found", "No contact resolves for that conversation_ref under this client.");

    // Keep the evidence message only when it truly belongs to this conversation (else ignore it).
    const messageId = b.message_ref ? await findConversationMessageIdByExternalId(tenantId, conv.id, b.message_ref) : null;

    const { opportunity, changed } = await qualifyFromBot(
      tenantId,
      clientId,
      contactId,
      conv.id,
      { service: b.service, timeframe: b.timeframe, messageId },
      { kind: "bot" },
    );
    // Minimal, id-free: the state the bot can read back + whether this call moved it.
    return toolOk({ stage: opportunity.stage, status: opportunity.status, changed });
  } catch (err) {
    // Fail-safe: never a bare 500. This touches only opportunities, so a failure here cannot
    // affect message writes or bookings — it just reports the sale couldn't be recorded.
    logger.warn({ err: String(err), clientId }, "PL-3: qualifyFromBot failed");
    return toolError("unavailable", "pipeline_unavailable", "Could not record the qualification right now. The conversation is unaffected; retry.");
  }
}
