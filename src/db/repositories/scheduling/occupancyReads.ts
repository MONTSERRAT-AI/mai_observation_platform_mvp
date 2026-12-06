import { query } from '../../client.js';
import { computeStaffDays, enumerateLocalDays, isEmptyOccupancyDay, localDayKey } from '../../../occupancy/compute.js';

/**
 * JP-8 §2 + fase-5 A — the occupancy READS (docs/data/metrics.md, `ocupacion`). One read,
 * `occupancyDays`, gives every (professional, local day) of a window; everything else (the
 * per-professional totals, the series, the free hours, the Rendimiento tile) is a sum over it, so
 * the Ocupación screen and «Mi rendimiento» can never disagree.
 *
 * COMPLETE BY CONSTRUCTION. The stored daily rollup (`staff_day_occupancy`) is the fast path, but it
 * has holes: it stores no row for a day with nothing in it (a closed day), and it only keeps a
 * rolling window fresh (−35 / +30 days). Any day of the window the rollup lacks, for a professional
 * who takes bookings, is computed from the source on the spot with the SAME code the rollup writer
 * uses (`computeStaffDays`); nothing is written back. So a period never shows «Sin dato»: a closed
 * day is a day with 0 minutes of schedule. A day is «unavailable» only when that computation fails.
 *
 * Who counts: every professional with a stored row in the window (someone who has left keeps their
 * history), plus every active professional who takes bookings at an active site, from the day their
 * profile was created. A day already stored for a professional at ANY site is never computed again
 * (a professional who moved sites is never counted twice). All bounds are site-local "YYYY-MM-DD",
 * inclusive.
 */

export interface OccupancyDayRow {
  staff_id: string;
  site_id: string;
  day: string;
  available_min: number;
  booked_min: number;
  attended_min: number;
  no_show_min: number;
  outside_hours_min: number;
  collected_amount: string;
  /** stored = read from the rollup; computed = the rollup had no row, computed from the source. */
  source: 'stored' | 'computed';
}

export interface OccupancyDays {
  rows: OccupancyDayRow[];
  /** (professional, day) pairs that could not be computed: a neutral empty day, never 0 %. */
  unavailable: Array<{ staff_id: string; site_id: string; day: string }>;
  /** Oldest rollup calculation among the stored rows used (ISO, UTC); null when none was stored. */
  storedAt: string | null;
}

export interface OccupancyScope {
  siteId?: string;
  staffId?: string;
}

interface FillTarget {
  staff_id: string;
  site_id: string;
  timezone: string;
  created_at: Date;
}

async function fillTargets(tenantId: string, clientId: string, scope: OccupancyScope): Promise<FillTarget[]> {
  const r = await query<FillTarget>(
    `SELECT st.id AS staff_id, st.site_id, si.timezone, st.created_at
       FROM staff st
       JOIN sites si ON si.id = st.site_id AND si.tenant_id = st.tenant_id
      WHERE st.tenant_id = $1 AND si.client_id = $2
        AND st.active AND st.takes_bookings AND si.active
        AND ($3::uuid IS NULL OR si.id = $3)
        AND ($4::uuid IS NULL OR st.id = $4)
      ORDER BY st.id`,
    [tenantId, clientId, scope.siteId ?? null, scope.staffId ?? null],
  );
  return r.rows;
}

/** Every (professional, local day) of [fromDay, toDay]: the rollup's rows, completed from the source
 *  where the rollup has none. Days with nothing in them (closed days) come back with zeroes. */
