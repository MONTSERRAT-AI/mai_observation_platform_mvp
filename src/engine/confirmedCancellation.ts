import { pool, query } from '../db/client.js';
import { localClock24, localDay } from '../tools/lib/localTime.js';
import { resolveContactIds } from '../tools/scheduling/params.js';
import type { AgentResult, TurnContext } from './agent.js';
import { cancellationTarget, confirmationRequiredBody, isCancellationQuestion, isYes, normalizeForGuard, type GuardAppointment } from './cancelGuard.js';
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

/** Consume a clear confirmation before asking the model. Both actions go through
 * the regular gated, audited tools, including the shadow preview and the final
 * identity and freshness checks under the agenda lock. */
export async function confirmedCancellation(ctx: TurnContext, tools: EngineToolContext, call: Call): Promise<Result | null> {
  const check = tools.cancelCheck;
  if (!check?.previousBotText || !check.askedAt || !isYes(check.currentText)) return null;
  const previous = check.previousBotText;
  if (previous === missingAppointment) return reply(missingAppointment);
  if (normalizeForGuard(previous).startsWith('listo, cancele tu cita del ')) {
    return reply('Entendido. No hice más cambios.');
  }
  // A selection question is not a request for confirmation.
  if (!isCancellationQuestion(previous)) return null;

  await ctx.checkpoint();
  const listed = await call('ver_mis_citas', '{}');
  if (!listed.ok) return reply(unavailable);
  const current: Active[] = JSON.parse(listed.output).appointments;
  if (!Array.isArray(current)) return reply(unavailable);
  if (!current.length) return reply(missingAppointment);

  const before = await slotsWhenAsked(tools, check.askedAt);
  const original = cancellationTarget(previous, before, check.today);
  if (original === 'absent') return reply(missingAppointment);
  if (typeof original === 'string') return reply(clarify);
  const active = current.find(a => a.id === original.id);
  if (!active) return reply(missingAppointment);
  if (active.day !== original.day || active.time !== original.time) {
    const question = confirmationRequiredBody(active).error.pregunta_sugerida;
    return reply('El horario de esa cita cambió. ' + question);
  }
  if (cancellationTarget(previous, current, check.today) !== active) return reply(clarify);

  await ctx.checkpoint();
  if (await newerInbound(pool, ctx.turn)) return { kind: 'no_reply' };
  const r = await call('cancelar_cita', JSON.stringify({ dia: active.day, hora: active.time }), active.id);
  // The final lock can reject a concurrent update even when the slot is still active.
  // Only the verified list above can establish that the appointment is missing.
  if (!r.ok) return reply(unavailable);
  const done = JSON.parse(r.output).appointment;
  if (done?.id !== active.id || done.status !== 'cancelled') return reply(unavailable);
  return reply(`Listo, cancelé tu cita del ${active.date_label} a las ${active.start_label} con ${active.staff_name}.`);
}
