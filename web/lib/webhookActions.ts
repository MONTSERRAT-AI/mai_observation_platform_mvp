"use server";

import { revalidatePath } from "next/cache";
import { requireFullAccessForAction } from "./access";
import { validateWebhookUrl } from "./webhookUrl";
import {
  activatePendingSecret,
  deleteWebhook,
  discardPendingSecret,
  prepareWebhookSecret,
  recentHumanReplies,
  revealWebhookSecret,
  setWebhookEnabled,
  upsertWebhook,
} from "@worker/db/repositories/webhooks.js";

/**
 * Handoff-webhook registration actions. OWNER/ADMIN ONLY — requireFullAccessForAction
 * throws for a member, so the gate is at the DATA LAYER (a member is denied here, not
 * merely hidden). Tenant id comes from the session scope; the workflow id is the
 * n8n_workflow_id from the settings route. Secrets are returned to the client ONLY on
 * first creation, «preparar» (once) and an explicit reveal. Every change is audited in
 * handoff_webhook_audit (saas-2.8), never with a secret.
 *
 * Rotation = two steps (no overlap: Gallery's n8n receiver accepts one signature only):
 * prepare → the operator copies the new value into n8n WITHOUT saving → activate → save in n8n.
 */

type SaveResult =
  | { ok: true; createdSecret: string | null }
  | { ok: false; error: string };

/** Human replies in the last 30 minutes — the «momento tranquilo» check. Counts only. */
export interface ReplyActivity {
  last30m: number;
  lastAt: string | null; // ISO
}

async function activity(tenantId: string, workflowId: string): Promise<ReplyActivity> {
  const a = await recentHumanReplies(tenantId, workflowId, 30);
  return { last30m: a.count, lastAt: a.lastAt?.toISOString() ?? null };
}

/** Create or update the webhook URL. First creation mints + returns the secret once. */
export async function configureWebhookAction(
  workflowId: string,
  url: string,
): Promise<SaveResult> {
  const { tenantId, userId } = await requireFullAccessForAction();
  const validated = validateWebhookUrl(url);
  if (!validated.ok) return { ok: false, error: validated.error };
  const { createdSecret } = await upsertWebhook({
    tenantId,
    n8nWorkflowId: workflowId,
    url: validated.url,
    actor: { userId },
  });
  revalidateSettings(workflowId);
  return { ok: true, createdSecret };
}

/** Rotation step 1: the new value, shown once. MAI keeps signing with the current one. */
export async function prepareWebhookSecretAction(
  workflowId: string,
): Promise<{ ok: true; secret: string; preparedAt: string; activity: ReplyActivity } | { ok: false; error: string }> {
  const { tenantId, userId } = await requireFullAccessForAction();
  const prepared = await prepareWebhookSecret(tenantId, workflowId, { userId });
  if (!prepared) return { ok: false, error: "Este flujo no tiene configurado el envío de mensajes." };
  revalidateSettings(workflowId);
  return { ok: true, secret: prepared.secret, preparedAt: prepared.preparedAt.toISOString(), activity: await activity(tenantId, workflowId) };
}

/** Fresh «respuestas humanas en los últimos 30 min» right before activating. */
export async function webhookReplyActivityAction(workflowId: string): Promise<ReplyActivity> {
  const { tenantId } = await requireFullAccessForAction();
  return activity(tenantId, workflowId);
}

/** Rotation step 2: the prepared value becomes THE secret now; the old one stops validating. */
export async function activateWebhookSecretAction(
  workflowId: string,
): Promise<{ ok: true; rotatedAt: string } | { ok: false; error: string }> {
  const { tenantId, userId } = await requireFullAccessForAction();
  const before = await activity(tenantId, workflowId);
  const res = await activatePendingSecret(tenantId, workflowId, { userId }, { human_replies_last_30m: before.last30m });
  if (!res.ok) {
    const error =
      res.reason === "no_webhook"
        ? "Este flujo no tiene configurado el envío de mensajes."
        : res.reason === "expired"
          ? "La clave preparada tiene más de 24 horas. Prepara una nueva."
          : "No hay una clave nueva preparada.";
    return { ok: false, error };
  }
  revalidateSettings(workflowId);
  return { ok: true, rotatedAt: res.rotatedAt.toISOString() };
}

/** Throw away a prepared value that was never activated. */
export async function discardWebhookSecretAction(workflowId: string): Promise<{ ok: boolean }> {
  const { tenantId, userId } = await requireFullAccessForAction();
  const ok = await discardPendingSecret(tenantId, workflowId, { userId });
  revalidateSettings(workflowId);
  return { ok };
}

/** Reveal the current secret to the owner/admin (explicit click, audited). */
export async function revealWebhookSecretAction(
  workflowId: string,
): Promise<{ ok: boolean; secret?: string; error?: string }> {
  const { tenantId, userId } = await requireFullAccessForAction();
  const secret = await revealWebhookSecret(tenantId, workflowId, { userId });
  if (!secret) return { ok: false, error: "Este flujo no tiene configurado el envío de mensajes." };
  return { ok: true, secret };
}

/** Enable/disable sending for this workflow (kill switch). */
export async function setWebhookEnabledAction(
  workflowId: string,
  enabled: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const { tenantId, userId } = await requireFullAccessForAction();
  const changed = await setWebhookEnabled(tenantId, workflowId, enabled, { userId });
  if (!changed) return { ok: false, error: "Este flujo no tiene configurado el envío de mensajes." };
  revalidateSettings(workflowId);
  return { ok: true };
}

/** Delete the webhook entirely. */
export async function deleteWebhookAction(
  workflowId: string,
): Promise<{ ok: boolean; error?: string }> {
  const { tenantId, userId } = await requireFullAccessForAction();
  await deleteWebhook(tenantId, workflowId, { userId });
  revalidateSettings(workflowId);
  return { ok: true };
}

function revalidateSettings(workflowId: string): void {
  // The settings page is nested under a client/workflow path; revalidate broadly so
  // the status re-renders regardless of which client URL it was reached through.
  revalidatePath(`/clients`, "layout");
  void workflowId;
}
