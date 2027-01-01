"use server";

import { getConversationChannel } from "@worker/db/repositories/inboxChannels.js";
import { channelSendPolicy } from "@worker/inboxChannels/policy.js";
import { sendChannelText } from "@worker/inboxChannels/sendText.js";
import { countReply, ensureReplyRoute, type ReplyRoute, type ReplyRouteReason } from "@worker/inboxChannels/replyRoute.js";
import { raiseAlertSafely } from "@worker/alerts/store.js";
import { revalidatePath } from "next/cache";
import { getAccessScope, NO_PERMISSION } from "./access";
import { checkInboxAccess } from "./inboxData";
import { toHeaderView } from "./inboxData";
import { sendToWebhook } from "./sendToWebhook";
import type { InboxMessageView, SendActionResult } from "./inboxView";
import {
  getAgentSummary,
  getHandoffMessage,
  getConversationForClient,
  claimFailedMessageForRetry,
  insertMessage,
  updateMessageDelivery,
  type InboxConversationDetail,
} from "@worker/db/repositories/handoff.js";
import { inactiveCloud } from "@worker/n8n/cloud.js";
import { getWebhookForWorkflow, setDeliveryResult } from "@worker/db/repositories/webhooks.js";

/**
 * The outbound SEND pipeline (composer → workflow), H-3 (contract §5 Exchange 4).
 * Order is deliberate so every failure mode leaves a coherent record:
 *   1. access + conversation.mode==='human' + text non-empty/≤64KB
 *   2. resolve the webhook (registered + enabled)
 *   3. insert the message as 'human_agent' / 'sending' (its id IS the idempotency key)
 *   4. POST (signed, 10s) and reconcile status → sent | failed
 * There are NO automatic retries — double-sending to an end user is worse than an
 * agent clicking Retry.
 *
 * saas-4A-2: WHICH WAY the reply leaves is ONE rule (src/inboxChannels/replyRoute.ts): direct to Meta
 * for the connection's own threads and for clients on «mai» with a connection (a Gallery-style
 * workflow thread is linked on send), the n8n webhook otherwise — also for a linked thread while the
 * client is on n8n/shadow. Each message records its route; a reply that ends «failed» (either route)
 * raises `human_send_failed` for MAI.
 */

const MAX_TEXT_BYTES = 64 * 1024;

