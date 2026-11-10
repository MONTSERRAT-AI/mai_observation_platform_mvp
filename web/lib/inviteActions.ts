"use server";

import { revalidatePath } from "next/cache";
import { auth } from "./auth";
import { getServerSession } from "./session";
import { normalizePersonName } from "./personName";
import { passwordProblem } from "./passwordPolicy";
import { INVITE_TTL_DAYS, inviteAccessLabel, inviteBusinessName, inviteEmailHtml } from "./inviteCopy";
import { getAccessScope, hasFullAccess, requireFullAccessForAction, type AccessScope } from "./access";
import { canGrantRole, roleRefOf, type RoleRef } from "./permissions/delegation";
import { SYSTEM_ROLE_LABEL, isSystemRoleKey } from "./permissions/catalog";
import { deliveryLine, deliveryOutcome, type DeliveryStatus } from "./emailDelivery";
import { getAccessRole, getSystemRoleOverride, insertAccessAuditEvent } from "@worker/db/repositories/accessRoles.js";
import { getClientById } from "@worker/db/repositories/clients.js";
import {
  deleteAuthUserById,
  findUserIdByEmail,
  getMembershipForUser,
  setAuthUserEmailVerified,
  type ClientRole,
} from "@worker/db/repositories/tenantMembers.js";
import { getSiteById } from "@worker/db/repositories/scheduling/sites.js";
import { getStaffById } from "@worker/db/repositories/scheduling/staff.js";
import {
  acceptInvitation,
  claimInvitationEmailSlot,
  createPendingInvitation,
  getInvitationByTokenHash,
  getInvitationForTenant,
  hashInviteToken,
  isDisposablePersonalTenantNow,
  listInvitationsForTenant,
  mintInviteToken,
  normalizeEmail,
  recordInvitationEmail,
  renewInvitation,
  revealOrRotateInvitationToken,
  revokeInvitation,
  type InvitationListRow,
  type InvitationRole,
  type PendingConflict,
} from "@worker/db/repositories/invitations.js";
import { sendEmail } from "./email";

/**
 * INVITATIONS (INV-1) — every server action that creates, lists, delivers, revokes, renews or
 * accepts an invitation. Rules that hold for all of them:
 *
 *  - The invitation never depends on the email. Create / renew / resend always return the
 *    accept link and one line saying what happened to the email; the delivery outcome is
 *    stored per invitation (sent / failed + reason / not configured).
 *  - The token is stored HASHED (lookup) and ENCRYPTED (src/crypto.ts) so «Copiar enlace»
 *    returns the same link later. It is never logged and never stored in plain text.
 *  - Re-inviting a person who has a live pending invite never dead-ends and never silently
 *    replaces it: the caller gets the existing invite and actions (copy, resend, revoke and
 *    create a new one). Lapsed invites never block (they flip to 'expired').
 *  - Who may manage an invitation (authorizeManage): the agency for any client; a business
 *    login with access.users.manage (the Dueño) for ITS client and roles it could itself
 *    grant; admin invitations only the tenant owner. Setter / Staff never. Re-checked on
 *    every call from the server's own row — never the browser's.
 *  - Every create / resend / revoke / renew / copy / accept writes an access audit event.
 */

// Pragmatic email shape check (full RFC validation is overkill; the real proof of
// control is the accept flow requiring the matching signed-in email + the token).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** One email per invitation per minute, whoever clicks (so a click storm can't burn the quota). */
const RESEND_INTERVAL_SECONDS = 60;

function appBaseUrl(): string {
  return process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
}
const acceptUrlOf = (rawToken: string) => `${appBaseUrl()}/invite/accept?token=${rawToken}`;
const fmtDate = (d: Date) => d.toLocaleDateString("es-CO", { day: "numeric", month: "short", year: "numeric" });
const ttlFromNow = () => new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);

/** An existing invitation that blocks the one being created, with what the viewer may do about it. */
export interface InviteConflictView {
  invitationId: string;
  reason: "email" | "staff";
  email: string;
  /** «Ya tiene una invitación pendiente desde el 3 nov 2026 como Recepción.» */
  message: string;
  /** The viewer may copy / resend / revoke it (else it belongs to someone else to manage). */
  manageable: boolean;
}

