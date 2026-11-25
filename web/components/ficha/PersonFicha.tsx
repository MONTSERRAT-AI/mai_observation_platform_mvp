"use client";

import { useState, type ReactNode } from "react";
import type { PersonFichaView, PersonSectionKey } from "@/lib/ficha/model";
import { fichaHref, PERSON_SECTION_ORDER } from "@/lib/ficha/rules";
import { FichaConfirm, FichaFooter, FichaShell, FichaTechnical, type OverflowItem } from "./FichaShell";
import { PersonHeader } from "./PersonHeader";
import {
  FichaBusinessData,
  FichaCitas,
  FichaConsent,
  FichaMessages,
  FichaNextAppointment,
  FichaNotes,
  FichaSale,
  FichaTags,
  FichaVisits,
  type FichaIntent,
} from "./sections";

/**
 * A person's ficha. The context (where it was opened) picks the ORDER of the shared sections
 * (lib/ficha/rules PERSON_SECTION_ORDER); the design never changes. Sections the viewer may not
 * see arrive as null from the builder and are simply not drawn.
 */

/** The person's sections in the context's order — also used inside the appointment ficha. */
export function PersonSections({ view, onIntent, exclude = [] }: { view: PersonFichaView; onIntent?: (i: FichaIntent) => void; exclude?: PersonSectionKey[] }) {
  const out: ReactNode[] = [];
  for (const key of PERSON_SECTION_ORDER[view.context]) {
    if (exclude.includes(key)) continue;
    const node = section(view, key, onIntent);
    if (node) out.push(<div key={key}>{node}</div>);
  }
  return <>{out}</>;
}

function section(view: PersonFichaView, key: PersonSectionKey, onIntent?: (i: FichaIntent) => void): ReactNode {
  switch (key) {
    case "next":
      return view.schedulingVisible ? <FichaNextAppointment next={view.next} /> : null;
    case "visits":
      return view.visits ? <FichaVisits visits={view.visits} /> : null;
    case "appointments":
      return view.appointments ? (
        <FichaCitas
          upcoming={view.appointments.upcoming}
          past={view.appointments.past}
          total={view.appointments.total}
          allHref={view.identity.contactId ? fichaHref.record(view.clientId, view.identity.contactId) : null}
        />
      ) : null;
    case "sale":
      return view.sale ? <FichaSale sale={view.sale} /> : null;
    case "messages":
      return view.messages ? <FichaMessages items={view.messages.items} href={view.messages.href} /> : null;
    case "notes":
      return view.notes ? <FichaNotes items={view.notes.items} total={view.notes.total} canAdd={view.notes.canAdd} onIntent={onIntent} /> : null;
    case "tags":
      return view.tags ? <FichaTags items={view.tags.items} canEdit={view.tags.canEdit} onIntent={onIntent} /> : null;
    case "businessData":
      return view.businessData ? <FichaBusinessData fields={view.businessData} /> : null;
    case "consent":
      return view.consent ? <FichaConsent consent={view.consent} onIntent={onIntent} /> : null;
    case "technical":
      return view.technical ? <FichaTechnical items={view.technical} /> : null;
  }
}

export function PersonFicha({
  view,
  presentation = "drawer",
  onClose,
  onIntent,
}: {
  view: PersonFichaView;
  presentation?: "drawer" | "embedded";
  onClose?: () => void;
  onIntent?: (i: FichaIntent) => void;
}) {
  const [confirming, setConfirming] = useState<OverflowItem | null>(null);
  const emit = (i: FichaIntent) => onIntent?.(i);

  // The footer by context: Pipeline carries the sale's actions; Contactos the edit; Inbox none.
  let footer: ReactNode = null;
  if (view.context === "pipeline" && view.sale) {
    const a = view.sale.actions;
    const overflow: OverflowItem[] = [];
    if (a.unqualify) overflow.push({ key: "unqualify", label: "Quitar calificación", onSelect: () => emit({ type: "sale", action: "unqualify" }) });
    if (a.reopen) overflow.push({ key: "reopen", label: "Reabrir venta", onSelect: () => emit({ type: "sale", action: "reopen" }) });
    footer = (
      <FichaFooter
        primary={a.qualify ? { label: "Calificar", onClick: () => emit({ type: "sale", action: "qualify" }) } : null}
        secondary={a.lose ? { label: "Marcar perdida", onClick: () => emit({ type: "sale", action: "lose" }) } : null}
        overflow={overflow}
      />
    );
  } else if (view.context === "contactos" && view.canEditContact) {
    footer = <FichaFooter secondary={{ label: "Editar contacto", onClick: () => emit({ type: "edit_contact" }) }} />;
  }

  return (
    <FichaShell
      label={`Ficha de ${view.identity.name}`}
      presentation={presentation}
      onClose={onClose}
      header={<PersonHeader identity={view.identity} actions={view.actions} reserveClose={!!onClose} />}
      footer={footer}
      overlay={
        confirming?.confirm ? (
          <FichaConfirm
            copy={confirming.confirm}
            onCancel={() => setConfirming(null)}
            onConfirm={() => {
              confirming.onSelect();
              setConfirming(null);
            }}
          />
        ) : null
      }
    >
      <PersonSections view={view} onIntent={onIntent} />
    </FichaShell>
  );
}
