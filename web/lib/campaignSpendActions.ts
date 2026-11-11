"use server";

import { revalidatePath } from "next/cache";
import { can, NO_PERMISSION } from "./access";
import { gateClientModule } from "./clientModuleAccess";
import { isUuid } from "./clientModuleValidation";
import { parseSpendDraft, type SpendDraft } from "./campaignSpendValidation";
import { getCampaignById } from "@worker/db/repositories/attribution.js";
import { getClientTimezone } from "@worker/db/repositories/pipeline.js";
import {
  createSpendEntry,
  deleteSpendEntry,
  listSpendEntries,
  listSpendEvents,
  updateSpendEntry,
  type SpendWriteResult,
} from "@worker/db/repositories/campaignSpend.js";
import { SPEND_READ, SPEND_WRITE } from "./campaignMetricsAccess";

/**
 * PHASE 4 §1 — campaign SPEND actions. Spend is MONEY, so:
 *   - READ  = campaigns.view + analytics.view (agency, Dueño). A Setter (no analytics.view) and Staff
 *             (no campaigns module) are refused — they never see a spend figure.
 *   - WRITE = campaigns.manage + analytics.view (agency, Dueño).
 * Every action re-resolves the route clientId against the session scope + the campaigns module via
 * the ONE gate (`gateClientModule`); the campaign must belong to that client. The actor is always the
 * session user (never a form field), and every write is audited in the same transaction.
 */

export type SpendActionResult = { ok: true; id?: string } | { ok: false; error: string };

const UNAVAILABLE = "La inversión no está disponible para esta campaña.";

export interface SpendEntryView {
  id: string;
  weekStart: string;
  amount: string;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedBy: string | null;
  updatedAt: string;
  edited: boolean;
}

export interface SpendEventView {
  id: string;
  action: "created" | "updated" | "deleted";
  actor: string;
  at: string;
  before: { weekStart: string; amount: string; note: string | null } | null;
  after: { weekStart: string; amount: string; note: string | null } | null;
}

export type SpendLedger = { ok: true; entries: SpendEntryView[]; events: SpendEventView[] } | { ok: false; error: string };

async function gate(clientId: string, campaignId: string, write: boolean) {
  const needs = write ? SPEND_WRITE : SPEND_READ;
  // NB: a permission LIST passed to the module gate means ANY-of; spend needs ALL of them, so the
  // gate admits on the first key and every key is then required explicitly.
  const g = await gateClientModule(clientId, "campaigns", needs[0], UNAVAILABLE);
  if (!g.ok) return g;
  if (!needs.every((k) => can(g.context.scope, k, g.context.client.id))) return { ok: false as const, error: NO_PERMISSION };
  if (!isUuid(campaignId)) return { ok: false as const, error: UNAVAILABLE };
  const campaign = await getCampaignById(g.context.scope.tenantId, g.context.client.id, campaignId);
  if (!campaign) return { ok: false as const, error: UNAVAILABLE };
  return { ok: true as const, scope: g.context.scope, clientId: g.context.client.id, campaignId: campaign.id };
}

const snap = (s: { week_start: string; amount: string; note: string | null } | null) =>
  s ? { weekStart: s.week_start, amount: s.amount, note: s.note } : null;

const nameOr = (name: string | null, actor: string | null) => (actor === null ? null : name ?? (actor === "meta-sync" ? "Meta" : "Alguien del equipo"));

/** The spend ledger of one campaign: live entries + the change history (money viewers only). */
export async function loadCampaignSpendAction(clientId: string, campaignId: string): Promise<SpendLedger> {
  const g = await gate(clientId, campaignId, false);
  if (!g.ok) return g;
  const [entries, events] = await Promise.all([
    listSpendEntries(g.scope.tenantId, g.clientId, g.campaignId),
    listSpendEvents(g.scope.tenantId, g.clientId, g.campaignId),
  ]);
  return {
    ok: true,
    entries: entries.map((e) => ({
      id: e.id,
      weekStart: e.week_start,
      amount: e.amount,
      note: e.note,
      createdBy: nameOr(e.created_by_name, e.created_by),
      createdAt: e.created_at.toISOString(),
      updatedBy: nameOr(e.updated_by_name, e.updated_by),
      updatedAt: e.updated_at.toISOString(),
      edited: e.updated_at.getTime() - e.created_at.getTime() > 1000,
    })),
    events: events.map((ev) => ({
      id: ev.id,
      action: ev.action,
      actor: nameOr(ev.actor_name, ev.actor) ?? "Alguien del equipo",
      at: ev.created_at.toISOString(),
      before: snap(ev.before),
      after: snap(ev.after),
    })),
  };
}

function writeError(r: SpendWriteResult): SpendActionResult {
  if (r.ok) return { ok: true, id: r.id };
  if (r.reason === "duplicate_week") return { ok: false, error: "Esa semana ya tiene inversión registrada. Edita la que existe." };
  if (r.reason === "not_found") return { ok: false, error: "Ese registro ya no existe. Recarga la página." };
  return { ok: false, error: UNAVAILABLE };
}

async function validated(clientId: string, tenantId: string, draft: SpendDraft) {
  const tz = await getClientTimezone(tenantId, clientId);
  return parseSpendDraft(draft, new Date(), tz);
}

export async function createCampaignSpendAction(clientId: string, campaignId: string, draft: SpendDraft): Promise<SpendActionResult> {
  const g = await gate(clientId, campaignId, true);
  if (!g.ok) return g;
  const v = await validated(g.clientId, g.scope.tenantId, draft);
  if (!v.ok) return v;
  const r = await createSpendEntry({ tenantId: g.scope.tenantId, clientId: g.clientId, campaignId: g.campaignId, actor: g.scope.userId }, v.value);
  if (r.ok) revalidatePath(`/clients/${g.clientId}/campaigns`);
  return writeError(r);
}

export async function updateCampaignSpendAction(clientId: string, campaignId: string, entryId: string, draft: SpendDraft): Promise<SpendActionResult> {
  const g = await gate(clientId, campaignId, true);
  if (!g.ok) return g;
  if (!isUuid(entryId)) return { ok: false, error: UNAVAILABLE };
  const v = await validated(g.clientId, g.scope.tenantId, draft);
  if (!v.ok) return v;
  const r = await updateSpendEntry({ tenantId: g.scope.tenantId, clientId: g.clientId, campaignId: g.campaignId, actor: g.scope.userId }, entryId, v.value);
  if (r.ok) revalidatePath(`/clients/${g.clientId}/campaigns`);
  return writeError(r);
}

export async function deleteCampaignSpendAction(clientId: string, campaignId: string, entryId: string): Promise<SpendActionResult> {
  const g = await gate(clientId, campaignId, true);
  if (!g.ok) return g;
  if (!isUuid(entryId)) return { ok: false, error: UNAVAILABLE };
  const r = await deleteSpendEntry({ tenantId: g.scope.tenantId, clientId: g.clientId, campaignId: g.campaignId, actor: g.scope.userId }, entryId);
  if (r.ok) revalidatePath(`/clients/${g.clientId}/campaigns`);
  return writeError(r);
}