export type InviteDeliveryResult =
  | {
      ok: true;
      invitationId: string;
      /** The link to share — ALWAYS present, whatever happened to the email. */
      acceptUrl: string;
      emailSent: boolean;
      delivery: { status: DeliveryStatus; line: string };
      /** e.g. a fresh link was generated (the previous one stopped working). */
      notice?: string;
    }
  | { ok: false; error: string; conflict?: InviteConflictView; retryInSeconds?: number };

const ROTATED_NOTICE = "Generamos un enlace nuevo: el anterior dejó de funcionar.";

function revalidateTeam(clientId: string | null) {
  revalidatePath("/settings/team");
  if (clientId) revalidatePath(`/clients/${clientId}/team`);
}

/** The audit fields every invitation event shares. */
async function auditBase(scope: AccessScope, row: { member_client_id: string | null; email: string }) {
  return {
    tenantId: scope.tenantId,
    clientId: row.member_client_id,
    actorUserId: scope.userId,
    actorEmail: (await getServerSession())?.user?.email ?? null,
    targetType: "invitation" as const,
    targetLabel: row.email,
  };
}

/** The role an invitation row offers, as THIS business has it (custom re-read from its row). */
async function offeredRoleOf(tenantId: string, row: Pick<InvitationListRow, "member_client_id" | "client_role" | "access_role_id">): Promise<RoleRef | null> {
  if (!row.member_client_id) return null;
  if (row.client_role === "custom") {
    if (!row.access_role_id) return null;
    const r = await getAccessRole(tenantId, row.member_client_id, row.access_role_id);
    return r ? roleRefOf({ client_role: "custom", access_role_id: r.id, role_permissions: r.permissions }) : null;
  }
  return roleRefOf({
    client_role: row.client_role,
    system_override: isSystemRoleKey(row.client_role) ? await getSystemRoleOverride(tenantId, row.member_client_id, row.client_role) : null,
  });
}

/**
 * May this viewer manage (copy / resend / revoke / renew) this invitation? The agency: any
 * member invitation of its tenant; admin invitations: the tenant owner only. A business
 * login: only a member invitation to ITS client, for a role it could itself grant
 * (access.users.manage + the delegation rules) — so a Setter / Staff never can.
 */
async function authorizeManage(scope: AccessScope, row: InvitationListRow): Promise<boolean> {
  if (row.role === "admin") return hasFullAccess(scope) && scope.role === "owner";
  if (hasFullAccess(scope)) return true;
  if (!row.member_client_id || row.member_client_id !== scope.memberClientId) return false;
  const offered = await offeredRoleOf(scope.tenantId, row);
  return Boolean(offered && canGrantRole(scope, row.member_client_id, offered).ok);
}

/** Load an invitation of the viewer's tenant that the viewer may manage — or null (indistinguishable). */
async function loadManageable(invitationId: string): Promise<{ scope: AccessScope; row: InvitationListRow } | null> {
  const scope = await getAccessScope();
  if (typeof invitationId !== "string") return null;
  const row = await getInvitationForTenant(scope.tenantId, invitationId);
  if (!row || !(await authorizeManage(scope, row))) return null;
  return { scope, row };
}

const isLivePending = (row: { status: string; expires_at: Date }) => row.status === "pending" && row.expires_at.getTime() > Date.now();
const isLapsed = (row: { status: string; expires_at: Date }) => row.status === "expired" || (row.status === "pending" && row.expires_at.getTime() <= Date.now());

/** The access label of an invitation row (Dueño, Recepción, a custom role's name, agency admin). */
const accessLabelOf = (row: InvitationListRow) =>
  inviteAccessLabel({ role: row.role, client_role: row.client_role, access_role_name: row.access_role_name, client_name: row.client_name, tenant_name: "" });

