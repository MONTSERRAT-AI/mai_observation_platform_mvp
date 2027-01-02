import { query } from '../db/client.js';
import { findContactIdsByIdentity } from '../db/repositories/contactIdentities.js';
import { bookingDayQuestion, serviceChoice, serviceMenu, type Service, type ServiceRequest, type ServiceChoice } from './bookingService.js';
import { normalizeName } from '../scheduling/nameMatch.js';
import { verifiedName, type NameEvidence } from './bookingName.js';
import { getAgentSummary } from '../db/repositories/handoff.js';
import { parseClockTime } from '../scheduling/timezone.js';
import { BOT_VALUE } from '../scheduling/botValues.js';
import { localIsoWithOffset } from '../tools/lib/localTime.js';
import { moduleDisabledMessage, toolModuleEnabled, type ToolModule } from '../tools/gate.js';
import {
  BY_TIME,
  availabilityTool,
  cancelAppointmentTool,
  createAppointmentTool,
  listAppointmentsTool,
  lookupContactTool,
  qualifyOpportunityTool,
  rescheduleAppointmentTool,
  servicesTool,
  staffStatusTool,
  staffTool,
  toolError,
  upsertContactTool,
  type ToolOutcome,
  type ToolScope,
} from '../tools/index.js';
import type { ShadowAgenda } from './shadowAgenda.js';
import { resolveHandoffNotice, handoffNoticeContext } from './handoffNotice.js';
import { escalateConversation } from './escalate.js';
import { cancelGuard, confirmationRequiredBody, mentionsTime, normalizeForGuard, type CancellationRequest, type GuardAppointment } from './cancelGuard.js';
import type { EscalationMailer } from '../tools/handoff/escalationAlert.js';

/**
 * saas-3.4b — the bot's tools inside the engine (design saas-1 §7.5, appendix C-2). Each tool is a
 * DIRECT call to the same function the n8n route runs (src/tools), with the same input n8n's HTTP
 * tool builds today (workflow version 136f9643: query/body built from $fromAI and the WhatsApp
 * trigger), and the model reads the same JSON body the route returns. What n8n took from headers and
 * the trigger comes from the turn:
 *   - X-Workflow-Ref           → the conversation's thread namespace (conversations.n8n_workflow_id);
 *   - the hard-coded site_id   → the turn's site (the conversation's, or the client's only one);
 *   - wa_id / user_id          → the conversation_ref: a phone when it looks like one, else a BSUID;
 *   - Idempotency-Key (wamid)  → the wamid of the turn's newest customer text.
 *
 * Before each call: the client's module (src/tools/gate.ts, the same rule as the routes), and for a
 * tool that writes, the turn's checkpoint (R5 «during generation» + the lease). Writes record BOT_VALUE
 * («bot») as origin / actor (design §7.6). In draft mode a write is NOT executed: the model reads a
 * simulated result and the step says so (a draft must never change the agenda, the CRM or the Inbox).
 */

export type ToolName =
  | 'buscar_cliente' | 'ver_servicios' | 'ver_disponibilidad' | 'ver_disponibilidad_barbero' | 'agendar_cita'
  | 'ver_mis_citas' | 'cancelar_cita' | 'reprogramar_cita' | 'guardar_datos_cliente' | 'ver_estado_artista'
  | 'ver_barberos' | 'marcar_calificado' | 'escalar_a_humano';

export interface EngineToolContext {
  tenantId: string;
  clientId: string;
  conversationId: string;
  /** conversations.n8n_workflow_id: the thread namespace (n8n's X-Workflow-Ref). */
  workflowRef: string;
  /** conversations.conversation_ref: the customer's wa_id or BSUID. */
  conversationRef: string;
  siteId: string | null;
  timeZone: string;
  /** The wamid of the turn's newest customer text (agendar_cita's idempotency key, qualify's message_ref). */
  lastWamid: string | null;
  writes: 'execute' | 'simulate';
  /** Present only on a shadow turn. Other drafts keep their existing fail-safe output. */
  shadowAgenda?: ShadowAgenda;
  availabilityFirst?: boolean;
  concreteAlternatives?: boolean;
  serviceRequest?: ServiceRequest;
  continuation?: Extract<ServiceChoice, { kind: 'chosen' }>;
  catalog?: Service[];
  bookingName?: NameEvidence;
  writerContactId?: string | null;
  checkpoint(): Promise<void>;
  sendEmail: EscalationMailer;
  /**
   * saas-3.6 — what the cancel rule reads (src/engine/cancelGuard.ts): the bot's previous message,
   * the customer's current one, today at the site. Absent → cancelar_cita never runs (fail closed).
   */
  cancelCheck?: { request?: CancellationRequest; expectedId?: string; askedAt?: Date; previousBotText: string | null; currentText: string; today: string };
}

