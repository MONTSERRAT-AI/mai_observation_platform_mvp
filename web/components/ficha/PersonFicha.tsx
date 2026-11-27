"use client";

import { useState, type ReactNode } from "react";
import type { PersonFichaView, PersonIdentity, PersonSectionKey, TechItem } from "@/lib/ficha/model";
import { fichaHref, PERSON_SECTION_ORDER } from "@/lib/ficha/rules";
import { FICHA_PRIMARY_CLS, FichaConfirm, FichaFooter, FichaSection, FichaShell, FichaTechnical, type OverflowItem } from "./FichaShell";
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
  type FichaIntentHandler,
} from "./sections";

/**
 * A person's ficha. The context (where it was opened) picks the ORDER of the shared sections
 * (lib/ficha/rules PERSON_SECTION_ORDER); the design never changes. Sections the viewer may not
 * see arrive as null from the builder and are simply not drawn.
 */

/** What only the HOST of a full page can provide, drawn inside the shared section frame. */
export interface PersonSectionSlots {
  /** «Actividad»: the contact's timeline. */
  activity?: ReactNode;
  /** «Origen»: the editor that assigns an unclassified origin (campaigns.manage). */
  originEditor?: ReactNode;
}

/** The person's sections in the context's order — also used inside the appointment ficha. */
export function PersonSections({ view, onIntent, exclude = [] }: { view: PersonFichaView; onIntent?: FichaIntentHandler; exclude?: PersonSectionKey[] }) {
  const out: ReactNode[] = [];
  for (const key of PERSON_SECTION_ORDER[view.context]) {
    if (exclude.includes(key)) continue;
    const node = personSection(view, key, onIntent);
    if (node) out.push(<div key={key}>{node}</div>);
  }
  return <>{out}</>;
}