async function conflictView(scope: AccessScope, c: Extract<PendingConflict, { kind: "conflict" }>): Promise<InviteConflictView | null> {
  const row = await getInvitationForTenant(scope.tenantId, c.invitationId);
  if (!row) return null;
  const manageable = await authorizeManage(scope, row);
  if (!manageable) {
    // Someone else's invitation (another business of the agency, or a role above the viewer):
    // say it exists, but not its details, and who can act on it.
    return {
      invitationId: row.id,
      reason: c.reason,
      email: row.email,
      manageable: false,
      message:
        c.reason === "email"
          ? "Esta persona ya tiene una invitación pendiente que no puedes gestionar desde aquí. Pide a la agencia que la revise."
          : "Ese perfil del equipo ya tiene una invitación pendiente que no puedes gestionar desde aquí. Pide a la agencia que la revise.",
    };
  }
  return {
    invitationId: row.id,
    reason: c.reason,
    email: row.email,
    manageable: true,
    message:
      c.reason === "email"
        ? `Ya tiene una invitación pendiente desde el ${fmtDate(row.created_at)} como ${accessLabelOf(row)}.`
        : `Ese perfil del equipo ya tiene una invitación pendiente para ${row.email} desde el ${fmtDate(row.created_at)}.`,
  };
}

/**
 * Send (best-effort) the invitation email for `invitationId` with `rawToken`, and STORE the
 * outcome on the invitation. Never throws; never logs the link.
 */
async function deliverInviteEmail(tenantId: string, invitationId: string, email: string, rawToken: string) {
  const tokenHash = hashInviteToken(rawToken);
  const session = await getServerSession();
  const created = await getInvitationByTokenHash(tokenHash);
  const business = created ? inviteBusinessName(created) : "tu negocio";
  const inviter = session?.user?.name?.trim() || session?.user?.email || "Tu equipo";
  let send: Awaited<ReturnType<typeof sendEmail>> | { ok: false; error: string };
  try {
    send = await sendEmail({
      to: email,
      subject: `${inviter} te invitó a ${business}`,
      html: inviteEmailHtml({
        inviter,
        business,
        access: created ? inviteAccessLabel(created) : "miembro",
        email,
        acceptUrl: acceptUrlOf(rawToken),
      }),
      logLink: false,
    });
  } catch {
    send = { ok: false, error: "Email send failed (network error)." };
  }
  const outcome = deliveryOutcome(send);
  try {
    await recordInvitationEmail(tenantId, invitationId, { status: outcome.status, error: outcome.reason });
  } catch {
    // The invitation and its link stand even if the bookkeeping write fails.
  }
  return { outcome, line: deliveryLine(outcome, email) };
}

/** The role grant an invitation carries, fully validated against the SERVER's rows. */
type Grant = {
  memberClientId: string | null;
  clientRole: ClientRole | null;
  accessRoleId: string | null;
  schedulingSiteId: string | null;
  schedulingStaffId: string | null;
  /** For the audit event. */
  label: Record<string, unknown>;
};

/**
 * Validate who may offer which role for which client (the same rules as before INV-1): admin
 * invites are the tenant owner's; a member invite needs a real, non-default client of the
 * tenant, a role the ACTOR may grant there (custom roles re-read from the server), and — for
 * a Profesional — an active, bookable staff profile of an active site of that client.
 */
