import { query } from '../db/client.js';
import { logger } from '../logger.js';
import { LEGACY_BOT_VALUE } from '../scheduling/botValues.js';
import { buttonAgentTurn, confirmationReply, confirmRefusalReason, reminderTapAction, reminderTapAppointmentId, type ConfirmedAppointment, type ReminderButtonAction } from '../agentProfile/reminderButton.js';

/**
 * saas-3.4-0 (option C) — the reminder's «Confirmo» while a client is on 'mai' and its messages still
 * arrive through n8n.
 *
 * Gallery's workflow sends its fixed confirmation text with NO mode check: «Confirmar cita
 * (recordatorio)» → «¿Cita confirmada?» (statusCode === 200) → «Texto de confirmación» → Graph send.
 * The four mode checks the 2.6 bridge answers never run on that path, so a 200 from /confirm means
 * n8n answers — and the engine, triggered by the same tap's registration, would answer too.
 *
 * So while the bridge is active, /confirm does NOT confirm: it records the tap here and answers 202
 * (src/tools/scheduling/confirm.ts, confirmFromN8nTool). n8n's gate reads «not 200» and takes its
 * other branch, which registers the tap («Confirmo») through check ① — answered «human» by the
 * bridge, so n8n stops without sending anything. That registration is linked to the tap
 * (linkReminderTap, from afterInboundRegistered), and the engine (piece 3.4) confirms through the
 * shared confirmAppointmentTool and answers according to planReminderTap below.
 *
 * Production: the bridge is active only for the clients on MAI_ENGINE_LIVE_CLIENT_IDS that are on
 * «mai» (engineAvailability, saas-C2-3); for every other client none of this runs and /confirm
 * behaves exactly as before.
 */

/** The history entry of a confirmation from the reminder (written by confirmAppointmentTool with
 *  {"source":"reminder"}; read back by claimN8nAnsweredTap). */
export const REMINDER_CONFIRM_REASON = 'Confirmada por el cliente desde el recordatorio';

/** A tap is linked only to a registration that follows it this closely (same n8n run: seconds). */
export const TAP_LINK_WINDOW_MINUTES = 5;

// Per-process counters (a health signal; on globalThis because web routes load this module through
// the @worker alias, a separate module instance from src/ imports).
const COUNTERS_KEY = Symbol.for('mai.reminderTaps.counters');
type Counters = { deferred: number; recordFailures: number; linked: number; linkFailures: number; answeredByN8n: number; native: number; nativeFailures: number };
const counters: Counters =
  ((globalThis as Record<symbol, unknown>)[COUNTERS_KEY] as Counters | undefined)
  ?? ((globalThis as Record<symbol, unknown>)[COUNTERS_KEY] = { deferred: 0, recordFailures: 0, linked: 0, linkFailures: 0, answeredByN8n: 0, native: 0, nativeFailures: 0 }) as Counters;
export function getReminderTapCounters(): Counters {
  return { ...counters };
}

export interface ReminderTapScope {
  tenantId: string;
  /** The client the n8n call is scoped to (its X-Workflow-Ref). */
  clientId: string;
  /** The thread namespace the call comes from (= the conversations' n8n_workflow_id). */
  workflowRef: string;
}

/**
 * Record a «Confirmo» tap the bridge hands to the engine. The appointment's contact and booking
 * conversation are read within the caller's client (unknown or foreign id → both NULL; the engine's
 * confirmation then refuses it as /confirm would). Never throws: a failure is logged and counted —
 * the caller still answers 202, because answering 200 is the path where two replies go out.
 */