/** Send a new agent reply. */
export async function sendMessageAction(
  clientId: string,
  conversationId: string,
  text: string,
): Promise<SendActionResult> {
  const scope = await getAccessScope();
  const access = await checkInboxAccess(scope, clientId, "inbox.reply");
  if (access === "not_found") {
    return { ok: false, code: "forbidden", error: "No tienes acceso a esta conversación." };
  }
  if (access === "disabled") {
    return { ok: false, code: "disabled", error: "El inbox está desactivado para este cliente." };
  }
  if (access === "forbidden") return { ok: false, code: "forbidden", error: NO_PERMISSION };
  if (typeof text !== "string" || text.trim().length === 0) {
    return { ok: false, code: "invalid", error: "El mensaje no puede estar vacío." };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    return { ok: false, code: "invalid", error: "El mensaje es demasiado largo (máximo 64 KB)." };
  }

  const conv = await getConversationForClient(scope.tenantId, clientId, conversationId);
  if (!conv) return { ok: false, code: "not_found", error: "Esta conversación ya no existe." };
  if (conv.mode !== "human") {
    return {
      ok: false,
      code: "mode_changed",
      error: "La conversación volvió al bot: tómala de nuevo para escribir.",
      header: toHeaderView(conv),
    };
  }

  const route = await ensureReplyRoute(scope.tenantId, clientId, conv);
  if (!route.ok) {
    await alertHumanSendFailed(scope.tenantId, clientId, { route: "direct", reason: route.reason, code: route.code, conversationId: conv.id, messageId: null });
    return { ok: false, code: "disabled", error: route.error };
  }
  const channel = await getConversationChannel(scope.tenantId,clientId,conv.id);
  if (route.route === "direct") {
    const policy = channelSendPolicy({channel,lastCustomerMessageAt:conv.last_user_message_at});
    if (!policy.allowed) return {ok:false,code:"disabled",error:policy.reason!};
    if (!channel) return { ok: false, code: "disabled", error: "La cuenta de WhatsApp de esta conversación no está disponible. Tu borrador se conserva." };
    const { message } = await insertMessage({tenantId:scope.tenantId,conversationId:conv.id,sender:"human_agent",agentUserId:scope.userId,text,status:"sending",occurredAt:new Date(),metadata:routeMetadata("direct",route.reason)});
    const view = await deliverNativeMessage({tenantId:scope.tenantId,clientId,conversationId:conv.id,channelAccountId:channel.accountId,messageId:message.id,text,agentUserId:scope.userId,reason:route.reason});
    revalidateThread(clientId,conv.id);
    return {ok:true,message:view};
  }
  // The n8n route, exactly as before 4A-2. A non-Meta channel keeps its policy check; a Meta link does
  // not apply here: n8n sends, and n8n has never checked the window.
  if (channel && channel.transport !== "meta") {
    const policy = channelSendPolicy({channel,lastCustomerMessageAt:conv.last_user_message_at});
    if (!policy.allowed) return {ok:false,code:"disabled",error:policy.reason!};
  }
  const guard = await resolveEnabledWebhook(scope.tenantId, conv.n8n_workflow_id);
  if (!guard.ok) return guard.result;

  // Insert as 'sending' — the message id becomes the idempotency key.
  const { message } = await insertMessage({
    tenantId: scope.tenantId,
    conversationId: conv.id,
    sender: "human_agent",
    agentUserId: scope.userId,
    text,
    status: "sending",
    occurredAt: new Date(),
    metadata: routeMetadata("workflow", route.reason),
  });

  const view = await deliverMessage(scope.tenantId, clientId, conv, guard.webhook, {
    id: message.id,
    text,
    agentUserId: scope.userId,
  }, route.reason);
  revalidateThread(clientId, conversationId);
  return { ok: true, message: view };
}

/** Retry a previously-failed send: SAME message row, SAME idempotency key, re-POST. */
export async function retrySendAction(
  clientId: string,
  conversationId: string,
  messageId: string,
): Promise<SendActionResult> {
  const scope = await getAccessScope();
  const access = await checkInboxAccess(scope, clientId, "inbox.reply");
  if (access === "not_found") {
    return { ok: false, code: "forbidden", error: "No tienes acceso a esta conversación." };
  }
  if (access === "disabled") {
    return { ok: false, code: "disabled", error: "El inbox está desactivado para este cliente." };
  }
  if (access === "forbidden") return { ok: false, code: "forbidden", error: NO_PERMISSION };

  const conv = await getConversationForClient(scope.tenantId, clientId, conversationId);
  if (!conv) return { ok: false, code: "not_found", error: "Esta conversación ya no existe." };
  if (conv.mode !== "human") {
    return {
      ok: false,
      code: "mode_changed",
      error: "La conversación volvió al bot: tómala de nuevo para escribir.",
      header: toHeaderView(conv),
    };
  }

  // The webhook first: claiming before it would strand the row in 'sending' when sending
  // is disabled.
  const route = await ensureReplyRoute(scope.tenantId, clientId, conv);
  if (!route.ok) {
    await alertHumanSendFailed(scope.tenantId, clientId, { route: "direct", reason: route.reason, code: route.code, conversationId: conv.id, messageId });
    return { ok: false, code: "disabled", error: route.error };
  }
  const channel = await getConversationChannel(scope.tenantId,clientId,conv.id);
  if (route.route === "direct") {
    const policy = channelSendPolicy({channel,lastCustomerMessageAt:conv.last_user_message_at});
    if (!policy.allowed) return {ok:false,code:"disabled",error:policy.reason!};
    if (!channel) return { ok: false, code: "disabled", error: "La cuenta de WhatsApp de esta conversación no está disponible. Tu borrador se conserva." };
    const msg = await claimFailedMessageForRetry(scope.tenantId,conv.id,messageId);
    if(!msg) return {ok:false,code:"not_found",error:"Este envío no se puede reintentar. Revisa su estado antes de enviar otra vez."};
    const view = await deliverNativeMessage({tenantId:scope.tenantId,clientId,conversationId:conv.id,channelAccountId:channel.accountId,messageId:msg.id,text:msg.text??"",agentUserId:scope.userId,reason:route.reason});
    revalidateThread(clientId,conv.id);return {ok:true,message:view};
  }
  if (channel && channel.transport !== "meta") {
    const policy = channelSendPolicy({channel,lastCustomerMessageAt:conv.last_user_message_at});
    if (!policy.allowed) return {ok:false,code:"disabled",error:policy.reason!};
  }
  const guard = await resolveEnabledWebhook(scope.tenantId, conv.n8n_workflow_id);
  if (!guard.ok) return guard.result;

  // ATOMIC claim: only a still-FAILED human-agent message moves back to 'sending' (prior
  // failure cleared, SAME id = same idempotency key). An already-sent message, or a second
  // concurrent click, claims nothing — so a retry can never re-POST a delivered message
  // or POST the same one twice.
  const msg = await claimFailedMessageForRetry(scope.tenantId, conversationId, messageId);
  if (!msg) {
    return { ok: false, code: "not_found", error: "Ese mensaje no se puede reintentar." };
  }
  const view = await deliverMessage(scope.tenantId, clientId, conv, guard.webhook, {
    id: msg.id,
    text: msg.text ?? "",
    agentUserId: msg.agent_user_id ?? scope.userId,
  }, route.reason);
  revalidateThread(clientId, conversationId);
  return { ok: true, message: view };
}