async function resolveGrant(
  scope: AccessScope,
  input: {
    role: InvitationRole;
    memberClientId?: string | null;
    clientRole?: ClientRole | null;
    accessRoleId?: string | null;
    schedulingSiteId?: string | null;
    schedulingStaffId?: string | null;
  },
): Promise<{ ok: true; grant: Grant } | { ok: false; error: string }> {
  if (input.role !== "admin" && input.role !== "member") return { ok: false, error: "Invalid role." };
  // ADMIN invites are AGENCY-ONLY and owner-only — a client owner can never mint an
  // admin (that would be a tenant-level escalation), and an admin can't mint an admin.
  if (input.role === "admin") {
    if (!hasFullAccess(scope) || scope.role !== "owner") {
      return { ok: false, error: "Only the workspace owner can invite an admin." };
    }
    return { ok: true, grant: { memberClientId: null, clientRole: null, accessRoleId: null, schedulingSiteId: null, schedulingStaffId: null, label: {} } };
  }

  const clientId = input.memberClientId ?? null;
  if (!clientId) return { ok: false, error: "A member invitation must include a client." };
  const requestedRole = input.clientRole ?? null;
  if (!isSystemRoleKey(requestedRole) && requestedRole !== "custom") return { ok: false, error: "Elige un rol válido." };

  let grantedRole: RoleRef | null;
  let accessRoleId: string | null = null;
  let customRoleName: string | null = null;
  // The role being offered — a custom one re-read from THIS tenant + business (never
  // the browser's idea of its permissions).
  if (requestedRole === "custom") {
    if (!input.accessRoleId) return { ok: false, error: "Elige un rol." };
    const row = await getAccessRole(scope.tenantId, clientId, input.accessRoleId);
    if (!row) return { ok: false, error: "Ese rol no existe en este negocio." };
    grantedRole = roleRefOf({ client_role: "custom", access_role_id: row.id, role_permissions: row.permissions });
    accessRoleId = row.id;
    customRoleName = row.name;
  } else {
    // A system role as THIS business has it (the agency may have adjusted it).
    grantedRole = roleRefOf({ client_role: requestedRole, system_override: await getSystemRoleOverride(scope.tenantId, clientId, requestedRole) });
  }
  // ESCALATION GATE: may the ACTOR grant this exact role for this exact client?
  // (Deny-by-default; nobody hands out more than they hold, only the agency mints a Dueño.)
  const grant = grantedRole ? canGrantRole(scope, clientId, grantedRole) : { ok: false as const, error: "Elige un rol válido." };
  if (!grant.ok) return { ok: false, error: grant.error };

  const client = await getClientById({ tenantId: scope.tenantId, clientId });
  if (!client) return { ok: false, error: "That client doesn't belong to your workspace." };
  if (client.is_default) return { ok: false, error: "The Unassigned client can't have client roles." };

  let schedulingSiteId: string | null = null;
  let schedulingStaffId: string | null = null;
  // Only STAFF carries a site + staff binding; owner/setter see the whole client.
  if (requestedRole === "staff") {
    const siteId = input.schedulingSiteId ?? null;
    if (!siteId) return { ok: false, error: "Choose a site for this staff login." };
    const site = await getSiteById(scope.tenantId, siteId);
    if (!site || site.client_id !== clientId || !site.active) return { ok: false, error: "That site isn't active for the selected client." };
    const staffId = input.schedulingStaffId ?? null;
    if (!staffId) return { ok: false, error: "Choose the staff member for this login." };
    const staff = await getStaffById(scope.tenantId, staffId);
    if (!staff || staff.site_id !== siteId || !staff.active || !staff.takes_bookings) {
      return { ok: false, error: "That staff member isn't bookable at the selected site." };
    }
    schedulingSiteId = siteId;
    schedulingStaffId = staffId;
  }
  const label =
    grantedRole && grantedRole.kind === "system"
      ? { clientRole: grantedRole.key, label: SYSTEM_ROLE_LABEL[grantedRole.key] }
      : { clientRole: "custom", accessRoleId, label: customRoleName };
  return { ok: true, grant: { memberClientId: clientId, clientRole: requestedRole, accessRoleId, schedulingSiteId, schedulingStaffId, label } };
}

/**
 * Create a pending invitation and email the accept link (best-effort). The invitation and
 * its link exist whatever happens to the email. A live pending invite for the same person
 * (or the same staff profile) is NEVER silently replaced: the result carries it as a
 * `conflict` with what the viewer may do. Pass `replaceInvitationId` (that conflict's id)
 * to revoke it and create this one in ONE transaction — «Revocar y crear nueva», and how a
 * pending invitation's role is changed.
 */
