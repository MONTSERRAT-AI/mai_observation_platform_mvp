import { getAgentSummary, type ConversationRow } from "../../db/repositories/handoff.js";

/** The handoff contract's conversation projection: { id, mode, assigned_agent:{id,name}|null }.
 *  (saas-3.1: moved from web/lib/handoffApi.ts, which re-exports it.) */
export async function formatConversation(conv: ConversationRow): Promise<{
  id: string;
  mode: ConversationRow["mode"];
  assigned_agent: { id: string; name: string | null } | null;
}> {
  const assigned_agent = conv.assigned_agent_user_id
    ? await getAgentSummary(conv.assigned_agent_user_id)
    : null;
  return { id: conv.id, mode: conv.mode, assigned_agent };
}