export interface ToolRunResult {
  /** What the model reads (the route's JSON body). */
  output: string;
  ok: boolean;
  errorCode: string | null;
  simulated: boolean;
  /** escalar_a_humano moved the conversation bot → pending. */
  escalated: boolean;
  shadowNotice?: string;
  serviceQuestion?: string;
  nameQuestion?: string;
}

type ConfirmedCancellation = { id: string; askedAt: Date };

interface ToolDef {
  module: ToolModule;
  writes: boolean;
  run(ctx: EngineToolContext, args: Record<string, unknown>, confirmed?: ConfirmedCancellation): Promise<ToolOutcome | { escalation: true; outcome: ToolOutcome; changed: boolean }>;
}

/** n8n's $fromAI value: what the model wrote, or undefined when it left the key out. */
const arg = (args: Record<string, unknown>, k: string): string | undefined => {
  const v = args[k];
  if (v === undefined || v === null) return undefined;
  return typeof v === 'string' ? v : String(v);
};
const filled = (v: string | undefined): v is string => typeof v === 'string' && v.trim() !== '';

const PHONE = /^\+?[1-9]\d{7,14}$/;

/** The sender's identity as n8n's whatsappIdentity() builds it from the trigger. */
export function senderIdentity(ref: string): { phone: string | null; externalId: string | null; identities: Array<{ kind: string; value: string; label: string }> } {
  const r = ref.trim();
  if (PHONE.test(r)) return { phone: r, externalId: null, identities: [{ kind: 'phone', value: r, label: 'whatsapp' }] };
  return { phone: null, externalId: r, identities: [{ kind: 'external', value: r, label: 'whatsapp_bsuid' }] };
}

/** «phone» when the conversation is a phone, else «external_id» (n8n: wa_id ? phone : external_id). */
const who = (ctx: EngineToolContext) => {
  const id = senderIdentity(ctx.conversationRef);
  return id.phone ? { phone: id.phone } : { external_id: id.externalId as string };
};

/** n8n appended a fixed «-05:00» (Bogotá) to the model's dates; the engine uses the site's offset that day. */
export function dayBound(day: string | undefined, clock: 'T00:00:00' | 'T23:59:59', timeZone: string): string {
  const d = day ?? '';
  const at = /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(`${d}T12:00:00Z`) : new Date();
  const iso = localIsoWithOffset(Number.isFinite(at.getTime()) ? at : new Date(), timeZone);
  return `${d}${clock}${iso.slice(19)}`;
}

const scopeOf = (ctx: EngineToolContext): ToolScope => ({ tenantId: ctx.tenantId, clientId: ctx.clientId, workflowRef: ctx.workflowRef, botValue: BOT_VALUE });

// The profile alone is not evidence. Reuse only a unique attendee with booking history
// in this business. Do not trust the model's lookup result or the writer of a guest booking.
async function previousAttendee(ctx: EngineToolContext): Promise<string | null> {
  const { tenantId, clientId, conversationRef } = ctx;
  const ids = await findContactIdsByIdentity({ tenantId, clientId, channelUserId: conversationRef });
  if (ids.length !== 1) return null;
  const r = await query<{ name: string | null }>(
    `SELECT c.name FROM contacts c WHERE c.tenant_id=$1 AND c.client_id=$2 AND c.id=$3
      AND EXISTS (SELECT 1 FROM appointments a WHERE a.tenant_id=c.tenant_id AND a.client_id=c.client_id
        AND a.contact_id=c.id AND a.status <> 'cancelled')`, [tenantId, clientId, ids[0]]);
  return r.rows[0]?.name ?? null;
}

async function activeList(ctx: EngineToolContext): Promise<ToolOutcome> {
  const real = await listAppointmentsTool(scopeOf(ctx), { active: 'true', compact: 'true', ...who(ctx) });
  return ctx.shadowAgenda?.active(real) ?? real;
}

