"use client";

import { useState } from "react";
import { copyInvitationLinkAction, renewInvitationAction, resendInvitationAction, revokeInvitationAction } from "@/lib/inviteActions";
import { safeAction } from "@/components/ui/module/safeAction";
import { Alert, Button } from "@/components/ui/controls";
import { ConfirmLayer } from "@/components/ui/module/ConfirmLayer";

/**
 * INV-1 — the pieces every invitation surface shares (client «Usuarios y accesos», the
 * agency team page, the invite editors): the link panel with «Copiar enlace», and the
 * copy / resend / renew / revoke operations with their feedback. The server re-checks
 * permissions on every call; these only call and show.
 */

/** What an operation left to show: the link, the email line, a notice — or an error. */
export type InviteFeedback =
  | { kind: "link"; acceptUrl: string; line?: string; tone?: "ok" | "warn"; notice?: string }
  | { kind: "info"; text: string }
  | { kind: "error"; text: string };

/** Copy to the clipboard; false when the browser refused (no permission, insecure origin…). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * The invite link — ALWAYS shown after create / renew / resend / copy, whatever happened to
 * the email — with the one line saying what happened and a «Copiar enlace» button. When the
 * clipboard is refused, the link stays selectable in the field.
 */
export function InviteLinkPanel({ feedback, onClose }: { feedback: Extract<InviteFeedback, { kind: "link" }>; onClose?: () => void }) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  return (
    <div role="status" className="flex flex-col gap-2 rounded-sch-card border border-line bg-subtle px-4 py-3 text-[0.8438rem]">
      {feedback.line ? <p className={feedback.tone === "warn" ? "font-medium text-warn" : "font-medium"}>{feedback.line}</p> : null}
      {feedback.notice ? <p className="text-muted">{feedback.notice}</p> : null}
      <label className="flex flex-col gap-1">
        <span className="text-[0.75rem] text-muted">Enlace de invitación (vence en 7 días, solo sirve para el correo invitado)</span>
        <input
          readOnly
          value={feedback.acceptUrl}
          onFocus={(e) => e.currentTarget.select()}
          className="u-mono w-full rounded-sch-control border border-line bg-background px-2.5 py-1.5 text-[0.75rem] text-foreground"
          aria-label="Enlace de invitación"
        />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          onClick={async () => setCopied((await copyText(feedback.acceptUrl)) ? "yes" : "no")}
        >
          Copiar enlace
        </Button>
        {onClose ? <Button onClick={onClose}>Listo</Button> : null}
        <span aria-live="polite" className="text-[0.75rem] text-muted">
          {copied === "yes" ? "Enlace copiado." : copied === "no" ? "No se pudo copiar: selecciona el enlace y cópialo a mano." : ""}
        </span>
      </div>
    </div>
  );
}

/** Feedback for create / renew / resend results (all return the same shape on success). */
export function feedbackOf(r: { ok: true; acceptUrl: string; delivery: { status: string; line: string }; notice?: string } | { ok: false; error: string }): InviteFeedback {
  if (!r.ok) return { kind: "error", text: r.error };
  return { kind: "link", acceptUrl: r.acceptUrl, line: r.delivery.line, tone: r.delivery.status === "sent" ? "ok" : "warn", notice: r.notice };
}

/** The four operations, each tracking its own busy state and leaving one feedback behind. */
export function useInviteOps(onChanged: () => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<InviteFeedback | null>(null);
  const run = async (key: string, fn: () => Promise<InviteFeedback>) => {
    setBusy(key);
    setFeedback(null);
    const fb = await fn();
    setFeedback(fb);
    setBusy(null);
    return fb;
  };
  return {
    busy,
    feedback,
    clear: () => setFeedback(null),
    copy: (id: string) =>
      run(`copy:${id}`, async () => {
        const r = await safeAction(() => copyInvitationLinkAction(id));
        if (!r.ok) return { kind: "error", text: r.error };
        const copied = await copyText(r.acceptUrl);
        if (r.notice) onChanged();
        return { kind: "link", acceptUrl: r.acceptUrl, line: copied ? "Enlace copiado." : "Copia el enlace:", notice: r.notice };
      }),
    resend: (id: string) =>
      run(`resend:${id}`, async () => {
        const r = await safeAction(() => resendInvitationAction(id));
        onChanged();
        return feedbackOf(r);
      }),
    renew: (id: string) =>
      run(`renew:${id}`, async () => {
        const r = await safeAction(() => renewInvitationAction(id));
        if (r.ok) onChanged();
        return feedbackOf(r);
      }),
    revoke: (id: string) =>
      run(`revoke:${id}`, async () => {
        const r = await safeAction(() => revokeInvitationAction(id));
        if (!r.ok) return { kind: "error", text: r.error ?? "No se pudo revocar la invitación." };
        onChanged();
        return { kind: "info", text: "Invitación revocada. Su enlace ya no funciona." };
      }),
  };
}

/** The existing invitation that blocks a new one (from createInvitationAction's `conflict`). */
export interface InviteConflict {
  invitationId: string;
  reason: "email" | "staff";
  email: string;
  message: string;
  manageable: boolean;
}

/**
 * Re-inviting someone who already has a pending invitation never dead-ends: say since when
 * and as what, and offer Copiar enlace · Reenviar correo · Revocar y crear nueva (the last
 * one confirms, then revokes the old link and creates the new invitation — with the role
 * chosen in the form — in one server transaction).
 */
export function InviteConflictPanel({
  conflict,
  onReplace,
  replacing,
  onChanged,
}: {
  conflict: InviteConflict;
  onReplace: () => void;
  replacing: boolean;
  onChanged: () => void;
}) {
  const ops = useInviteOps(onChanged);
  const [confirm, setConfirm] = useState(false);
  return (
    <div role="status" className="flex flex-col gap-2.5 rounded-sch-card border border-warn/40 bg-warn-soft px-4 py-3 text-[0.8438rem]">
      <p className="font-medium text-warn">{conflict.message}</p>
      {conflict.manageable ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => ops.copy(conflict.invitationId)} loading={ops.busy?.startsWith("copy:")} loadingLabel="Copiando…">
            Copiar enlace
          </Button>
          <Button size="sm" onClick={() => ops.resend(conflict.invitationId)} loading={ops.busy?.startsWith("resend:")} loadingLabel="Enviando…">
            Reenviar correo
          </Button>
          <Button size="sm" variant="destructive" onClick={() => setConfirm(true)} loading={replacing} loadingLabel="Creando…">
            Revocar y crear nueva
          </Button>
        </div>
      ) : null}
      <InviteFeedbackView feedback={ops.feedback} onClose={ops.clear} />
      {confirm ? (
        <ConfirmLayer
          id="invite-replace"
          title={`¿Revocar la invitación pendiente de ${conflict.email} y crear una nueva?`}
          body="El enlace anterior deja de funcionar en el acto. La nueva invitación usa el correo y el rol de este formulario."
          confirmLabel="Revocar y crear nueva"
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            onReplace();
          }}
        />
      ) : null}
    </div>
  );
}

/** Renders whatever feedback an operation left (link panel, info, or error). */
export function InviteFeedbackView({ feedback, onClose }: { feedback: InviteFeedback | null; onClose?: () => void }) {
  if (!feedback) return null;
  if (feedback.kind === "link") return <InviteLinkPanel feedback={feedback} onClose={onClose} />;
  if (feedback.kind === "error") return <Alert>{feedback.text}</Alert>;
  return (
    <p role="status" className="rounded-sch-control bg-subtle px-3.5 py-2.5 text-[0.8125rem] text-muted">
      {feedback.text}
    </p>
  );
}
