import "server-only";
import { getConversationChannel, listConversationChannels } from "@worker/db/repositories/inboxChannels.js";
import {isNativeAssistantConversationAvailable} from '@worker/db/repositories/nativeAssistant.js';
import { linkedConversationHasBot } from '@worker/assistant/returnToBot.js';
import { resolveReplyRoute, type ReplyThread } from '@worker/inboxChannels/replyRoute.js';
import { getSessionScope, can, inClientScope, type AccessScope } from "./access";
import { getClientById } from "@worker/db/repositories/clients.js";
import { botKey } from "@worker/scheduling/botValues.js";
import { isClientModuleEnabled } from "@worker/db/repositories/clientModules.js";
import { listTurnsForConversation } from "@worker/db/repositories/conversationTurns.js";
import {
  ACTIVITY_WINDOW_HOURS,
  getConversationForClient,
  getLatestEscalationReasons,
  listConversationsForClient,
  listConversationsForWorkflow,
  listConversationSchedulingEvents,
  listModeTransitions,
  listThreadMessages,
  type EscalationReasonRow,
  type InboxConversationRow,
  type InboxConversationDetail,
  type ThreadMessageRow,
} from "@worker/db/repositories/handoff.js";
import { parseAutomatedAuthor, parseMessagePayload, whatsappChange } from "./inboxView";
import { plainTemplateBubble, resolveTemplateBubbles, templateKind } from "@worker/whatsappMeta/inboxBubbles.js";
import { metaTemplatesByName, officialSnapshots, sentTemplateRefs, triggerTemplates } from "@worker/db/repositories/templateBubbles.js";
import { getInboxContactPipeline } from "@worker/db/repositories/pipeline.js";
import { originColumnChip, originColumnDetail, originGroupOf } from "./originDisplay";
import { STAGE_LABEL } from "./pipelineBoard";
import type {
  HistoryTurnView,
  ThreadEventView,
  ThreadSchedulingEventView,
  InboxConversationView,
  InboxHeaderView,
  InboxMessageView,
} from "./inboxView";

/** UUID guard so a non-UUID conversation id (e.g. a derived ref) never reaches a
 * `id = $` query and triggers a Postgres uuid-cast error on probing. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** Header capability is refreshed with each thread poll and mode action. Never infer it
 * from Meta transport, the sender's phone, or the shared workflow's owner. */
export async function loadInboxChannel(tenantId:string,clientId:string,conversationId:string,conv?:ReplyThread|null){
  // saas-4A-2: the header shows the channel the reply will actually use, with its route — so the
  // composer applies the window only when the reply goes direct, and a thread that a send would link
  // (client on «mai», Gallery-style workflow thread) already shows its connection and templates.
  const thread=conv??await getConversationForClient(tenantId,clientId,conversationId);
  if(!thread){
    const channel=await getConversationChannel(tenantId,clientId,conversationId);
    return channel?{...channel,assistantAvailable:channel.transport!=='meta'||await isNativeAssistantConversationAvailable(tenantId,clientId,conversationId)||await linkedConversationHasBot(tenantId,clientId,conversationId)}:null;
  }
  const route=await resolveReplyRoute(tenantId,clientId,thread);
  const channel=route.channel;
  if(!channel)return null;
  // A workflow thread a send would link has a bot (n8n or the engine, per the switch), like a linked one.
  if(route.link)return {...channel,replyRoute:route.route,assistantAvailable:true};
  return {...channel,replyRoute:route.route,assistantAvailable:channel.transport!=='meta'||await isNativeAssistantConversationAvailable(tenantId,clientId,conversationId)||await linkedConversationHasBot(tenantId,clientId,conversationId)};
}

/**
 * Server-side inbox data layer: resolves access for the session-authed JSON polling
 * routes (NON-redirecting, unlike the page helpers) and loads/serializes inbox data
 * into the client-safe wire shapes. Shared by the SSR pages and the poll routes so
 * both return identical shapes. This is NOT the machine handoff API.
 */

export type InboxAccess =
  | { ok: true; scope: AccessScope }
  | { ok: false; status: 401 | 404 };

/**
 * Authorize a session user for a client's inbox WITHOUT redirecting (for JSON
 * routes). 401 when unauthenticated; 404 when the client is bogus/foreign, outside a
 * member's scope, OR the `inbox` module is DISABLED for the client (deny-by-default,
 * never disclose existence — the disabled case is indistinguishable from missing).
 */
export async function resolveInboxAccess(clientId: string): Promise<InboxAccess> {
  const scope = await getSessionScope();
  if (!scope) return { ok: false, status: 401 };
  if ((await checkInboxAccess(scope, clientId, "inbox.view")) !== "ok") return { ok: false, status: 404 };
  return { ok: true, scope };
}

