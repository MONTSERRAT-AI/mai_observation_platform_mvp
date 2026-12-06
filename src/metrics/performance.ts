/**
 * fase-4 — THE professional's dashboard, as pure assembly (docs/data/metrics.md §2.5).
 *
 * Every figure here is an existing dictionary metric restricted to ONE professional (the
 * appointment's professional, `appointments.staff_id`):
 *   - Cobrado en servicios (`cobrado_servicios`): service lines of recorded payments of his
 *     appointments dated in the period. Products are NOT his: the dictionary attributes them to the
 *     seller of each line (`cobrado_productos`), so they stay out.
 *   - Atendidas (`atendidas`): his appointments dated in the period marked completed.
 *   - Ticket promedio (`ticket_promedio`): cobrado en servicios ÷ his appointments with a service line.
 *   - Ocupación (`ocupacion`): Σ his booked minutes ÷ Σ his schedule minutes (the occupancy rollup,
 *     every site), never an average of daily percentages.
 *
 * Invariants (tested): Σ per service = Σ per day = Σ per week = the professional's total; Σ per
 * professional = the business total; the team's occupancy = Σ booked ÷ Σ schedule.
 *
 * PURE: the reads are in src/db/repositories/performance.ts; no DB, no React, no clock.
 */
import type { OutcomeRow } from '../db/repositories/metrics.js';
import { addDays, isoWeekday } from './weeks.js';

export interface OccupancyMinutesRow {
  staff_id: string;
  available_min: number;
  booked_min: number;
}

export interface PerformanceTotals {
  /** Cobrado en servicios (recorded payments, service lines, no products). */
  cobrado: number;
  /** Atendidas. */
  atendidas: number;
  /** Appointments with a charged service line — the ticket's denominator. */
  paidVisits: number;
  /** Ticket promedio; null when nothing was charged (never $0). */
  ticket: number | null;
  /** Citas (not cancelled) and their other states, for the ⓘ. */
  citas: number;
  noLlegaron: number;
  sinCerrar: number;
  proximas: number;
  /** Occupancy minutes (booked inside the schedule, schedule). */
  bookedMin: number;
  availableMin: number;
  /** Ocupación in whole %; null without schedule minutes (never 0 %). */
  ocupacion: number | null;
}

export interface PerformanceServiceRow {
  serviceId: string;
  name: string;
  /** services.color and services.category — the web resolves the colour (serviceColorOf). */
  color: string | null;
  category: string | null;
  atendidas: number;
  cobrado: number;
}

export interface PerformanceBucket {
  /** The bucket's first day (YYYY-MM-DD); a week bucket is clipped to the period. */
  fromDay: string;
  toDay: string;
  cobrado: number;
  atendidas: number;
}

export type PerformanceGranularity = 'day' | 'week';

export interface PerformanceTeamRow {
  staffId: string;
  name: string;
  totals: PerformanceTotals;
}

export function occupancyPercent(bookedMin: number, availableMin: number): number | null {
  if (availableMin <= 0) return null;
  return Math.round((bookedMin / availableMin) * 100);
}

const ZERO_OCC = { available_min: 0, booked_min: 0 };

/** The four tiles (and the ⓘ figures) from one outcome row + the occupancy minutes. */
export function performanceTotals(o: OutcomeRow | undefined, occ: Pick<OccupancyMinutesRow, 'available_min' | 'booked_min'> | undefined): PerformanceTotals {
  const m = occ ?? ZERO_OCC;
  const cobrado = o?.collected_services ?? 0;
  const paidVisits = o?.paid_visits ?? 0;
  return {
    cobrado,
    atendidas: o?.attended ?? 0,
    paidVisits,
    ticket: paidVisits > 0 ? cobrado / paidVisits : null,
    citas: o?.booked ?? 0,
    noLlegaron: o?.no_show ?? 0,
    sinCerrar: o?.unclosed ?? 0,
    proximas: o?.upcoming ?? 0,
    bookedMin: m.booked_min,
    availableMin: m.available_min,
    ocupacion: occupancyPercent(m.booked_min, m.available_min),
  };
}

/** Per service: what he did and what it brought, most money first. A service with nothing attended
 *  and nothing charged is left out (it adds 0 to both sums). */