export async function createInvitationAction(input: {
  email: string;
  role: InvitationRole;
  memberClientId?: string | null;
  clientRole?: ClientRole | null;
  accessRoleId?: string | null;
  schedulingSiteId?: string | null;
  schedulingStaffId?: string | null;
  replaceInvitationId?: string | null;
}): Promise<InviteDeliveryResult> {
  // Any authenticated user reaches here; the capability to invite THIS role for THIS
  // client is enforced in resolveGrant. Never trust the caller.
  const scope = await getAccessScope();

  const email = normalizeEmail(input.email ?? "");
  if (!EMAIL_RE.test(email)) return { ok: false, error: "Escribe un correo válido." };
  const resolved = await resolveGrant(scope, input);
  if (!resolved.ok) return resolved;
  const grant = resolved.grant;

  // Replacing is managing that other invitation: the viewer must be allowed to revoke it.
  let replaceId: string | null = null;
  if (input.replaceInvitationId) {
    const target = await getInvitationForTenant(scope.tenantId, input.replaceInvitationId);
    if (!target || !(await authorizeManage(scope, target))) return { ok: false, error: "No puedes revocar esa invitación." };
    replaceId = target.id;
  }

  const token = mintInviteToken();
  const base = await auditBase(scope, { member_client_id: grant.memberClientId, email });
  let created: Awaited<ReturnType<typeof createPendingInvitation>>;
  try {
    created = await createPendingInvitation({
      tenantId: scope.tenantId,
      email,
      role: input.role,
      memberClientId: grant.memberClientId,
      clientRole: grant.clientRole,
      accessRoleId: grant.accessRoleId,
      schedulingSiteId: grant.schedulingSiteId,
      schedulingStaffId: grant.schedulingStaffId,
      token,
      invitedBy: scope.userId,
      expiresAt: ttlFromNow(),
      replaceInvitationId: replaceId,
      audit: { ...base, action: "invitation.created", changes: { role: input.role, ...grant.label, ...(replaceId ? { replaces: replaceId } : {}) } },
      replaceAudit: { tenantId: scope.tenantId, clientId: grant.memberClientId, actorUserId: scope.userId, actorEmail: base.actorEmail, action: "invitation.revoked", targetType: "invitation", changes: { replaced: true } },
    });
  } catch {
    return { ok: false, error: "No se pudo crear la invitación. Inténtalo de nuevo." };
  }
  if (created.kind === "race") return { ok: false, error: "Otra persona acaba de invitar a este correo. Actualiza la lista." };
  if (created.kind === "staff_taken") return { ok: false, error: "Ese perfil del equipo ya tiene una cuenta vinculada." };
  if (created.kind === "conflict") {
    const view = await conflictView(scope, created);
    return { ok: false, error: view?.message ?? "Esta persona ya tiene una invitación pendiente.", conflict: view ?? undefined };
  }

  const { outcome, line } = await deliverInviteEmail(scope.tenantId, created.row.id, email, token.raw);
  revalidateTeam(grant.memberClientId);
  return {
    ok: true,
    invitationId: created.row.id,
    acceptUrl: acceptUrlOf(token.raw),
    emailSent: outcome.status === "sent",
    delivery: { status: outcome.status, line },
  };
}

/**
 * «Copiar enlace» — the link of a LIVE pending invitation, any time after it was created.
 * The same link (decrypted from its at-rest ciphertext); for an invitation created before
 * INV-1 (no ciphertext on file) a fresh link is generated and the old one stops working —
 * `notice` says so. Audited (invitation.link_copied).
 */
export async function copyInvitationLinkAction(
  invitationId: string,
): Promise<{ ok: true; acceptUrl: string; notice?: string } | { ok: false; error: string }> {
  const found = await loadManageable(invitationId);
  if (!found) return { ok: false, error: "No encontramos esa invitación." };
  const { scope, row } = found;
  if (!isLivePending(row)) {
    return { ok: false, error: isLapsed(row) ? "Esta invitación venció: renuévala para obtener un enlace." : "Esta invitación ya no está pendiente." };
  }
  const base = await auditBase(scope, row);
  const link = await revealOrRotateInvitationToken({
    tenantId: scope.tenantId,
    invitationId: row.id,
    audit: { ...base, action: "invitation.link_copied" },
  });
  if (!link) return { ok: false, error: "Esta invitación ya no está pendiente." };
  revalidateTeam(row.member_client_id);
  return { ok: true, acceptUrl: acceptUrlOf(link.raw), ...(link.rotated ? { notice: ROTATED_NOTICE } : {}) };
}

/**
 * «Reenviar correo» — email a LIVE pending invitation again (same link when it is on file).
 * Rate-limited to one attempt per invitation per minute (atomic claim, so concurrent clicks
 * can't both send). Returns the link and the delivery line, like create.
 */
