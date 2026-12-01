"use client";

import { useState } from "react";
import type { PersonFichaView, PersonSectionKey } from "@/lib/ficha/model";
import { PERSON_RECORD_COLUMNS, PERSON_SECTION_ORDER } from "@/lib/ficha/rules";
import { FichaConfirm, FichaFooter, type OverflowItem } from "./FichaShell";
import { PersonHeader } from "./PersonHeader";
import { contactOverflow, personSection, type PersonSectionSlots } from "./PersonFicha";
import type { FichaIntent, FichaIntentHandler } from "./sections";

/**
 * THE FULL CONTACT PAGE (ux-3 D) — the person's ficha laid out for a page, not a third design: the
 * same identity header (avatar, name, ONE identity line, the shared chips, the quick actions), the
 * same footer actions («Editar contacto», «Más acciones») and the same section components.
 *
 *   desktop (lg+)  two columns of hairline-divided sections: what is happening (Próxima cita,
 *                  Venta, Últimos mensajes, Actividad) and who the person is (Visitas, Citas, Notas,
 *                  Etiquetas, Datos del negocio, Mensajería, Detalles técnicos);
 *   phone          ONE column in PERSON_SECTION_ORDER.record.
 *
 * One DOM order for both: below lg the two column boxes are `display: contents`, so their sections
 * become items of one flex column and take the phone order from `order`; from lg the columns are
 * boxes again (where `order` does nothing). Every permission rule was applied on the server
 * (lib/ficha/build) — a section the viewer may not see arrives as null and is not drawn.
 */
export function PersonRecord({
  view,
  onIntent,
  slots = {},
  message = null,
}: {
  view: PersonFichaView;
  onIntent?: FichaIntentHandler;
  /** What only the host can provide: the timeline, the origin editor. */
  slots?: PersonSectionSlots;
  /** One status line under the header (an action the server refused). */
  message?: { tone: "neutral" | "warn"; text: string } | null;
}) {
  const [confirming, setConfirming] = useState<OverflowItem | null>(null);
  const emit = (i: FichaIntent) => void onIntent?.(i);
  const phoneOrder = PERSON_SECTION_ORDER.record;

  const column = (keys: readonly PersonSectionKey[]) =>
    keys.map((key) => {
      const node = personSection(view, key, onIntent, slots);
      return node ? (
        <div key={key} className="@container max-lg:border-t max-lg:border-line-soft" style={{ order: phoneOrder.indexOf(key) }} data-record-section={key}>
          {node}
        </div>
      ) : null;
    });

  const overflow = contactOverflow(view, emit);
  const hasFooter = view.canEditContact || overflow.length > 0;

  return (
    <div className="flex flex-col gap-4" data-ficha-record>
      <header className="@container rounded-xl border border-line bg-surface px-5 py-4 shadow-[var(--shadow-card)]">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between lg:gap-6">
          <div className="min-w-0 lg:max-w-[38rem] lg:flex-1">
            <PersonHeader identity={view.identity} actions={view.actions} as="h1" reserveClose={false} />
          </div>
          {hasFooter ? (
            <div className="shrink-0 lg:pt-0.5" data-ficha-footer>
              <FichaFooter
                secondary={view.canEditContact ? { label: "Editar contacto", onClick: () => emit({ type: "edit_contact" }) } : null}
                overflow={overflow}
                onConfirmRequest={setConfirming}
              />
            </div>
          ) : null}
        </div>
        {message ? (
          <p role="status" className={`mt-3 text-[0.8125rem] leading-5 ${message.tone === "warn" ? "text-warn" : "text-muted"}`} data-ficha-message>
            {message.text}
          </p>
        ) : null}
      </header>

      <div className="flex flex-col overflow-hidden rounded-xl border border-line border-t-0 bg-surface max-lg:shadow-[var(--shadow-card)] lg:grid lg:grid-cols-[minmax(0,1fr)_22.5rem] lg:items-start lg:gap-4 lg:overflow-visible lg:rounded-none lg:border-0 lg:bg-transparent">
        <div className="max-lg:contents lg:flex lg:min-w-0 lg:flex-col lg:divide-y lg:divide-line-soft lg:overflow-hidden lg:rounded-xl lg:border lg:border-line lg:bg-surface lg:shadow-[var(--shadow-card)]" data-record-column="main">
          {column(PERSON_RECORD_COLUMNS.main)}
        </div>
        <div className="max-lg:contents lg:flex lg:min-w-0 lg:flex-col lg:divide-y lg:divide-line-soft lg:overflow-hidden lg:rounded-xl lg:border lg:border-line lg:bg-surface lg:shadow-[var(--shadow-card)]" data-record-column="side">
          {column(PERSON_RECORD_COLUMNS.side)}
        </div>
      </div>

      {confirming?.confirm ? (
        <div className="fixed inset-0 z-50">
          <FichaConfirm
            copy={confirming.confirm}
            onCancel={() => setConfirming(null)}
            onConfirm={() => {
              confirming.onSelect();
              setConfirming(null);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

