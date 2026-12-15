/**
 * A site's weekly hours as readable lines — moved from web/lib/bookingPage.ts in saas-3.3 so the
 * booking page, GET /api/scheduling/v1/sites and the engine's prompt assembly share one function.
 * Pure, no I/O.
 */

type Ranges = Array<{ start: string; end: string }>;
const WEEK = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const DAY_NAME: Record<(typeof WEEK)[number], string> = {
  mon: "lunes",
  tue: "martes",
  wed: "miércoles",
  thu: "jueves",
  fri: "viernes",
  sat: "sábado",
  sun: "domingo",
};

const cap = (t: string) => t.charAt(0).toLocaleUpperCase("es") + t.slice(1);

/**
 * The site's weekly hours (sites.opening_hours) as a few readable lines, consecutive days
 * with the same hours merged: [{ days: "Lunes a sábado", hours: "10:00–20:00" },
 * { days: "Domingo", hours: "Cerrado" }]. Empty when the site has no hours configured —
 * the page then says nothing rather than inventing a schedule.
 */
export function hoursLines(openingHours: unknown): Array<{ days: string; hours: string }> {
  const h = (openingHours && typeof openingHours === "object" ? openingHours : {}) as Partial<Record<string, Ranges>>;
  const valid = (r: unknown): Ranges =>
    Array.isArray(r) ? r.filter((x): x is { start: string; end: string } => !!x && typeof x.start === "string" && typeof x.end === "string") : [];
  if (!WEEK.some((d) => valid(h[d]).length > 0)) return [];
  const label = (d: (typeof WEEK)[number]) => {
    const r = valid(h[d]);
    return r.length === 0 ? "Cerrado" : r.map((x) => `${x.start}–${x.end}`).join(" · ");
  };
  const out: Array<{ days: string; hours: string }> = [];
  let i = 0;
  while (i < WEEK.length) {
    let j = i;
    while (j + 1 < WEEK.length && label(WEEK[j + 1]) === label(WEEK[i])) j++;
    const days = i === j ? cap(DAY_NAME[WEEK[i]]) : j === i + 1 ? `${cap(DAY_NAME[WEEK[i]])} y ${DAY_NAME[WEEK[j]]}` : `${cap(DAY_NAME[WEEK[i]])} a ${DAY_NAME[WEEK[j]]}`;
    out.push({ days, hours: label(WEEK[i]) });
    i = j + 1;
  }
  return out;
}