export async function resendInvitationAction(invitationId: string): Promise<InviteDeliveryResult> {
  const found = await loadManageable(invitationId);
  if (!found) return { ok: false, error: "No encontramos esa invitación." };
  const { scope, row } = found;
  if (!isLivePending(row)) {
    return { ok: false, error: isLapsed(row) ? "Esta invitación venció: usa «Renovar»." : "Esta invitación ya no está pendiente." };
  }
  const slot = await claimInvitationEmailSlot(scope.tenantId, row.id, RESEND_INTERVAL_SECONDS);
  if (!slot.ok) {
    return { ok: false, error: `Ya enviamos un correo hace poco. Podrás reenviarlo en ${slot.retryInSeconds} s.`, retryInSeconds: slot.retryInSeconds };
  }
  const link = await revealOrRotateInvitationToken({ tenantId: scope.tenantId, invitationId: row.id });
  if (!link) return { ok: false, error: "Esta invitación ya no está pendiente." };
  const { outcome, line } = await deliverInviteEmail(scope.tenantId, row.id, row.email, link.raw);
  const base = await auditBase(scope, row);
  try {
    await insertAccessAuditEvent({ ...base, targetId: row.id, action: "invitation.resent", changes: { emailStatus: outcome.status, rotated: link.rotated } });
  } catch {
    // The email went (or not) regardless; a failed history write must not hide the link.
  }
  revalidateTeam(row.member_client_id);
  return {
    ok: true,
    invitationId: row.id,
    acceptUrl: acceptUrlOf(link.raw),
    emailSent: outcome.status === "sent",
    delivery: { status: outcome.status, line },
    ...(link.rotated ? { notice: ROTATED_NOTICE } : {}),
  };
}

/**
 * «Renovar» — an EXPIRED invitation gets a new expiry and a fresh link: same person, same
 * role. The role is re-validated as of NOW (the actor must still be able to grant it, a
 * custom role must still exist, a Profesional's staff profile must still be bookable).
 */
export async function renewInvitationAction(invitationId: string): Promise<InviteDeliveryResult> {
  const found = await loadManageable(invitationId);
  if (!found) return { ok: false, error: "No encontramos esa invitación." };
  const { scope, row } = found;
  if (!isLapsed(row)) return { ok: false, error: "Solo se renuevan las invitaciones vencidas." };
  const resolved = await resolveGrant(scope, {
    role: row.role,
    memberClientId: row.member_client_id,
    clientRole: row.client_role,
    accessRoleId: row.access_role_id,
    schedulingSiteId: row.scheduling_site_id,
    schedulingStaffId: row.scheduling_staff_id,
  });
  if (!resolved.ok) return { ok: false, error: `No se puede renovar con el mismo rol: ${resolved.error} Crea una invitación nueva.` };

  const token = mintInviteToken();
  const expiresAt = ttlFromNow();
  const base = await auditBase(scope, row);
  const renewed = await renewInvitation({
    tenantId: scope.tenantId,
    invitationId: row.id,
    token,
    expiresAt,
    audit: { ...base, action: "invitation.renewed", changes: { ...resolved.grant.label, expiresAt: expiresAt.toISOString() } },
  });
  if (renewed.kind === "not_renewable") return { ok: false, error: "Solo se renuevan las invitaciones vencidas." };
  if (renewed.kind === "race") return { ok: false, error: "Otra persona acaba de invitar a este correo. Actualiza la lista." };
  if (renewed.kind === "staff_taken") return { ok: false, error: "Ese perfil del equipo ya tiene una cuenta vinculada." };
  if (renewed.kind === "conflict") {
    const view = await conflictView(scope, renewed);
    return { ok: false, error: view?.message ?? "Esta persona ya tiene otra invitación pendiente.", conflict: view ?? undefined };
  }
  const { outcome, line } = await deliverInviteEmail(scope.tenantId, row.id, row.email, token.raw);
  revalidateTeam(row.member_client_id);
  return {
    ok: true,
    invitationId: row.id,
    acceptUrl: acceptUrlOf(token.raw),
    emailSent: outcome.status === "sent",
    delivery: { status: outcome.status, line },
  };
}

/**
 * Accept an invitation by raw token. THE security boundary — re-validates
 * everything (never trusts the caller):
 *  - token hashes to a known PENDING, unexpired invite (generic message otherwise,
 *    no existence leak);
 *  - the caller is signed in AS the invited email (defense-in-depth on top of the
 *    token);
 *  - the user isn't bound to a DIFFERENT tenant (V1: one tenant per user) — EXCEPT the
 *    empty personal workspace the signup hook auto-creates for someone who registered
 *    without the link (INV-1 §4): that one is re-verified empty and discarded in the same
 *    transaction as the accept, so the person lands in the right business and role;
 * then atomically creates the membership in the INVITING tenant + consumes the
 * invite. Returns where to land ("/" bounces to the role's first page).
 */
