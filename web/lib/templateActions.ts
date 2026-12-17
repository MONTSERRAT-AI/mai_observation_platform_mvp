"use server";

import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { getAccessScope, can } from "./access";
import { checkInboxAccess, isUuid } from "./inboxData";
import { getConversationForClient } from "@worker/db/repositories/handoff.js";
import { ensureReplyRoute } from "@worker/inboxChannels/replyRoute.js";
import { getConversationChannel, getConversationRecipient, listChannelAccounts } from "@worker/db/repositories/inboxChannels.js";
import { getChannelCredentials, getChannelCatalogCredentials } from "@worker/inboxChannels/credentials.js";
import { readMetaConfiguration } from "@worker/inboxChannels/meta.js";
import { metaRecipient } from "@worker/inboxChannels/recipient.js";
import { getOfficialCatalog, replaceOfficialCatalog, recordOfficialCatalogError, getTemplateAttempt, claimTemplateAttempt, finishTemplateAttempt } from "@worker/db/repositories/inboxTemplates.js";
import { fetchTemplateCatalog, fetchCurrentTemplate, sendOfficialTemplate } from "@worker/inboxTemplates/meta.js";
import { paceWhatsappSend } from "@worker/connections/sendPace.js";
import { renderTemplateText, sameTemplateDefinition, templateDisabledReason, templateMessagePayload, validateTemplateValues, type TemplateCatalog } from "@worker/inboxTemplates/model.js";

/** Viewing the catalog never requests account administration or sends a message. */
export async function loadTemplateCatalogAction(clientId: string, accountId?: string): Promise<{ ok: true; catalog: TemplateCatalog } | { ok: false; error: string }> {
  const scope = await getAccessScope();
  if (!isUuid(clientId) || (accountId !== undefined && !isUuid(accountId)) || await checkInboxAccess(scope, clientId, "inbox.view") !== "ok") return { ok: false, error: "No tienes acceso a estas plantillas." };
  const accounts = (await listChannelAccounts(scope.tenantId, clientId)).filter(a => a.kind === "whatsapp").map(a => ({ accountId: a.id, label: a.label, address: a.address, state: a.state }));
  const account = accountId ? accounts.find(a => a.accountId === accountId) : accounts.find(a => a.state === "connected") ?? accounts[0];
  if (accountId && !account) return { ok: false, error: "No tienes acceso a esta cuenta." };
  if (!account) return { ok: true, catalog: { account: null, accounts, templates: [], verifiedAt: null, error: null, unavailable: true, canSend: false, canReply: can(scope, "inbox.reply", clientId) } };
  const key = { tenantId: scope.tenantId, clientId, accountId: account.accountId };
  const [snapshot, credentials, sendCredentials] = await Promise.all([getOfficialCatalog(key), getChannelCatalogCredentials(scope.tenantId, clientId, account.accountId), getChannelCredentials(scope.tenantId, clientId, account.accountId)]);
  const available = !!credentials;
  return { ok: true, catalog: { ...snapshot, accounts, account, unavailable: !available, canSend: can(scope, "inbox.reply", clientId) && !!sendCredentials, canReply: can(scope, "inbox.reply", clientId) } };
}

export async function refreshTemplateCatalogAction(clientId: string, accountId: string): Promise<{ ok: true; catalog: TemplateCatalog } | { ok: false; error: string }> {
  const scope = await getAccessScope();
  if (!isUuid(clientId) || !isUuid(accountId) || await checkInboxAccess(scope, clientId, "inbox.view") !== "ok") return { ok: false, error: "No tienes acceso a estas plantillas." };
  const key = { tenantId: scope.tenantId, clientId, accountId };
  const credentials = await getChannelCatalogCredentials(scope.tenantId, clientId, accountId);
  if (!credentials) {
    return { ok: false, error: "El catálogo necesita una autorización vigente de administración de esta cuenta en Meta. Los últimos datos guardados se conservan; la recepción se comprueba por separado." };
  }
  try {
    const startedAt = new Date().toISOString();
    const templates = await fetchTemplateCatalog({ ...credentials, wabaId: credentials.wabaId, phoneNumberId: credentials.phoneNumberId, accessToken: credentials.accessToken, appSecret: readMetaConfiguration()?.appSecret });
    await replaceOfficialCatalog(key, templates, startedAt);
  } catch {
    await recordOfficialCatalogError(key, "No pudimos actualizar el catálogo desde Meta. Revisa la conexión y vuelve a intentarlo.");
  }
  return loadTemplateCatalogAction(clientId, accountId);
}

export async function loadTemplateSelectorAction(clientId: string, conversationId: string, accountId?: string): Promise<{ ok: true; catalog: TemplateCatalog; recipient: string; contactName: string | null } | { ok: false; error: string }> {
  const scope = await getAccessScope();
  if (!isUuid(clientId) || !isUuid(conversationId) || (accountId !== undefined && !isUuid(accountId)) || await checkInboxAccess(scope, clientId, "inbox.view") !== "ok") return { ok: false, error: "No tienes acceso a esta conversación." };
  const [conv, linkedChannel] = await Promise.all([getConversationForClient(scope.tenantId, clientId, conversationId), getConversationChannel(scope.tenantId, clientId, conversationId)]);
  let channel = linkedChannel;
  // saas-4A-2: a thread the reply route links on send (client on «mai», Gallery-style workflow thread)
  // is linked when someone who may reply opens the selector, so its templates can go out.
  if (conv && !channel && await checkInboxAccess(scope, clientId, "inbox.reply") === "ok") {
    const route = await ensureReplyRoute(scope.tenantId, clientId, conv);
    if (route.ok && route.link) channel = await getConversationChannel(scope.tenantId, clientId, conversationId);
  }
  if (!conv || !channel || channel.kind !== "whatsapp" || (accountId && accountId !== channel.accountId)) return { ok: false, error: "Las plantillas de WhatsApp solo están disponibles en conversaciones vinculadas a esa cuenta." };
  const recipient = await getConversationRecipient(scope.tenantId, clientId, conversationId, channel.accountId);
  if (!recipient) return { ok: false, error: "Esta conversación no tiene un destinatario de WhatsApp verificado." };
  const loaded = await loadTemplateCatalogAction(clientId, channel.accountId);
  return loaded.ok ? { ...loaded, recipient, contactName: conv.contact_name } : loaded;
}

