import { displayContactName } from "../lib/contactName.js";
import {
  claimEscalationAlertSlot,
  resolveEscalationRecipients,
} from "../../db/repositories/inboxSettings.js";
import { getConversationForClient } from "../../db/repositories/handoff.js";

/**
 * The mail sender the alert goes through — a PORT, not an import (saas-3.1). Today the only sender is
 * web/lib/email.ts#sendEmail: the email-safety guard pins it as THE door to Resend (a test run records
 * instead of sending), so it does not move. The web route passes it in; a separate service must pass
 * an equivalent one (same test-run guard, same staging kill switch).
 */
export type EscalationMailer = (params: { to: string; subject: string; html: string; logLink?: boolean }) => Promise<unknown>;

/**
 * PHASE 2 §1 — alert the people with inbox access when the bot escalates.
 *
 * Called AFTER a conversation actually moved bot→pending. Best-effort and self-contained: it never
 * throws, so an escalation is never blocked or failed by a mail problem. One email per escalation,
 * burst rate-limited per client (claimEscalationAlertSlot), only when the per-client toggle is on.
 * The mailer itself never sends from a test run (email.ts isTestRun). The in-app "Te esperan" count
 * reflects every escalation regardless. (saas-3.1: moved from web/lib/escalationAlert.ts.)
 */
const COOLDOWN_SECONDS = 60;

function appBaseUrl(): string {
  return process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );
}

export async function alertOnEscalation(
  params: {
    tenantId: string;
    clientId: string;
    conversationId: string;
    reasonCode?: string | null;
    detail?: string | null;
  },
  sendEmail: EscalationMailer,
): Promise<void> {
  try {
    // One email per escalation, burst-safe, and off when the client disabled alerts. This claim is the
    // single gate (enabled + cooldown) — a losing concurrent escalation simply skips the email.
    if (!(await claimEscalationAlertSlot(params.tenantId, params.clientId, COOLDOWN_SECONDS))) return;

    const recipients = await resolveEscalationRecipients(params.tenantId, params.clientId);
    if (recipients.length === 0) return;

    const conv = await getConversationForClient(params.tenantId, params.clientId, params.conversationId);
    const who = conv
      ? displayContactName({
          name: conv.contact_name,
          whatsappUsername: conv.contact_whatsapp_username,
        })
      : "Un cliente";
    const reason = (params.detail ?? "").trim() || (params.reasonCode ?? "").trim() || "El bot pidió ayuda.";
    const link = `${appBaseUrl()}/clients/${params.clientId}/inbox/${params.conversationId}`;
    const subject = `Te esperan en el inbox — ${who}`;
    const html = `
      <div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;color:#111">
        <p><strong>${escapeHtml(who)}</strong> está esperando a una persona en el inbox.</p>
        <p style="color:#444">Motivo: ${escapeHtml(reason)}</p>
        <p><a href="${link}" style="color:#2563eb">Abrir la conversación</a></p>
        <p style="color:#888;font-size:13px">Si nadie la atiende, el bot la retoma automáticamente en 24 h.</p>
      </div>`;

    // Best-effort per recipient; a single address failing never stops the others, and the whole thing
    // is wrapped so an escalation can never fail because an alert did.
    for (const r of recipients) {
      await sendEmail({ to: r.email, subject, html, logLink: false }).catch(() => undefined);
    }
  } catch {
    // swallow — escalation alerts are best-effort by contract
  }
}
