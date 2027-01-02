import { pool, query } from '../db/client.js';
import { localClock24, localDay } from '../tools/lib/localTime.js';
import { resolveContactIds } from '../tools/scheduling/params.js';
import type { AgentResult, TurnContext } from './agent.js';
import { chooseCancellation, requestedTarget, cancellationTarget, confirmationRequiredBody, isCancellationQuestion, isYes, normalizeForGuard, type GuardAppointment } from './cancelGuard.js';
import { acceptsOffer, rebookingQuestion, rebookingService } from './bookingService.js';
import { newerInbound } from './queue.js';
import { senderIdentity, type EngineToolContext, type ToolRunResult } from './tools.js';

type Slot = GuardAppointment & { id: string };
type Active = Slot & { date_label: string; start_label: string; staff_name: string; service_name: string };
type Result = Exclude<AgentResult, { kind: 'failed' }>;
type Call = (name: string, args: string, expectedId?: string) => Promise<ToolRunResult>;

const reply = (text: string): Result => ({ kind: 'reply', text });
export const missingAppointment = 'Esa cita ya no aparece activa en la agenda. No hice ningún cambio.';
const unavailable = 'No pude verificar la cita en la agenda. No puedo confirmar la cancelación.';
const clarify = '¿Me indicas el día, la hora y el barbero de la cita que deseas cancelar?';

// Look up the appointments belonging to this sender at question time. A slot
// vacated since then must not silently select a different appointment. Only the
// first move after the question gives us the original time, never a guessed match.
async function slotsWhenAsked(tools: EngineToolContext, askedAt: Date): Promise<Slot[]> {
  const { tenantId, clientId } = tools;
  const ids = await resolveContactIds({ tenantId, clientId }, senderIdentity(tools.conversationRef));
  if (!ids.length) return [];
  const prior = await query<{ id: string; start_at: Date; timezone: string }>(
    `SELECT a.id, s.timezone, COALESCE(move.start_at, a.start_at) AS start_at
       FROM appointments a
       JOIN sites s ON s.id = a.site_id AND s.tenant_id = a.tenant_id AND s.client_id = a.client_id
       LEFT JOIN LATERAL (
         SELECT (e.detail #>> '{from,start_at}')::timestamptz AS start_at,
                (e.detail #>> '{from,service_end_at}')::timestamptz AS end_at
           FROM appointment_events e
          WHERE e.appointment_id = a.id AND e.tenant_id = a.tenant_id
            AND e.event_type IN ('appointment_rescheduled','appointment_time_corrected') AND e.created_at > $4
          ORDER BY e.created_at, e.id LIMIT 1
       ) move ON true
      WHERE a.tenant_id = $1 AND a.client_id = $2 AND a.contact_id = ANY($3::uuid[])
        AND a.created_at <= $4 AND (a.service_end_at >= $4 OR a.updated_at > $4)
        AND COALESCE(move.end_at, a.service_end_at) >= $4
        AND (a.status IN ('scheduled','confirmed') OR EXISTS (
          SELECT 1 FROM appointment_events e
           WHERE e.appointment_id = a.id AND e.tenant_id = a.tenant_id AND e.created_at > $4
             AND e.event_type IN ('appointment_cancelled','appointment_completed','appointment_no_show')
        ))`, [tenantId, clientId, ids, askedAt]);
  return prior.rows.map(a => ({ id: a.id, day: localDay(a.start_at, a.timezone), time: localClock24(a.start_at, a.timezone) }));
}

function choices(active: Active[]): string {
  const options = active.map(a => a.date_label + ' a las ' + a.start_label + ' con ' + a.staff_name);
  return options.join(' · ') + '. ' + chooseCancellation;
}

/** Bind a short answer to the exact set that was shown. A live write
 * requires a successful send for this chat. A draft can only inform another
 * simulation, and only when the test conversation contains that very reply. */
