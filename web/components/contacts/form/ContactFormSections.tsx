"use client";

import { COPY, consentProvenance } from "@/lib/contactForm";
import { CUSTOMER_TYPE_HELP } from "@/lib/contactLabels";
import { CheckRow, Field, OwnerPicker, Switch, type OwnerOption } from "./formPrimitives";

/**
 * The two sections both forms share verbatim — the "mismo esqueleto" requirement made
 * literal, so create and edit cannot drift into offering different stages.
 */

export function AssignmentSection({
  owners,
  ownerId,
  onOwnerChange,
}: {
  owners: OwnerOption[];
  ownerId: string | null;
  onOwnerChange: (v: string | null) => void;
}) {
  return (
    <>
      <Field label="Dueño del contacto">
        <OwnerPicker options={owners} value={ownerId} onChange={onOwnerChange} />
      </Field>
      {/* §7 (G-01): the stage lifecycle is no longer hand-edited — the "Tipo de cliente" is DERIVED
          from the contact's visits. The explainer stands in for the old manual control. */}
      <Field label="Tipo de cliente">
        <p className="text-[0.8125rem] leading-snug text-muted">{CUSTOMER_TYPE_HELP}</p>
      </Field>
    </>
  );
}

export function CommunicationSection({
  doNotContact,
  onDoNotContactChange,
  consent,
  onConsentChange,
  consentUpdatedAt,
  consentSource,
}: {
  doNotContact: boolean;
  onDoNotContactChange: (v: boolean) => void;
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
      {/* §3: "Canal preferido" is no longer a manual control — it is DERIVED from the contact's
          bookings and shown read-only in the record. The suppression switch below is a different
          statement: not "another channel" but the suppression of all of them. */}
      <Switch
        checked={doNotContact}
        onChange={onDoNotContactChange}
        label={COPY.doNotContact}
        note={COPY.doNotContactNote}
      />

      {/* Consent is OFF by default and stays a plain opt-in box. `unknown` and
          `opted_out` both read as unchecked — the difference between "never asked" and
          "said no" is preserved in the stored value, but the operator's control here is
          binary, and checking it is the only thing that records an opt-in. */}
      <CheckRow
        checked={consent === "opted_in"}
        onChange={onConsentChange}
        label="Tiene consentimiento para recibir mensajes"
        note={provenance ?? "Requerido para escribirle por WhatsApp"}
      />
    </>
  );
}
