import { appointmentOutcomes, appointmentTotals, hasUnallocatedRecordedPayments, type OutcomeRow } from './metrics.js';
import { occupancyTotalsByStaff, type StaffOccupancyTotals } from './scheduling/occupancyReads.js';

/**
 * fase-4 — the READS of the professional's dashboard (docs/data/metrics.md §2.5). Only the metrics
 * module: `appointmentOutcomes` (by appointment date, the one test rule, cobrado = recorded payments)
 * and the occupancy rollup. The caller (web/lib/performanceData.ts) decides WHICH professional; this
 * file never widens it:
 *   - every per-professional read is filtered by `staffId` in SQL;
 *   - the team reads run only when `team` is true (the owner/agency view). A professional's own view
 *     reads nothing about anyone else.
 */

export interface PerformanceWindow {
  fromIso: string;
  toIso: string;
  fromDay: string;
  toDay: string;
}

export interface PerformanceReadInput {
  tenantId: string;
  clientId: string;
  now: Date;
  tz: string;
  window: PerformanceWindow;
  /** The previous equivalent period (the comparison), or null. */
  compare: PerformanceWindow | null;
  /** The professional the dashboard details. */
  staffId: string;
  /** Read every professional of the business too (the owner's comparison). */
  team: boolean;
}

export interface PerformanceReads {
  current: OutcomeRow;
  previous: OutcomeRow | null;
  occupancy: StaffOccupancyTotals | undefined;
  previousOccupancy: StaffOccupancyTotals | undefined;
  services: OutcomeRow[];
  days: OutcomeRow[];
  /** Recorded payments whose total is not fully split into lines: the cobrado is partial. */
  incomplete: boolean;
  team: { outcomes: OutcomeRow[]; occupancy: StaffOccupancyTotals[] } | null;
}

export async function performanceReads(i: PerformanceReadInput): Promise<PerformanceReads> {
  const { tenantId, clientId, now, tz, window: w, compare: c, staffId } = i;
  const one = (rows: StaffOccupancyTotals[]) => rows.find((r) => r.staff_id === staffId);
  const [current, previous, occ, prevOcc, services, days, incomplete, teamOutcomes, teamOcc] = await Promise.all([
    appointmentTotals(tenantId, clientId, w, now, { basis: 'start', staffId }),
    c ? appointmentTotals(tenantId, clientId, c, now, { basis: 'start', staffId }) : Promise.resolve(null),
    occupancyTotalsByStaff(tenantId, clientId, w.fromDay, w.toDay, undefined, staffId),
    c ? occupancyTotalsByStaff(tenantId, clientId, c.fromDay, c.toDay, undefined, staffId) : Promise.resolve([]),
    appointmentOutcomes(tenantId, clientId, w, now, { basis: 'start', staffId, groupBy: ['service'] }),
    appointmentOutcomes(tenantId, clientId, w, now, { basis: 'start', staffId, groupBy: ['day'], tz }),
    hasUnallocatedRecordedPayments(tenantId, clientId, w, staffId),
    i.team ? appointmentOutcomes(tenantId, clientId, w, now, { basis: 'start', groupBy: ['staff'] }) : Promise.resolve(null),
    i.team ? occupancyTotalsByStaff(tenantId, clientId, w.fromDay, w.toDay) : Promise.resolve(null),
  ]);
  return {
    current,
    previous,
    occupancy: one(occ),
    previousOccupancy: one(prevOcc),
    services,
    days,
    incomplete,
    team: teamOutcomes && teamOcc ? { outcomes: teamOutcomes, occupancy: teamOcc } : null,
  };
}