async function offeredSlots(ctx: TurnContext, previous: string, messageId?: string): Promise<Active[] | null> {
  if (!messageId) return null;
  const t = ctx.turn;
  const { rows } = await query<{ output: string }>(
    `SELECT s.payload->>'output' AS output
       FROM agent_turns t JOIN agent_turn_steps s
         ON s.turn_id=t.id AND s.tenant_id=t.tenant_id AND s.client_id=t.client_id
      WHERE t.tenant_id=$1 AND t.client_id=$2 AND t.conversation_id=$3
        AND s.name='ver_mis_citas' AND s.ok AND t.kind=$4 AND t.created_at < $5
        AND ((t.kind='live' AND t.status='sent' AND t.reply_message_id=$6)
          OR (t.kind='shadow' AND t.status='drafted' AND EXISTS (
            SELECT 1 FROM agent_turn_steps d WHERE d.turn_id=t.id AND d.tenant_id=t.tenant_id
              AND d.client_id=t.client_id AND d.name='draft' AND d.ok AND d.payload->>'text'=$7)))
      ORDER BY t.created_at DESC, s.seq DESC LIMIT 1`,
    [t.tenantId, t.clientId, t.conversationId, t.kind, t.createdAt, messageId, previous]);
  const output = rows[0]?.output;
  if (!output) return null;
  const slots = JSON.parse(output)?.appointments;
  return Array.isArray(slots) && choices(slots) === previous ? slots : null;
}

/** Resolve an explicit request, selection or confirmation before asking the model. Both actions go through
 * the regular gated, audited tools, including the shadow preview and the final
 * identity and freshness checks under the agenda lock. */
export async function confirmedCancellation(ctx: TurnContext, tools: EngineToolContext, call: Call, previousId?: string): Promise<Result | null> {
  const check = tools.cancelCheck;
  if (!check?.askedAt) return null;
  const previous = check.previousBotText ?? '';
  const { request, today } = check;
  const yes = isYes(check.currentText);
  const repeated = yes || request?.clause === '';
  if (repeated && previous === missingAppointment) return reply(missingAppointment);
  if (rebookingService(previous)) {
    if (acceptsOffer(check.currentText, true)) return null;
    if (/^no(?: gracias)?$/.test(normalizeForGuard(check.currentText).replace(/[.,!]/g, '').trim())) {
      return reply('Entendido. No hice más cambios.');
    }
  }
  if (repeated && normalizeForGuard(previous).startsWith('listo, cancele tu cita del ')) {
    return reply('Entendido. No hice más cambios.');
  }
  const choosing = previous.endsWith(chooseCancellation);
  if (!request && !(yes && (choosing || isCancellationQuestion(previous)))) return null;

  await ctx.checkpoint();
  const listed = await call('ver_mis_citas', '{}');
  if (!listed.ok) return reply(unavailable);
  const current: Active[] = JSON.parse(listed.output).appointments;
  if (!Array.isArray(current)) return reply(unavailable);
  if (!current.length) return reply(missingAppointment);

  if (!request && choosing) return reply(choices(current));
  const before = request?.within !== undefined
    ? await offeredSlots(ctx, previous, previousId)
    : await slotsWhenAsked(tools, check.askedAt);
  if (!before) return reply(clarify);
  const resolve = (slots: Slot[]) => request
    ? requestedTarget(request, slots, today)
    : cancellationTarget(previous, slots, today);
  // The original slot, including a moved or removed appointment, must be
  // unambiguous before comparing the id with today's agenda.
  const original = resolve(before.map(slot => {
    const now = current.find(a => a.id === slot.id);
    return { ...slot, staff_name: slot.staff_name ?? now?.staff_name, service_name: slot.service_name ?? now?.service_name };
  }));
  if (original === 'absent') return reply(missingAppointment);
  if (original === 'unrelated') return null;
  if (typeof original === 'string') return reply(request && current.length > 1 ? choices(current) : clarify);
  const active = current.find(a => a.id === original.id);
  if (!active) return reply(missingAppointment);
  if (active.day !== original.day || active.time !== original.time) {
    const question = confirmationRequiredBody(active).error.pregunta_sugerida;
    return reply('El horario de esa cita cambió. ' + question);
  }
  if (resolve(current) !== active) return reply(clarify);

  await ctx.checkpoint();
  if (await newerInbound(pool, ctx.turn)) return { kind: 'no_reply' };
  const r = await call('cancelar_cita', JSON.stringify({ dia: active.day, hora: active.time }), active.id);
  // The final lock can reject a concurrent update even when the slot is still active.
  // Only the verified list above can establish that the appointment is missing.
  if (!r.ok) return reply(unavailable);
  const done = JSON.parse(r.output).appointment;
  if (done?.id !== active.id || done.status !== 'cancelled') return reply(unavailable);
  const notice = `Listo, cancelé tu cita del ${active.date_label} a las ${active.start_label} con ${active.staff_name}.`;
  return reply(notice + ' ' + rebookingQuestion(active.service_name));
}