export async function occupancyDays(
  tenantId: string,
  clientId: string,
  fromDay: string,
  toDay: string,
  scope: OccupancyScope = {},
): Promise<OccupancyDays> {
  if (toDay < fromDay) return { rows: [], unavailable: [], storedAt: null };
  const [stored, targets] = await Promise.all([
    query<Omit<OccupancyDayRow, 'source'> & { updated_at: string }>(
      `SELECT staff_id, site_id, to_char(day, 'YYYY-MM-DD') AS day,
              available_min, booked_min, attended_min, no_show_min, outside_hours_min,
              collected_amount::text AS collected_amount,
              to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
         FROM staff_day_occupancy
        WHERE tenant_id=$1 AND client_id=$2 AND day >= $3 AND day <= $4
          AND ($5::uuid IS NULL OR staff_id=$5)`,
      [tenantId, clientId, fromDay, toDay, scope.staffId ?? null],
    ),
    fillTargets(tenantId, clientId, scope),
  ]);

  // Presence is per (professional, day) at ANY site, so a professional who moved is never doubled.
  const storedKeys = new Set(stored.rows.map((r) => `${r.staff_id}|${r.day}`));
  const rows: OccupancyDayRow[] = [];
  let storedAt: string | null = null;
  for (const r of stored.rows) {
    if (scope.siteId && r.site_id !== scope.siteId) continue;
    const { updated_at, ...row } = r;
    rows.push({ ...row, source: 'stored' });
    if (!storedAt || updated_at < storedAt) storedAt = updated_at;
  }

  const unavailable: OccupancyDays['unavailable'] = [];
  await Promise.all(
    targets.map(async (t) => {
      const firstDay = localDayKey(t.created_at, t.timezone);
      const from = firstDay > fromDay ? firstDay : fromDay;
      if (from > toDay) return;
      const missing = enumerateLocalDays(from, toDay, t.timezone).filter((d) => !storedKeys.has(`${t.staff_id}|${d}`));
      if (missing.length === 0) return;
      try {
        const computed = await computeStaffDays(tenantId, clientId, t.site_id, t.staff_id, missing);
        if (!computed) return; // the profile moved or is gone: nothing to count here
        for (const day of missing) {
          const m = computed.get(day);
          if (!m) continue;
          rows.push({
            staff_id: t.staff_id,
            site_id: t.site_id,
            day,
            available_min: m.availableMin,
            booked_min: m.bookedMin,
            attended_min: m.attendedMin,
            no_show_min: m.noShowMin,
            outside_hours_min: m.outsideHoursMin,
            collected_amount: isEmptyOccupancyDay(m) ? '0' : m.collectedAmount,
            source: 'computed',
          });
        }
      } catch {
        for (const day of missing) unavailable.push({ staff_id: t.staff_id, site_id: t.site_id, day });
      }
    }),
  );
  rows.sort((a, b) => (a.day === b.day ? a.staff_id.localeCompare(b.staff_id) : a.day < b.day ? -1 : 1));
  return { rows, unavailable, storedAt };
}

export interface StaffOccupancyTotals {
  staff_id: string;
  available_min: number;
  booked_min: number;
  attended_min: number;
  no_show_min: number;
  outside_hours_min: number;
  collected_amount: string;
}

/** Σ per professional over a set of day rows (pure). */
export function sumOccupancyByStaff(rows: OccupancyDayRow[]): StaffOccupancyTotals[] {
  const by = new Map<string, StaffOccupancyTotals & { collected: number }>();
  for (const r of rows) {
    const t = by.get(r.staff_id) ?? { staff_id: r.staff_id, available_min: 0, booked_min: 0, attended_min: 0, no_show_min: 0, outside_hours_min: 0, collected_amount: '0', collected: 0 };
    t.available_min += r.available_min;
    t.booked_min += r.booked_min;
    t.attended_min += r.attended_min;
    t.no_show_min += r.no_show_min;
    t.outside_hours_min += r.outside_hours_min;
    t.collected += Number(r.collected_amount);
    by.set(r.staff_id, t);
  }
  return [...by.values()].map(({ collected, ...t }) => ({ ...t, collected_amount: String(collected) }));
}

const hasAnything = (t: StaffOccupancyTotals): boolean =>
  !!(t.available_min || t.booked_min || t.attended_min || t.no_show_min || t.outside_hours_min || Number(t.collected_amount));

/** Per-professional totals over [fromDay, toDay] (inclusive), complete (see `occupancyDays`). A
 *  professional with no schedule and nothing booked in the window is absent. */