/**
 * THE inbox gate for an already-resolved scope (pages, JSON routes, Server Actions):
 * client in the login's scope → a real, non-default client of its tenant → `inbox`
 * module on → the permission (inbox.view to read, inbox.reply to act). The result names
 * the failed step so actions keep their messages; routes collapse all to a 404.
 */
export async function checkInboxAccess(
  scope: AccessScope,
  clientId: string,
  permission: "inbox.view" | "inbox.reply",
): Promise<"ok" | "not_found" | "disabled" | "forbidden"> {
  if (!inClientScope(scope, clientId)) return "not_found";
  const client = await getClientById({ tenantId: scope.tenantId, clientId });
  if (!client || client.is_default) return "not_found";
  if (!(await isClientModuleEnabled(scope.tenantId, clientId, "inbox"))) return "disabled";
  if (!can(scope, permission, clientId)) return "forbidden";
  return "ok";
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

function toConversationView(
  r: InboxConversationRow,
  reason?: EscalationReasonRow,
): InboxConversationView {
  return {
    id: r.id,
    conversationRef: r.conversation_ref,
    workflowId: r.n8n_workflow_id,
    workflowName: r.workflow_name,
    mode: r.mode,
    active: r.active,
    assignedAgentName: r.assigned_agent_name,
    assignedAgentUserId: r.assigned_agent_user_id,
    lastMessageText: r.last_message_text,
    lastMessageSender: r.last_message_sender,
    lastMessageContentType: r.last_message_content_type,
    lastMessageAt: iso(r.last_message_at),
    lastUserMessageAt: iso(r.last_user_message_at),
    createdAt: r.created_at.toISOString(),
    pendingSince: iso(r.pending_since),
    // Escalation reason is attached only for pending cards (batched, see loader).
    escalationReasonCode: reason?.reason_code ?? null,
    escalationDetail: reason?.detail ?? null,
    contactName: r.contact_name,
    contactVisitCount: r.contact_visit_count,
    channel: r.contact_channel,
  };
}

/**
 * wa-2 — the thread's messages, with each WhatsApp template laid out as its bubble. The lookups are
 * read-only SELECTs batched per thread (src/db/repositories/templateBubbles.ts); any failure there
 * leaves the body-only bubbles from toMessageView — a lookup can never break or hide the thread.
 */
async function withTemplateBubbles(tenantId: string, clientId: string, rows: ThreadMessageRow[]): Promise<InboxMessageView[]> {
  const views = rows.map(toMessageView);
  if (!views.some((v) => v.template)) return views;
  try {
    const bubbles = await resolveTemplateBubbles(rows, {
      sentTemplateRefs: (ids) => sentTemplateRefs(tenantId, clientId, ids),
      triggerTemplates: (ids) => triggerTemplates(tenantId, clientId, ids),
      metaTemplatesByName: (names) => metaTemplatesByName(tenantId, clientId, names),
      officialSnapshots: (ids) => officialSnapshots(tenantId, clientId, ids),
    });
    return views.map((v) => (bubbles.has(v.id) ? { ...v, template: bubbles.get(v.id)! } : v));
  } catch (err) {
    console.warn("wa-2: template bubble lookup failed; showing body-only bubbles", String(err));
    return views;
  }
}

function parseOfficialTemplate(metadata: unknown): InboxMessageView['officialTemplate'] {
  if (!metadata || typeof metadata !== 'object' || !('official_template' in metadata)) return null;
  const t = metadata.official_template;
  if (!t || typeof t !== 'object' || !('id' in t) || !('name' in t) || !('language' in t) || !('accountId' in t)) return null;
  return [t.id,t.name,t.language,t.accountId].every(v=>typeof v==='string') ? t as NonNullable<InboxMessageView['officialTemplate']> : null;
}

export function toMessageView(m: ThreadMessageRow): InboxMessageView {
  // saas-ES: an edit/deletion made on WhatsApp shows the latest text / «Mensaje eliminado».
  const changed = whatsappChange(m.text, m.content_type, m.metadata);
  return {
    whatsappChange: changed.change,
    id: m.id,
    sender: m.sender,
    agentName: m.agent_name,
    agentUserId: m.agent_user_id ?? null,
    text: changed.text,
    contentType: m.content_type,
    status: m.status,
    failureCode: m.failure_code,
    failureDetail: m.failure_detail,
    occurredAt: m.occurred_at.toISOString(),
    // Defensive by construction — `metadata` is an unknown jsonb column and a malformed
    // payload must degrade to a plain text message, never break the thread.
    officialTemplate: parseOfficialTemplate(m.metadata),
    // wa-2: a template message starts as a body-only bubble; loadInboxThread fills in its header /
    // footer / buttons from the catalogs (read-only). Old and unmatched messages keep this.
    template: (() => {
      const kind = templateKind(m.sender, m.metadata);
      return kind ? plainTemplateBubble(m.text, kind) : null;
    })(),
    payload: parseMessagePayload(m.metadata),
    authorLabel: parseAutomatedAuthor(m.sender, m.metadata),
  };
}

export function toHeaderView(
  c: InboxConversationDetail,
  windowHours: number = ACTIVITY_WINDOW_HOURS,
): InboxHeaderView {
  const active = c.last_user_message_at
    ? Date.now() - c.last_user_message_at.getTime() <= windowHours * 3600_000
    : false;
  return {
    id: c.id,
    conversationRef: c.conversation_ref,
    workflowName: c.workflow_name,
    mode: c.mode,
    active,
    lastUserMessageAt: c.last_user_message_at?.toISOString() ?? null,
    assignedAgentUserId: c.assigned_agent_user_id,
    assignedAgentName: c.assigned_agent_name,
    contactName: c.contact_name,
    channel: c.contact_channel,
    whatsappUsername: c.contact_whatsapp_username,
  };
}

export interface WorkflowInboxPayload {
  conversations: InboxConversationView[];
  /** The activity threshold (hours) — surfaced so the client tooltip stays in sync. */
  activityWindowHours: number;
  asOf: string;
}

/**
 * Load a single WORKFLOW's full conversation list for the grid (H-7). Returns ALL
 * conversations (the grid does mode/activity/search filtering + live counts
 * client-side). Each row carries the SQL-computed `active` flag; the latest escalation
 * reason is attached to PENDING rows via ONE batched query (never a per-card lateral).
 */
export async function loadWorkflowInboxList(
  tenantId: string,
  clientId: string,
  n8nWorkflowId: string,
): Promise<WorkflowInboxPayload> {
  const rows = await listConversationsForWorkflow(tenantId, clientId, n8nWorkflowId);
  const pendingIds = rows.filter((r) => r.mode === "pending").map((r) => r.id);
  const reasons = await getLatestEscalationReasons(tenantId, pendingIds);
  return {
    conversations: rows.map((r) => toConversationView(r, reasons.get(r.id))),
    activityWindowHours: ACTIVITY_WINDOW_HOURS,
    asOf: new Date().toISOString(),
  };
}

/**
 * Load a CLIENT's UNIFIED inbox list (Phase 4A): the live/handoff conversations of
 * ALL the client's canonical workflows, in the same wire shape as the per-workflow
 * list (each row carries workflowId + workflowName so the grid can show and filter
 * by workflow). The latest escalation reason is attached to PENDING rows via ONE
 * batched query. Caller MUST pass a tenant+client the session is authorized for
 * (resolveInboxAccess / getClientForTenant).
 */
export async function loadClientInboxList(
  tenantId: string,
  clientId: string,
): Promise<WorkflowInboxPayload> {
  const rows = await listConversationsForClient(tenantId, clientId);
  const pendingIds = rows.filter((r) => r.mode === "pending").map((r) => r.id);
  const reasons = await getLatestEscalationReasons(tenantId, pendingIds);
  return {
    conversations: rows.map((r) => toConversationView(r, reasons.get(r.id))),
    activityWindowHours: ACTIVITY_WINDOW_HOURS,
    asOf: new Date().toISOString(),
  };
}

/**
 * Load a client's inbox list SCOPED to the current workflow (W-2): 'all' ⇒ the whole
 * client (loadClientInboxList); a workflow id ⇒ just that workflow's conversations
 * (loadWorkflowInboxList). The caller MUST have already validated that `scope` (when a
 * workflow id) belongs to `clientId` and is accessible (the page/route resolve it via
 * resolveWorkflowScope / validateWorkflowForClient). Filtering at THIS data layer keeps
 * the list's groups, counts, and pending badge correct for the scoped set.
 */
export async function loadScopedClientInbox(
  tenantId: string,
  clientId: string,
  scope: "all" | string,
): Promise<WorkflowInboxPayload> {
  const payload = await (scope === "all" ? loadClientInboxList(tenantId, clientId) : loadWorkflowInboxList(tenantId, clientId, scope));
  const channels = await listConversationChannels(tenantId,clientId,payload.conversations.map(v=>v.id));
  return { ...payload, conversations:payload.conversations.map(v=>({...v,channelAccount:channels.get(v.id)??null})) };
}

/**
 * PL-2 §6 — read-only pipeline context for the conversation header: the origin chip (ONLY when the
 * contact came from an ad, and not a test ad), the opportunity stage, and the contact id for a link
 * to the record. Conversation-load context, kept off the mutable `header` so sends/mode-changes
 * never clear it.
 */
export interface InboxThreadHeaderPipeline {
  contactId: string | null;
  origin: { label: string; tone: string; detail: string | null } | null;
  oppStage: string | null;
}

export interface InboxThreadPayload {
  header: InboxHeaderView;
  pipeline: InboxThreadHeaderPipeline;
  messages: InboxMessageView[];
  /** Pre-handoff derived turns (only when requested — for the drawer's initial load). */
  history?: HistoryTurnView[];
  /** Mode turning points, interleaved with the messages by the thread. Loaded on the
   *  POLL too, not just the first open: a colleague taking the conversation over must
   *  appear in your thread within the poll interval, not on your next reload. */
  events: ThreadEventView[];
  /** Scheduling turning points — the appointment this conversation booked, and what has
   *  happened to it since. Loaded on the POLL too: a customer who reschedules through the
   *  bot must show up in an open thread within the poll interval. */
  schedulingEvents: ThreadSchedulingEventView[];
  activityWindowHours: number;
  asOf: string;
}

/**
 * Load a thread (header + messages, serialized) — but ONLY if the conversation
 * belongs to this client. Returns null otherwise (→ the caller 404s / direct-URL
 * probing of another client's conversation is indistinguishable from not-found).
 * `includeHistory` adds the pre-handoff derived turns (one extra query) — the drawer
 * requests it on the initial open; the ~4s poll does not.
 */
export async function loadInboxThread(
  tenantId: string,
  clientId: string,
  conversationId: string,
  opts: { includeHistory?: boolean } = {},
): Promise<InboxThreadPayload | null> {
  if (!isUuid(conversationId)) return null; // never let a non-UUID reach the id= query
  const conversation = await getConversationForClient(tenantId, clientId, conversationId);
  if (!conversation) return null;
  const [messages, transitions, scheduling] = await Promise.all([
    listThreadMessages(tenantId, conversationId),
    listModeTransitions(tenantId, conversationId),
    listConversationSchedulingEvents(tenantId, clientId, conversationId),
  ]);

  let history: HistoryTurnView[] | undefined;
  if (opts.includeHistory) {
    const turns = await listTurnsForConversation({
      tenantId,
      n8nWorkflowId: conversation.n8n_workflow_id,
      conversationId: conversation.conversation_ref,
    });
    history = turns.map((t) => ({
      id: t.id,
      userText: t.user_message,
      aiText: t.ai_response,
      at: t.turn_timestamp.toISOString(),
    }));
  }

  // PL-2 §6: origin + opportunity stage for the header (read-only). The origin chip appears only for
  // an AD-originated contact and never for a test ad; the stage pill whenever a sale exists.
  let pipeline: InboxThreadHeaderPipeline = { contactId: conversation.contact_id, origin: null, oppStage: null };
  if (conversation.contact_id) {
    const p = await getInboxContactPipeline(tenantId, clientId, conversation.contact_id);
    if (p) {
      const origin =
        originGroupOf(p.origin_kind) === "anuncio" && p.ad_is_test !== true
          ? (() => {
              const chip = originColumnChip(p.origin_kind);
              return { label: chip.label, tone: chip.tone, detail: originColumnDetail({ originKind: p.origin_kind, adName: p.ad_name, adHeadline: p.ad_headline, adIsTest: p.ad_is_test, campaignName: p.campaign_name }) };
            })()
          : null;
      pipeline = { contactId: conversation.contact_id, origin, oppStage: p.opp_stage ? STAGE_LABEL[p.opp_stage] : null };
    }
  }

  return {
    header: { ...toHeaderView(conversation), channelAccount:await loadInboxChannel(tenantId,clientId,conversationId,conversation) },
    pipeline,
    messages: await withTemplateBubbles(tenantId, clientId, messages),
    events: transitions.map((t) => ({
      id: t.id,
      fromMode: t.from_mode,
      toMode: t.to_mode,
      agentName: t.agent_name,
      reasonCode: t.reason_code,
      // JP-2: the auto-return sweep stores the threshold minutes in `detail`.
      autoReturnMinutes:
        t.reason_code === "auto_return" && t.detail && /^\d+$/.test(t.detail) ? Number(t.detail) : null,
      at: t.created_at.toISOString(),
    })),
    schedulingEvents: scheduling.map((e) => ({
      id: e.id,
      appointmentId: e.appointment_id,
      eventType: e.event_type,
      // saas-3.2: either bot value is ONE bot actor.
      actorType: botKey(e.actor_type),
      actorName: e.actor_name,
      serviceName: e.service_name,
      startAt: e.start_at.toISOString(),
      staffName: e.staff_name,
      status: e.status,
      at: e.created_at.toISOString(),
    })),
    history,
    activityWindowHours: ACTIVITY_WINDOW_HOURS,
    asOf: new Date().toISOString(),
  };
}
