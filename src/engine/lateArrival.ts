import { z } from 'zod';
import { pool, query } from '../db/client.js';
import { getAppointmentById, type AppointmentRow } from '../db/repositories/scheduling/appointments.js';
import { getSiteById } from '../db/repositories/scheduling/sites.js';
import { loadAvailability } from '../db/repositories/scheduling/availabilityData.js';
import { rescheduleAppointment } from '../scheduling/booking.js';
import { BOT_VALUE } from '../scheduling/botValues.js';
import { localIsoWithOffset } from '../tools/lib/localTime.js';
import { toolModuleEnabled } from '../tools/gate.js';
import type { CompactAppointment } from '../agentProfile/reminderButton.js';
import type { TurnContext, AgentResult } from './agent.js';
import { newerInbound } from './queue.js';
import { runEngineTool, type EngineToolContext } from './tools.js';
import { arrivalWindow, asksException, choice, reportsDelay } from './lateArrivalRules.js';

const offerSchema = z.object({
  appointment: z.string().uuid(), version: z.number().int(), starts: z.array(z.number().int()).min(1).max(2),
});
type Offer = z.infer<typeof offerSchema>;
type LateResult = Exclude<AgentResult, { kind: 'failed' }>;
const dayMs = 86_400_000;
const local = (ms: number, tz: string) => localIsoWithOffset(new Date(ms), tz);
const clock = (ms: number, tz: string) => local(ms, tz).slice(11, 16);
const label = (ms: number, tz: string) => new Intl.DateTimeFormat('es-CO', {
  timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', hour12: true,
}).format(ms);

const offerPrefix = 'Para reprogramar con el mismo profesional';
function present(offer: Offer, tz: string): string {
  const options = offer.starts.map((ms, i) => (i + 1) + ') ' + label(ms, tz)).join('\n');
  const instruction = offer.starts.length === 2 ? 'Responde 1 o 2 para elegir.' : 'Responde 1 para aceptar.';
  return offerPrefix + (offer.starts.length === 2 ? ' tengo dos opciones' : ' tengo un cupo') + '.\n' +
    options + '.\n' + instruction + ' Tu cita sigue igual hasta que confirmes.';
}

// A proposal comes only from the last successfully sent engine turn in this conversation.
// Neither a quoted customer message nor a shadow draft can authorize a move.
async function previousOffer(ctx: TurnContext, previousId: string): Promise<Offer | null> {
  const t = ctx.turn;
  const r = await query<{ payload: unknown }>(
    `SELECT s.payload FROM agent_turns t JOIN agent_turn_steps s
       ON s.tenant_id=t.tenant_id AND s.client_id=t.client_id AND s.turn_id=t.id
      WHERE t.tenant_id=$1 AND t.client_id=$2 AND t.conversation_id=$3 AND t.reply_message_id=$4
        AND t.status='sent' AND t.kind='live' AND s.name='late_offer' AND s.ok
      ORDER BY s.seq DESC LIMIT 1`, [t.tenantId, t.clientId, t.conversationId, previousId]);
  const parsed = offerSchema.safeParse(r.rows[0]?.payload);
  return parsed.success ? parsed.data : null;
}

async function alternatives(a: AppointmentRow, now: Date, earliest: number, horizon: number): Promise<number[]> {
  const starts: number[] = [];
  const end = now.getTime() + horizon * dayMs;
  // Use the same grid, advance notice, booked duration and buffers as rescheduleAppointment.
  // Bound each read even for a site that allows reservations a year ahead.
  for (let from = earliest; from <= end && starts.length < 2;) {
    const to = Math.min(end + 1, from + (from === earliest ? 7 : 30) * dayMs);
    const result = await loadAvailability({
      tenantId: a.tenant_id, siteId: a.site_id, serviceId: a.service_id, staffId: a.staff_id,
      // Include busy intervals overlapping a buffer at either edge of the search window.
      from: new Date(from - a.buffer_before_min_snapshot * 60_000),
      to: new Date(to + (a.duration_min_snapshot + a.buffer_after_min_snapshot) * 60_000),
      now, excludeAppointmentId: a.id,
      timingOverride: { durationMin: a.duration_min_snapshot, bufferBeforeMin: a.buffer_before_min_snapshot,
        bufferAfterMin: a.buffer_after_min_snapshot },
    });
    if (!result || result.site.client_id !== a.client_id) break;
    for (const slot of result.slots) {
      const ms = slot.start_at.getTime();
      if (ms >= from && ms < to && ms > a.start_at.getTime()) starts.push(ms);
      if (starts.length === 2) break;
    }
    from = to;
  }
  return starts;
}

