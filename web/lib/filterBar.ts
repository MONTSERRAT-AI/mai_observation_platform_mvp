/**
 * fase-1 A — the pure half of THE filter bar (web/components/ui/FilterBar.tsx, docs/ux/filters.md).
 * No React, no clock of its own: `today` is the site-local day, so every rule is unit-testable.
 *
 * ‹ › step one calendar month. The month they step from is the period's own month, or — for a
 * period that is not a month (últimos N días, personalizado, todo) — the month its window ends in
 * (today's month for «Todo»). › never goes past the current month; ‹ never before the first month
 * with data (the last entry of the screen's month options).
 */
import type { MetricsPeriod, PeriodOption } from "@worker/metrics/period.js";

const MONTH_RE = /^(\d{4})-(\d{2})$/;
const pad2 = (n: number) => String(n).padStart(2, "0");

function shiftMonth(ym: string, n: number): string {
  const m = MONTH_RE.exec(ym);
  if (!m) throw new Error(`invalid month ${ym}`);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + n, 1));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`;
}

/** The month («YYYY-MM») the arrows step from. */
export function anchorMonth(period: Pick<MetricsPeriod, "kind" | "window">, today: string): string {
  if (!period.window) return today.slice(0, 7);
  return (period.kind === "month" ? period.window.fromDay : period.window.toDay).slice(0, 7);
}

/** The canonical key of a month: this month and the previous one keep their preset keys, so the
 *  menu marks them and the URL stays clean. */
export function monthKey(ym: string, today: string): string {
  const current = today.slice(0, 7);
  if (ym === current) return "this_month";
  if (ym === shiftMonth(current, -1)) return "last_month";
  return ym;
}

/** The earliest month the screen offers (its month options run newest → oldest). */
function floorMonth(months: PeriodOption[]): string | null {
  const keys = months.map((m) => m.key).filter((k) => MONTH_RE.test(k));
  return keys.length ? keys.reduce((a, b) => (a < b ? a : b)) : null;
}

/** The key ‹ (dir −1) or › (dir +1) selects, or null when that arrow is disabled. */
export function stepPeriodKey(
  period: Pick<MetricsPeriod, "kind" | "window">,
  months: PeriodOption[],
  dir: -1 | 1,
  today: string,
): string | null {
  const current = today.slice(0, 7);
  const anchor = anchorMonth(period, today);
  const target = shiftMonth(anchor, dir);
  if (target > current) return null;
  const floor = floorMonth(months);
  if (floor && target < floor) return null;
  return monthKey(target, today);
}

/* ───────────────────────────────────────── fase-4: step by the window itself ── */

/** What an arrow selects: a key, and the two days when it is a custom range. */
export interface PeriodStep {
  key: string;
  from?: string;
  to?: string;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
function shiftDay(day: string, n: number): string {
  const m = DAY_RE.exec(day);
  if (!m) throw new Error(`invalid day ${day}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n)).toISOString().slice(0, 10);
}
function isoWeekday(day: string): number {
  const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
  return wd === 0 ? 7 : wd;
}

/**
 * The professional's dashboard (docs/ux/filters.md, fase-4): ‹ › step by the period's OWN length.
 * A month steps one calendar month (exactly like `stepPeriodKey`); a day steps one day; a week (or
 * any other window) steps by its number of days. The result is the canonical key when it names one
 * («Hoy», «Esta semana»), else a custom range. › never selects a window that starts after today;
 * ‹ never one that ends before the first month with data.
 */
export function stepPeriodByWindow(
  period: Pick<MetricsPeriod, "kind" | "window">,
  months: PeriodOption[],
  dir: -1 | 1,
  today: string,
): PeriodStep | null {
  if (period.kind === "month" || !period.window) {
    const key = stepPeriodKey(period, months, dir, today);
    return key ? { key } : null;
  }
  const n = period.window.days;
  const from = shiftDay(period.window.fromDay, dir * n);
  const to = shiftDay(period.window.toDay, dir * n);
  if (from > today) return null;
  const floor = floorMonth(months);
  if (floor && to < `${floor}-01`) return null;
  if (n === 1 && from === today) return { key: "today" };
  const monday = shiftDay(today, 1 - isoWeekday(today));
  if (n === 7 && from === monday) return { key: "this_week" };
  return { key: "custom", from, to };
}