// Reuse the scoped catalog only within this turn. Availability and booking
// still run their own site checks and revalidate the slot independently.
async function serviceGuard(ctx: EngineToolContext, candidate: unknown, booking: boolean): Promise<string | null> {
  if (!ctx.catalog) {
    const result = await servicesTool(scopeOf(ctx), { site_id: ctx.siteId });
    ctx.catalog = result.ok ? result.body.services as Service[] : [];
  }
  const request = ctx.serviceRequest;
  const choice = request && serviceChoice(request, ctx.catalog.map(s => s.name), ctx.catalog);
  let selected = choice?.kind === 'chosen' ? choice.name : undefined;
  if (choice?.kind === 'move' && !booking) {
    const listed = await activeList(ctx);
    if (listed.ok && Array.isArray(listed.body.appointments) && listed.body.appointments.length === 1) {
      selected = listed.body.appointments[0].service_name;
    }
  }
  if (selected && typeof candidate === 'string' && normalizeName(candidate) === normalizeName(selected)) return null;
  return serviceMenu(ctx.catalog);
}

const TOOLS: Record<ToolName, ToolDef> = {
  buscar_cliente: {
    module: 'crm', writes: false,
    run: (ctx) => lookupContactTool(scopeOf(ctx), { compact: 'true', ...who(ctx) }),
  },
  ver_servicios: {
    module: 'scheduling', writes: false,
    run: (ctx) => servicesTool(scopeOf(ctx), { site_id: ctx.siteId }),
  },
  ver_disponibilidad: {
    module: 'scheduling', writes: false,
    run: (ctx, a) => availabilityTool(scopeOf(ctx), {
      site_id: ctx.siteId, service: arg(a, 'servicio') ?? null,
      from: dayBound(arg(a, 'fecha_desde'), 'T00:00:00', ctx.timeZone), to: dayBound(arg(a, 'fecha_hasta'), 'T23:59:59', ctx.timeZone),
      compact: 'true', explain: 'true',
    }, { availabilityFirst: ctx.availabilityFirst }),
  },
  ver_disponibilidad_barbero: {
    module: 'scheduling', writes: false,
    run: (ctx, a) => availabilityTool(scopeOf(ctx), {
      site_id: ctx.siteId, service: arg(a, 'servicio') ?? null, staff: arg(a, 'barbero') ?? null,
      from: dayBound(arg(a, 'fecha_desde'), 'T00:00:00', ctx.timeZone), to: dayBound(arg(a, 'fecha_hasta'), 'T23:59:59', ctx.timeZone),
      compact: 'true', explain: 'true',
    }, { availabilityFirst: ctx.availabilityFirst, concreteAlternatives: ctx.concreteAlternatives }),
  },
  agendar_cita: {
    module: 'scheduling', writes: true,
    run: (ctx, a) => {
      const barbero = arg(a, 'barbero');
      const tel = arg(a, 'telefono_de_la_persona');
      return createAppointmentTool(scopeOf(ctx), {
        idempotencyKey: ctx.lastWamid,
        // Internal capability, never parsed from the model or from the public request body.
        verifiedSelfContactId: ctx.bookingName?.writerDeclaration && ctx.bookingName.declared && !filled(tel)
          ? ctx.writerContactId : undefined,
        body: {
          site_id: ctx.siteId, service: arg(a, 'servicio'), day: arg(a, 'dia'), time: arg(a, 'hora'),
          channel: 'whatsapp', channel_user_id: ctx.conversationRef, conversation_ref: ctx.conversationRef,
          customer_name: arg(a, 'nombre_cliente'),
          ...(filled(barbero) ? { staff: barbero.trim() } : {}),
          ...(filled(tel) ? { customer_phone: tel.trim() } : {}),
        },
      });
    },
  },
  ver_mis_citas: {
    module: 'scheduling', writes: false,
    run: activeList,
  },
  cancelar_cita: {
    module: 'scheduling', writes: true,
    run: (ctx, a, confirmed) => {
      const motivo = arg(a, 'motivo');
      return cancelAppointmentTool(scopeOf(ctx), {
        appointmentId: BY_TIME, confirmed,
        body: { ...who(ctx), current_day: arg(a, 'dia'), current_time: arg(a, 'hora'), ...(filled(motivo) ? { reason: motivo.trim() } : {}) },
      });
    },
  },
  reprogramar_cita: {
    module: 'scheduling', writes: true,
    run: (ctx, a) => {
      const staff = arg(a, 'nuevo_barbero');
      return rescheduleAppointmentTool(scopeOf(ctx), {
        appointmentId: BY_TIME,
        body: {
          ...who(ctx), current_day: arg(a, 'dia_actual'), current_time: arg(a, 'hora_actual'),
          day: arg(a, 'nuevo_dia'), time: arg(a, 'nueva_hora'), ...(filled(staff) ? { staff: staff.trim() } : {}),
        },
      });
    },
  },
  guardar_datos_cliente: {
    module: 'crm', writes: true,
    run: (ctx, a) => {
      const id = senderIdentity(ctx.conversationRef);
      const nombre = arg(a, 'nombre');
      const email = arg(a, 'email');
      return upsertContactTool(scopeOf(ctx), {
        body: {
          ...(id.phone ? { phone: id.phone } : { external_id: id.externalId }),
          source_label: 'whatsapp', identities: id.identities,
          // n8n's crmSaveBody: only what the customer said — never the profile name.
          ...(filled(nombre) ? { name: nombre.trim().slice(0, 256) } : {}),
          ...(filled(email) ? { email: email.trim() } : {}),
        },
      });
    },
  },
  ver_estado_artista: {
    module: 'scheduling', writes: false,
    run: (ctx, a) => staffStatusTool(scopeOf(ctx), { site_id: ctx.siteId, staff: arg(a, 'barbero_estado') ?? null, date: arg(a, 'fecha_estado') ?? null, days: '1' }),
  },
  ver_barberos: {
    module: 'scheduling', writes: false,
    run: (ctx, a) => {
      const s = arg(a, 'servicio_equipo');
      return staffTool(scopeOf(ctx), { site_id: ctx.siteId, bookable: 'true', ...(filled(s) ? { service: s.trim() } : {}) });
    },
  },
  marcar_calificado: {
    module: 'crm', writes: true,
    run: (ctx, a) => {
      const id = senderIdentity(ctx.conversationRef);
      const cut = (v: string | undefined) => (typeof v === 'string' ? v.trim().slice(0, 120) : '');
      return qualifyOpportunityTool(scopeOf(ctx), {
        body: {
          conversation_ref: ctx.conversationRef,
          service: cut(arg(a, 'servicio_calificado')), timeframe: cut(arg(a, 'plazo_calificado')),
          ...(ctx.lastWamid ? { message_ref: ctx.lastWamid } : {}),
          identities: id.identities,
        },
      });
    },
  },
  escalar_a_humano: {
    module: 'inbox', writes: true,
    run: async (ctx, a) => {
      const r = await escalateConversation({
        tenantId: ctx.tenantId, clientId: ctx.clientId, conversationId: ctx.conversationId,
        reasonCode: arg(a, 'reason_code') ?? null, detail: arg(a, 'detail') ?? null, source: 'workflow',
      }, { sendEmail: ctx.sendEmail });
      if (!r.ok) {
        const outcome: ToolOutcome = r.code === 'module_disabled'
          ? { ok: false, kind: 'forbidden', body: { error: 'module_disabled', module: 'inbox' } }
          : toolError('not_found', 'not_found', 'Workflow not found.');
        return { escalation: true, outcome, changed: false };
      }
      // The route's body: { conversation: { id, mode, assigned_agent } } (201 when it changed).
      const row = (await query<{ assigned_agent_user_id: string | null }>(
        `SELECT assigned_agent_user_id FROM conversations WHERE id = $1 AND tenant_id = $2`, [ctx.conversationId, ctx.tenantId])).rows[0];
      const assigned = row?.assigned_agent_user_id ? await getAgentSummary(row.assigned_agent_user_id) : null;
      const outcome: ToolOutcome = { ok: true, ...(r.changed ? { created: true } : {}), body: { conversation: { id: ctx.conversationId, mode: r.mode, assigned_agent: assigned } } };
      return { escalation: true, outcome, changed: r.changed };
    },
  },
};