export async function acceptInvitationAction(
  rawToken: string,
): Promise<{ ok: boolean; error?: string; redirectTo?: string }> {
  if (!rawToken) return { ok: false, error: "Este enlace de invitación no es válido o ya venció." };

  const invite = await getInvitationByTokenHash(hashInviteToken(rawToken));
  if (!invite) return { ok: false, error: "Este enlace de invitación no es válido o ya venció." };
  if (invite.status === "accepted") return { ok: false, error: "Esta invitación ya se usó." };
  if (invite.status === "revoked") return { ok: false, error: "Esta invitación ya no es válida." };
  if (invite.status !== "pending" || invite.expires_at.getTime() <= Date.now()) {
    return { ok: false, error: "Esta invitación venció." };
  }

  const session = await getServerSession();
  if (!session?.user?.id) {
    return { ok: false, error: "Entra con el correo invitado para aceptar la invitación." };
  }
  // Bind to the invited email: the token alone (without controlling that account)
  // is not enough to consume the invite.
  if (normalizeEmail(session.user.email) !== invite.email) {
    return {
      ok: false,
      error: "Esta invitación es para otro correo. Entra con el correo invitado para aceptarla.",
    };
  }

  // V1: a user belongs to ONE tenant (getAccessScope resolves a single membership).
  const existing = await getMembershipForUser(session.user.id);
  let discardTenantId: string | null = null;
  if (existing && existing.tenant_id !== invite.tenant_id) {
    if (await isDisposablePersonalTenantNow(existing.tenant_id, session.user.id)) {
      discardTenantId = existing.tenant_id;
    } else {
      return {
        ok: false,
        error: "Esta cuenta ya pertenece a otro espacio de trabajo con datos y por ahora una cuenta solo puede estar en uno. Pide que te inviten con otro correo.",
      };
    }
  }

  let result: Awaited<ReturnType<typeof acceptInvitation>>;
  try {
    result = await acceptInvitation({
      invitationId: invite.id,
      tenantId: invite.tenant_id,
      userId: session.user.id,
      discardTenantId,
      audit: {
        clientId: invite.member_client_id,
        actorUserId: session.user.id,
        actorEmail: invite.email,
        action: "invitation.accepted",
        targetType: "invitation",
        targetLabel: invite.email,
        changes: { label: inviteAccessLabel(invite) },
      },
    });
  } catch {
    return { ok: false, error: "No pudimos aceptar la invitación. Inténtalo otra vez." };
  }
  if (result === "already_used") return { ok: false, error: "Esta invitación ya se usó." };
  if (result === "other_tenant") {
    return { ok: false, error: "Esta cuenta ya pertenece a otro espacio de trabajo con datos. Pide que te inviten con otro correo." };
  }

  // FIX-1: accepting a valid invitation PROVES the user owns this email — the single-use
  // token was delivered only to that inbox AND the signed-in email equals the invited email
  // (both re-checked above). So mark the account email-verified, which lifts an invited
  // email/password user out of the unverified-sign-in limbo. Safe: it is token-gated (never
  // at signup), and verifying the email grants nothing toward Google linking (implicit
  // linking stays OFF), so it does not reopen pre-hijacking. Best-effort — a failure here
  // must not undo the membership that was just created.
  try {
    await setAuthUserEmailVerified(session.user.id);
  } catch {
    // Non-fatal: the user is a member; verification can still be completed via the email link.
  }

  // The same landing the server bounce uses (lib/landing.ts): staff → agenda, setter →
  // inbox, owner → Analytics. "/" bounces a member to the first page its role opens
  // (access.ts memberLandingHref), computed from the membership just created.
  return { ok: true, redirectTo: "/" };
}

