"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { createInvitationAction } from "@/lib/inviteActions";
import { safeAction } from "@/components/ui/module/safeAction";
import { Alert } from "@/components/ui/controls";
import { InviteConflictPanel, InviteFeedbackView, feedbackOf, type InviteConflict, type InviteFeedback } from "@/components/team/InviteActions";

type InviteFormProps =
  | { mode: "admin" }
  | {
      mode: "member";
      clientId: string;
      clientName: string;
      sites: Array<{
        id: string;
        name: string;
        staff: Array<{ id: string; name: string }>;
      }>;
      /** The AGENCY may add another Owner; a Client Owner may not (setter/staff only). */
      canInviteOwner?: boolean;
    };

type ClientRole = "owner" | "setter" | "staff";

const ROLE_HINT: Record<ClientRole, string> = {
  owner: "Dueño — control total de este negocio (personas, configuración, todo).",
  setter: "Recepción — chats, contactos y agenda.",
  staff: "Profesional — solo su propia agenda. Sin contactos ni bandeja.",
};

/**
 * Invite form, scoped by SURFACE and by what the ACTOR may grant (the server re-checks
 * both, so nothing here can be spoofed):
 *  - mode="admin"  (Hub) → invites a tenant-wide ADMIN; no client. Owner-only surface.
 *  - mode="member" (per-client Team) → invites a person of the CONTEXT client with a
 *    CLIENT ROLE. The "Owner" option appears only when `canInviteOwner` (the agency).
 * INV-1: the result ALWAYS shows the invite link with «Copiar enlace» and one line about the
 * email; an existing pending invitation for the same person shows its actions instead of
 * an error.
 */
export function InviteForm(props: InviteFormProps) {
  const router = useRouter();
  const canInviteOwner = props.mode === "member" && props.canInviteOwner === true;
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<InviteFeedback | null>(null);
  const [conflict, setConflict] = useState<InviteConflict | null>(null);
  const [role, setRole] = useState<ClientRole>("setter");
  const [siteId, setSiteId] = useState(props.mode === "member" ? (props.sites[0]?.id ?? "") : "");
  const selectedSite = props.mode === "member" ? props.sites.find((site) => site.id === siteId) : null;
  const [staffId, setStaffId] = useState(props.mode === "member" ? (props.sites[0]?.staff[0]?.id ?? "") : "");

  function changeSite(nextSiteId: string) {
    setSiteId(nextSiteId);
    if (props.mode === "member") {
      setStaffId(props.sites.find((site) => site.id === nextSiteId)?.staff[0]?.id ?? "");
    }
  }

  async function send(replaceInvitationId?: string) {
    setBusy(true);
    setFeedback(null);
    const res = await safeAction(() =>
      createInvitationAction(
        props.mode === "admin"
          ? { email, role: "admin", replaceInvitationId }
          : {
              email,
              role: "member",
              memberClientId: props.clientId,
              clientRole: role,
              schedulingSiteId: role === "staff" ? siteId : null,
              schedulingStaffId: role === "staff" ? staffId : null,
              replaceInvitationId,
            },
      ),
    );
    setBusy(false);
    if (!res.ok && "conflict" in res && res.conflict) {
      setConflict(res.conflict);
      return;
    }
    setConflict(null);
    setFeedback(feedbackOf(res));
    if (res.ok) {
      setEmail("");
      router.refresh();
    }
  }

  const hint = props.mode === "admin" ? "Tendrá acceso completo a la plataforma." : ROLE_HINT[role];

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-5"
    >
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted">Correo</span>
        <input
          type="email"
          required
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setConflict(null);
          }}
          placeholder="companero@ejemplo.com"
          className="rounded-lg border border-line bg-transparent px-3 py-2 outline-none transition-colors focus:border-line-strong"
        />
      </label>
      {props.mode === "member" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Rol</span>
            <select
              value={role}
              onChange={(event) => setRole(event.target.value as ClientRole)}
              className="rounded-lg border border-line bg-card px-3 py-2 outline-none focus:border-line-strong"
            >
              {canInviteOwner ? <option value="owner">Dueño</option> : null}
              <option value="setter">Recepción</option>
              <option value="staff">Profesional</option>
            </select>
          </label>
          {role === "staff" ? (
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Sede</span>
              <select
                required
                value={siteId}
                onChange={(event) => changeSite(event.target.value)}
                className="rounded-lg border border-line bg-card px-3 py-2 outline-none focus:border-line-strong"
              >
                {props.sites.map((site) => (
                  <option key={site.id} value={site.id}>
                    {site.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {role === "staff" ? (
            <label className="flex flex-col gap-1 text-sm sm:col-span-2">
              <span className="text-muted">Perfil de profesional</span>
              <select
                required
                value={staffId}
                onChange={(event) => setStaffId(event.target.value)}
                className="rounded-lg border border-line bg-card px-3 py-2 outline-none focus:border-line-strong"
              >
                {(selectedSite?.staff ?? []).map((staff) => (
                  <option key={staff.id} value={staff.id}>
                    {staff.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
      ) : null}
      <p className="text-xs text-faint">{hint}</p>

      <button
        type="submit"
        disabled={busy || (props.mode === "member" && role === "staff" && (!siteId || !staffId))}
        className="self-start rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
      >
        {busy ? "Enviando…" : props.mode === "admin" ? "Enviar invitación de administrador" : "Enviar invitación"}
      </button>

      {conflict ? (
        <InviteConflictPanel conflict={conflict} replacing={busy} onReplace={() => void send(conflict.invitationId)} onChanged={() => router.refresh()} />
      ) : null}
      {feedback?.kind === "error" ? <Alert>{feedback.text}</Alert> : <InviteFeedbackView feedback={feedback} onClose={() => setFeedback(null)} />}
    </form>
  );
}