export async function occupancyTotalsByStaff(tenantId: string, clientId: string, fromDay: string, toDay: string, siteId?: string, staffId?: string): Promise<StaffOccupancyTotals[]> {
  const { rows } = await occupancyDays(tenantId, clientId, fromDay, toDay, { siteId, staffId });
  return sumOccupancyByStaff(rows).filter(hasAnything);
}

export interface StaffFreeMinutes {
  staff_id: string;
  free_min: number;
}

/** "Horas libres" per professional across [fromDay, toDay] = Σ max(available − booked, 0), whole days. */
export async function freeMinutesByStaff(tenantId: string, clientId: string, fromDay: string, toDay: string, siteId?: string): Promise<StaffFreeMinutes[]> {
  const { rows } = await occupancyDays(tenantId, clientId, fromDay, toDay, { siteId });
  const by = new Map<string, number>();
  for (const r of rows) by.set(r.staff_id, (by.get(r.staff_id) ?? 0) + Math.max(r.available_min - r.booked_min, 0));
  return [...by].map(([staff_id, free_min]) => ({ staff_id, free_min }));
}

export type OccupancyGranularity = 'day' | 'week' | 'month';

export interface StaffBucketOccupancy {
  staff_id: string;
  bucket: string; // YYYY-MM-DD (bucket start; weeks start Monday)
  available_min: number;
  booked_min: number;
  attended_min: number;
}

/** The bucket a local day falls in: itself, its Monday, or the 1st of its month. */
export function occupancyBucketOf(day: string, granularity: OccupancyGranularity): string {
  if (granularity === 'day') return day;
  if (granularity === 'month') return day.slice(0, 8) + '01';
  const [y, m, d] = day.split('-').map(Number);
  const u = new Date(Date.UTC(y, m - 1, d, 12));
  u.setUTCDate(u.getUTCDate() - ((u.getUTCDay() + 6) % 7));
  return `${u.getUTCFullYear()}-${String(u.getUTCMonth() + 1).padStart(2, '0')}-${String(u.getUTCDate()).padStart(2, '0')}`;
}

/** Per (professional, period-bucket) totals over [fromDay, toDay]. Weeks start Monday; months are
 *  calendar months. */
export async function occupancySeriesByStaff(
  tenantId: string,
  clientId: string,
  fromDay: string,
  toDay: string,
  granularity: OccupancyGranularity,
  siteId?: string,
): Promise<StaffBucketOccupancy[]> {
  const { rows } = await occupancyDays(tenantId, clientId, fromDay, toDay, { siteId });
  const by = new Map<string, StaffBucketOccupancy>();
  for (const r of rows) {
    const bucket = occupancyBucketOf(r.day, granularity);
    const k = `${r.staff_id}|${bucket}`;
    const b = by.get(k) ?? { staff_id: r.staff_id, bucket, available_min: 0, booked_min: 0, attended_min: 0 };
    b.available_min += r.available_min;
    b.booked_min += r.booked_min;
    b.attended_min += r.attended_min;
    by.set(k, b);
  }
  return [...by.values()].sort((a, b) => a.staff_id.localeCompare(b.staff_id) || a.bucket.localeCompare(b.bucket));
}

/** Oldest calculation used by the visible, authorized period. No client clock is
 * substituted for a missing rollup timestamp. Filtering is applied in SQL as well
 * as by the loader so the metadata cannot describe another site/professional. */
export async function occupancyCalculatedAt(tenantId: string, clientId: string, siteId: string, staffIds: string[], fromDay: string, toDay: string): Promise<string | null> {
  if (!staffIds.length) return null;
  const r = await query<{ calculated_at: string | null }>(
    `SELECT to_char(MIN(updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS calculated_at
       FROM staff_day_occupancy
      WHERE tenant_id=$1 AND client_id=$2 AND site_id=$3 AND staff_id=ANY($4::uuid[])
        AND day >= $5 AND day <= $6`,
    [tenantId, clientId, siteId, staffIds, fromDay, toDay],
  );
  return r.rows[0]?.calculated_at ?? null;
}