export async function sendTemplateAction(clientId: string, input: { conversationId: string; accountId: string; templateId: string; values: Record<string, string>; requestKey: string }): Promise<{ ok: true; kind: "sent" | "unknown"; messageId: string } | { ok: false; error: string }> {
  const scope = await getAccessScope();
  if (!isUuid(clientId) || await checkInboxAccess(scope, clientId, "inbox.reply") !== "ok") return { ok: false, error: "No tienes permiso para enviar mensajes en este negocio." };
  if (!input || !isUuid(input.conversationId) || !isUuid(input.accountId) || !isUuid(input.requestKey) || !/^\d+$/.test(input.templateId)) return { ok: false, error: "Revisa la plantilla y vuelve a abrir el selector." };
  const { conversationId, accountId } = input;
  const key = { tenantId: scope.tenantId, clientId, accountId };
  const [conv, channel] = await Promise.all([getConversationForClient(scope.tenantId, clientId, conversationId), getConversationChannel(scope.tenantId, clientId, conversationId)]);
  if (!conv || channel?.accountId !== accountId || channel.kind !== "whatsapp" || channel.transport !== "meta") return { ok: false, error: "Esta conversación no está vinculada a esa cuenta oficial de WhatsApp." };
  if (conv.mode !== "human") return { ok: false, error: "Toma la conversación para enviar una plantilla." };
  // A duplicate response is safe to inspect even if the account disconnected afterwards.
  const previous = await getTemplateAttempt(key, conversationId, input.requestKey);
  if (previous) return previous.outcome === "rejected" ? { ok: false, error: "Meta rechazó este intento. No se volvió a enviar." } : { ok: true, kind: previous.outcome, messageId: previous.messageId };
  const [credentials, recipient] = await Promise.all([getChannelCredentials(scope.tenantId, clientId, accountId), getConversationRecipient(scope.tenantId, clientId, conversationId, accountId)]);
  if (!credentials || credentials.kind !== "whatsapp" || credentials.state !== "connected" || !credentials.providerReady || !credentials.wabaId || !credentials.phoneNumberId || !credentials.accessToken || !recipient || !metaRecipient(recipient)) return { ok: false, error: "La cuenta no tiene una conexión verificada para enviar. Tu borrador sigue guardado." };
  const remote = { ...credentials, wabaId: credentials.wabaId, phoneNumberId: credentials.phoneNumberId, accessToken: credentials.accessToken, appSecret: readMetaConfiguration()?.appSecret };
  const catalog = await getOfficialCatalog(key);
  const cached = catalog.templates.find(t => t.id === input.templateId);
  if (!cached) return { ok: false, error: "La plantilla no pertenece al catálogo verificado de esta cuenta. Actualiza el catálogo." };
  let template;
  try { template = await fetchCurrentTemplate(remote, cached.id); }
  catch { return { ok: false, error: "No pudimos verificar la aprobación actual en Meta. No se envió ningún mensaje; puedes revisar la conexión e intentarlo después." }; }
  const disabled = templateDisabledReason(template);
  if (disabled) return { ok: false, error: disabled };
  // An updated provider body must be reviewed afresh, never silently sent with stale text.
  if (!sameTemplateDefinition(template, cached)) return { ok: false, error: "La plantilla cambió en Meta. Actualiza el catálogo y revisa de nuevo su contenido antes de enviarla." };
  const validated = validateTemplateValues(template, input.values);
  if (!validated.ok) return validated;
  const payload = templateMessagePayload(template, validated.values, recipient);
  const fingerprint = createHash("sha256").update(JSON.stringify({ accountId, conversationId, payload })).digest("hex");
  let claim;
  try { claim = await claimTemplateAttempt({ ...key, conversationId, requestKey: input.requestKey, fingerprint, agentUserId: scope.userId, template, text: renderTemplateText(template, validated.values) }); }
  catch { return { ok: false, error: "No se pudo preparar el envío. La conversación o la cuenta pudo cambiar; revisa el hilo." }; }
  if (!claim.claimed) return claim.attempt.outcome === "rejected" ? { ok: false, error: "Meta rechazó este intento. No se volvió a enviar." } : { ok: true, kind: claim.attempt.outcome, messageId: claim.attempt.messageId };
  await paceWhatsappSend(remote.phoneNumberId); // saas-ES 3d: under 20 messages per second per number
  const outcome = await sendOfficialTemplate(remote, { ...payload, biz_opaque_callback_data: claim.attempt.messageId });
  try { await finishTemplateAttempt(key, claim.attempt, outcome); }
  catch { return { ok: true, kind: "unknown", messageId: claim.attempt.messageId }; }
  revalidatePath(`/clients/${clientId}/inbox`);
  const settled = await getTemplateAttempt(key, conversationId, input.requestKey);
  const kind = settled?.outcome ?? outcome.kind;
  return kind === "rejected" ? { ok: false, error: outcome.kind === "rejected" ? outcome.error : "Meta informó que la plantilla no se entregó." } : { ok: true, kind, messageId: claim.attempt.messageId };
}
