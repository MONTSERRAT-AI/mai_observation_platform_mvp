"use client";

import { useState } from "react";
import type { AppointmentFichaView, ApptOverflowAction, StateOptionKey } from "@/lib/ficha/model";
import { StaffLabel } from "./Avatars";
import { ApptStatusChip, FichaOriginChip, QuietChip } from "./Chips";
import { FichaConfirm, FichaFooter, FichaNotice, FichaRow, FichaRows, FichaSection, FichaShell, FichaTechnical, type FichaPresentation, type OverflowItem } from "./FichaShell";
import { PersonHeader } from "./PersonHeader";
import { PersonSections } from "./PersonFicha";
import type { FichaIntent } from "./sections";

/**
 * The appointment's ficha. From the Agenda the APPOINTMENT comes first, then the person:
 *   header        service + when + the read-only state chip
 *   state control the first thing in the body (Sin confirmar / Confirmada / Completada)
 *   Cita          fecha y hora · servicio (price by permission) · profesional (photo) · origen ·
 *                 agendada por — each editable in place, as the Agenda does today
 *   Cobro         compact; payments.view only
 *   the person    the shared identity header + quick actions, so the conversation is one click
 *                 away; then Visitas, Venta, Notas
 *   footer        one primary (confirm / complete / charge / book again); «Cancelar cita» and
 *                 «Marcar inasistencia» live in the overflow and always ask first.
 */
export function AppointmentFicha({
  view,
  presentation = "docked",
  onClose,
  onIntent,
  editor,
}: {
  view: AppointmentFichaView;
  presentation?: FichaPresentation;
  onClose?: () => void;
  onIntent?: (i: FichaIntent) => void;
  /** The in-place editor for a row (the Agenda's existing ServiceEditor / StaffEditor / time editor). */
  editor?: { row: "when" | "service" | "staff"; node: React.ReactNode } | null;
}) {
  const [confirming, setConfirming] = useState<OverflowItem | null>(null);
  const emit = (i: FichaIntent) => onIntent?.(i);
  const r = view.rows;

  const overflow: OverflowItem[] = view.overflow.map((o) => ({
    key: o.key,
    label: o.label,
    confirm: o.confirm,
    onSelect: () => emit({ type: "appointment", action: o.key satisfies ApptOverflowAction }),
  }));

  return (
    <FichaShell
      label={`Cita: ${view.service}, ${view.whenLabel}`}
      presentation={presentation}
      onClose={onClose}
      header={
        <div className={onClose ? "pr-9" : ""}>
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-[1rem] font-semibold leading-6" title={view.service}>
              {view.service}
            </h2>
            <ApptStatusChip status={view.status} label={view.statusLabel} />
          </div>
          <p className="truncate text-[0.8125rem] leading-5 text-muted" title={view.subtitle}>
            {view.subtitle}
          </p>
        </div>
      }
      footer={
        <FichaFooter
          primary={view.primary ? { label: view.primary.label, onClick: () => emit({ type: "appointment", action: view.primary!.key }) } : null}
          overflow={overflow}
          onConfirmRequest={setConfirming}
        />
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
      {view.stateOptions || view.notice ? (
        <div className="flex flex-col gap-2.5 px-5 py-3.5">
          {view.stateOptions ? <StateControl options={view.stateOptions} current={view.status} onPick={(k) => emit({ type: "appointment", action: "status", value: k })} /> : null}
          {view.notice ? <FichaNotice>{view.notice}</FichaNotice> : null}
        </div>
      ) : null}

      <FichaSection title="Cita" testId="appointment">
        <FichaRows>
          <FichaRow label="Fecha y hora" onEdit={r.when.editable ? () => emit({ type: "edit_row", row: "when" }) : undefined}>
            <span className="tabular-nums">{r.when.value}</span>
          </FichaRow>
          {editor?.row === "when" ? editor.node : null}
          <FichaRow label="Servicio" onEdit={r.service.editable ? () => emit({ type: "edit_row", row: "service" }) : undefined}>
            <span className="truncate" title={r.service.price ? `${r.service.name} · ${r.service.price}` : r.service.name}>
              {r.service.name}
              {r.service.price ? <span className="text-muted tabular-nums"> · {r.service.price}</span> : null}
            </span>
          </FichaRow>
          {editor?.row === "service" ? editor.node : null}
          <FichaRow label="Profesional" onEdit={r.staff.editable ? () => emit({ type: "edit_row", row: "staff" }) : undefined} hint={r.lockedHint}>
            {r.staff.staff ? <StaffLabel staff={r.staff.staff} /> : <span className="text-faint">Sin profesional</span>}
          </FichaRow>
          {editor?.row === "staff" ? editor.node : null}
          {r.origin ? (
            <FichaRow label="Origen">
              <FichaOriginChip origin={r.origin} />
            </FichaRow>
          ) : null}
          <FichaRow label="Agendada por">{r.bookedVia}</FichaRow>
        </FichaRows>
      </FichaSection>

      {view.payment ? (
        <FichaSection title="Cobro" testId="payment">
          {view.payment.tone === "none" ? (
            <p className="text-[0.8125rem] leading-5 text-muted">{view.payment.detail}</p>
          ) : (
            <>
              <FichaRows>
                <FichaRow label="Estado">
                  <QuietChip tone={view.payment.tone === "ok" ? "ok" : "warn"}>{view.payment.stateLabel}</QuietChip>
                  {view.payment.total ? <span className="font-semibold tabular-nums">{view.payment.total}</span> : null}
                </FichaRow>
              </FichaRows>
              {view.payment.detail ? <p className="text-[0.75rem] leading-4 text-faint">{view.payment.detail}</p> : null}
            </>
          )}
        </FichaSection>
      ) : null}

      {view.person ? (
        <>
          <section aria-label="Cliente" className="@container px-5 py-4" data-ficha-section="person">
            <PersonHeader identity={view.person.identity} actions={view.person.actions} as="h3" reserveClose={false} />
          </section>
          <PersonSections view={view.person} onIntent={onIntent} />
        </>
      ) : view.guestLabel ? (
        <FichaSection title="Cliente" testId="guest">
          <p className="text-[0.8125rem] leading-5">{view.guestLabel}</p>
          <p className="text-[0.75rem] leading-4 text-faint">Sin contacto vinculado.</p>
        </FichaSection>
      ) : null}

      {view.technical ? <FichaTechnical items={view.technical} /> : null}
    </FichaShell>
  );
}

/** The appointment's state as a segmented control — the first thing in the body. */
function StateControl({ options, current, onPick }: { options: NonNullable<AppointmentFichaView["stateOptions"]>; current: string; onPick: (k: StateOptionKey) => void }) {
  return (
    <div role="radiogroup" aria-label="Estado de la cita" className="grid grid-cols-3 gap-1 rounded-lg bg-chip p-1" data-state-control>
      {options.map((o) => {
        const selected = o.key === current;
        return (
          <button
            key={o.key}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={o.disabled && !selected}
            title={o.hint ?? undefined}
            onClick={() => (selected ? undefined : onPick(o.key))}
            className={`u-focus h-8 min-w-0 truncate rounded-md px-2 text-[0.8125rem] font-medium transition-colors motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-45 ${
              selected ? "bg-surface text-foreground shadow-[var(--shadow-card)]" : "text-muted hover:text-foreground"
            }`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
