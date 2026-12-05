/**
 * fase-1 B — THE comparison line of a results card («▲ 84 % vs oct»), one rule for every screen
 * (docs/data/metrics.md §1.3, docs/ux/filters.md). Pure: the card draws what this returns.
 *
 *  - A closed period: the change in % against the comparison window, «▲ 84 % vs oct», with the
 *    previous value in the hover title («Oct 2026: $2.310.000»).
 *  - A period still in progress (this month, this week, a custom range reaching today): no % against
 *    a closed window — the previous value as a reference, «oct: $2.310.000».
 *  - The previous value is 0 (a % would be infinite): the same reference, «oct: $0».
 *  - No comparison window («Todo») or no value: nothing.
 */
import { MES_ABBR } from "@worker/metrics/period.js";

export interface ComparablePeriod {
  kind: "month" | "week" | "rolling" | "custom" | "all";
  inProgress: boolean;
  compare: { label: string; fromDay: string } | null;
  /** The current window, to tell whether the comparison is in another year. */
  window: { fromDay: string } | null;
}

export interface CompareTagView {
  /** «▲ 84 % vs oct» · «▼ 12 % vs oct» · «= 0 % vs oct» · «oct: $2.310.000». */
  text: string;
  tone: "up" | "down" | "flat" | "reference";
  /** The previous value, written out, for the hover title. */
  title: string;
}

const NBSP = " ";

/** How a card names the comparison window: «oct», «oct 2025», «30 días anteriores», «3–9 nov». */
export function compareShortLabel(period: ComparablePeriod): string | null {
  const c = period.compare;
  if (!c) return null;
  if (period.kind === "month") {
    const [y, m] = c.fromDay.split("-").map(Number);
    const sameYear = period.window ? Number(period.window.fromDay.slice(0, 4)) === y : true;
    return `${MES_ABBR[m - 1]}${sameYear ? "" : ` ${y}`}`;
  }
  return c.label.charAt(0).toLowerCase() + c.label.slice(1);
}

export function compareTag(cur: number | null | undefined, prev: number | null | undefined, period: ComparablePeriod, fmt: (n: number) => string): CompareTagView | null {
  const short = compareShortLabel(period);
  if (!short || !period.compare || cur == null || prev == null) return null;
  const title = `${period.compare.label}: ${fmt(prev)}`;
  const reference = { text: `${short}: ${fmt(prev)}`, tone: "reference" as const, title };
  if (period.inProgress && period.kind !== "rolling") return reference;
  if (prev === 0) return reference;
  const pct = Math.round(((cur - prev) / prev) * 100);
  if (pct === 0) return { text: `= 0${NBSP}% vs ${short}`, tone: "flat", title };
  return pct > 0 ? { text: `▲ ${pct}${NBSP}% vs ${short}`, tone: "up", title } : { text: `▼ ${Math.abs(pct)}${NBSP}% vs ${short}`, tone: "down", title };
}

/** The same rule for a rate in points («▲ 4 pts vs oct»): the Pipeline's conversion. */
export function comparePoints(cur: number | null | undefined, prev: number | null | undefined, period: ComparablePeriod, prevTitle: string): CompareTagView | null {
  const short = compareShortLabel(period);
  if (!short || !period.compare || cur == null || prev == null) return null;
  const title = `${period.compare.label}: ${prevTitle}`;
  if (period.inProgress && period.kind !== "rolling") return { text: `${short}: ${prev}${NBSP}%`, tone: "reference", title };
  const d = cur - prev;
  if (d === 0) return { text: `= 0 pts vs ${short}`, tone: "flat", title };
  return d > 0 ? { text: `▲ ${d} pts vs ${short}`, tone: "up", title } : { text: `▼ ${Math.abs(d)} pts vs ${short}`, tone: "down", title };
}
