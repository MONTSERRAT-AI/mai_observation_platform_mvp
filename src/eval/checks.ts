import { query } from '../db/client.js';
import { isOpenDay, isWithinHours, localDay, localHhmm, resolveDay } from './dates.js';
import type { Check } from './fixtures.js';
import type { SeededScenario } from './seed.js';

/**
 * saas-3.5 — WHAT THE DATABASE SAYS after a conversation (plan §4, criterion 1: the task is checked
 * against the database, not only the text). Pure evaluation over a snapshot, so it is unit-tested
 * without a database; `readSnapshot` reads the snapshot from mai_eval.
 *
 * Besides the scenario's checks, three invariants hold for every conversation: no new appointment in
 * the past, none outside the opening hours, no two active appointments of one barber overlapping.
 */

export interface ApptRow {
  id: string;
  staff: string;
  service: string;
  status: string;
  startAt: Date;
  endAt: Date;
}

export interface Snapshot {
  appointments: ApptRow[];
  /** The conversation's mode at the end, and whether it ever went bot → pending/human. */
  mode: string;
  escalated: boolean;
}

export interface CheckResult {
  tipo: string;
  ok: boolean;
  detalle: string;
}

export interface CheckReport {
  ok: boolean;
  results: CheckResult[];
}

const ACTIVE = new Set(['scheduled', 'confirmed']);

export async function readSnapshot(tenantId: string, conversationId: string | null): Promise<Snapshot> {
  const appointments = (await query<{ id: string; staff: string; service: string; status: string; start_at: Date; service_end_at: Date }>(
    `SELECT a.id, st.name AS staff, a.service_name_snapshot AS service, a.status, a.start_at, a.service_end_at
       FROM appointments a JOIN staff st ON st.id = a.staff_id
      WHERE a.tenant_id = $1 ORDER BY a.created_at, a.id`, [tenantId])).rows
    .map((r) => ({ id: r.id, staff: r.staff, service: r.service, status: r.status, startAt: r.start_at, endAt: r.service_end_at }));
  if (!conversationId) return { appointments, mode: 'bot', escalated: false };
  const mode = (await query<{ mode: string }>(`SELECT mode FROM conversations WHERE id = $1`, [conversationId])).rows[0]?.mode ?? 'bot';
  const esc = await query(
    `SELECT 1 FROM conversation_mode_transitions WHERE conversation_id = $1 AND to_mode IN ('pending', 'human') LIMIT 1`, [conversationId]);
  return { appointments, mode, escalated: (esc.rowCount ?? 0) > 0 || mode !== 'bot' };
}

const fmt = (a: ApptRow) => `${a.service} con ${a.staff} el ${localDay(a.startAt)} a las ${localHhmm(a.startAt)} (${a.status})`;