export async function recordReminderTap(scope: ReminderTapScope, appointmentId: string): Promise<{ tapId: string } | null> {
  try {
    const r = await query<{ id: string }>(
      `INSERT INTO assistant_reminder_taps (tenant_id, client_id, action, source, thread_namespace, appointment_id, contact_id, conversation_id)
       SELECT $1, $2, 'confirm', 'n8n_bridge', $3, $4::uuid, a.contact_id, a.source_conversation_id
         FROM (SELECT 1) one
         LEFT JOIN appointments a ON a.id = $4::uuid AND a.tenant_id = $1 AND a.client_id = $2
       RETURNING id`,
      [scope.tenantId, scope.clientId, scope.workflowRef, appointmentId]);
    counters.deferred += 1;
    logger.info({ event: 'reminder_tap_deferred', tenantId: scope.tenantId, clientId: scope.clientId, tapId: r.rows[0].id },
      'reminder «Confirmo» handed to the engine (bridge active) — n8n will not confirm or send');
    return { tapId: r.rows[0].id };
  } catch (err) {
    counters.recordFailures += 1;
    logger.error({ event: 'reminder_tap_record_failed', tenantId: scope.tenantId, clientId: scope.clientId, err: String(err) },
      'reminder tap could not be recorded — still deferred (the engine sees a plain «Confirmo»)');
    return null;
  }
}

export interface LinkedReminderTap {
  tapId: string;
  appointmentId: string;
  /** 'change' only for a native tap (the n8n bridge defers «Confirmo» only). */
  action: ReminderButtonAction;
}

// ── saas-B: taps that arrive through MAI's NATIVE entry ────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A reminder button tap as the native entry receives it: Meta's `button` message. */
export interface NativeReminderTap {
  action: ReminderButtonAction;
  appointmentId: string;
}

/**
 * saas-B — is this `button` message (its parsed details: `{ button: { payload, text } }`) a tap on a
 * reminder button? The same entry switch as n8n's «¿Botón del recordatorio?»: the payload starts with
 * `confirm:` or `change:` (src/outbound/buttonActions.ts writes them). The appointment id must be a
 * UUID; anything else is not a reminder tap and keeps today's path (a `button` opens no turn). PURE.
 */
export function parseNativeReminderTap(details: Record<string, unknown> | null | undefined): NativeReminderTap | null {
  const button = details && typeof details.button === 'object' && details.button ? details.button as { payload?: unknown; text?: unknown } : null;
  if (!button || typeof button.payload !== 'string') return null;
  const tap = { payload: button.payload };
  const action = reminderTapAction(tap);
  const appointmentId = reminderTapAppointmentId(tap);
  return action && UUID.test(appointmentId) ? { action, appointmentId } : null;
}

/**
 * saas-B — record a native reminder tap, ALREADY LINKED to the message it arrived in, and hand it to
 * the engine (outcome 'deferred', source 'native'). The appointment's contact and booking
 * conversation are read within the client (unknown or foreign id → both NULL; the engine's
 * confirmation then refuses it as /confirm would). One row per message (unique index); never throws
 * (a failure is logged and counted — the engine then sees the plain label text).
 */
