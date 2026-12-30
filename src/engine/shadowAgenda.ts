import { randomUUID } from 'node:crypto';
import { findByIdempotencyKey, getAppointmentById, type AppointmentRow } from '../db/repositories/scheduling/appointments.js';
import { loadAvailability, resolveEffectivePrice } from '../db/repositories/scheduling/availabilityData.js';
import { getServiceById } from '../db/repositories/scheduling/services.js';
import { isSentinelIdentifier } from '../identity/sentinel.js';
import { BOT_VALUE } from '../scheduling/botValues.js';
import { dialingRegionForTimezone, normalizeE164 } from '../scheduling/phone.js';
import { parseClockTime } from '../scheduling/timezone.js';
import { buildAlternatives, offGridHint } from '../tools/lib/bookingAlternatives.js';
import { DEFAULT_LABEL_LOCALE, localClock24, localDay } from '../tools/lib/localTime.js';
import { toolError, toolOk, type ToolOutcome, type ToolScope } from '../tools/outcome.js';
import { projectAppointment, resolveOwnedSite, slotRefusal, staffNameMap } from '../tools/scheduling/common.js';
import { resolveServiceParam, resolveStaffParam, resolveStartParam } from '../tools/scheduling/params.js';

type Args = Record<string, unknown>;
type Compact = { id: string; day: string; time: string };
type Change = { row: AppointmentRow; compact: Compact; appointment: Record<string, unknown> };
const field = (a: Args, k: string) => typeof a[k] === 'string' ? a[k].trim() : '';
const invalid = () => toolError('unprocessable', 'invalid_body', 'Faltan datos válidos para la cita.');
const missing = () => toolError('not_found', 'appointment_not_found', 'No hay una cita activa con esos datos.');
const minute = 60_000;

/**
 * One shadow turn only. Reads the same scoped catalogue and availability as the bot.
 * No booking command, contact write, transaction rollback, notification or shared cache.
 * The model sees the appointment shape. The audit step, not the model, records simulation.
 */
export class ShadowAgenda {
  private readonly changes = new Map<string, Change>();
  private created?: Change;

  constructor(private readonly scope: ToolScope, private readonly now: () => Date) {}

  /** Merge this turn's successful previews into the sender's real active list. */
  active(result: ToolOutcome): ToolOutcome {
    if (!result.ok || !this.changes.size || !Array.isArray(result.body.appointments)) return result;
    const rows: Compact[] = result.body.appointments.filter(a => !this.changes.has(a.id));
    for (const { row, compact } of this.changes.values()) {
      if (row.status !== 'cancelled' && row.service_end_at >= this.now()) rows.push(compact);
    }
    rows.sort((a, b) => (a.day + a.time).localeCompare(b.day + b.time));
    return toolOk({ ...result.body, appointments: rows });
  }

  private async remember(row: AppointmentRow, tz: string, name: string | null): Promise<ToolOutcome> {
    const names = await staffNameMap(row.tenant_id, row.site_id);
    const appointment = projectAppointment(row, tz, DEFAULT_LABEL_LOCALE, null, names.get(row.staff_id) ?? null);
    const compact = {
      id: row.id, day: String(appointment.day), time: localClock24(row.start_at, tz),
      status: row.status, service_name: appointment.service_name, staff_name: appointment.staff_name,
      date_label: appointment.date_label, start_label: appointment.start_label, end_label: appointment.end_label,
      contact: name ? { name } : null,
    };
    const change = { row, compact, appointment };
    this.changes.set(row.id, change);
    if (this.created?.row.id === row.id) this.created = change;
    return toolOk({ appointment });
  }

  async create(siteId: string | null, key: string | null, args: Args): Promise<ToolOutcome> {
    const { tenantId, clientId } = this.scope;
    if (!key?.trim()) return toolError('bad_request', 'idempotency_key_required', 'Falta el identificador del mensaje.');
    const owned = await resolveOwnedSite(this.scope, siteId, { requireActive: true });
    if (!owned.ok) return owned;
    const { site } = owned;
    const name = field(args, 'nombre_cliente');
    const phone = field(args, 'telefono_de_la_persona');
    if (!name || name.length > 256) return invalid();
    if (phone && (phone.length > 64 || isSentinelIdentifier(phone) ||
        !normalizeE164(phone, { defaultRegion: dialingRegionForTimezone(site.timezone) }))) {
      return toolError('unprocessable', 'invalid_phone', 'Revisa el teléfono de la persona que asistirá.');
    }
    const service = await resolveServiceParam(this.scope, site.id, null, field(args, 'servicio'));
    if (!service.ok) return service;
    const staff = await resolveStaffParam(this.scope, site.id, null, field(args, 'barbero'));
    if (!staff.ok) return staff;
    const start = resolveStartParam(null, field(args, 'dia'), field(args, 'hora'), site.timezone);
    if (!start.ok) return start;

    // A retry (including one already booked by n8n) must not invent a second appointment.
    const existing = this.created?.row ?? await findByIdempotencyKey(tenantId, key);
    if (existing) {
      if (existing.client_id !== clientId || existing.site_id !== site.id || existing.service_id !== service.value ||
          +existing.start_at !== +start.value || (staff.value && staff.value !== existing.staff_id)) {
        return toolError('conflict', 'conflict_idempotency', 'El mensaje ya se usó para otra reserva.');
      }
      if (this.created) return toolOk({ appointment: this.created.appointment });
      return this.remember(existing, site.timezone, name);
    }
    const catalog = await getServiceById(tenantId, clientId, service.value);
    if (!catalog?.active) return toolError('not_found', 'service_not_found', 'Servicio no disponible.');
    return this.place(site.id, start.value, staff.value, service.value, catalog.name, name, null);
  }