export function performanceServiceRows(rows: OutcomeRow[]): PerformanceServiceRow[] {
  return rows
    .map((r) => ({
      serviceId: r.service_id ?? '',
      name: r.service_name ?? 'Servicio',
      color: r.service_color ?? null,
      category: r.service_category ?? null,
      atendidas: r.attended,
      cobrado: r.collected_services,
    }))
    .filter((r) => r.atendidas > 0 || r.cobrado > 0)
    .sort((a, b) => b.cobrado - a.cobrado || b.atendidas - a.atendidas || a.name.localeCompare(b.name, 'es'));
}

/** Every local day of [fromDay, toDay], with the day rows' figures (a day without rows = 0). */
export function performanceDayBuckets(rows: OutcomeRow[], fromDay: string, toDay: string): PerformanceBucket[] {
  const byDay = new Map(rows.map((r) => [r.day ?? '', r]));
  const out: PerformanceBucket[] = [];
  for (let d = fromDay; d <= toDay; d = addDays(d, 1)) {
    const r = byDay.get(d);
    out.push({ fromDay: d, toDay: d, cobrado: r?.collected_services ?? 0, atendidas: r?.attended ?? 0 });
    if (out.length > 400) break; // a year and a bit: the resolver never gives more
  }
  return out;
}

/** Monday–Sunday weeks, clipped to the period (a month starts and ends mid-week). */
export function performanceWeekBuckets(days: PerformanceBucket[]): PerformanceBucket[] {
  const out: PerformanceBucket[] = [];
  for (const d of days) {
    const last = out.at(-1);
    if (last && isoWeekday(d.fromDay) !== 1) {
      last.toDay = d.toDay;
      last.cobrado += d.cobrado;
      last.atendidas += d.atendidas;
    } else out.push({ ...d });
  }
  return out;
}

/** Which charts a period gets: none for one day, days for a week, days or weeks for a month. */
export function performanceGranularities(days: number): PerformanceGranularity[] {
  if (days <= 1) return [];
  if (days <= 7) return ['day'];
  if (days <= 62) return ['day', 'week'];
  return ['week'];
}

/** The team comparison: one row per professional, most money first; the total = Σ rows, and its
 *  occupancy = Σ booked ÷ Σ schedule. */
export function performanceTeam(
  staff: Array<{ id: string; name: string }>,
  outcomes: OutcomeRow[],
  occupancy: OccupancyMinutesRow[],
): { rows: PerformanceTeamRow[]; total: PerformanceTotals } {
  const byStaff = new Map(outcomes.map((o) => [o.staff_id ?? '', o]));
  const occ = new Map(occupancy.map((o) => [o.staff_id, o]));
  const rows = staff
    .map((s) => ({ staffId: s.id, name: s.name, totals: performanceTotals(byStaff.get(s.id), occ.get(s.id)) }))
    .sort((a, b) => b.totals.cobrado - a.totals.cobrado || b.totals.atendidas - a.totals.atendidas || a.name.localeCompare(b.name, 'es'));
  return { rows, total: sumTotals(rows.map((r) => r.totals)) };
}

export function sumTotals(list: PerformanceTotals[]): PerformanceTotals {
  const s = list.reduce(
    (a, t) => ({
      cobrado: a.cobrado + t.cobrado,
      atendidas: a.atendidas + t.atendidas,
      paidVisits: a.paidVisits + t.paidVisits,
      citas: a.citas + t.citas,
      noLlegaron: a.noLlegaron + t.noLlegaron,
      sinCerrar: a.sinCerrar + t.sinCerrar,
      proximas: a.proximas + t.proximas,
      bookedMin: a.bookedMin + t.bookedMin,
      availableMin: a.availableMin + t.availableMin,
    }),
    { cobrado: 0, atendidas: 0, paidVisits: 0, citas: 0, noLlegaron: 0, sinCerrar: 0, proximas: 0, bookedMin: 0, availableMin: 0 },
  );
  return { ...s, ticket: s.paidVisits > 0 ? s.cobrado / s.paidVisits : null, ocupacion: occupancyPercent(s.bookedMin, s.availableMin) };
}
