import { isClientModuleEnabled, isSchedulingBookable } from "../db/repositories/clientModules.js";

/**
 * saas-3.4b — THE module gate of the bot's tools: one answer to «may this client use this tool?»,
 * applied by the web routes n8n calls (web/lib/schedulingApi.ts through resolveMachineSchedulingScope,
 * web/lib/crmApi.ts, the /context route) and by the engine before every tool call
 * (src/engine/tools.ts). The rule is the one the routes always applied:
 *
 *   scheduling — the client's scheduling module is on AND bookable (isSchedulingBookable);
 *   crm        — the crm module is on;
 *   inbox      — the inbox module is on (escalations re-check it race-safely inside transitionMode).
 *
 * A default client never has modules: callers refuse it before (its workflow resolves to it).
 * The answer is a plain boolean; each caller keeps its own refusal body, so the routes answer
 * byte-for-byte as before.
 */
export type ToolModule = "scheduling" | "crm" | "inbox";

export async function toolModuleEnabled(tenantId: string, clientId: string, module: ToolModule): Promise<boolean> {
  if (module === "scheduling") return isSchedulingBookable(tenantId, clientId);
  return isClientModuleEnabled(tenantId, clientId, module);
}

/** The machine body a refused module returns (scheduling / CRM routes). */
export function moduleDisabledMessage(module: ToolModule): string {
  if (module === "scheduling") return "Scheduling module is disabled for this client.";
  if (module === "crm") return "CRM module is disabled for this client.";
  return "Inbox module is disabled for this client.";
}
