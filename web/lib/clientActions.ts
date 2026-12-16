"use server";

import { revalidatePath } from "next/cache";
import {
  assignWorkflowToClient,
  countMembersAssignedToClient,
  deleteClient,
  getClientById,
  renameClient,
  updateClientChartColor,
  updateClientLogo,
} from "@worker/db/repositories/clients.js";
import { isChartColorSlot } from "@worker/analytics/chartColors.js";
import { createNewBusiness, NewBusinessError } from "@worker/saas/newBusiness.js";
import { getCurrentTenantId } from "./tenant";
import { requireFullAccessForAction } from "./access";
import { getServerSession } from "./session";
import { deleteLogo, isR2Configured, uploadLogo } from "./r2";

/**
 * Server actions for the Clients & Workflows view. Client management is an
 * owner/admin capability, so every action FIRST gates on requireFullAccessForAction()
 * (a member can't reach the UI, but the action fails closed if invoked directly).
 * Each then resolves the tenant via getCurrentTenantId() and delegates to the
 * (already proven, cross-tenant-safe) clients repo — no SQL is built here, and a
 * foreign client/workflow id can never take effect (the repo validates ownership).
 * They revalidate /clients so the server-rendered folder view reflects the change.
 */

/**
 * Create a new (non-default) business. Name is required; duplicates are allowed (clients are
 * id-keyed, like folders). saas-C1: no n8n needed — createNewBusiness writes, in one transaction,
 * the client, its modules (CRM, Inbox, Agenda), an INACTIVE site and the assistant's unpublished
 * draft (núcleo@2 + barbería@2). Returns the new client id so the caller can attach a logo and
 * invite the Dueño (createInvitationAction) in the next steps.
 */
export async function createClientAction(
  name: string,
): Promise<{ ok: boolean; error?: string; clientId?: string; siteSlug?: string }> {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "Escribe el nombre del negocio." };
  if (trimmed.length > 120) return { ok: false, error: "El nombre es muy largo (máximo 120)." };
  const scope = await requireFullAccessForAction(); // owner/admin only — client management is not a member capability
  const tenantId = await getCurrentTenantId();
  const actorName = (await getServerSession())?.user?.name?.trim() || null;
  try {
    const created = await createNewBusiness({ tenantId, name: trimmed, actor: { userId: scope.userId, name: actorName } });
    revalidatePath("/");
    return { ok: true, clientId: created.client.id, siteSlug: created.site.slug };
  } catch (err) {
    if (err instanceof NewBusinessError) return { ok: false, error: err.message };
    return { ok: false, error: "No se pudo crear el negocio. Inténtalo de nuevo." };
  }
}

/**
 * Upload (or replace) a client's logo. Tenant-scoped: the acting tenant comes
 * from the session, and the target client is validated to belong to it via the
 * repo (a foreign clientId → "not found", never an upload for another tenant's
 * client). The file is validated + stored by the R2 module under a tenant/client-
 * scoped key with a server-generated random name; the public URL is persisted on
 * the client row. A replaced logo's old object is best-effort deleted.
 *
 * Takes FormData ({ clientId, logo: File }) — the standard server-action upload
 * shape. No-ops gracefully (clear error) when R2 isn't configured.
 */
export async function uploadClientLogoAction(
  formData: FormData,
): Promise<{ ok: boolean; error?: string }> {
  if (!isR2Configured) return { ok: false, error: "Subir logos no está configurado." };

  const clientId = String(formData.get("clientId") ?? "");
  const file = formData.get("logo");
  if (!clientId) return { ok: false, error: "Falta el negocio." };
  if (!(file instanceof File)) return { ok: false, error: "No elegiste ninguna imagen." };

  await requireFullAccessForAction(); // owner/admin only — client management is not a member capability
  const tenantId = await getCurrentTenantId();
  // Ownership check (tenant isolation) — also yields the previous logo for cleanup.
  const client = await getClientById({ tenantId, clientId });
  if (!client) return { ok: false, error: "No encontramos el negocio." };

  const result = await uploadLogo(tenantId, clientId, file);
  if (!result.ok) return { ok: false, error: result.error };

  await updateClientLogo({ tenantId, clientId, logoUrl: result.url });

  // Drop the replaced object so logos don't accumulate (non-fatal on failure).
  if (client.logo_url && client.logo_url !== result.url) {
    try {
      await deleteLogo(client.logo_url);
    } catch {
      /* an orphaned old object is tolerable; never fail the upload over it */
    }
  }

  revalidatePath("/");
  return { ok: true };
}

/** Move a workflow to a client (both validated as this tenant's by the repo). */
export async function assignWorkflowAction(input: {
  workflowId: string;
  clientId: string;
}): Promise<{ ok: boolean }> {
  await requireFullAccessForAction(); // owner/admin only — client management is not a member capability
  const tenantId = await getCurrentTenantId();
  const ok = await assignWorkflowToClient({
    tenantId,
    workflowId: input.workflowId,
    clientId: input.clientId,
  });
  revalidatePath("/");
  return { ok };
}

/** Rename a (non-default) client. */
export async function renameClientAction(input: {
  clientId: string;
  name: string;
}): Promise<{ ok: boolean; error?: string }> {
  const trimmed = input.name.trim();
  if (!trimmed) return { ok: false, error: "Escribe el nombre del negocio." };
  if (trimmed.length > 120) return { ok: false, error: "El nombre es muy largo (máximo 120)." };
  await requireFullAccessForAction(); // owner/admin only — client management is not a member capability
  const tenantId = await getCurrentTenantId();
  const ok = await renameClient({ tenantId, clientId: input.clientId, name: trimmed });
  revalidatePath("/");
  return { ok, error: ok ? undefined : "No encontramos el negocio." };
}

/**
 * Set a client's chart color (a palette slot) or clear it (null = automatic). Only a slot of
 * the validated palette is accepted — never a free-form color string.
 */
export async function setClientChartColorAction(input: {
  clientId: string;
  chartColor: string | null;
}): Promise<{ ok: boolean; error?: string }> {
  if (input.chartColor !== null && !isChartColorSlot(input.chartColor)) return { ok: false, error: "Color desconocido." };
  await requireFullAccessForAction(); // owner/admin only — client management is not a member capability
  const tenantId = await getCurrentTenantId();
  const ok = await updateClientChartColor({ tenantId, clientId: input.clientId, chartColor: input.chartColor });
  revalidatePath("/");
  revalidatePath("/costos-ia");
  return { ok, error: ok ? undefined : "No encontramos el negocio." };
}

/**
 * Delete a client. The repo refuses the default client and reassigns a deleted
 * client's workflows to the default (they move to "Unassigned", never orphaned).
 * RBAC-3: if any tenant MEMBERS are scoped to this client, deletion is blocked
 * ('has_members' + count) — the caller asks the owner to reassign/remove them
 * first (on the Team page), instead of an opaque FK error.
 */
export async function deleteClientAction(input: {
  clientId: string;
}): Promise<{
  ok: boolean;
  result: "deleted" | "not_found" | "is_default" | "has_members";
  memberCount?: number;
}> {
  await requireFullAccessForAction(); // owner/admin only — client management is not a member capability
  const tenantId = await getCurrentTenantId();
  const result = await deleteClient({ tenantId, clientId: input.clientId });
  if (result === "has_members") {
    const memberCount = await countMembersAssignedToClient({ tenantId, clientId: input.clientId });
    return { ok: false, result, memberCount };
  }
  revalidatePath("/");
  return { ok: result === "deleted", result };
}
