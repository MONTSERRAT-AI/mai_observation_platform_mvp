import { connection } from "next/server";
import Link from "next/link";
import { requireFullAccessOrLand } from "@/lib/access";
import { listClientsForTenant } from "@worker/db/repositories/clients.js";
import { listMembersForTenant } from "@worker/db/repositories/tenantMembers.js";
import { listInvitationsForTenant } from "@worker/db/repositories/invitations.js";
import { InviteForm } from "@/components/InviteForm";
import { TeamMembers, type MemberRole, type TeamMemberView } from "@/components/TeamMembers";
import { TeamInvitations, type TeamInviteView } from "@/components/TeamInvitations";
import { supersededIds, toInviteView } from "@/lib/inviteViews";
import { SYSTEM_ROLE_LABEL, type SystemRoleKey } from "@/lib/permissions/catalog";

/**
 * Hub Team (tenant level) — the AGENCY's page. Owner/admin only (requireFullAccessOrLand
 * sends a member to their own client). Lists the owner + admins, invites/manages ADMINS
 * within the owner-vs-admin boundary, and (INV-1) lists EVERY invitation of the workspace —
 * admin and each business's — so the agency can always act on one: copy the link, resend,
 * revoke, renew. MEMBER management itself lives on each client's Team page.
 */
export default async function TeamSettingsPage() {
  await connection();
  const scope = await requireFullAccessOrLand();
  const [clients, members, invites] = await Promise.all([
    listClientsForTenant(scope.tenantId),
    listMembersForTenant(scope.tenantId),
    listInvitationsForTenant(scope.tenantId),
  ]);

  const clientOptions = clients.map((c) => ({ id: c.id, name: c.is_default ? "Sin asignar" : c.name }));

  // ADMINS ONLY: the owner + admins (members are managed per-client).
  const adminViews: TeamMemberView[] = members
    .filter((m) => m.role !== "member")
    .map((m) => ({
      userId: m.user_id,
      email: m.email,
      role: m.role as MemberRole,
      clientId: m.member_client_id,
      clientName: m.client_name,
      clientRole: null,
      schedulingSiteId: null,
      schedulingSiteName: null,
      schedulingStaffId: null,
      schedulingStaffName: null,
      isYou: m.user_id === scope.userId,
    }));

  // Admin invitations are the tenant owner's to manage; business invitations any agency login's.
  // eslint-disable-next-line react-hooks/purity -- dynamic Server Component; connection() disables prerendering.
  const now = Date.now();
  const superseded = supersededIds(invites);
  const memberIds = new Set(members.map((m) => m.user_id));
  const inviteViews: TeamInviteView[] = invites.map((inv) =>
    toInviteView(inv, {
      now,
      canManage: inv.role === "admin" ? scope.role === "owner" : true,
      roleLabel:
        inv.role === "admin"
          ? null
          : inv.client_role === "custom"
            ? (inv.access_role_name ?? "Rol personalizado")
            : inv.client_role
              ? (SYSTEM_ROLE_LABEL[inv.client_role as SystemRoleKey] ?? null)
              : null,
      superseded: superseded.has(inv.id),
      memberUserIds: memberIds,
    }),
  );

  const isOwner = scope.role === "owner";

  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-8 px-6 py-12">
      <div className="space-y-1">
        <Link href="/" className="text-sm text-muted transition-colors hover:text-foreground">
          &larr; Inicio
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Equipo de la agencia</h1>
        <p className="text-sm text-muted">
          Los administradores tienen acceso completo a la plataforma. Los miembros se limitan a un negocio
          y se gestionan en la página de equipo de cada negocio.
        </p>
      </div>

      <section className="space-y-2">
        <h2 className="text-sm font-medium uppercase tracking-wider text-muted">Dueño y administradores</h2>
        <TeamMembers
          members={adminViews}
          clients={clientOptions}
          viewer={{ agency: true, isOwner: scope.role === "owner", canManageMembers: false, canAssignOwner: true }}
        />
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-medium uppercase tracking-wider text-muted">Invitar a un administrador</h2>
        {isOwner ? (
          <InviteForm mode="admin" />
        ) : (
          <p className="rounded-2xl border border-dashed border-line px-4 py-6 text-sm text-faint">
            Solo el dueño de la plataforma puede invitar o cambiar administradores.
          </p>
        )}
      </section>

      {inviteViews.length > 0 ? <TeamInvitations invites={inviteViews} /> : null}
    </main>
  );
}
