/**
 * INV-1 — one invitation row as the team lists show it (client «Usuarios y accesos» and the
 * agency team page). PURE: built on the server from the repository row + the permission
 * decision the page already made; no token material ever reaches it.
 */
import type { InvitationListRow } from "@worker/db/repositories/invitations.js";
import type { TeamInviteView } from "@/components/TeamInvitations";
import { deliveryLabel } from "./emailDelivery";

/** «Pendiente» / «Vencida» / «Aceptada» / «Revocada» — the status that tells the truth (a
 *  pending invite past its expiry IS expired, whatever the stored status says). */
export function inviteState(row: { status: InvitationListRow["status"]; expires_at: Date }, now: number): TeamInviteView["state"] {
  if (row.status === "pending") return row.expires_at.getTime() <= now ? "expired" : "pending";
  return row.status;
}

const fmtDate = (d: Date) => d.toLocaleDateString("es-CO", { month: "short", day: "numeric", year: "numeric" });
const fmtDateTime = (d: Date) => d.toLocaleString("es-CO", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/**
 * The newest invitation per email supersedes older ones: an old expired / revoked row for
 * someone who was invited again (or accepted) is history, not something to act on.
 */
export function supersededIds(rows: InvitationListRow[]): Set<string> {
  const newest = new Map<string, InvitationListRow>();
  for (const r of rows) {
    const cur = newest.get(r.email);
    if (!cur || r.created_at.getTime() > cur.created_at.getTime()) newest.set(r.email, r);
  }
  return new Set(rows.filter((r) => newest.get(r.email)?.id !== r.id).map((r) => r.id));
}

export function toInviteView(
  inv: InvitationListRow,
  opts: { now: number; canManage: boolean; roleLabel: string | null; superseded: boolean; memberUserIds?: ReadonlySet<string> },
): TeamInviteView {
  const state = inviteState(inv, opts.now);
  return {
    id: inv.id,
    email: inv.email,
    role: inv.role,
    clientId: inv.member_client_id,
    clientName: inv.client_name,
    clientRole: inv.client_role,
    accessRoleId: inv.access_role_id,
    roleLabel: opts.roleLabel,
    schedulingSiteId: inv.scheduling_site_id,
    schedulingSiteName: inv.scheduling_site_name,
    schedulingStaffId: inv.scheduling_staff_id,
    schedulingStaffName: inv.scheduling_staff_name,
    status: inv.status,
    state,
    sentLabel: fmtDate(inv.created_at),
    expiryLabel: fmtDate(inv.expires_at),
    invitedByEmail: inv.invited_by_email,
    isExpired: state === "expired",
    emailLabel: deliveryLabel(inv.email_status, inv.email_error),
    emailTone: inv.email_status === "sent" ? "ok" : inv.email_status ? "warn" : "muted",
    emailAtLabel: inv.email_at ? fmtDateTime(inv.email_at) : null,
    emailCount: inv.email_count,
    revokedLabel: inv.revoked_at ? `${fmtDate(inv.revoked_at)}${inv.revoked_by_email ? ` por ${inv.revoked_by_email}` : ""}` : null,
    acceptedLabel: inv.accepted_at ? fmtDate(inv.accepted_at) : null,
    acceptedUserId: inv.accepted_user_id && (!opts.memberUserIds || opts.memberUserIds.has(inv.accepted_user_id)) ? inv.accepted_user_id : null,
    hasStoredLink: inv.has_stored_link,
    superseded: opts.superseded,
    canManage: opts.canManage,
    canRevoke: opts.canManage,
  };
}
