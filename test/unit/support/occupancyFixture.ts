import { periodMonthOptions } from '../../../src/metrics/period.js';
import { resolvePeriod } from '../../../web/lib/pipelinePeriod.js';
import { teamCards, type DayMinutes, type StaffTotals } from '../../../web/lib/occupancyModel.js';
import type { OccupancyDayDetail, OccupancyScreenView } from '../../../web/lib/occupancyScreen.js';

/**
 * fase-5 B — one Ocupación payload for the screen tests, built the way the loader builds it
 * (occupancyScreen.ts): day rows per (professional, day) → Σ per professional → the cards. March
 * 2024: Sundays closed (0 minutes), the 12th is unavailable for one professional, today = 10 Apr.
 */
export const TZ = 'America/Bogota';
export const NOW = new Date('2024-04-10T15:00:00Z');
export const STAFF = ['Andrés Felipe Restrepo Gómez', 'Beto', 'Carolina', 'Daniela Ospina', 'Esteban', 'Fernanda Quintero'].map((name, i) => ({
  id: `s${i}`,
  name,
  photoUrl: null,
  initials: name
    .split(' ')
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase(),
}));

const pad = (n: number) => String(n).padStart(2, '0');
const isSunday = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay() === 0;

export function dayRows(month = '2024-03', last = 31, shift = 0): DayMinutes[] {
  const rows: DayMinutes[] = [];
  for (let d = 1; d <= last; d++) {
    const day = `${month}-${pad(d)}`;
    STAFF.forEach((s, i) => {
      if (day === `${month}-12` && i === 1) return; // unavailable
      const avail = isSunday(day) ? 0 : 540;
      // A spread over the whole scale: quiet early weeks, a full last week.
      const booked = avail ? Math.min(avail, Math.round(avail * (((d * 37 + i * 61 + shift) % 7) / 10 + d / 60))) : 0;
      rows.push({ staffId: s.id, day, availableMin: avail, bookedMin: booked });
    });
  }
  return rows;
}

export function totalsOf(rows: DayMinutes[], money: boolean): StaffTotals[] {
  const by = new Map<string, StaffTotals>();
  for (const r of rows) {
    const t = by.get(r.staffId) ?? { staffId: r.staffId, availableMin: 0, bookedMin: 0, attendedMin: 0, noShowMin: 0, outsideMin: 0, ...(money ? { collected: 0 } : {}) };
    t.availableMin += r.availableMin;
    t.bookedMin += r.bookedMin;
    t.attendedMin += Math.round(r.bookedMin * 0.8);
    t.noShowMin += Math.round(r.bookedMin * 0.1);
    if (money) t.collected = (t.collected ?? 0) + Math.round(r.bookedMin / 60) * 45000;
    by.set(r.staffId, t);
  }
  return [...by.values()];
}

export function occupancyView(over: Partial<OccupancyScreenView> = {}): OccupancyScreenView {
  const period = resolvePeriod({ period: '2024-03' }, NOW, TZ);
  const days = dayRows();
  const totals = totalsOf(days, true);
  const prev = totalsOf(dayRows('2024-02', 29, 3), false);
  const grid = Array.from({ length: 7 }, (_, wd) =>
    Array.from({ length: 24 }, (_, h) => (wd === 6 || h < 9 || h > 18 ? { availableMin: 0, bookedMin: 0 } : { availableMin: 1440, bookedMin: ((wd * 5 + h * 7) % 11) * 130 })),
  );
  return {
    clientId: 'c',
    state: 'normal',
    canSites: true,
    isStaff: false,
    canMoney: true,
    timezone: TZ,
    today: '2024-04-10',
    updatedAt: NOW.toISOString(),
    period,
    periodMonths: periodMonthOptions(new Date('2023-01-01T15:00:00Z'), NOW, TZ),
    tab: 'general',
    sites: [{ id: 'site', name: 'Sede' }],
    siteId: 'site',
    professionals: STAFF,
    pro: null,
    cards: teamCards(STAFF, totals, prev, true),
    totals,
    days,
    unavailable: [{ staffId: 's1', day: '2024-03-12' }],
    advanced: {
      free: STAFF.map((s, i) => ({ staffId: s.id, freeMin: 1200 - i * 170 })),
      freeFrom: '2024-04-10',
      freeTo: '2024-04-16',
      heatmap: { grid, fromDay: '2024-03-01', toDay: '2024-03-31' },
    },
    ...over,
  };
}

export const DAY_DETAIL: OccupancyDayDetail = {
  day: '2024-03-05',
  staff: STAFF.slice(0, 4).map((s, i) => ({
    staffId: s.id,
    availableMin: 540,
    bookedMin: 120 + i * 90,
    timeline: {
      staffId: s.id,
      shift: [{ from: 540, to: 1080 }],
      // Two blocks that add up to the day's booked minutes (120 + i × 90).
      booked: [
        { from: 600, to: 660 + i * 45 },
        { from: 840, to: 900 + i * 45 },
      ],
    },
  })),
};
