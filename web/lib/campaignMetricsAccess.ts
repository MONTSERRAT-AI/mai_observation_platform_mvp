import type { PermissionKey } from "./permissions/catalog";

/**
 * PHASE 4 — who sees what in the campaign metrics and "Qué se vende". ONE place, so the page,
 * the loaders, the actions and the tests agree. Nothing branches on a role name:
 *
 *  - MONEY (spend, ventas, cobrado, ticket, ROAS, costs) = `analytics.view` — the existing
 *    "revenue view" key (the JP-7 board totals, the JP-8 occupancy money and the value dashboard
 *    use it). System roles: agency + Dueño hold it; Recepción (Setter) and Profesional (Staff) don't.
 *  - Spend ledger READ  = campaigns.view + analytics.view (ALL of them — note the module gate reads a
 *    list as ANY-of, so callers require each key explicitly).
 *  - Spend ledger WRITE = campaigns.manage + analytics.view.
 *  - Campaign RESULTS (counts) = campaigns.view (a Setter sees counts, never money).
 *  - "Qué se vende" = agenda.view under scheduling (a Staff login is narrowed to its own rows).
 *
 * Deliberately NO new catalog key: an existing per-business override of the Dueño role
 * (access_roles.system_key = 'owner') would silently NOT receive a key added later, and the
 * person who enters the spend would be locked out.
 */
export const MONEY_PERMISSION: PermissionKey = "analytics.view";
export const SPEND_READ: readonly PermissionKey[] = ["campaigns.view", "analytics.view"];
export const SPEND_WRITE: readonly PermissionKey[] = ["campaigns.manage", "analytics.view"];
export const RESULTS_READ: PermissionKey = "campaigns.view";
export const SALES_READ: PermissionKey = "agenda.view";