  async change(action: 'cancel' | 'move', args: Args, listed: ToolOutcome, askedAt?: Date): Promise<ToolOutcome> {
    if (!listed.ok) return listed;
    const cancel = action === 'cancel';
    const day = field(args, cancel ? 'dia' : 'dia_actual');
    const time = parseClockTime(field(args, cancel ? 'hora' : 'hora_actual'));
    if (!day || !time || !Array.isArray(listed.body.appointments)) return invalid();
    const matches = listed.body.appointments.filter(a => a.day === day && a.time === time);
    if (!matches.length) return missing();
    if (matches.length > 1) return toolError('bad_request', 'ambiguous_match', 'Hay varias citas a esa hora.');
    const [match] = matches;
    const a = this.changes.get(match.id)?.row ?? await getAppointmentById(this.scope.tenantId, match.id);
    if (!a || a.client_id !== this.scope.clientId || !['scheduled', 'confirmed'].includes(a.status) ||
        a.service_end_at <= this.now()) return missing();
    const owned = await resolveOwnedSite(this.scope, a.site_id, { requireActive: !cancel });
    if (!owned.ok) return owned;
    const tz = owned.site.timezone;
    if (localDay(a.start_at, tz) !== day || localClock24(a.start_at, tz) !== time) return missing();
    const name = match.contact?.name ?? null;
    if (cancel) {
      if (askedAt && a.updated_at > askedAt) return missing();
      return this.remember({ ...a, status: 'cancelled', version: a.version + 1, updated_at: this.now() }, tz, name);
    }
    const start = resolveStartParam(null, field(args, 'nuevo_dia'), field(args, 'nueva_hora'), tz);
    if (!start.ok) return start;
    const staff = await resolveStaffParam(this.scope, a.site_id, null, field(args, 'nuevo_barbero'));
    if (!staff.ok) return staff;
    return this.place(a.site_id, start.value, staff.value ?? a.staff_id, a.service_id, a.service_name_snapshot, name, a);
  }

  private async place(siteId: string, startAt: Date, staffId: string | null, serviceId: string,
    serviceName: string, name: string | null, current: AppointmentRow | null): Promise<ToolOutcome> {
    const { tenantId, clientId } = this.scope;
    const now = this.now();
    const options = {
      tenantId, siteId, serviceId, staffId, now, excludeAppointmentId: current?.id,
      timingOverride: current ? { durationMin: current.duration_min_snapshot,
        bufferBeforeMin: current.buffer_before_min_snapshot, bufferAfterMin: current.buffer_after_min_snapshot } : null,
    };
    const availability = await loadAvailability({ ...options, from: new Date(+startAt - 60 * minute),
      to: new Date(+startAt + 24 * 60 * minute) });
    if (!availability || availability.site.client_id !== clientId) return missing();
    const tz = availability.site.timezone;
    const slot = availability.slots.find(s => +s.start_at === +startAt);
    const chosen = slot?.candidates.find(c => c.staff_id === (staffId ?? slot.staff_id));
    if (!chosen) {
      const alternatives = await buildAlternatives({ ...options, at: startAt, tz,
        locale: DEFAULT_LABEL_LOCALE, nameById: await staffNameMap(tenantId, siteId) });
      return slotRefusal('conflict', 'unavailable', 'Ese horario no está disponible.' + offGridHint(alternatives), alternatives);
    }
    const end = chosen.service_end_at;
    const before = current?.buffer_before_min_snapshot ?? availability.buffers.before_min;
    const after = current?.buffer_after_min_snapshot ?? availability.buffers.after_min;
    const blockedFrom = new Date(+startAt - before * minute);
    const blockedUntil = new Date(+end + after * minute);
    for (const { row } of this.changes.values()) {
      if (row.id !== current?.id && row.status !== 'cancelled' && row.staff_id === chosen.staff_id &&
          row.blocked_from < blockedUntil && row.blocked_until > blockedFrom) {
        return toolError('conflict', 'unavailable', 'Ese horario ya está ocupado.');
      }
    }
    const row: AppointmentRow = {
      ...(current ?? {
        id: randomUUID(), public_reference: randomUUID(), tenant_id: tenantId, client_id: clientId, site_id: siteId,
        service_id: serviceId, service_name_snapshot: serviceName, duration_min_snapshot: Math.round((+end - +startAt) / minute),
        buffer_before_min_snapshot: before, buffer_after_min_snapshot: after,
        price_snapshot: await resolveEffectivePrice(tenantId, siteId, serviceId, chosen.staff_id),
        status: 'scheduled', origin: BOT_VALUE, created_by_type: BOT_VALUE, created_by_user_id: null,
        contact_id: null, booked_by_contact_id: null, opportunity_id: null, source_conversation_id: null,
        guest_name: null, guest_phone: null, guest_email: null, created_at: now, idempotency_key: null,
      }),
      start_at: startAt, service_end_at: end, staff_id: chosen.staff_id, blocked_from: blockedFrom, blocked_until: blockedUntil,
      updated_at: now, version: (current?.version ?? 0) + 1,
    };
    const result = await this.remember(row, tz, name);
    if (!current) this.created = this.changes.get(row.id);
    return result;
  }
}
