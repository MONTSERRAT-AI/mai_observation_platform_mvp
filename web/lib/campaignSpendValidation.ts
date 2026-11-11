/**
 * PHASE 4 §1 — the PURE rules of a spend entry (Inversión). Shared by the form (so the person sees
 * the problem before saving) and the server action (the authority). Money is typed the Colombian
 * way through the ONE parser the charge step uses (`parseAmount`: «700.000» = seven hundred
 * thousand) and shown through the ONE money helper (`priceLabelCOP`).
 */
import { parseAmount } from "./chargeDraft";
import { addDays, isMonday, localDay, mondayOf } from "@worker/metrics/weeks.js";

/** A generous upper bound (one week of ads for one campaign) — catches an extra-zeros typo. */
export const SPEND_MAX = 10_000_000_000;
export const SPEND_NOTE_MAX = 500;

export interface SpendDraft {
  weekStart: string;
  amount: string;
  note: string;
}

export type SpendParse =
  | { ok: true; value: { weekStart: string; amount: number; note: string | null } }
  | { ok: false; error: string };

/**
 * Validate a spend draft against the business clock (`now` + the client's `tz`): the week must be a
 * Monday and not start after the CURRENT week (spend is recorded, not planned); the amount is COP
 * ≥ 0; the note is optional (≤ 500, blank = none).
 */
export function parseSpendDraft(d: SpendDraft, now: Date, tz: string): SpendParse {
  const week = (d.weekStart ?? "").trim();
  if (!isMonday(week)) return { ok: false, error: "Elige la semana (empieza un lunes)." };
  const thisMonday = mondayOf(localDay(now, tz));
  if (week > thisMonday) return { ok: false, error: "Esa semana todavía no empieza. Registra la inversión cuando ya se haya gastado." };
  const amount = parseAmount(d.amount ?? "");
  if (amount === null) return { ok: false, error: "Escribe el monto en pesos, por ejemplo 700.000." };
  if (amount > SPEND_MAX) return { ok: false, error: "Ese monto parece demasiado alto. Revisa los ceros." };
  const note = (d.note ?? "").trim();
  if (note.length > SPEND_NOTE_MAX) return { ok: false, error: `La nota puede tener hasta ${SPEND_NOTE_MAX} caracteres.` };
  return { ok: true, value: { weekStart: week, amount, note: note || null } };
}

/** The Mondays a person may pick: the current week back `count` weeks, most recent first. */
export function selectableWeeks(now: Date, tz: string, count = 26): string[] {
  const thisMonday = mondayOf(localDay(now, tz));
  return Array.from({ length: count }, (_, i) => addDays(thisMonday, -7 * i));
}
