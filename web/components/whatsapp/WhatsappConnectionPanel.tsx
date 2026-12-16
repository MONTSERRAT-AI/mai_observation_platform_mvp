"use client";

/**
 * saas-2.4 — «Conexión de WhatsApp». The view is decided on the SERVER (src/connections/whatsapp.ts →
 * ConnectionPageView), so the Dueño's payload never holds a staff field:
 *  - owner → OwnerConnectionView: one plain-Spanish status card + help.
 *  - staff → StaffConnectionView: the stepper (Datos de Meta → Comprobaciones → Prueba de envío →
 *    Conectada) + history.
 */
import type { ConnectionPageView } from "@worker/connections/types.js";
import type { AnsweredBy, AssistantSwitchView } from "@worker/assistant/types.js";
import { OwnerConnectionView } from "./OwnerConnectionView";
import { StaffConnectionView } from "./StaffConnectionView";

export function WhatsappConnectionPanel({ clientId, timeZone, initial, support, inboxHref, assistant = null, answeredBy = "bot" }: {
  clientId: string;
  timeZone: string;
  initial: ConnectionPageView;
  /** MAI's support WhatsApp (digits) for the Dueño's «Escribir al equipo de MAI»; null = not configured. */
  support: string | null;
  inboxHref: string | null;
  /** saas-2.6 — «Quién responde el WhatsApp»; built only for MAI staff, null for the Dueño. */
  assistant?: AssistantSwitchView | null;
  /** saas-ES — who answers the customers, so the Dueño reads what really happens. */
  answeredBy?: AnsweredBy;
}) {
  if (initial.viewer === "owner") {
    return <OwnerConnectionView clientId={clientId} signup={initial.signup} signupResume={initial.signupResume} connections={initial.connections} support={support} inboxHref={inboxHref} timeZone={timeZone} answeredBy={answeredBy} />;
  }
  return <StaffConnectionView clientId={clientId} initial={initial.connections} configured={initial.configured} missingVariables={initial.missingVariables} timeZone={timeZone} assistant={assistant} />;
}
