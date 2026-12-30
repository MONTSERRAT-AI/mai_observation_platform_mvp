import { headers } from "next/headers";
import { isChromelessPath } from "@/lib/shellChrome";
import { getSessionScope, isSchedulingStaff } from "@/lib/access";
import { getServerSession } from "@/lib/session";
import { buildEnabledModulesMap } from "@/lib/enabledModulesMap";
import { engineClientStates, type EngineClientState } from "@worker/agentTurns/view.js";
import { countWorkflowsForClient, getClientById, getDefaultClientForTenant, listClientsForTenant } from "@worker/db/repositories/clients.js";
import {
  listClientModules,
  listClientModulesForTenant,
} from "@worker/db/repositories/clientModules.js";
import {
  countUnconfiguredAds,
  unconfiguredAdCountsByClient,
} from "@worker/db/repositories/attribution.js";
import { readMetaBaseConfiguration } from "@worker/inboxChannels/meta.js";
import { AppSidebar } from "./AppSidebar";

/**
 * Server wrapper that feeds the access scope into the (client) AppSidebar. The
 * sidebar is route-reactive (usePathname) so it must stay a client component, but
 * the role/scope + account identity come from the session at the data layer — never
 * the URL.
 *
 * We pass MINIMAL data:
 *  - memberClientId: when set (a member), the tenant-level rail shows their single
 *    client's surfaces instead of the Hub + Clients & Workflows management.
 *  - defaultClientId (owner/admin): identifies the "Unassigned" client by its real
 *    is_default row — the rail hides Modules for it.
 *  - enabledModules: clientId → ENABLED module keys. Owner/admin: the whole tenant in
 *    ONE query, with the DEFAULT client's rows EXCLUDED (Unassigned never shows
 *    Contacts/Agenda). A member gets only their client's entry.
 *  - email / role / clientLabel: identity for the fixed account footer (the SAME
 *    account menu the header uses — one shared implementation).
 * The rail never renders workflow names (the header switcher + the Workflows list own
 * that), so NO workflow list is serialized here — a member never receives any
 * workflow data through the sidebar.
 * Graceful (non-redirecting) like AppHeader — the page itself owns any redirect;
 * logged-out → no rail.
 */
export async function AppSidebarServer() {
  // The PUBLIC booking page renders with no app chrome, even for a signed-in operator
  // (same rule as AppHeader). x-pathname comes from middleware — UX only, not a gate.
  const pathname = (await headers()).get("x-pathname") ?? "";
  if (isChromelessPath(pathname)) return null;
  const scope = await getSessionScope();
  if (!scope) return null;
  const session = await getServerSession();
  const email = session?.user?.email ?? "";
  const name = session?.user?.name ?? null;

  let defaultClientId: string | null = null;
  let enabledModules: Record<string, string[]> = {};
  let adCounts: Record<string, number> = {};
  let clientLabel: string | null = null;
  // The rail names the page's business while the top bar is hidden (AppSidebar). Same
  // scope as the header's client list: a member only ever receives their own.
  let clientNames: Record<string, string> = {};
  // saas-C1: the businesses with no n8n workflow — the rail hides «Actividad de automatizaciones»
  // for them (ids only; no workflow data is serialized).
  let clientsWithoutWorkflows: string[] = [];
  let assistantStates: Record<string, EngineClientState> = {};

  if (scope.memberClientId) {
    // Member: their client's module rows only.
    const [memberClient, moduleRows, unconfigured, workflowCount] = await Promise.all([
      getClientById({ tenantId: scope.tenantId, clientId: scope.memberClientId }),
      listClientModules(scope.tenantId, scope.memberClientId),
      countUnconfiguredAds(scope.tenantId, scope.memberClientId),
      countWorkflowsForClient(scope.tenantId, scope.memberClientId),
    ]);
    if (workflowCount === 0) clientsWithoutWorkflows = [scope.memberClientId];
    // A default client never exposes modules (defensive: a member shouldn't be
    // scoped to the default, but fail closed if data says otherwise).
    if (memberClient && !memberClient.is_default) {
      enabledModules = buildEnabledModulesMap(moduleRows, null);
      adCounts = { [scope.memberClientId]: unconfigured }; // only their own client's count
    }
    // Their client name — so the footer/menu shows where they're scoped.
    clientLabel = memberClient ? (memberClient.is_default ? "Unassigned" : memberClient.name) : null;
    if (memberClient && !memberClient.is_default) clientNames = { [memberClient.id]: memberClient.name };
  } else {
    const [defaultClient, moduleRows, counts, clients, engineStates] = await Promise.all([
      getDefaultClientForTenant(scope.tenantId),
      listClientModulesForTenant(scope.tenantId), // one query, no N+1
      unconfiguredAdCountsByClient(scope.tenantId), // one grouped query, no N+1
      listClientsForTenant(scope.tenantId),
      // saas-5a: the switch + «has engine turns» per business, for «Turnos del asistente» (agency only).
      // A failed read only hides that item; it never breaks the rail.
      engineClientStates(scope.tenantId).catch(() => ({} as Record<string, EngineClientState>)),
    ]);
    assistantStates = engineStates;
    clientNames = Object.fromEntries(clients.filter((c) => !c.is_default).map((c) => [c.id, c.name]));
    clientsWithoutWorkflows = clients.filter((c) => !c.is_default && c.workflow_count === 0).map((c) => c.id);
    defaultClientId = defaultClient?.id ?? null;
    // Default client's rows excluded — Unassigned never shows module links.
    enabledModules = buildEnabledModulesMap(moduleRows, defaultClientId);
    adCounts = counts;
  }

  return (
    <AppSidebar
      name={name}
      memberClientId={scope.memberClientId}
      defaultClientId={defaultClientId}
      enabledModules={enabledModules}
      adCounts={adCounts}
      email={email}
      role={scope.role}
      clientLabel={clientLabel}
      roleLabel={scope.roleLabel}
      permissions={[...scope.permissions]}
      staffBound={isSchedulingStaff(scope)}
      clientNames={clientNames}
      clientsWithoutWorkflows={clientsWithoutWorkflows}
      assistantStates={assistantStates}
      metaConfigured={readMetaBaseConfiguration() !== null}
    />
  );
}