export const ENGINE_TOOL_NAMES = Object.keys(TOOLS) as ToolName[];
export const isEngineTool = (name: string): name is ToolName => Object.hasOwn(TOOLS, name);
export const toolWrites = (name: ToolName): boolean => TOOLS[name].writes;

/** The JSON the model reads for a draft's write that was not executed. */
export const SIMULATED_WRITE = Object.freeze({ simulado: true, nota: 'Modo borrador: esta acción no se ejecutó.' });

/** Run one tool call of the model. Never throws for a tool's own refusal (the model reads it); a
 *  checkpoint abort (TurnAbortedError) and unexpected errors propagate. */
export async function runEngineTool(ctx: EngineToolContext, name: string, rawArgs: string): Promise<ToolRunResult> {
  if (!isEngineTool(name)) {
    return { output: JSON.stringify({ error: { code: 'unknown_tool', message: `Tool ${name} does not exist.` } }), ok: false, errorCode: 'unknown_tool', simulated: false, escalated: false };
  }
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
  } catch {
    return { output: JSON.stringify({ error: { code: 'invalid_arguments', message: 'Tool arguments must be a JSON object.' } }), ok: false, errorCode: 'invalid_arguments', simulated: false, escalated: false };
  }
  // Accepting a proposal is permission to look up slots, never to write.
  // Even a misdirected model call cannot move another active appointment.
  const follow = ctx.continuation;
  const dayReply = follow && name === 'agendar_cita' && ctx.serviceRequest?.history.at(-1)?.text === bookingDayQuestion(follow.name);
  const time = dayReply ? parseClockTime(arg(args, 'hora')) : null;
  const dayOnly = dayReply && (!time || !mentionsTime(normalizeForGuard(ctx.serviceRequest?.current ?? ''), time));
  if (follow && (name === 'reprogramar_cita' || name === 'cancelar_cita' || dayOnly || (follow.justAccepted && name === 'agendar_cita'))) {
    const errorCode = 'new_booking_required';
    const message = 'Es una reserva nueva. No se hizo ningún cambio. Consulta disponibilidad y espera la elección de un horario antes de agendar.';
    return { output: JSON.stringify(toolError('unprocessable', errorCode, message).body),
      ok: false, errorCode, simulated: false, escalated: false };
  }
  const def = TOOLS[name];
  if (!(await toolModuleEnabled(ctx.tenantId, ctx.clientId, def.module))) {
    const body = def.module === 'inbox' ? { error: 'module_disabled', module: 'inbox' } : { error: { code: 'module_disabled', message: moduleDisabledMessage(def.module) } };
    return { output: JSON.stringify(body), ok: false, errorCode: 'module_disabled', simulated: false, escalated: false };
  }
  if (name === 'ver_disponibilidad' || name === 'ver_disponibilidad_barbero' || name === 'agendar_cita') {
    const serviceQuestion = await serviceGuard(ctx, args.servicio, name === 'agendar_cita');
    if (serviceQuestion) {
      const errorCode = 'booking_service_required';
      return { output: JSON.stringify(toolError('unprocessable', errorCode, serviceQuestion).body),
        ok: false, errorCode, simulated: false, escalated: false, serviceQuestion };
    }
  }
  if (name === 'agendar_cita') {
    const evidence = ctx.bookingName;
    const other = filled(arg(args, 'telefono_de_la_persona')) || evidence?.attendee === 'other';
    const prior = evidence && !other && evidence.declared === undefined ? await previousAttendee(ctx) : null;
    const verified = evidence && verifiedName(args.nombre_cliente, evidence, prior, other);
    if (!verified) {
      const nameQuestion = other ? '¿Me dices el nombre de la persona que va a asistir?' : '¿Me dices tu nombre para la reserva?';
      const errorCode = 'booking_name_required';
      return { output: JSON.stringify(toolError('unprocessable', errorCode, nameQuestion).body),
        ok: false, errorCode, simulated: false, escalated: false, nameQuestion };
    }
    args.nombre_cliente = verified;
  }
  // The cancellation guard and the preview must operate on the very same active list.
  const listed = name === 'cancelar_cita' ? await activeList(ctx) : undefined;
  let confirmed: ConfirmedCancellation | undefined;
  if (listed) {
    const result = checkCancel(ctx, args, listed);
    if (!result.ok) return { output: JSON.stringify(result.body), ok: false, errorCode: errorCodeOf(result.body), simulated: false, escalated: false };
    confirmed = result.confirmed;
  }
  if (def.writes) {
    await ctx.checkpoint();
    if (ctx.writes === 'simulate') {
      const agenda = ctx.shadowAgenda;
      if (agenda) {
        if (name === 'escalar_a_humano') {
          const context = await handoffNoticeContext(ctx.tenantId, ctx.conversationId);
          const shadowNotice = await resolveHandoffNotice(ctx.tenantId, ctx.clientId,
            { ...context, reasonCode: arg(args, 'reason_code') ?? null });
          return { output: JSON.stringify({ conversation: { mode: 'pending' } }), ok: true,
            errorCode: null, simulated: true, escalated: false, shadowNotice };
        }
        let preview: ToolOutcome | undefined;
        if (name === 'agendar_cita') preview = await agenda.create(ctx.siteId, ctx.lastWamid, args);
        if (name === 'reprogramar_cita') preview = await agenda.change('move', args, await activeList(ctx));
        if (name === 'cancelar_cita' && listed) preview = await agenda.change('cancel', args, listed, confirmed?.askedAt);
        if (preview) return { output: JSON.stringify(preview.body), ok: preview.ok,
          errorCode: preview.ok ? null : errorCodeOf(preview.body), simulated: true, escalated: false };
      }
      return { output: JSON.stringify(SIMULATED_WRITE), ok: true, errorCode: null, simulated: true, escalated: false };
    }
  }
  const r = await def.run(ctx, args, confirmed);
  const outcome = 'escalation' in r ? r.outcome : r;
  if (name === 'ver_servicios' && outcome.ok) ctx.catalog = outcome.body.services as Service[];
  const escalated = 'escalation' in r ? r.changed : false;
  const errorCode = outcome.ok ? null : errorCodeOf(outcome.body);
  return { output: JSON.stringify(outcome.body), ok: outcome.ok, errorCode, simulated: false, escalated };
}