async function deliverNativeMessage(input:{tenantId:string;clientId:string;conversationId:string;channelAccountId:string;messageId:string;text:string;agentUserId:string;reason:ReplyRouteReason}):Promise<InboxMessageView> {
  let outcome:Awaited<ReturnType<typeof sendChannelText>>;
  try { outcome=await sendChannelText(input); }
  catch { outcome={kind:"unknown",error:"No pudimos confirmar el envío. Revisa el hilo antes de enviar otra vez."}; }
  const status=outcome.kind==="sent"?"sent":"failed";
  const failureCode=outcome.kind==="unknown"?"META_DELIVERY_UNKNOWN":outcome.kind==="rejected"?outcome.code:null;
  const failureDetail=outcome.kind==="sent"?null:outcome.error;
  const settled=await updateMessageDelivery({tenantId:input.tenantId,messageId:input.messageId,status,externalMessageId:outcome.kind==="sent"?outcome.externalId:null,failureCode,failureDetail,onlyIfSending:true})??await getHandoffMessage(input.tenantId,input.conversationId,input.messageId);
  if ((settled?.status ?? status) === "failed") {
    await alertHumanSendFailed(input.tenantId, input.clientId, { route: "direct", reason: input.reason, code: (settled ? settled.failure_code : failureCode) ?? "failed", conversationId: input.conversationId, messageId: input.messageId });
  }
  const agent=await getAgentSummary(input.agentUserId);
  return {id:input.messageId,sender:"human_agent",agentName:agent?.name??null,agentUserId:input.agentUserId,text:input.text,contentType:"text",status:settled?.status??status,failureCode:settled?settled.failure_code:failureCode,failureDetail:settled?settled.failure_detail:failureDetail,occurredAt:(settled?.occurred_at??new Date()).toISOString(),payload:null};
}

// ── private helpers (NOT server actions — not exported) ──────────────────────

type WebhookGuard =
  | { ok: true; webhook: { url: string; secret: string } }
  | { ok: false; result: Extract<SendActionResult, { ok: false }> };

async function resolveEnabledWebhook(tenantId: string, n8nWorkflowId: string): Promise<WebhookGuard> {
  const webhook = await getWebhookForWorkflow(tenantId, n8nWorkflowId);
  if (!webhook) {
    return {
      ok: false,
      result: { ok: false, code: "no_webhook", error: "Este flujo no tiene configurado el envío de mensajes." },
    };
  }
  if (!webhook.enabled || await inactiveCloud(tenantId, webhook.url)) {
    return {
      ok: false,
      result: { ok: false, code: "disabled", error: "El envío anterior está desactivado. Revisa la conexión de WhatsApp de este hilo. No se envió el mensaje." },
    };
  }
  return { ok: true, webhook: { url: webhook.url, secret: webhook.secret } };
}