export async function lateArrival(ctx: TurnContext, tools: EngineToolContext, text: string,
  grace: number | undefined, previous: { id: string; text: string | null } | null,
  active: () => Promise<CompactAppointment[]>): Promise<LateResult | null> {
  const delay = reportsDelay(text);
  const followUp = previous?.text?.includes(offerPrefix) === true;
  if (!delay && !followUp) return null;
  const reply = (message: string): LateResult => ({ kind: 'reply', text: message });
  async function handoff(detail: string): Promise<LateResult> {
    const args = JSON.stringify({ reason_code: 'incidencia_llegada', detail });
    const startedAt = ctx.now();
    const result = await runEngineTool(tools, 'escalar_a_humano', args);
    await ctx.step({ kind: 'tool_call', name: 'escalar_a_humano', startedAt, ok: result.ok,
      errorCode: result.errorCode, payload: { arguments: args, simulated: result.simulated } });
    if (result.shadowNotice !== undefined) return reply(result.shadowNotice);
    if (result.escalated) return { kind: 'no_reply', escalated: true };
    return reply(result.simulated ? 'El equipo te ayudará con la llegada. No he cambiado tu cita.'
      : 'No pude pasar tu solicitud al equipo. Contacta directamente a la barbería para revisar la cita.');
  }

  const { tenantId, clientId } = tools;
  if (grace === undefined || asksException(text)) return handoff('Revisar la tolerancia o una excepción.');
  if (!(await toolModuleEnabled(tenantId, clientId, 'scheduling'))) return handoff('Agenda no disponible.');
  const prior = followUp && previous ? await previousOffer(ctx, previous.id) : null;
  if (followUp && !prior) return handoff('La propuesta de horario no se pudo verificar.');
  const startedAt = ctx.now();
  const list = await active();
  const today = local(startedAt.getTime(), tools.timeZone).slice(0, 10);
  const candidates = list.filter(x => prior ? x.id === prior.appointment : x.day === today);
  await ctx.step({ kind: 'tool_call', name: 'ver_mis_citas', startedAt, ok: true, payload: { candidates: candidates.length } });
  const id = candidates.length === 1 ? candidates[0].id : undefined;
  const a = id && await getAppointmentById(tenantId, id);
  if (!a || a.client_id !== clientId || !['scheduled', 'confirmed'].includes(a.status) ||
      a.service_end_at.getTime() <= ctx.now().getTime() || (prior && a.version !== prior.version)) {
    return handoff('La cita no se puede identificar, ya terminó o cambió.');
  }
  const site = await getSiteById(tenantId, a.site_id);
  if (!site?.active || site.client_id !== clientId) return handoff('No pude verificar la sede.');
  const tz = site.timezone;
  const original = a.start_at.getTime();
  const now = ctx.now();
  if (grace * 60_000 >= a.service_end_at.getTime() - original) {
    return handoff('La tolerancia alcanza el fin de la cita. Revisar con el equipo.');
  }
  const window = arrivalWindow(text, original, now.getTime(), grace);
  const until = clock(window.cutoff, tz);
  const tolerance = now.getTime() > window.cutoff ? 'Ya pasó el tiempo de espera.'
    : 'Te esperamos hasta las ' + until + '.';
  let prefix = tolerance;
  let earliest = Math.max(window.eta, original + 1);
  if (prior && !delay) {
    const selected = choice(text, prior.starts.map(ms => clock(ms, tz)));
    if (selected === 'keep') return reply('No cambié tu cita. ' + tolerance);
    if (selected === 'clarify') {
      if (!/^(?:sí|si|ok|dale|listo|esa|esa hora|de acuerdo)[. !]*$/iu.test(text.trim()))
        return handoff('La respuesta a la propuesta requiere revisión.');
      // New openings must not precede the customer's estimated arrival.
      earliest = Math.max(earliest, prior.starts[0]);
      prefix = 'Necesito que elijas una hora.';
    } else {
      const ms = prior.starts[selected];
      await ctx.checkpoint();
      if (await newerInbound(pool, ctx.turn)) return { kind: 'no_reply' };
      const simulated = tools.writes === 'simulate';
      const moved = simulated ? null : await rescheduleAppointment({
        tenantId, scopeClientId: clientId, appointmentId: a.id, startAt: new Date(ms), actorType: BOT_VALUE,
        expected: { startAt: a.start_at, staffId: a.staff_id, version: a.version }, now: ctx.now(),
      });
      const args = { dia_actual: local(original, tz).slice(0, 10), hora_actual: clock(original, tz),
        nuevo_dia: local(ms, tz).slice(0, 10), nueva_hora: clock(ms, tz) };
      await ctx.step({ kind: 'tool_call', name: 'reprogramar_cita', startedAt: now, ok: moved?.ok ?? true,
        errorCode: moved && !moved.ok ? moved.error : null, payload: { arguments: JSON.stringify(args), simulated } });
      if (!moved || moved.ok) return reply('Tu cita quedó reprogramada para el ' + label(ms, tz) + ' con el mismo profesional.');
      if (!['unavailable', 'conflict_slot', 'no_staff'].includes(moved.error)) return handoff('No se pudo mover la cita.');
      earliest = Math.max(earliest, prior.starts[0]);
      prefix = 'Ese horario ya no está disponible. No cambié tu cita.';
    }
  } else if (window.within && window.known) {
    return reply(tolerance + ' Conservas tu cita original.');
  } else if (!window.within && now.getTime() <= window.cutoff) {
    prefix += ' Si llegas después, necesitamos reprogramar.';
  }
  const search = ctx.now();
  const starts = await alternatives(a, search, Math.max(search.getTime(), earliest),
    site.scheduling_config.booking_horizon_days);
  if (!starts.length) return handoff('No hay horarios alternativos con el mismo profesional.');
  const offer: Offer = { appointment: a.id, version: a.version, starts };
  await ctx.step({ kind: 'tool_call', name: 'late_offer', startedAt: search, ok: true, payload: offer });
  return reply(prefix + ' ' + present(offer, tz));
}