/**
 * 5a «Crear perfil» with a PASSWORD, for someone who has no account yet. One server step:
 *  1. re-validate the token (pending, unexpired) — the invitation fixes the email, business
 *     and role; the browser only sends a name, a password and the «Mantener sesión» choice;
 *  2. refuse when an account already exists for that email (that person signs in and
 *     accepts — never a second account, never a second password);
 *  3. create the user THROUGH Better Auth's internal adapter (its password hasher, its
 *     user-create hook — which sees the pending invite and provisions no personal tenant),
 *     with the email VERIFIED: the single-use token was delivered only to that inbox, the
 *     same proof FIX-1 already relies on when accepting;
 *  4. consume the invite + create the membership (one transaction, single-use); if the
 *     invite was consumed meanwhile, the just-created user is removed again;
 *  5. the BROWSER then signs in through Better Auth's normal email endpoint (exactly the
 *     /login path: same session policy hooks, same cookies). Signing in from inside this
 *     action would set the cookie mid-render and re-render the page with the old request
 *     headers, i.e. without the new session.
 * The password is never logged, stored by us or echoed back.
 */
export async function createProfileFromInvitationAction(input: {
  token: string;
  name: string;
  password: string;
}): Promise<{ ok: true; email: string } | { ok: false; error: string; field?: "name" | "password"; code?: "exists" | "invalid" }> {
  const invite = input.token ? await getInvitationByTokenHash(hashInviteToken(input.token)) : null;
  if (!invite || invite.status !== "pending" || invite.expires_at.getTime() <= Date.now()) {
    return { ok: false, code: "invalid", error: "Esta invitación ya no es válida. Pide una nueva a quien te invitó." };
  }
  const name = normalizePersonName(input.name);
  if (!name.ok) return { ok: false, field: "name", error: name.error };
  const password = typeof input.password === "string" ? input.password : "";
  const weak = passwordProblem(password, { email: invite.email, name: name.name });
  if (weak) return { ok: false, field: "password", error: weak.error };

  if (await findUserIdByEmail(invite.email)) {
    return { ok: false, code: "exists", error: "Ya tienes una cuenta con este correo. Inicia sesión para aceptar la invitación." };
  }

  const ctx = await auth.$context;
  let userId: string;
  try {
    const hash = await ctx.password.hash(password);
    const user = await ctx.internalAdapter.createUser({ email: invite.email, name: name.name, emailVerified: true });
    userId = user.id;
    await ctx.internalAdapter.linkAccount({ userId, providerId: "credential", accountId: userId, password: hash });
  } catch {
    // Most likely a concurrent creation of the same email (unique violation).
    return { ok: false, code: "exists", error: "Ya tienes una cuenta con este correo. Inicia sesión para aceptar la invitación." };
  }

  let accepted: Awaited<ReturnType<typeof acceptInvitation>>;
  try {
    accepted = await acceptInvitation({
      invitationId: invite.id,
      tenantId: invite.tenant_id,
      userId,
      audit: {
        clientId: invite.member_client_id,
        actorUserId: userId,
        actorEmail: invite.email,
        action: "invitation.accepted",
        targetType: "invitation",
        targetLabel: invite.email,
        changes: { label: inviteAccessLabel(invite), newProfile: true },
      },
    });
  } catch {
    accepted = "already_used";
  }
  if (accepted === "already_used" || accepted === "other_tenant") {
    await deleteAuthUserById(userId).catch(() => {});
    return { ok: false, code: "invalid", error: "Esta invitación ya se usó. Pide una nueva a quien te invitó." };
  }

  return { ok: true, email: invite.email };
}

/** List a tenant's invitations (agency only). No token material exposed. */
export async function listInvitationsAction(): Promise<InvitationListRow[]> {
  const scope = await requireFullAccessForAction();
  return listInvitationsForTenant(scope.tenantId);
}

/**
 * Revoke a pending invitation — its link stops working at once (accept only consumes
 * status='pending'). Who may: see authorizeManage. Tenant-scoped throughout — a foreign id
 * never takes effect. Setter / Staff can't reach it.
 */
export async function revokeInvitationAction(
  invitationId: string,
): Promise<{ ok: boolean; error?: string }> {
  const found = await loadManageable(invitationId);
  if (!found) return { ok: false, error: "No encontramos esa invitación." };
  const { scope, row } = found;
  const base = await auditBase(scope, row);
  const ok = await revokeInvitation({
    tenantId: scope.tenantId,
    invitationId: row.id,
    revokedBy: scope.userId,
    audit: { ...base, targetId: row.id, action: "invitation.revoked", changes: { clientRole: row.client_role, accessRoleId: row.access_role_id } },
  });
  revalidateTeam(row.member_client_id);
  return ok ? { ok } : { ok, error: "Esta invitación ya no estaba pendiente." };
}