/** ONE section of a person, by key — the same component on every surface (null = not drawn). */
export function personSection(view: PersonFichaView, key: PersonSectionKey, onIntent?: FichaIntentHandler, slots: PersonSectionSlots = {}): ReactNode {
  switch (key) {
    case "activity":
      return slots.activity ? (
        <FichaSection title="Actividad" testId="activity">
          {slots.activity}
        </FichaSection>
      ) : null;
    case "origin":
      return slots.originEditor ? (
        <FichaSection title="Origen" testId="origin">
          {slots.originEditor}
        </FichaSection>
      ) : null;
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
          allHref={view.identity.contactId && view.context !== "record" ? fichaHref.record(view.clientId, view.identity.contactId) : null}
        />
      ) : null;
    case "sale":
      return view.sale ? <FichaSale sale={view.sale} /> : null;
    case "messages":
      return view.messages ? <FichaMessages items={view.messages.items} href={view.messages.href} /> : null;
    case "notes":
      return view.notes ? <FichaNotes items={view.notes.items} total={view.notes.total} canAdd={view.notes.canAdd} onIntent={onIntent} /> : null;
    case "tags":
      return view.tags ? <FichaTags items={view.tags.items} canEdit={view.tags.canEdit} catalogue={view.tags.catalogue} onIntent={onIntent} /> : null;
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
  message = null,
  trapPaused = false,
}: {
  view: PersonFichaView;
  presentation?: "drawer" | "embedded" | "lane";
  onClose?: () => void;
  /** The host has a modal over the ficha (FichaShell `trapPaused`). */
  trapPaused?: boolean;
  onIntent?: FichaIntentHandler;
  /** One status line over the footer (an action the server refused, «Guardando…»). */
  message?: { tone: "neutral" | "warn"; text: string } | null;
}) {
  const [confirming, setConfirming] = useState<OverflowItem | null>(null);
  const emit = (i: FichaIntent) => void onIntent?.(i);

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
  } else if (view.context === "contactos" && (view.canEditContact || view.manage)) {
    footer = (
      <FichaFooter
        secondary={view.canEditContact ? { label: "Editar contacto", onClick: () => emit({ type: "edit_contact" }) } : null}
        overflow={contactOverflow(view, emit)}
        onConfirmRequest={setConfirming}
      />
    );
  }

  return (
    <FichaShell
      label={`Ficha de ${view.identity.name}`}
      presentation={presentation}
      onClose={onClose}
      trapPaused={trapPaused}
      header={<PersonHeader identity={view.identity} actions={view.actions} reserveClose={!!onClose} />}
      footer={
        footer || message ? (
          <>
            {message ? (
              <p role="status" className={`mb-2 text-[0.8125rem] leading-5 ${message.tone === "warn" ? "text-warn" : "text-muted"}`} data-ficha-message>
                {message.text}
              </p>
            ) : null}
            {footer}
          </>
        ) : null
      }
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

/**
 * Contactos' «Más acciones» (contacts.delete only — the builder hands `manage` to nobody else):
 * for each open duplicate, «Fusionar con …» and «No es la misma persona que …»; then «Eliminar
 * contacto». Merging and deleting cannot be undone, so both ask first.
 */
export function contactOverflow(view: PersonFichaView, emit: (i: FichaIntent) => void): OverflowItem[] {
  if (!view.manage) return [];
  const me = view.identity.nameIsPlaceholder ? "este contacto" : view.identity.name;
  const out: OverflowItem[] = [];
  for (const d of view.manage.duplicates) {
    out.push({
      key: `merge-${d.candidateId}`,
      label: `Fusionar con ${d.otherName}`,
      confirm: {
        title: `¿Fusionar con ${d.otherName}?`,
        body: `Los dos contactos quedan en uno solo, con las citas, notas y conversaciones de ambos. No se puede deshacer.`,
        confirmLabel: "Fusionar",
      },
      onSelect: () => emit({ type: "merge", candidateId: d.candidateId, keepId: d.keepId, duplicateId: d.duplicateId }),
    });
    out.push({
      key: `dismiss-${d.candidateId}`,
      label: `No es la misma persona que ${d.otherName}`,
      onSelect: () => emit({ type: "dismiss_duplicate", candidateId: d.candidateId }),
    });
  }
  if (view.manage.canDelete)
    out.push({
      key: "delete",
      label: "Eliminar contacto",
      confirm: {
        title: "¿Eliminar este contacto?",
        body: `Se borra ${me} con sus notas y etiquetas. No se puede deshacer. Si tiene cobros o ventas, no se elimina: fusiónalo o archívalo.`,
        confirmLabel: "Eliminar contacto",
      },
      onSelect: () => emit({ type: "delete_contact" }),
    });
  return out;
}

/**
 * A conversation that is not linked to a contact yet (Inbox): the same identity header — what the
 * conversation can say, never a raw channel id — one line saying so, and «Vincular contacto» for a
 * viewer who may link (inbox.reply). Agency users still get «Detalles técnicos».
 */
export function UnlinkedPersonFicha({
  identity,
  technical,
  canLink,
  linking = false,
  error = null,
  onLink,
  presentation = "embedded",
  onClose,
}: {
  identity: PersonIdentity;
  technical: TechItem[] | null;
  canLink: boolean;
  linking?: boolean;
  error?: string | null;
  onLink?: () => void;
  presentation?: "drawer" | "embedded" | "lane";
  onClose?: () => void;
}) {
  return (
    <FichaShell
      label="Ficha del cliente"
      presentation={presentation}
      onClose={onClose}
      header={<PersonHeader identity={identity} actions={[]} reserveClose={!!onClose} />}
    >
      <FichaSection title="Contacto" testId="unlinked">
        <p className="text-[0.8125rem] leading-5 text-muted">Esta conversación todavía no está vinculada a un contacto.</p>
        {canLink ? (
          <button type="button" onClick={onLink} disabled={linking} className={`mt-2.5 ${FICHA_PRIMARY_CLS}`}>
            {linking ? "Vinculando…" : "Vincular contacto"}
          </button>
        ) : null}
        {error ? (
          <p role="status" className="mt-2 text-[0.8125rem] text-warn">
            {error}
          </p>
        ) : null}
      </FichaSection>
      {technical ? <FichaTechnical items={technical} /> : null}
    </FichaShell>
  );
}

/**
 * The ficha while its data is on the way, or when it could not load: the same shell (so the frame
 * does not jump when the person arrives), a quiet placeholder, and «Reintentar» on an error.
 */
export function PersonFichaLoading({
  label = "Ficha del cliente",
  presentation = "embedded",
  onClose,
  error = false,
  onRetry,
}: {
  /** The dialog's accessible name while loading (the person's name when the host knows it). */
  label?: string;
  presentation?: "drawer" | "embedded" | "lane";
  onClose?: () => void;
  error?: boolean;
  onRetry?: () => void;
}) {
  return (
    <FichaShell
      label={label}
      presentation={presentation}
      onClose={onClose}
      header={
        error ? (
          <p className="pr-9 text-[0.9375rem] font-semibold">Ficha del cliente</p>
        ) : (
          <div className="flex items-center gap-3 pr-9" aria-busy="true" aria-label="Cargando la ficha">
            <span className="size-10 shrink-0 animate-pulse rounded-full bg-chip motion-reduce:animate-none" />
            <span className="h-4 w-1/2 animate-pulse rounded bg-chip motion-reduce:animate-none" />
          </div>
        )
      }
    >
      {error ? (
        <div className="px-5 py-4" role="status">
          <p className="text-[0.8125rem] text-muted">No se pudieron cargar los datos del contacto.</p>
          {onRetry ? (
            <button
              type="button"
              onClick={onRetry}
              className="u-focus mt-2 inline-flex h-9 items-center rounded-lg border border-line-strong px-3 text-[0.8125rem] font-medium text-foreground hover:bg-subtle"
            >
              Reintentar
            </button>
          ) : null}
        </div>
      ) : (
        <div className="px-5 py-4">
          <span className="block h-20 animate-pulse rounded-lg bg-chip motion-reduce:animate-none" />
        </div>
      )}
    </FichaShell>
  );
}
