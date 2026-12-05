"use client";

import { serviceColorClass } from "@/lib/serviceColor";
import { useState, type ReactNode } from "react";
import type { AppointmentFichaView, ApptOverflowAction, StateOptionKey } from "@/lib/ficha/model";
import { StaffLabel } from "./Avatars";
import { ApptStatusChip, FichaOriginChip, QuietChip } from "./Chips";
import { FichaConfirm, FichaFooter, FichaNotice, FichaRow, FichaRows, FichaSection, FichaShell, FichaTechnical, SECTION_ACTION_CLS, type FichaPresentation, type OverflowItem } from "./FichaShell";
import { PersonHeader } from "./PersonHeader";
import { PersonSections } from "./PersonFicha";
import type { FichaIntent } from "./sections";

export type ApptRow = "when" | "service" | "staff";

/** A host-decided control for a row (the Agenda's own edit rules): its label and what it does. */
export interface RowEditControl {
  label: string;
  onEdit: () => void;
}

/**
 * The appointment's ficha. From the Agenda the APPOINTMENT comes first, then the person:
 *   header        service + who it is for + the read-only state chip
 *   state control the first thing in the body (Sin confirmar / Confirmada / Completada)
 *   notice        «Ya pasó la hora…» as ONE line, with Completada · Inasistencia inline
 *   Cita          fecha y hora · servicio (list price) · profesional (photo) · origen (the shared
 *                 chip) · agendada por — each editable in place with the Agenda's own editors
 *   Cobro         compact; payments.view only
 *   the person    the shared identity header + quick actions (Conversación first), so the
 *                 conversation is one click away; then Visitas, Venta, Notas
 *   footer        one primary that fits the state; «Cancelar cita» and «Marcar inasistencia» live
 *                 in «Más acciones» and always ask first, saying what will happen.
 */
