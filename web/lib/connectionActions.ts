"use server";

import { revalidatePath } from "next/cache";
import { requireFullAccessForAction } from "./access";
import { createConnectionForTenant } from "@worker/connections/createConnection.js";
import { retireN8nCloud } from "@worker/connections/retireN8n.js";
import { cloudHost } from "@worker/n8n/cloudHost.js";
import { listConnectionsForTenant, setConnectionActiveForTenant } from "@worker/db/repositories/n8nConnections.js";

/**
 * Connection server actions. AGENCY-ONLY: gated by requireFullAccessForAction (owner/admin),
 * like every other tenant-wide action — a client member is DENIED at the data layer, not
 * merely hidden in the UI. Tenant id comes from the session scope, never from the client.
 * The API key flows IN from the form (unavoidable — the user types it) but is NEVER returned
 * or logged: the action returns only { ok, error? }, and the key is encrypted server-side.
 */
export async function addConnectionAction(input: {
  name: string;
  baseUrl: string;
  apiKey: string;
}): Promise<{ ok: boolean; error?: string }> {
  const { tenantId } = await requireFullAccessForAction();
  const result = await createConnectionForTenant({
    tenantId,
    name: input.name,
    baseUrl: input.baseUrl,
    apiKey: input.apiKey,
  });
  if (!result.ok) {
    return { ok: false, error: result.error };
  }
  revalidatePath("/settings/connections");
  revalidatePath("/");
  revalidatePath("/");
  return { ok: true };
}

export async function setConnectionActiveAction(input: {
  id: string;
  isActive: boolean;
}): Promise<{ ok: boolean }> {
  const { tenantId } = await requireFullAccessForAction();
  if (typeof input.isActive !== "boolean" || typeof input.id !== "string") return { ok: false };
  if (!input.isActive) {
    // An old tab must not skip the Cloud retirement checks.
    const conn = (await listConnectionsForTenant(tenantId)).find(c => c.id === input.id);
    if (!conn || cloudHost(conn.n8n_base_url)) return { ok: false };
  }
  if (!await setConnectionActiveForTenant({ tenantId, id: input.id, isActive: input.isActive })) return { ok: false };
  revalidatePath("/settings/connections");
  revalidatePath("/");
  return { ok: true };
}

export async function retireConnectionAction(id: string) {
  const { tenantId, userId } = await requireFullAccessForAction();
  if (typeof id !== "string") throw new Error("Identificador no válido.");
  const result = await retireN8nCloud(tenantId, userId, id);
  if (result.ok) {
    revalidatePath("/settings/connections");
    revalidatePath("/");
  }
  return result;
}
