/**
 * saas-3.2 — THE one place that knows how the bot is recorded (design saas-1 §7.6, option B).
 *
 * appointments.origin, appointments.created_by_type and appointment_events.actor_type record the bot
 * with one of two values:
 *   - 'n8n'  the history, and what the n8n routes keep writing until n8n is retired;
 *   - 'bot'  the neutral value the engine writes (3.4). Nothing writes it yet.
 * Every reader treats both as ONE bot origin/actor, so a report, metric or screen gives the same
 * numbers whichever value a row carries. Labels shown to people say «Bot» / «Asistente» (or the
 * screen's existing wording), never «n8n».
 *
 * test/unit/botValuesGuard.test.ts fails if code outside this file compares, filters or labels by
 * 'n8n' alone. Use isBotValue() in TypeScript and botValueSql() / BOT_VALUES_SQL in SQL.
 */

/** The value the n8n routes write today (the history). */
export const LEGACY_BOT_VALUE = 'n8n' as const;
/** The neutral value the engine writes (3.4). */
export const BOT_VALUE = 'bot' as const;
/** Both values that mean «the bot did it». */
export const BOT_VALUES = [LEGACY_BOT_VALUE, BOT_VALUE] as const;
export type BotValue = (typeof BOT_VALUES)[number];

/** Is this origin / created_by_type / actor_type the bot (either value)? */
export function isBotValue(v: string | null | undefined): v is BotValue {
  return v === LEGACY_BOT_VALUE || v === BOT_VALUE;
}

/** `('n8n','bot')` — for `col IN ${BOT_VALUES_SQL}` and `CASE col WHEN …` rewrites. Constant text. */
export const BOT_VALUES_SQL = `(${BOT_VALUES.map((v) => `'${v}'`).join(', ')})`;

/** `<col> IN ('n8n','bot')`. `col` is a trusted column reference, never user input. */
export function botValueSql(col: string): string {
  return `${col} IN ${BOT_VALUES_SQL}`;
}

/** The lookup key of a value in a label map: either bot value → 'bot'; anything else unchanged. */
export function botKey<T extends string | null | undefined>(v: T): T | typeof BOT_VALUE {
  return isBotValue(v) ? BOT_VALUE : v;
}
