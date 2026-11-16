/** Shared, framework-agnostic display formatters (safe in server or client). */

/** Operator-facing date + time (the executions table and detail), in Colombian Spanish. */
export function formatDateTime(date: Date): string {
  return date.toLocaleString("es-CO", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * A date + time the way Scheduling writes them: Spanish, 24-hour, in the given timezone
 * ("9 oct 2026, 15:30"). Pass the SITE's timezone when the moment belongs to a place (an
 * appointment); without one it falls back to the viewer's own zone — never a hard-coded
 * city. `formatDateTime` above is the separate operator-facing stamp the executions screens use.
 */
export function formatLocalDateTime(date: Date | string, timeZone?: string): string {
  const d = typeof date === "string" ? new Date(date) : date;
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("es", {
    timeZone,
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(d)
    .replace(/\./g, "")
    // Scheduling's month vocabulary is three letters everywhere ("sep", not "sept").
    .replace(/\bsept\b/, "sep");
}

/** The date alone, same vocabulary ("9 oct 2026") — for date-only values like a task's due day. */
export function formatLocalDate(date: Date | string, timeZone?: string): string {
  const d = typeof date === "string" ? new Date(date) : date;
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("es", { timeZone, day: "numeric", month: "short", year: "numeric" })
    .format(d)
    .replace(/\./g, "")
    .replace(/\bsept\b/, "sep");
}

/** A 24-hour wall-clock ("15:30"), as Scheduling writes times. */
export function formatTime24(date: Date | string, timeZone?: string): string {
  const d = typeof date === "string" ? new Date(date) : date;
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("es", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
}

/**
 * A Spanish day divider for the contact record's timeline: "Hoy" / "Ayer" / "9 oct 2026".
 * (Inbox's chat keeps formatDayLabel; its transcript is out of this change's scope.)
 */
export function formatDayLabelEs(date: Date, now: Date): string {
  const key = localDayKey(date);
  if (key === localDayKey(now)) return "Hoy";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (key === localDayKey(yesterday)) return "Ayer";
  return formatLocalDate(date);
}

/** Format a millisecond duration as "850ms" / "1.2s" / "1.5m", or "—" if null. */
export function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  return `${(seconds / 60).toFixed(1)}m`;
}

/** Stable calendar-day key (local time), for grouping turns by day. */
export function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** A message time, e.g. "2:34 PM". */
export function formatChatTime(date: Date): string {
  return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/** A chat date divider: "Today" / "Yesterday" / "June 5, 2026". */
export function formatDayLabel(date: Date, now: Date): string {
  const key = localDayKey(date);
  if (key === localDayKey(now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (key === localDayKey(yesterday)) return "Yesterday";
  return date.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}

/**
 * Conversation-list timestamp (WhatsApp style): today → "2:34 PM", yesterday →
 * "Yesterday", within a week → weekday, else → "Jun 5" (+ year if not this year).
 */
export function formatListTimestamp(date: Date, now: Date): string {
  const key = localDayKey(date);
  if (key === localDayKey(now)) return formatChatTime(date);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (key === localDayKey(yesterday)) return "Yesterday";
  const weekAgo = new Date(now);
  weekAgo.setDate(weekAgo.getDate() - 6);
  if (date >= weekAgo) return date.toLocaleDateString("en-US", { weekday: "long" });
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(
    "en-US",
    sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" },
  );
}

/**
 * A compact elapsed-time label from `from` to `now`: "now", "5m", "3h", "2d",
 * "4w". Used for the inbox pending-age ("pending 12m") and last-activity times.
 * Clamps negatives (clock skew) to "now".
 */
export function formatAgeShort(from: Date, now: Date): string {
  const secs = Math.floor((now.getTime() - from.getTime()) / 1000);
  if (secs < 45) return "now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${Math.max(mins, 1)}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

/**
 * Compact ABSOLUTE stamp for the operative tables: "Jul 29, 2026, 02:32 PM".
 * Paired with formatAgeShort in the same cell so a row carries both the absolute
 * fact and the relative feel — the redesign's rule for every timestamp column.
 */
export function formatStampShort(date: Date): string {
  // "Jul 29, 2026, 02:32 PM" — the year is always shown (a table of dates that
  // silently omits it for the current year is harder to scan, not easier).
  return date.toLocaleString("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

/** A terse Spanish day + short month, "2 nov", for the contacts list's "última visita" line
 *  (§2). The year is deliberately omitted (the full, unambiguous date rides in a `title=`). */
export function formatDayMonthEs(date: Date | string): string {
  const d = typeof date === "string" ? new Date(date) : date;
  return d.toLocaleDateString("es-CO", { day: "numeric", month: "short" }).replace(/\.$/, "");
}

/** Full, unambiguous stamp for `title=` tooltips on a compact timestamp. */
export function formatStampFull(date: Date): string {
  return date.toLocaleString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

// Money formatting lives in ONE place — web/lib/money.ts:priceLabelCOP — used by both the
// machine API (price_label) and the agenda, so a price never reads two ways. The former
// formatMoneyCOP here was a second implementation that rounded cents away ("$2.501" vs
// "$2.500,50"); it was removed in favour of the cents-preserving canonical helper.

/**
 * What an execution status is CALLED on screen. Display only: the raw n8n status keeps
 * driving styling (statusBadgeClasses), sorting and the `status` filter param. An unknown
 * status falls back to its raw value rather than disappearing.
 */
const EXECUTION_STATUS_LABELS: Record<string, string> = {
  success: "Correcta",
  error: "Error",
  running: "En curso",
  waiting: "En espera",
  canceled: "Cancelada",
  crashed: "Fallida",
};

export function executionStatusLabel(status: string): string {
  return EXECUTION_STATUS_LABELS[status] ?? status;
}

/** Tailwind classes for a status badge (green success / red error / neutral). */
export function statusBadgeClasses(status: string): string {
  const base =
    "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset";
  switch (status) {
    case "success":
      return `${base} bg-green-500/15 text-green-700 ring-green-600/30 dark:text-green-400 dark:ring-green-500/30`;
    case "error":
    case "crashed":
      return `${base} bg-red-500/15 text-red-700 ring-red-600/30 dark:text-red-400 dark:ring-red-500/30`;
    default:
      return `${base} bg-subtle text-muted ring-line`;
  }
}

/**
 * COMPACT relative age — "hace 2 h", "hace 18 m", "hace 4 d", "hace 3 sem".
 *
 * A second relative formatter beside `relativeAge` in lib/contactForm.ts, and
 * deliberately so: that one is prose for a duplicate-match card ("hace 6 meses"), this
 * one is a TABLE CELL and a queue row, where the column is ~90px and the phrase has to
 * survive beside a channel name. The redesign uses this shape in three places, so it is
 * one function rather than three inline ternaries that drift.
 *
 * Units step at the point where the smaller one stops being informative: minutes up to
 * an hour, hours up to a day, days up to a fortnight (a shop thinks in "hace 9 d"), then
 * weeks, then months. No "hace 1 año" — at that range `hace 14 mes` is wrong-looking, so
 * it degrades to years like the prose form.
 */
export function relativeAgeShort(from: Date | string, now: Date = new Date()): string {
  const then = typeof from === "string" ? new Date(from) : from;
  const secs = Math.max(0, Math.floor((now.getTime() - then.getTime()) / 1000));
  if (secs < 60) return "ahora";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `hace ${mins} m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `hace ${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `hace ${days} d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 9) return `hace ${weeks} sem`;
  const months = Math.floor(days / 30);
  if (months < 12) return `hace ${months} mes`;
  const years = Math.floor(days / 365);
  return years === 1 ? "hace 1 año" : `hace ${years} años`;
}