/**
 * POST one message and reconcile its status + the webhook health signal. Returns the
 * serialized message view (sent OR failed) for immediate optimistic reconciliation.
 */
async function deliverMessage(
  tenantId: string,
  clientId: string,
  conv: InboxConversationDetail,
  webhook: { url: string; secret: string },
  msg: { id: string; text: string; agentUserId: string },
  reason: ReplyRouteReason,
): Promise<InboxMessageView> {
  const agent = await getAgentSummary(msg.agentUserId);
  const outcome = await sendToWebhook({
    url: webhook.url,
    secret: webhook.secret,
    body: {
      type: "handoff.send_message",
      idempotency_key: msg.id,
      workflow_ref: conv.n8n_workflow_id,
      conversation_ref: conv.conversation_ref,
      text: msg.text,
      agent: { id: msg.agentUserId, name: agent?.name ?? null },
    },
  });

  let status: "sent" | "failed";
  let externalMessageId: string | null = null;
  let failureCode: string | null = null;
  let failureDetail: string | null = null;
  let deliveryResult: "sent" | "rejected" | "failed";

  if (outcome.kind === "sent") {
    status = "sent";
    externalMessageId = outcome.externalMessageId;
    deliveryResult = "sent";
  } else if (outcome.kind === "rejected") {
    status = "failed";
    failureCode = outcome.code ?? "REJECTED";
    failureDetail = outcome.detail ?? "El canal rechazó el mensaje.";
    deliveryResult = "rejected";
  } else {
    status = "failed";
    failureCode = "DELIVERY_FAILED";
    failureDetail = outcome.detail;
    deliveryResult = "failed";
  }

  const updated = await updateMessageDelivery({
    tenantId,
    messageId: msg.id,
    status,
    externalMessageId,
    failureCode,
    failureDetail,
  });
  await setDeliveryResult(tenantId, conv.n8n_workflow_id, deliveryResult);
  if (status === "failed") {
    await alertHumanSendFailed(tenantId, clientId, { route: "workflow", reason, code: failureCode ?? "failed", conversationId: conv.id, messageId: msg.id });
  }

  return {
    id: msg.id,
    sender: "human_agent",
    agentName: agent?.name ?? null,
    text: updated?.text ?? msg.text,
    contentType: updated?.content_type ?? "text",
    status,
    failureCode,
    failureDetail,
    occurredAt: (updated?.occurred_at ?? new Date()).toISOString(),
    // A human reply sent from the composer is plain text; structured payloads are
    // written by the agent side, never here.
    payload: null,
  };
}

/** saas-4A-2: what each message records about its way out (the Inbox and MAI's checks read it). */
function routeMetadata(route: ReplyRoute, reason: ReplyRouteReason): Record<string, string> {
  return { reply_route: route, reply_route_reason: reason };
}

/**
 * saas-4A-2: a reply written by the team did not go out → `human_send_failed` for MAI (one open alert
 * per client, counted; the catalog's cooldown applies). Only ids and codes, never the text or the
 * customer. Never throws.
 */
async function alertHumanSendFailed(
  tenantId: string,
  clientId: string,
  f: { route: ReplyRoute; reason: ReplyRouteReason; code: string; conversationId: string; messageId: string | null },
): Promise<void> {
  countReply(f.route === "direct" ? "send_failed_direct" : "send_failed_workflow");
  await raiseAlertSafely({
    kind: "human_send_failed",
    tenantId,
    clientId,
    subjectRef: "human_replies",
    detail: { route: f.route, route_reason: f.reason, code: f.code, conversation_id: f.conversationId, message_id: f.messageId },
  });
}

function revalidateThread(clientId: string, conversationId: string): void {
  revalidatePath(`/clients/${clientId}/inbox/${conversationId}`);
  revalidatePath(`/clients/${clientId}/inbox`);
}