export function AppointmentFicha({
  view,
  presentation = "docked",
  onClose,
  onIntent,
  editor,
  rowEdit,
  pending = false,
  error = null,
  review,
  blocked = null,
  guest,
  cobro,
  afterCobro,
  end,
}: {
  view: AppointmentFichaView;
  presentation?: FichaPresentation;
  onClose?: () => void;
  onIntent?: (i: FichaIntent) => void;
  /** The in-place editor open under a row (the Agenda's existing time / service / professional editors). */
  editor?: { row: ApptRow; node: ReactNode } | null;
  /** The host's controls per row. A row present here (even as null) uses it instead of the view's
   *  `editable` — the Agenda keeps its exact rules (reschedule vs correction, the paid lock). */
  rowEdit?: Partial<Record<ApptRow, RowEditControl | null>>;
  /** A change is being saved: the state control and the primary wait. */
  pending?: boolean;
  /** The last refused change, in words. */
  error?: string | null;
  /** «Requiere revisión» reasons (server-derived); the state does not change because of them. */
  review?: string[];
  /** Why this login may not change the appointment (another professional's, a closed state). */
  blocked?: string | null;
  /** Without a linked contact: the guest's own details («Guardar contacto»). */
  guest?: ReactNode;
  /** Cobro: the section's one action («Anular cobro») and what opens under it. */
  cobro?: { action?: ReactNode; below?: ReactNode };
  /** Sections about the appointment after Cobro (Reseña). */
  afterCobro?: ReactNode;
  /** The last section (Actividad). */
  end?: ReactNode;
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
  const noShow = overflow.find((o) => o.key === "no_show") ?? null;

  /** The row's control: the host's when it decided one, else the view's «Cambiar». */
  const control = (row: ApptRow, editable: boolean): RowEditControl | null => {
    if (rowEdit && row in rowEdit) return rowEdit[row] ?? null;
    return editable ? { label: "Cambiar", onEdit: () => emit({ type: "edit_row", row }) } : null;
  };
  const when = control("when", r.when.editable);
  const service = control("service", r.service.editable);
  const staff = control("staff", r.staff.editable);

  return (
    <FichaShell
      label={`Cita: ${view.service}, ${view.whenLabel}`}
      presentation={presentation}
      onClose={onClose}
      header={
        <div className={onClose ? "pr-9" : ""}>
          <div className={`${serviceColorClass(view.serviceColor)} flex min-w-0 items-center gap-2`}>
            <span aria-hidden data-service-dot={view.serviceColor} className="u-svc-dot size-2.5 shrink-0 rounded-full" />
            <h2 className="truncate text-[1rem] font-semibold leading-6" title={view.service}>
              {view.service}
            </h2>
            <ApptStatusChip status={view.status} label={view.statusLabel} unclosed={view.unclosed} />
          </div>
          <p className="truncate text-[0.8125rem] leading-5 text-muted" title={view.subtitle}>
            {view.subtitle}
          </p>
        </div>
      }
      footer={
        <FichaFooter
          primary={
            view.primary
              ? { label: pending ? "Guardando…" : view.primary.label, disabled: pending || Boolean(view.primary.disabled), onClick: () => emit({ type: "appointment", action: view.primary!.key }) }
              : null
          }
          overflow={overflow}
          onConfirmRequest={setConfirming}
        />
      }
      overlay={
        confirming?.confirm ? (
          <FichaConfirm
            copy={confirming.confirm}
            pending={pending}
            onCancel={() => setConfirming(null)}
            onConfirm={(reason) => {
              emit({ type: "appointment", action: confirming.key, ...(reason ? { value: reason } : {}) });
              setConfirming(null);
            }}
          />
        ) : null
      }
    >
      {view.stateOptions || view.notice || error || blocked || (review && review.length > 0) ? (
        <div className="flex flex-col gap-2.5 px-5 py-3.5">
          {view.stateOptions ? (
            <StateControl options={view.stateOptions} current={view.status} disabled={pending} onPick={(k) => emit({ type: "appointment", action: "status", value: k })} />
          ) : null}
          {error ? <FichaNotice tone="warn">{error}</FichaNotice> : null}
          {blocked ? <FichaNotice>{blocked}</FichaNotice> : null}
          {view.notice ? (
            <p role="status" className="flex flex-wrap items-center gap-x-1 rounded-lg bg-subtle px-3 py-2 text-[0.8125rem] leading-5 text-muted" data-ficha-notice>
              <span>{view.notice.text}</span>
              {view.notice.actions.map((a, i) => (
                <span key={a} className="inline-flex items-center gap-x-1">
                  {i > 0 ? <span aria-hidden>·</span> : null}
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => (a === "completed" ? emit({ type: "appointment", action: "status", value: "completed" }) : noShow ? setConfirming(noShow) : undefined)}
                    className={`${SECTION_ACTION_CLS} mr-0 font-semibold disabled:opacity-50`}
                  >
                    {a === "completed" ? view.notice!.completeLabel : "Inasistencia"}
                  </button>
                </span>
              ))}
            </p>
          ) : null}
          {review && review.length > 0 ? (
            <FichaNotice tone="warn">
              Requiere revisión: {review.join(" · ")}. Su estado no cambia; reagéndala si hace falta.
            </FichaNotice>
          ) : null}
        </div>
      ) : null}

      <FichaSection title="Cita" testId="appointment">
        <FichaRows>
          <FichaRow label="Fecha y hora" onEdit={when?.onEdit} editLabel={when?.label}>
            <span className="tabular-nums">{r.when.value}</span>
          </FichaRow>
          {editor?.row === "when" ? editor.node : null}
          <FichaRow label="Servicio" onEdit={service?.onEdit} editLabel={service?.label}>
            <span className={`${serviceColorClass(view.serviceColor)} truncate`} title={r.service.price ? `${r.service.name} · ${r.service.price}` : r.service.name}>
              <span aria-hidden className="u-svc-dot mr-1.5 inline-block size-2 rounded-full align-[0.05em]" />
              {r.service.name}
              {r.service.price ? <span className="text-muted tabular-nums"> · {r.service.price}</span> : null}
            </span>
          </FichaRow>
          {editor?.row === "service" ? editor.node : null}
          <FichaRow label="Profesional" onEdit={staff?.onEdit} editLabel={staff?.label} hint={r.lockedHint}>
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
        <FichaSection title="Cobro" testId="payment" action={cobro?.action}>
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
          {cobro?.below}
        </FichaSection>
      ) : null}

      {afterCobro}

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
          {guest ? <div className="mt-2.5">{guest}</div> : null}
        </FichaSection>
      ) : null}

      {end}

      {view.technical ? <FichaTechnical items={view.technical} /> : null}
      <span role="status" aria-live="polite" className="sr-only">
        {pending ? "Guardando…" : ""}
      </span>
    </FichaShell>
  );
}

/** The appointment's state as a segmented control — the first thing in the body. */
function StateControl({
  options,
  current,
  disabled,
  onPick,
}: {
  options: NonNullable<AppointmentFichaView["stateOptions"]>;
  current: string;
  disabled: boolean;
  onPick: (k: StateOptionKey) => void;
}) {
  // A state that waits says why, in words and not only in a tooltip («Completada se habilita…»).
  const waiting = options.find((o) => o.disabled && o.hint)?.hint ?? null;
  return (
    <div className="flex flex-col gap-1.5">
    <div role="radiogroup" aria-label="Estado de la cita" className="grid grid-cols-3 gap-1 rounded-lg bg-chip p-1" data-state-control>
      {options.map((o) => {
        const selected = o.key === current;
        return (
          <button
            key={o.key}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={(o.disabled || disabled) && !selected}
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
    {waiting ? <p className="text-[0.75rem] leading-4 text-faint">{waiting}</p> : null}
    </div>
  );
}
