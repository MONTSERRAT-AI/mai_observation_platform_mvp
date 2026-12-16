import "server-only";
import { hasFullAccess, type AccessScope } from "./access";
import { isPlatformAdminId } from "./platformAdmin";
import { listAlerts, type AlertRow } from "@worker/alerts/store.js";
import { listRecipientAudit, listRecipients } from "@worker/alerts/recipients.js";
import { alertTurnLink } from "@worker/alerts/links.js";
import { ALERT_KINDS, ALERT_SEVERITY_LABEL, isAlertKind, type AlertSeverity } from "@worker/alerts/catalog.js";

/**
 * saas-2.7 — who sees the «Alertas» panel and what it shows (design saas-1 §12.1).
 *  - MAI staff = the agency tier (hasFullAccess: tenant owner/admin, no member client) see their
 *    tenant's alerts (a client's connection, its number's override…).
 *  - Installation-wide alerts (the Meta app's subscription, unknown numbers, health) have no tenant;
 *    only PLATFORM administrators (PLATFORM_ADMIN_USER_IDS) see those, because every signup gets its
 *    own tenant with owner rights and must not see MAI's operations.
 *  - Members (a business's roles) never see alerts.
 * The view holds labels, the business name, times and counts — never a detail value.
 */
export interface AlertView {
  id: string;
  kind: string;
  label: string;
  hint: string | null;
  severity: AlertSeverity;
  severityLabel: string;
  scopeLabel: string;
  firstAt: string;
  lastAt: string;
  count: number;
  belowThreshold: boolean;
  acknowledged: { at: string; by: string | null } | null;
  resolved: { at: string; reason: string | null } | null;
  emailsSent: number;
  environment: string;
  /** saas-5a: the turn (or filtered turns) the alert is about, in «Turnos del asistente» — MAI staff only, like this panel. */
  turnLink: { href: string; label: string } | null;
}

export function alertAudience(scope: AccessScope): { tenantId: string; includeInstallation: boolean } | null {
  if (!hasFullAccess(scope)) return null;
  return { tenantId: scope.tenantId, includeInstallation: isPlatformAdminId(scope.userId) };
}

export function toAlertView(a: AlertRow): AlertView {
  const spec = isAlertKind(a.kind) ? ALERT_KINDS[a.kind] : null;
  return {
    id: a.id,
    kind: a.kind,
    label: spec?.label ?? a.kind,
    hint: spec?.hint ?? null,
    severity: a.severity,
    severityLabel: ALERT_SEVERITY_LABEL[a.severity],
    scopeLabel: a.tenant_id === null ? "Toda la instalación" : (a.client_name ?? "Agencia"),
    firstAt: a.first_at.toISOString(),
    lastAt: a.last_at.toISOString(),
    count: a.count,
    belowThreshold: a.count < a.notify_threshold,
    acknowledged: a.acknowledged_at ? { at: a.acknowledged_at.toISOString(), by: a.acknowledged_by_name } : null,
    resolved: a.resolved_at ? { at: a.resolved_at.toISOString(), reason: a.resolved_reason } : null,
    emailsSent: a.emails_sent,
    environment: a.environment,
    turnLink: (() => {
      const l = alertTurnLink({ kind: a.kind, client_id: a.client_id, detail: a.detail, last_at: a.last_at });
      return l ? { href: l.path, label: l.label } : null;
    })(),
  };
}

export async function loadAlerts(scope: AccessScope, opts: { limit: number; openOnly: boolean }): Promise<AlertView[] | null> {
  const audience = alertAudience(scope);
  if (!audience) return null;
  return (await listAlerts({ ...audience, ...opts })).map(toAlertView);
}

/**
 * Who edits the MAI team's alert recipients: platform administrators only (on the agency tier).
 * Those addresses receive EVERY alert of every tenant, so a tenant owner must not add one.
 */
export function canEditTeamRecipients(scope: AccessScope): boolean {
  return hasFullAccess(scope) && isPlatformAdminId(scope.userId);
}

export interface RecipientView {
  id: string;
  email: string;
  addedAt: string;
  addedBy: string | null;
}
export interface RecipientChangeView {
  id: string;
  at: string;
  action: "added" | "removed";
  email: string;
  by: string | null;
}

export async function loadTeamRecipients(scope: AccessScope): Promise<{ recipients: RecipientView[]; changes: RecipientChangeView[] } | null> {
  if (!canEditTeamRecipients(scope)) return null;
  const [rows, audit] = await Promise.all([listRecipients({ scope: "mai_team" }), listRecipientAudit({ scope: "mai_team" }, 10)]);
  return {
    recipients: rows.map((r) => ({ id: r.id, email: r.email, addedAt: r.created_at.toISOString(), addedBy: r.created_by_name })),
    changes: audit.map((a) => ({ id: a.id, at: a.created_at.toISOString(), action: a.action, email: a.email, by: a.actor_name })),
  };
}
