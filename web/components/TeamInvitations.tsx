"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { ConfirmLayer } from "@/components/ui/module/ConfirmLayer";
import { Button } from "@/components/ui/controls";
import { InviteFeedbackView, useInviteOps } from "@/components/team/InviteActions";

/** One invitation as the team lists show it (built on the server: lib/inviteViews.ts). */
export interface TeamInviteView {
  id: string;
  email: string;
  role: "admin" | "member";
  clientId?: string | null;
  clientName: string | null;
  clientRole: "owner" | "setter" | "staff" | "custom" | null;
  accessRoleId?: string | null;
  roleLabel?: string | null;
  /** Server-computed: may the viewer copy / resend / revoke / renew it? */
  canManage?: boolean;
  /** Kept for older callers — same as canManage. */
  canRevoke?: boolean;
  schedulingSiteId?: string | null;
  schedulingSiteName: string | null;
  schedulingStaffId?: string | null;
  schedulingStaffName: string | null;
  status: "pending" | "accepted" | "revoked" | "expired";
  /** The status that tells the truth: a pending invite past its expiry is «expired». */
  state?: "pending" | "accepted" | "revoked" | "expired";
  sentLabel: string;
  expiryLabel: string;
  invitedByEmail: string | null;
  /** A pending invite past its expiry — shown as expired (renew, not revoke). */
  isExpired: boolean;
  /** «Correo enviado» / «No se envió (motivo)» / «Correo no configurado» / «Sin registro de correo». */
  emailLabel?: string;
  emailTone?: "ok" | "warn" | "muted";
  emailAtLabel?: string | null;
  emailCount?: number;
  revokedLabel?: string | null;
  acceptedLabel?: string | null;
  /** The member it became (when still a member) — «Aceptada» links to it. */
  acceptedUserId?: string | null;
  hasStoredLink?: boolean;
  /** A newer invitation exists for this email: history only. */
  superseded?: boolean;
}

export const INVITE_STATE_LABEL: Record<string, string> = {
  pending: "Pendiente",
  expired: "Vencida",
  accepted: "Aceptada",
  revoked: "Revocada",
};
export const INVITE_STATE_TONE: Record<string, string> = {
  pending: "bg-warn-soft text-warn",
  expired: "bg-chip text-muted",
  accepted: "bg-success/15 text-success",
  revoked: "bg-chip text-muted",
};
export const EMAIL_TONE: Record<string, string> = { ok: "text-success", warn: "text-warn", muted: "text-faint" };

export const stateOf = (i: TeamInviteView) => i.state ?? (i.status === "pending" && i.isExpired ? "expired" : i.status);

function roleLabel(inv: TeamInviteView): string {
  if (inv.role === "admin") return "Administrador de la agencia";
  const business = inv.clientName ?? "—";
  if (inv.clientRole === "staff") return `${inv.roleLabel ?? "Profesional"} · ${inv.schedulingStaffName ?? "—"} · ${business}`;
  return `${inv.roleLabel ?? "Miembro"} · ${business}`;
}

/** Where an accepted invitation's member is managed. */
function memberHref(inv: TeamInviteView): string {
  return inv.role === "member" && inv.clientId ? `/clients/${inv.clientId}/team?q=${encodeURIComponent(inv.email)}` : "/settings/team";
}

/**
 * The agency's list of EVERY invitation of the workspace (admin and business invitations):
 * person, role, status, invited by, sent at, the last email result, expiry — and the
 * actions (Copiar enlace · Reenviar correo · Revocar, or Renovar for an expired one).
 */
