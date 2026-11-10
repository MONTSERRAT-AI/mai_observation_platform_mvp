/**
 * INV-1 — what happened to an invitation email, in words an operator understands. PURE (no
 * server-only imports) so it is unit-tested directly and shared by the actions and the lists.
 *
 * The mailer (lib/email.ts) returns { ok:false, error, code? }. `code` is the classified
 * reason; when it is absent (an older caller or a test double) the error text is classified
 * instead. Nothing here ever contains the invite link or the API key.
 */

export type EmailFailureCode = "not_configured" | "quota" | "rate_limited" | "rejected" | "unavailable";
export type DeliveryStatus = "sent" | "failed" | "not_configured";

export interface DeliveryOutcome {
  status: DeliveryStatus;
  /** Human reason (Spanish), stored per invitation and shown in the list. Null when sent. */
  reason: string | null;
}

const REASON: Record<EmailFailureCode, string> = {
  not_configured: "el envío de correos no está configurado",
  quota: "se alcanzó el límite diario de correos",
  rate_limited: "demasiados correos seguidos; inténtalo en un minuto",
  rejected: "el servicio de correo rechazó el envío",
  unavailable: "el servicio de correo no responde",
};

/** Classify a Resend HTTP failure (status + its error body). */
export function classifyResendFailure(status: number, body: string): EmailFailureCode {
  const b = body.toLowerCase();
  if (status === 429) return /quota|daily|monthly/.test(b) ? "quota" : "rate_limited";
  if (/quota/.test(b)) return "quota";
  if (status >= 500) return "unavailable";
  return "rejected";
}

/** Classify a free-text mailer error (used when no `code` came back). */
function classifyText(error: string): EmailFailureCode {
  const e = error.toLowerCase();
  if (/not configured/.test(e)) return "not_configured";
  if (/quota/.test(e)) return "quota";
  if (/http 429|rate/.test(e)) return "rate_limited";
  if (/http 5\d\d|network/.test(e)) return "unavailable";
  return "rejected";
}

/** The mailer's result → the outcome stored on the invitation. */
export function deliveryOutcome(send: { ok: true } | { ok: false; error?: string; code?: EmailFailureCode }): DeliveryOutcome {
  if (send.ok) return { status: "sent", reason: null };
  const code = send.code ?? classifyText(send.error ?? "");
  return { status: code === "not_configured" ? "not_configured" : "failed", reason: REASON[code] };
}

/** The one line shown right after creating / renewing / resending. */
export function deliveryLine(outcome: DeliveryOutcome, email: string): string {
  return outcome.status === "sent"
    ? `Enviamos el correo a ${email}.`
    : `No pudimos enviar el correo (${outcome.reason ?? "motivo desconocido"}). Copia el enlace y envíalo por WhatsApp.`;
}

/** The short label for the list's «Último correo» column. */
export function deliveryLabel(status: DeliveryStatus | null, reason: string | null): string {
  if (status === "sent") return "Correo enviado";
  if (status === "not_configured") return "Correo no configurado";
  if (status === "failed") return `No se envió${reason ? ` (${reason})` : ""}`;
  return "Sin registro de correo";
}