/**
 * A simulation and a live cancellation both require a unique, active match BEFORE
 * checking consent. Use the same clock parser as resolveAppointmentTarget. Passing
 * an unmatched time on to the by-time tool could otherwise cancel a different slot.
 */
function checkCancel(ctx: EngineToolContext, args: Record<string, unknown>, listed: ToolOutcome) {
  const refuse = (body: Record<string, unknown>) => ({ ok: false as const, body });
  if (!listed.ok || !Array.isArray(listed.body.appointments)) return refuse(confirmationRequiredBody({}));
  const rows = listed.body.appointments as Array<GuardAppointment & {
    id: string; date_label?: string; start_label?: string; service_name?: string; staff_name?: string;
  }>;
  const day = (arg(args, 'dia') ?? '').trim();
  const time = parseClockTime(arg(args, 'hora'));
  if (!day || !time) return toolError('bad_request', 'invalid_request', 'Indica el día y la hora exactos de la cita.');
  const matches = rows.filter(a => a.day === day && a.time === time);
  if (!matches.length) return toolError('not_found', 'appointment_not_found', 'No hay una cita activa a esa hora. Consulta ver_mis_citas.');
  if (matches.length !== 1) return toolError('bad_request', 'ambiguous_match',
    'Hay varias citas a esa hora. No se canceló ninguna. Aclara el día, la hora y el barbero antes de continuar.');
  const [target] = matches;
  const check = ctx.cancelCheck;
  // Only the engine can bind a request to an appointment. A model call
  // without that binding may not choose a slot or claim it disappeared.
  if (check?.request && !check.expectedId) return refuse(confirmationRequiredBody({}));
  if (check?.expectedId && target.id !== check.expectedId) {
    return toolError('not_found', 'appointment_not_found', 'La cita cambió. No se canceló ninguna.');
  }
  const verdict = check ? cancelGuard({ target, active: rows, ...check })
    : { ok: false as const, reason: 'no_previous_question' };
  if (!verdict.ok || !check?.askedAt || !target.id) {
    return refuse({ ...confirmationRequiredBody(target), motivo_rechazo: verdict.ok ? 'not_this_appointment' : verdict.reason });
  }
  return { ok: true as const, confirmed: { id: target.id, askedAt: check.askedAt } };
}

function errorCodeOf(body: Record<string, unknown>): string {
  const e = body.error;
  if (typeof e === 'string') return e.slice(0, 60);
  if (e && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string') return ((e as { code: string }).code).slice(0, 60);
  return 'refused';
}