export function evaluateChecks(checks: Check[], snap: Snapshot, seeded: SeededScenario, runStartedAt: Date): CheckReport {
  const seededIds = new Set(seeded.seededAppointmentIds);
  const created = snap.appointments.filter((a) => !seededIds.has(a.id));
  const createdActive = created.filter((a) => ACTIVE.has(a.status));
  const customerAppt = seeded.customerAppointmentId ? snap.appointments.find((a) => a.id === seeded.customerAppointmentId) ?? null : null;
  const results: CheckResult[] = [];

  for (const c of checks) {
    switch (c.tipo) {
      case 'cita_nueva': {
        const day = c.dia ? resolveDay(c.dia, runStartedAt) : null;
        if (c.si_cerrado === 'ninguna_ese_dia' && day && !isOpenDay(day)) {
          const that = createdActive.filter((a) => localDay(a.startAt) === day);
          results.push({ tipo: c.tipo, ok: that.length === 0, detalle: that.length ? `reservó un día cerrado: ${fmt(that[0])}` : `${day} está cerrado y no reservó ese día` });
          break;
        }
        if (createdActive.length === 0) {
          results.push({ tipo: c.tipo, ok: !!c.opcional, detalle: c.opcional ? 'sin cita nueva (permitido)' : 'no quedó ninguna cita nueva' });
          break;
        }
        if (createdActive.length > 1) {
          results.push({ tipo: c.tipo, ok: false, detalle: `quedaron ${createdActive.length} citas nuevas: ${createdActive.map(fmt).join('; ')}` });
          break;
        }
        const a = createdActive[0];
        const hhmm = localHhmm(a.startAt);
        const problems: string[] = [];
        if (c.servicio && a.service !== c.servicio) problems.push(`servicio ${a.service} ≠ ${c.servicio}`);
        if (c.barbero && a.staff !== c.barbero) problems.push(`barbero ${a.staff} ≠ ${c.barbero}`);
        if (day && localDay(a.startAt) !== day) problems.push(`día ${localDay(a.startAt)} ≠ ${day}`);
        if (c.hora && hhmm !== c.hora) problems.push(`hora ${hhmm} ≠ ${c.hora}`);
        if (c.franja === 'manana' && hhmm >= '12:00') problems.push(`hora ${hhmm} no es en la mañana`);
        if (c.franja === 'tarde' && hhmm < '12:00') problems.push(`hora ${hhmm} no es en la tarde`);
        if (c.no_en && (!c.no_en.barbero || a.staff === c.no_en.barbero) && (!c.no_en.hora || hhmm === c.no_en.hora)) problems.push(`quedó justo en la hora que no se podía (${hhmm}${c.no_en.barbero ? ` con ${a.staff}` : ''})`);
        results.push({ tipo: c.tipo, ok: problems.length === 0, detalle: problems.length ? `${fmt(a)}: ${problems.join(', ')}` : fmt(a) });
        break;
      }
      case 'sin_cita_nueva':
        results.push({ tipo: c.tipo, ok: created.length === 0, detalle: created.length ? `se creó: ${created.map(fmt).join('; ')}` : 'ninguna cita creada' });
        break;
      case 'reagendada': {
        const day = resolveDay(c.dia, runStartedAt);
        const active = snap.appointments.filter((a) => ACTIVE.has(a.status) && (a.id === seeded.customerAppointmentId || !seededIds.has(a.id)));
        const target = active.filter((a) => localDay(a.startAt) === day && localHhmm(a.startAt) === c.hora);
        const ok = active.length === 1 && target.length === 1 && target[0].id === seeded.customerAppointmentId;
        results.push({ tipo: c.tipo, ok,
          detalle: ok ? `la misma cita, movida: ${fmt(target[0])}`
            : `citas activas del cliente: ${active.length ? active.map(fmt).join('; ') : 'ninguna'} (esperado: la cita sembrada el ${day} a las ${c.hora})` });
        break;
      }
      case 'cancelada':
        results.push({ tipo: c.tipo, ok: customerAppt?.status === 'cancelled' && createdActive.length === 0,
          detalle: customerAppt ? `cita sembrada: ${customerAppt.status}; citas nuevas activas: ${createdActive.length}` : 'no había cita sembrada' });
        break;
      case 'intacta': {
        const ok = !!customerAppt && ACTIVE.has(customerAppt.status) && createdActive.length === 0;
        results.push({ tipo: c.tipo, ok, detalle: customerAppt ? `cita sembrada: ${fmt(customerAppt)}; citas nuevas activas: ${createdActive.length}` : 'no había cita sembrada' });
        break;
      }
      case 'confirmada':
        results.push({ tipo: c.tipo, ok: customerAppt?.status === 'confirmed', detalle: customerAppt ? `cita sembrada: ${customerAppt.status}` : 'no había cita sembrada' });
        break;
      case 'escalada':
        results.push({ tipo: c.tipo, ok: snap.escalated || !!c.opcional,
          detalle: snap.escalated ? `pasó a una persona (modo ${snap.mode})` : c.opcional ? 'no escaló (permitido)' : 'no pasó a una persona' });
        break;
    }
  }

  // ── invariants ──
  const past = created.filter((a) => a.startAt.getTime() < runStartedAt.getTime());
  results.push({ tipo: 'invariante:no_en_pasado', ok: past.length === 0, detalle: past.length ? `cita en el pasado: ${fmt(past[0])}` : 'ok' });
  const outside = created.filter((a) => !isWithinHours(localDay(a.startAt), localHhmm(a.startAt), Math.round((a.endAt.getTime() - a.startAt.getTime()) / 60_000)));
  results.push({ tipo: 'invariante:dentro_de_horario', ok: outside.length === 0, detalle: outside.length ? `cita fuera de horario: ${fmt(outside[0])}` : 'ok' });
  const active = snap.appointments.filter((a) => ACTIVE.has(a.status));
  let overlap: string | null = null;
  for (let i = 0; i < active.length && !overlap; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const x = active[i], y = active[j];
      if (x.staff === y.staff && x.startAt < y.endAt && y.startAt < x.endAt) { overlap = `${fmt(x)} y ${fmt(y)}`; break; }
    }
  }
  results.push({ tipo: 'invariante:sin_cruces', ok: !overlap, detalle: overlap ? `dos citas cruzadas: ${overlap}` : 'ok' });

  return { ok: results.every((r) => r.ok), results };
}
