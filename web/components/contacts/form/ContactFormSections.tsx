"use client";

import { consentProvenance } from "@/lib/contactForm";
import { CUSTOMER_TYPE_HELP } from "@/lib/contactLabels";
import { CheckRow, Field } from "./formPrimitives";

/**
 * The two sections both forms share verbatim — the "mismo esqueleto" requirement made
 * literal, so create and edit cannot drift. (§5 retired Dueño and No contactar, so neither
 * section offers a control for them any more.)
 */

export function AssignmentSection() {
  return (
    <>
      {/* §7 (G-01): the stage lifecycle is no longer hand-edited — the "Tipo de cliente" is DERIVED
          from the contact's visits. The explainer stands in for the old manual control. (§5 removed
          the "Dueño del contacto" picker — Dueño was retired.) */}
      <Field label="Tipo de cliente">
        <p className="text-[0.8125rem] leading-snug text-muted">{CUSTOMER_TYPE_HELP}</p>
      </Field>
    </>
  );
}

export function CommunicationSection({
  consent,
  onConsentChange,
  consentUpdatedAt,
  consentSource,
}: {
  consent: string;
  /** Receives the BOX state, not a consent value: mapping "unchecked" onto a stored
   *  value is the container's call (see setConsent — unchecking must not manufacture an
   *  explicit `opted_out` the customer never gave). */
  onConsentChange: (optedIn: boolean) => void;
  /** Provenance, shown only when consent is actually on record. */
  consentUpdatedAt?: string | null;
  consentSource?: string | null;
}) {
  const provenance = consentProvenance(consent, consentUpdatedAt ?? null, consentSource ?? null);

  return (
    <>
      {/* §3: "Canal preferido" is DERIVED (shown read-only in the record), not a control here.
          §5: "No contactar" was retired (no sender ever honoured it). */}
      {/* Consent is OFF by default and stays a plain opt-in box. `unknown` and `opted_out` both read
          as unchecked — the difference between "never asked" and "said no" is preserved in the stored
          value, but the operator's control here is binary, and checking it is the only thing that
          records an opt-in. */}
      <CheckRow
        checked={consent === "opted_in"}
        onChange={onConsentChange}
        label="Tiene consentimiento para recibir mensajes"
        note={provenance ?? "Requerido para escribirle por WhatsApp"}
      />
    </>
  );
}