export async function recordNativeReminderTap(
  tenantId: string, clientId: string, conversationId: string, messageId: string, tap: NativeReminderTap,
): Promise<LinkedReminderTap | null> {
  try {
    const r = await query<{ id: string }>(
      `INSERT INTO assistant_reminder_taps
              (tenant_id, client_id, action, source, thread_namespace, appointment_id, contact_id, conversation_id, linked_message_id, linked_at)
       SELECT $1, $2, $3, 'native', c.n8n_workflow_id, $5::uuid, a.contact_id, a.source_conversation_id, $6, now()
         FROM conversations c
         LEFT JOIN appointments a ON a.id = $5::uuid AND a.tenant_id = $1 AND a.client_id = $2
        WHERE c.id = $4 AND c.tenant_id = $1
       ON CONFLICT (linked_message_id) WHERE linked_message_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [tenantId, clientId, tap.action, conversationId, tap.appointmentId, messageId]);
    const id = r.rows[0]?.id
      ?? (await query<{ id: string }>(`SELECT id FROM assistant_reminder_taps WHERE linked_message_id = $1 AND tenant_id = $2`, [messageId, tenantId])).rows[0]?.id;
    if (!id) throw new Error('the tap row was not written');
    counters.native += 1;
    logger.info({ event: 'reminder_tap_native', tenantId, clientId, tapId: id, action: tap.action }, 'reminder button tap from the native entry handed to the engine');
    return { tapId: id, appointmentId: tap.appointmentId, action: tap.action };
  } catch (err) {
    counters.nativeFailures += 1;
    logger.error({ event: 'reminder_tap_native_failed', tenantId, clientId, err: String(err) },
      'native reminder tap could not be recorded — the engine sees the plain label');
    return null;
  }
}

/**
 * Link a new customer text registered while the bridge is active to the open tap it comes from: the
 * latest unlinked tap of the same tenant + thread namespace, received in the last
 * TAP_LINK_WINDOW_MINUTES, whose booking conversation IS this conversation or whose contact is this
 * conversation's contact. Each tap links once, each message at most once. Never throws.
 */
export async function linkReminderTap(tenantId: string, conversationId: string, messageId: string): Promise<LinkedReminderTap | null> {
  try {
    const r = await query<{ id: string; appointment_id: string; action: 'confirm' }>(
      `UPDATE assistant_reminder_taps t
          SET linked_message_id = $3, linked_at = now()
        WHERE t.id = (
          SELECT t2.id
            FROM assistant_reminder_taps t2
            JOIN conversations c ON c.id = $2 AND c.tenant_id = $1
           WHERE t2.tenant_id = $1
             AND t2.outcome = 'deferred'
             AND t2.linked_at IS NULL
             AND t2.thread_namespace = c.n8n_workflow_id
             AND t2.received_at > now() - make_interval(mins => $4)
             AND (t2.conversation_id = c.id OR (t2.contact_id IS NOT NULL AND t2.contact_id = c.contact_id))
           ORDER BY t2.received_at DESC
           LIMIT 1
           FOR UPDATE SKIP LOCKED)
        RETURNING t.id, t.appointment_id, t.action`,
      [tenantId, conversationId, messageId, TAP_LINK_WINDOW_MINUTES]);
    const row = r.rows[0];
    if (!row) return null;
    counters.linked += 1;
    return { tapId: row.id, appointmentId: row.appointment_id, action: row.action };
  } catch (err) {
    counters.linkFailures += 1;
    logger.warn({ event: 'reminder_tap_link_failed', tenantId, conversationId, err: String(err) },
      'reminder tap could not be linked to its registration — the engine sees a plain «Confirmo»');
    return null;
  }
}

/**
 * The other way a «Confirmo» can arrive during the bridge: n8n ANSWERED it itself. That happens when
 * /confirm confirmed as today — it could not read the switch (the bridge's fail-safe), or the switch
 * flipped to MAI between the confirmation and the registration — so n8n sent its fixed text and then
 * registered the tap («Inbox: toque del cliente»), and this registration reads MAI.
 *
 * The marker is the confirmation itself, written in the same transaction /confirm confirmed in: an
 * `appointment_confirmed` event by n8n (LEGACY_BOT_VALUE) with the reminder's reason, in the last
 * TAP_LINK_WINDOW_MINUTES, on an appointment of this client whose booking conversation is this one or
 * whose contact is this conversation's contact — and that no tap of that appointment accounts for
 * already (a deferred tap means the ENGINE confirmed it; an earlier claim means it was used). It is
 * claimed once: a row with outcome 'answered_by_n8n', linked to this message. The caller tells the
 * engine not to answer. Never throws (a failure is logged; the caller then treats the text as a
 * normal one — the same as before this check existed).
 *
 * Also covers a workflow confirmation during the move. A native button must match the exact appointment.
 */
export async function claimN8nAnsweredTap(
  tenantId: string,
  clientId: string,
  conversationId: string,
  messageId: string,
  appointmentId?: string,
): Promise<LinkedReminderTap | null> {
  try {
    const r = await query<{ id: string; appointment_id: string }>(
      `WITH conv AS (SELECT id, contact_id, n8n_workflow_id FROM conversations WHERE id = $2 AND tenant_id = $1),
            cand AS (
              SELECT a.id AS appointment_id, a.client_id, a.contact_id, a.source_conversation_id
                FROM conv c
                JOIN appointments a
                  ON a.tenant_id = $1 AND a.client_id = $3
                 AND (a.source_conversation_id = c.id OR (c.contact_id IS NOT NULL AND a.contact_id = c.contact_id))
                JOIN appointment_events e
                  ON e.tenant_id = $1 AND e.appointment_id = a.id AND e.created_at > now() - make_interval(mins => $5)
               WHERE e.event_type = 'appointment_confirmed'
                 AND e.actor_type = $6
                 AND e.detail->>'reason' = $7
                 AND ($8::uuid IS NULL OR a.id = $8)
                 AND NOT EXISTS (
                   SELECT 1 FROM assistant_reminder_taps t
                    WHERE t.tenant_id = $1 AND t.appointment_id = a.id
                      AND t.received_at > e.created_at - make_interval(mins => $5))
               ORDER BY e.created_at DESC
               LIMIT 1)
       INSERT INTO assistant_reminder_taps
              (tenant_id, client_id, action, source, outcome, thread_namespace, appointment_id, contact_id, conversation_id, linked_message_id, linked_at)
       SELECT $1, cand.client_id, 'confirm', 'n8n_bridge', 'answered_by_n8n', c.n8n_workflow_id, cand.appointment_id, cand.contact_id, cand.source_conversation_id, $4, now()
         FROM cand, conv c
       RETURNING id, appointment_id`,
      [tenantId, conversationId, clientId, messageId, TAP_LINK_WINDOW_MINUTES, LEGACY_BOT_VALUE, REMINDER_CONFIRM_REASON, appointmentId ?? null]);
    const row = r.rows[0];
    if (!row) return null;
    counters.answeredByN8n += 1;
    logger.warn({ event: 'reminder_tap_answered_by_n8n', tenantId, clientId, tapId: row.id },
      'reminder «Confirmo» already answered by n8n (confirmed as before) — the engine must not answer it too');
    return { tapId: row.id, appointmentId: row.appointment_id, action: 'confirm' };
  } catch (err) {
    logger.warn({ event: 'reminder_tap_claim_failed', tenantId, conversationId, err: String(err) },
      'could not check whether n8n already answered a reminder tap');
    return null;
  }
}

// ── what the engine does with a linked tap (piece 3.4 executes it) ─────────────────────────────

export type ConversationMode = 'bot' | 'pending' | 'human';

export type TapConfirmation =
  | { ok: true; appointment: ConfirmedAppointment }
  /** /confirm's refusal code (absent = a technical failure). */
  | { ok: false; code?: string | null };

export interface ReminderTapPlan {
  /** The engine always confirms first (confirmAppointmentTool, body {"source":"reminder"}). */
  confirm: true;
  /** A fixed text sent as is (no model) — n8n's «Texto de confirmación». */
  fixedReply: string | null;
  /** The agent's current message (the model answers) — n8n's «Contexto del botón». */
  agentTurn: string | null;
  /** An internal note for the Inbox — never sent to the client. */
  internalNote: string | null;
}

/**
 * The operator's rule (2026-12-10). The engine confirms in every mode; then:
 *   - mode 'bot': confirmed → the fixed reply, exactly as n8n's; refused → the agent turn, exactly as
 *     n8n's (the model tells the client why, in one sentence);
 *   - a person is handling the conversation ('human', or 'pending' = waiting for one): NO automatic
 *     text; an internal note in the Inbox says what happened.
 */
export function planReminderTap(input: { conversationMode: ConversationMode; tapText?: string | null; confirmation: TapConfirmation }): ReminderTapPlan {
  const tap = { payload: 'confirm:', text: input.tapText ?? null };
  const c = input.confirmation;
  if (input.conversationMode === 'bot') {
    return c.ok
      ? { confirm: true, fixedReply: confirmationReply(c.appointment), agentTurn: null, internalNote: null }
      : { confirm: true, fixedReply: null, agentTurn: buttonAgentTurn({ tap, confirmErrorCode: c.code ?? null }).textoAgente, internalNote: null };
  }
  const when = c.ok && c.appointment.start_label ? ` (${String(c.appointment.start_label).trim()})` : '';
  const why = 'No se envió respuesta automática porque la conversación la está atendiendo una persona.';
  if (c.ok) return { confirm: true, fixedReply: null, agentTurn: null, internalNote: `El cliente confirmó su cita${when} desde el recordatorio. ${why}` };
  return { confirm: true, fixedReply: null, agentTurn: null, internalNote: `El cliente tocó «Confirmo» en el recordatorio, pero la cita no se pudo confirmar: ${confirmRefusalReason(c.code)}. ${why}` };
}
