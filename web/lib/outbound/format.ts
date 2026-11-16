/**
 * hooks-2 — small pure formatters: relative times ("hace 3 min" / "en 2 h"), the exact time in the
 * business's site timezone, latency, and a URL shown as host + truncated path.
 */

/** "ahora", "hace 3 min", "hace 2 h", "hace 4 d", "hace 3 sem", or a date past ~60 days.
 *  Future instants (next retry) read "en 30 s", "en 10 min", "en 3 h". The >60-day date is
 *  formatted in `timeZone` (pass the business's site timezone); omitted → the viewer's own. */
export function relativeTime(iso: string | Date, now: Date = new Date(), timeZone?: string): string {
  const t = typeof iso === "string" ? new Date(iso) : iso;
  const ms = t.getTime();
  if (Number.isNaN(ms)) return "—";
  const diff = Math.round((now.getTime() - ms) / 1000);
  const future = diff < 0;
  const s = Math.abs(diff);
  const wrap = (txt: string) => (future ? `en ${txt}` : `hace ${txt}`);
  if (s < 45) return future ? (s < 5 ? "en un momento" : `en ${s} s`) : "ahora";
  const min = Math.round(s / 60);
  if (min < 60) return wrap(`${min} min`);
  const h = Math.round(min / 60);
  if (h < 24) return wrap(`${h} h`);
  const d = Math.round(h / 24);
  if (d < 14) return wrap(`${d} d`);
  if (d < 60) return wrap(`${Math.round(d / 7)} sem`);
  return exactTime(t, timeZone, { withYear: true });
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(timeZone: string | undefined, withYear: boolean, withSeconds: boolean): Intl.DateTimeFormat {
  const key = `${timeZone ?? ""}|${withYear}|${withSeconds}`;
  let f = fmtCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("es-CO", {
      timeZone,
      day: "numeric",
      month: "short",
      year: withYear ? "numeric" : undefined,
      hour: "2-digit",
      minute: "2-digit",
      second: withSeconds ? "2-digit" : undefined,
      hourCycle: "h23",
    });
    fmtCache.set(key, f);
  }
  return f;
}

/** "16 nov 2026, 14:05:09" in the given timezone (the business's site timezone). */
export function exactTime(
  iso: string | Date,
  timeZone?: string,
  opts: { withYear?: boolean; withSeconds?: boolean } = {},
): string {
  const t = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(t.getTime())) return "—";
  try {
    return fmt(timeZone, opts.withYear ?? true, opts.withSeconds ?? false).format(t).replace(/\./g, "").replace(/ de /g, " ");
  } catch {
    return fmt(undefined, opts.withYear ?? true, opts.withSeconds ?? false).format(t).replace(/\./g, "").replace(/ de /g, " ");
  }
}

/** "850 ms", "1,2 s", "—". */
export function latencyLabel(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1).replace(".", ",")} s`;
}

/** Host always visible, path truncated in the middle: { host: "hooks.n8n.cloud", path: "/webhook/…/mai" }. */
export function splitUrl(raw: string, maxPath = 28): { host: string; path: string } {
  try {
    const u = new URL(raw);
    let path = `${u.pathname}${u.search}`;
    if (path === "/") path = "";
    if (path.length > maxPath) {
      const keep = Math.max(4, Math.floor((maxPath - 1) / 2));
      path = `${path.slice(0, keep)}…${path.slice(-keep)}`;
    }
    return { host: u.host, path };
  } catch {
    return { host: raw.slice(0, 40), path: "" };
  }
}

/** Calendar-day boundaries in a timezone → ISO instants for the API's `from` (inclusive) / `to`
 *  (exclusive). `day` is "YYYY-MM-DD". */
export function dayStartIso(day: string, timeZone: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // Find the UTC instant whose wall-clock in `timeZone` is y-mo-d 00:00 (two passes absorb DST).
  let guess = Date.UTC(y, mo - 1, d, 0, 0, 0);
  for (let i = 0; i < 2; i++) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(guess));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"));
    guess += Date.UTC(y, mo - 1, d, 0, 0) - wall;
  }
  return new Date(guess).toISOString();
}

export function nextDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return t.toISOString().slice(0, 10);
}

/** Pretty-prints the exact body for reading; the copy button copies the exact bytes. */
export function prettyJson(raw: string | null | undefined, fallback?: unknown): string {
  if (raw) {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  }
  return fallback === undefined ? "" : JSON.stringify(fallback, null, 2);
}