export function TeamInvitations({ invites }: { invites: TeamInviteView[] }) {
  const actionable = invites.filter((i) => !i.superseded && (stateOf(i) === "pending" || stateOf(i) === "expired"));
  const past = invites.filter((i) => !actionable.includes(i));

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <h2 className="text-sm font-medium uppercase tracking-wider text-muted">Invitaciones pendientes y vencidas</h2>
        {actionable.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-line px-4 py-8 text-center text-sm text-faint">No hay invitaciones pendientes.</p>
        ) : (
          <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
            {actionable.map((inv) => (
              <InviteRow key={inv.id} invite={inv} />
            ))}
          </ul>
        )}
      </div>

      {past.length > 0 ? (
        <details className="group">
          <summary className="cursor-pointer list-none text-xs font-medium uppercase tracking-wider text-faint hover:text-muted">Historial ({past.length})</summary>
          <ul className="mt-2 divide-y divide-line overflow-hidden rounded-2xl border border-line">
            {past.map((inv) => (
              <InviteRow key={inv.id} invite={inv} />
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

function InviteRow({ invite }: { invite: TeamInviteView }) {
  const router = useRouter();
  const ops = useInviteOps(() => router.refresh());
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const state = stateOf(invite);
  const manage = invite.canManage ?? invite.canRevoke ?? false;
  const live = state === "pending" && !invite.superseded;

  return (
    <li className="flex flex-col gap-1.5 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <span className="truncate font-medium">{invite.email}</span>
          <span className="ml-2 text-xs text-faint">{roleLabel(invite)}</span>
        </div>
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${INVITE_STATE_TONE[state]}`}>{INVITE_STATE_LABEL[state] ?? state}</span>
      </div>
      <p className="text-xs text-faint">
        {invite.invitedByEmail ? `Invitó ${invite.invitedByEmail} · ` : ""}enviada el {invite.sentLabel} ·{" "}
        {state === "accepted" ? `aceptada el ${invite.acceptedLabel ?? "—"}` : state === "revoked" ? `revocada el ${invite.revokedLabel ?? "—"}` : `${state === "expired" ? "venció" : "vence"} el ${invite.expiryLabel}`}
      </p>
      {invite.emailLabel ? (
        <p className={`text-xs ${EMAIL_TONE[invite.emailTone ?? "muted"]}`}>
          Último correo: {invite.emailLabel}
          {invite.emailAtLabel ? ` · ${invite.emailAtLabel}` : ""}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {manage && live ? (
          <>
            <Button size="sm" onClick={() => ops.copy(invite.id)} loading={ops.busy === `copy:${invite.id}`} loadingLabel="Copiando…">
              Copiar enlace
            </Button>
            <Button size="sm" onClick={() => ops.resend(invite.id)} loading={ops.busy === `resend:${invite.id}`} loadingLabel="Enviando…">
              Reenviar correo
            </Button>
            <Button size="sm" variant="destructive" onClick={() => setConfirmRevoke(true)} disabled={Boolean(ops.busy)}>
              Revocar
            </Button>
          </>
        ) : null}
        {manage && state === "expired" && !invite.superseded ? (
          <Button size="sm" variant="primary" onClick={() => ops.renew(invite.id)} loading={ops.busy === `renew:${invite.id}`} loadingLabel="Renovando…">
            Renovar
          </Button>
        ) : null}
        {state === "accepted" && invite.acceptedUserId ? (
          <Link href={memberHref(invite)} className="text-xs text-muted underline underline-offset-2 hover:text-foreground">
            Ver cuenta
          </Link>
        ) : null}
      </div>
      <InviteFeedbackView feedback={ops.feedback} onClose={ops.clear} />
      {confirmRevoke ? (
        <ConfirmLayer
          id={`invite-revoke-${invite.id}`}
          title={`¿Revocar la invitación a ${invite.email}?`}
          body="El enlace deja de funcionar en el acto. Puedes volver a invitar a esa persona cuando quieras."
          confirmLabel="Revocar"
          onCancel={() => setConfirmRevoke(false)}
          onConfirm={() => {
            setConfirmRevoke(false);
            void ops.revoke(invite.id);
          }}
        />
      ) : null}
    </li>
  );
}
