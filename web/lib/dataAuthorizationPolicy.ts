import { createHash } from "node:crypto";

/**
 * PHASE 2 §4 (B-02) — the data-processing authorization the public booking page asks the visitor to
 * accept (the required checkbox). We store WHICH policy they agreed to as a SHA-256 hash of the
 * canonical policy text + version (tamper-evident), not the full text per contact. The per-client
 * wording only substitutes the business name / links to the client's privacy policy; the substance
 * — "use my personal data solely to manage this booking" — is this canonical template.
 *
 * Bump `version` AND `text` together whenever the authorization wording changes; the hash then
 * distinguishes contacts who accepted the old vs new policy.
 */
export const DATA_AUTH_POLICY = {
  version: "reservas-2026-11",
  text: "Acepto el tratamiento de mis datos personales para gestionar esta reserva (ver la política de privacidad del negocio).",
} as const;

/** The stored hash — stable for a given policy version. */
export function dataAuthorizationPolicyHash(): string {
  return createHash("sha256")
    .update(`${DATA_AUTH_POLICY.version}\n${DATA_AUTH_POLICY.text}`)
    .digest("hex");
}
