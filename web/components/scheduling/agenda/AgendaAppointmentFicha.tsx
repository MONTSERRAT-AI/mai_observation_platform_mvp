"use client";

import { useCallback, useEffect, useState, useTransition, type ReactNode } from "react";
import type { AppointmentFichaView } from "@/lib/ficha/model";
import { fichaDate } from "@/lib/ficha/format";
import { fmtTime, longDate } from "@/lib/siteCalendar";
import { isReschedule } from "@/lib/appointmentEdit";
import { appointmentActionPlan } from "@/lib/appointmentActionPlan";
import { rescheduleBlockedReason } from "@/lib/rescheduleFlow";
import { loadAppointmentFichaAction, type AppointmentActivityItem } from "@/lib/schedulingActions";
import { getAppointmentPaymentHistoryAction, voidPaymentAction } from "@/lib/paymentActions";
import { apptClientLabel } from "@/lib/apptClientLabel";
import { priceLabelCOP } from "@/lib/money";
import { AppointmentFicha, type ApptRow, type RowEditControl } from "@/components/ficha/AppointmentFicha";
import { FICHA_PRIMARY_CLS, FICHA_SECONDARY_CLS, FichaSection, SectionButton } from "@/components/ficha/FichaShell";
import { PersonFichaLoading } from "@/components/ficha/PersonFicha";
import type { FichaIntent } from "@/components/ficha/sections";
import { usePersonFichaActions } from "@/components/contacts/usePersonFichaActions";
import type { Appt } from "../AgendaView";
import { GuidedVoid, ServiceEditor, StaffEditor, TimeCorrectionEditor, type ServiceOption, type StaffOption } from "./editPanels";
import { RescheduleInline } from "./RescheduleInline";
import { GuestContact } from "./GuestContact";
import { reviewShareText, useReviewLink, whatsappHref, type ReviewLinkLoader } from "./ReviewLink";
import type { AppointmentStatus } from "./status";

type Target = Exclude<AppointmentStatus, "scheduled">;

/** What the Agenda needs to show and act on the «Cobro» (payments.view only). */
export interface PaymentHooks {
  clientId: string;
  canRecord: boolean;
  canVoid: boolean;
  onRecord: () => void;
  onChanged: (message: string) => void;
}

/** The config the in-ficha time editor needs for a FUTURE reschedule (availability rules). */
export interface InlineRescheduleConfig {
  siteId: string;
  openWeekdays: Set<string>;
  lockStaffId: string | null;
  holds?: string[];
}

/** Which row's editor is open, and the guided void → change → re-charge steps (JP-5). */
type Editing =
  | null
  | { kind: "time" }
  | { kind: "service" }
  | { kind: "staff" }
  | { kind: "void"; next: "service" | "staff" }
  | { kind: "guided"; field: "service" | "staff" }
  | { kind: "recharge"; field: "service" | "staff" };

/**
 * AGENDA → the appointment's ficha (ux-4 B): the shared AppointmentFicha, BUILT ON THE SERVER for
 * this login (loadAppointmentFichaAction), docked beside the agenda by the host's FichaDock.
 *
 * The Agenda keeps its behaviour, only the frame and the order change:
 *   - the state control stays first; «Cancelar cita» and «Marcar inasistencia» are in «Más
 *     acciones» and confirm first (cancel keeps its optional reasons);
 *   - Fecha y hora, Servicio and Profesional open the Agenda's own editors under the row, with the
 *     same rules as before (JP-5): a FUTURE time reschedules with availability, a past or completed
 *     one is a correction; a recorded payment locks service and professional — the owner voids
 *     first (guided void → change → re-charge), anyone else is told to ask; a professional login
 *     never edits money-related fields;
 *   - Cobro is the compact state line; «Anular cobro» (payments.void) asks for the reason, as before;
 *   - the person (identity header + Conversación · Agendar · Abrir ficha completa, then Visitas,
 *     Venta, Notas) comes from the same server build, so the WhatsApp conversation is one click
 *     away for EVERY booking (manual, booking page or agent);
 *   - Reseña (completed) and Actividad stay.
 * Every change still goes through the existing actions; the server re-checks all of it.
 */
export function AgendaAppointmentFicha(props: {
  appt: Appt;
  clientId: string;
  timezone: string;
  siteName: string;
  canOperate: boolean;
  pending: boolean;
  error: string | null;
  review: string[];
  services: ServiceOption[];
  staff: StaffOption[];
  others: Appt[];
  reschedule: InlineRescheduleConfig | null;
  isStaffLogin: boolean;
  payment: PaymentHooks | null;
  bookAgainHref: string | null;
  onClose: () => void;
  onStatus: (target: Target, reason?: string) => void;
  onBookAgain: (href: string) => void;
  onEdited: (verb: string) => void;
  onTimeRescheduled: (r: { dayKey: string; appointmentId: string; startAt: string }) => void;
  onContactSaved: (message: string) => void;
  loadActivity: () => Promise<{ ok: true; items: AppointmentActivityItem[] } | { ok: false; error: string }>;
  loadReviewLink: ReviewLinkLoader;
}) {
  const { appt, timezone: tz } = props;
  // The view follows the appointment as the agenda redraws it (a state change, an edit, a charge):
  // a new version reloads it, and the previous view stays on screen until the new one arrives.
  const version = [appt.id, appt.status, appt.start_at, appt.service_id, appt.staff_id, appt.payment_state ?? "", appt.contact_id ?? ""].join("|");
  const [state, setState] = useState<{ version: string; id: string; view: AppointmentFichaView | null; error: boolean } | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let alive = true;
    loadAppointmentFichaAction(props.clientId, appt.id)
      .then((r) => alive && setState({ version, id: appt.id, view: r.ok ? r.view : null, error: !r.ok }))
      .catch(() => alive && setState({ version, id: appt.id, view: null, error: true }));
    return () => {
      alive = false;
    };
  }, [props.clientId, appt.id, version, reload]);
  const view = state?.id === appt.id ? state.view : null;

  const refresh = useCallback(() => setReload((n) => n + 1), []);
  const { onIntent: personIntent, message } = usePersonFichaActions({ clientId: props.clientId, contactId: appt.contact_id ?? "", refresh });

  // ── JP-5 edit-in-place: which editor is open, the guided wizard ──
  const [editing, setEditing] = useState<Editing>(null);
  const [now] = useState(() => Date.now());
  const plan = appointmentActionPlan({ canOperate: props.canOperate, canModify: appt.can_modify, status: appt.status, startAt: appt.start_at, now });
  const paid = appt.payment_state === "recorded";
  const owner = Boolean(props.payment?.canVoid);
  const futureTime = isReschedule(appt.status, Date.parse(appt.start_at), now);
  type FieldMode = "edit" | "guided" | "ask" | "none";
  const canEditTime = plan.correctTime && (futureTime ? Boolean(props.reschedule) : true);
  const serviceMode: FieldMode = !(plan.changeService && props.services.some((s) => s.id !== appt.service_id))
    ? "none"
    : props.isStaffLogin
      ? appt.status === "completed"
        ? "none"
        : "edit"
      : paid
        ? owner
          ? "guided"
          : "ask"
        : "edit";
  const staffMode: FieldMode = !(plan.correctTime && props.staff.length > 1) ? "none" : props.isStaffLogin ? "none" : paid ? (owner ? "guided" : "ask") : "edit";

  const done = (verb: string) => {
    setEditing(null);
    props.onEdited(verb);
  };
  const doneGuided = (verb: string, field: "service" | "staff") => {
    props.onEdited(verb);
    setEditing({ kind: "recharge", field });
  };

  const rowEdit: Partial<Record<ApptRow, RowEditControl | null>> = {
    when: canEditTime && editing?.kind !== "time" ? { label: "Cambiar", onEdit: () => setEditing({ kind: "time" }) } : null,
    service:
      serviceMode === "edit" ? { label: "Cambiar", onEdit: () => setEditing({ kind: "service" }) } : serviceMode === "guided" ? { label: "Anular cobro y cambiar", onEdit: () => setEditing({ kind: "void", next: "service" }) } : null,
    staff: staffMode === "edit" ? { label: "Cambiar", onEdit: () => setEditing({ kind: "staff" }) } : staffMode === "guided" ? { label: "Anular cobro y cambiar", onEdit: () => setEditing({ kind: "void", next: "staff" }) } : null,
  };

  const recharge = (field: "service" | "staff") => (
    <div className="my-2 flex flex-col gap-3 rounded-lg bg-success-soft p-3 text-[0.8125rem] leading-5">
      <p>
        <span className="font-semibold">Cobro anulado y {field === "service" ? "servicio" : "profesional"} cambiado.</span> Registra el nuevo cobro para cerrar la cita.
      </p>
      <div className="flex justify-end gap-2">
        <button type="button" className={`${FICHA_SECONDARY_CLS} h-[36px]`} onClick={() => setEditing(null)}>
          Más tarde
        </button>
        <button
          type="button"
          className={`${FICHA_PRIMARY_CLS} h-[36px]`}
          onClick={() => {
            setEditing(null);
            props.payment?.onRecord();
          }}
        >
          Registrar cobro
        </button>
      </div>
    </div>
  );

  // The Agenda's own editors, drawn under their row (they keep their palette: card language 5a).
  const frame = (node: ReactNode) => <div className="u-c5 pb-2 pt-1">{node}</div>;
  let editor: { row: ApptRow; node: ReactNode } | null = null;
  if (editing?.kind === "time") {
    editor = {
      row: "when",
      node: frame(
        futureTime && props.reschedule ? (
          <RescheduleInline
            clientId={props.clientId}
            siteId={props.reschedule.siteId}
            timezone={tz}
            appt={appt}
            staff={props.staff}
            lockStaffId={appt.staff_id} // time-only: the professional has its own row
            openWeekdays={props.reschedule.openWeekdays}
            holds={props.reschedule.holds}
            onDirty={() => {}}
            onCancel={() => setEditing(null)}
            onDone={(r) => {
              setEditing(null);
              props.onTimeRescheduled(r);
            }}
            frame={(b, f) => (
              <div className="c5-edit flex flex-col gap-3 rounded-[12px] border border-[var(--c5-ctrl-bd)] bg-[var(--c5-field)] p-3">
                <h4 className="text-[13px] font-[590]">Cambiar fecha y hora</h4>
                {b}
                {f}
              </div>
            )}
          />
        ) : (
          <TimeCorrectionEditor clientId={props.clientId} appt={appt} others={props.others} timezone={tz} onCancel={() => setEditing(null)} onDone={done} />
        ),
      ),
    };
  } else if (editing) {
    const field = editing.kind === "void" ? editing.next : editing.kind === "service" || editing.kind === "staff" ? editing.kind : editing.field;
    const node =
      editing.kind === "void" ? (
        <GuidedVoid
          clientId={props.clientId}
          appt={appt}
          nextNoun={field === "service" ? "el servicio" : "el profesional"}
          onCancel={() => setEditing(null)}
          onVoided={() => setEditing({ kind: "guided", field })}
        />
      ) : editing.kind === "recharge" ? (
        recharge(field)
      ) : field === "service" ? (
        <ServiceEditor
          clientId={props.clientId}
          appt={appt}
          services={props.services}
          others={props.others}
          timezone={tz}
          onCancel={() => setEditing(null)}
          onDone={(verb) => (editing.kind === "guided" ? doneGuided(verb, "service") : done(verb))}
        />
      ) : (
        <StaffEditor
          clientId={props.clientId}
          appt={appt}
          staff={props.staff}
          others={props.others}
          timezone={tz}
          reschedule={futureTime}
          onCancel={() => setEditing(null)}
          onDone={(verb) => (editing.kind === "guided" ? doneGuided(verb, "staff") : done(verb))}
        />
      );
    editor = { row: field, node: editing.kind === "recharge" ? node : frame(node) };
  }

  const voidPayment = useVoidPayment(paid && owner, props.payment, appt.id, state?.view?.payment?.total ?? null);

  const onIntent = useCallback(
    (i: FichaIntent) => {
      if (i.type === "appointment") {
        if (i.action === "status") {
          if (i.value === "confirmed" || i.value === "completed") props.onStatus(i.value);
          return;
        }
        if (i.action === "confirm") return props.onStatus("confirmed");
        if (i.action === "complete") return props.onStatus("completed");
        if (i.action === "charge") return props.payment?.onRecord();
        if (i.action === "book_again") return props.bookAgainHref ? props.onBookAgain(props.bookAgainHref) : undefined;
        if (i.action === "cancel") return props.onStatus("cancelled", i.value);
        if (i.action === "no_show") return props.onStatus("no_show");
        return;
      }
      return personIntent(i);
    },
    [props, personIntent],
  );

  if (!view)
    return (
      <PersonFichaLoading
        label={`Cita de ${apptClientLabel(appt)}`}
        onClose={props.onClose}
        error={state?.id === appt.id && state.error}
        onRetry={() => {
          setState(null);
          refresh();
        }}
      />
    );

  return (
    <AppointmentFicha
      view={view}
      onClose={props.onClose}
      onIntent={onIntent}
      editor={editor}
      rowEdit={rowEdit}
      pending={props.pending}
      error={props.error ?? (message?.tone === "warn" ? message.text : null)}
      review={appt.status === "scheduled" || appt.status === "confirmed" ? props.review : undefined}
      blocked={props.canOperate && !plan.allowed ? rescheduleBlockedReason({ status: appt.status, allowed: plan.allowed, staffName: appt.staff_name }) : null}
      guest={
        !appt.contact_id ? (
          <div className="u-c5">
            <GuestContact
              clientId={props.clientId}
              siteId={props.reschedule?.siteId ?? ""}
              appointmentId={appt.id}
              canModify={plan.allowed}
              initial={{ name: appt.guest_name, phone: appt.guest_phone, email: appt.guest_email }}
              onDirty={() => {}}
              onSaved={props.onContactSaved}
            />
          </div>
        ) : null
      }
      cobro={
        voidPayment || appt.status === "completed"
          ? {
              action: voidPayment?.action,
              below: (
                <>
                  {voidPayment?.below}
                  {appt.status === "completed" && props.payment ? <VoidedRecords key={version} clientId={props.clientId} apptId={appt.id} /> : null}
                </>
              ),
            }
          : undefined
      }
      afterCobro={plan.reviewLink ? <ReviewSection load={props.loadReviewLink} siteName={props.siteName} clientName={apptClientLabel(appt)} phone={appt.primary_identity} /> : null}
      end={plan.readActivity ? <ActivitySection key={version} load={props.loadActivity} timezone={tz} /> : null}
    />
  );
}

/**
 * «Anular cobro» (payments.void), as before: the reason is required, voiding gives no money back
 * and the voided record stays in the history; the appointment goes back to «Cobro pendiente».
 * Returns Cobro's section action and the form that opens under it.
 */
function useVoidPayment(enabled: boolean, hooks: PaymentHooks | null, apptId: string, total: string | null): { action?: ReactNode; below?: ReactNode } | undefined {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  if (!enabled || !hooks) return undefined;
  const submit = () => {
    if (!reason.trim()) return setError("Escribe el motivo para anular el registro.");
    setError(null);
    startTransition(async () => {
      try {
        const history = await getAppointmentPaymentHistoryAction(hooks.clientId, apptId);
        const recorded = history.ok ? history.value.find((p) => p.status === "recorded") : null;
        if (!recorded) return setError("Este cobro ya no está registrado. Cierra y vuelve a abrir la cita.");
        const r = await voidPaymentAction(hooks.clientId, recorded.id, reason.trim());
        if (!r.ok) return setError(r.error);
        setOpen(false);
        setReason("");
        hooks.onChanged("Registro de cobro anulado");
      } catch {
        setError("No se pudo anular: revisa la conexión. Nada cambió.");
      }
    });
  };
  return {
    action: open ? undefined : <SectionButton onClick={() => setOpen(true)}>Anular cobro</SectionButton>,
    below: open ? (
      <div role="group" aria-label="Anular cobro" className="mt-2 flex flex-col gap-2.5 rounded-lg bg-subtle p-3 text-[0.8125rem] leading-5">
        <p>
          <span className="font-semibold">El cobro{total ? ` de ${total}` : ""} quedará anulado y la cita volverá a cobro pendiente.</span> Anular no devuelve dinero al cliente; el registro anulado queda en el historial.
        </p>
        <textarea
          autoFocus
          rows={2}
          maxLength={500}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          aria-label="Motivo de la anulación"
          placeholder="Motivo (obligatorio)"
          className="u-focus resize-none rounded-lg border border-line-strong bg-surface px-3 py-2 text-[0.875rem] text-foreground placeholder:text-faint"
        />
        {error ? (
          <p role="alert" className="text-warn">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <button type="button" className={`${FICHA_SECONDARY_CLS} h-[36px]`} onClick={() => setOpen(false)} disabled={pending}>
            Volver
          </button>
          <button type="button" aria-busy={pending || undefined} className={`${FICHA_SECONDARY_CLS} h-[36px] border-sch-destructive text-sch-destructive`} onClick={() => !pending && submit()}>
            {pending ? "Anulando…" : "Anular cobro"}
          </button>
        </div>
      </div>
    ) : null,
  };
}

/** Voided payment records stay visible (who voided what and why), never deleted — one quiet line
 *  that opens the list. Read through the same gate as the rest of the Cobro (payments.view). */
function VoidedRecords({ clientId, apptId }: { clientId: string; apptId: string }) {
  const [voided, setVoided] = useState<Array<{ id: string; total: string; methodLabel: string; voidReason: string | null }>>([]);
  useEffect(() => {
    let alive = true;
    getAppointmentPaymentHistoryAction(clientId, apptId)
      .then((r) => alive && r.ok && setVoided(r.value.filter((p) => p.status === "voided").map((p) => ({ id: p.id, total: p.total, methodLabel: p.methodLabel, voidReason: p.voidReason }))))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [clientId, apptId]);
  if (voided.length === 0) return null;
  return (
    <details className="mt-2 text-[0.75rem] leading-4" data-void-history>
      <summary className="u-focus cursor-pointer rounded text-muted">{voided.length === 1 ? "1 registro anulado" : `${voided.length} registros anulados`}</summary>
      <ul className="mt-1.5 flex flex-col gap-1.5">
        {voided.map((p) => (
          <li key={p.id} className="flex flex-col">
            <span className="text-faint line-through tabular-nums">
              {priceLabelCOP(p.total)} · {p.methodLabel}
            </span>
            {p.voidReason ? <span className="text-muted">Motivo: {p.voidReason}</span> : null}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Actividad: loaded when the ficha opens (the server reads it through the appointment gate); the
 *  three latest, «Ver todo» for the rest. */
function ActivitySection({ load, timezone: tz }: { load: () => Promise<{ ok: true; items: AppointmentActivityItem[] } | { ok: false; error: string }>; timezone: string }) {
  const [s, setS] = useState<{ state: "loading" } | { state: "error"; error: string } | { state: "ready"; items: AppointmentActivityItem[] }>({ state: "loading" });
  const [all, setAll] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    load()
      .then((r) => alive && setS(r.ok ? { state: "ready", items: r.items } : { state: "error", error: r.error }))
      .catch(() => alive && setS({ state: "error", error: "No se pudo cargar la actividad." }));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per appointment version (keyed) or retry
  }, [tick]);
  const items = s.state === "ready" ? [...s.items].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) : [];
  const shown = all ? items : items.slice(0, 3);
  const [now] = useState(() => new Date());
  return (
    <FichaSection
      title="Actividad"
      testId="activity"
      action={items.length > 3 ? <SectionButton onClick={() => setAll(!all)} expanded={all}>{all ? "Ver menos" : "Ver todo"}</SectionButton> : undefined}
    >
      {s.state === "loading" ? (
        <p role="status" className="text-[0.8125rem] leading-5 text-faint">
          Cargando la actividad…
        </p>
      ) : s.state === "error" ? (
        <p className="flex items-center gap-3 text-[0.8125rem] leading-5">
          <span className="text-warn">{s.error}</span>
          <SectionButton
            onClick={() => {
              setS({ state: "loading" });
              setTick((n) => n + 1);
            }}
          >
            Reintentar
          </SectionButton>
        </p>
      ) : items.length === 0 ? (
        <p className="text-[0.8125rem] leading-5 text-faint">Aún no hay actividad registrada.</p>
      ) : (
        <ol className="flex flex-col gap-2">
          {shown.map((item) => (
            <li key={item.id} className="flex items-start justify-between gap-3 text-[0.8125rem] leading-5">
              <span className="flex min-w-0 flex-col">
                <span>
                  {ACTIVITY_LABEL[item.type]} {ACTOR_LABEL[item.actor]}
                </span>
                {item.fromStart && item.toStart ? (
                  <span className="text-[0.75rem] leading-4 text-muted tabular-nums">
                    {longDate(item.fromStart, tz)} {fmtTime(item.fromStart, tz)} → {longDate(item.toStart, tz)} {fmtTime(item.toStart, tz)}
                  </span>
                ) : null}
                {item.fromService && item.toService && item.fromService !== item.toService ? (
                  <span className="text-[0.75rem] leading-4 text-muted">
                    {item.fromService} → {item.toService}
                  </span>
                ) : null}
                {item.reason ? <span className="text-[0.75rem] leading-4 text-muted">Motivo: {item.reason}</span> : null}
              </span>
              <span className="shrink-0 text-[0.75rem] text-faint tabular-nums">
                {fichaDate(item.at, tz, now)}, {fmtTime(item.at, tz)}
              </span>
            </li>
          ))}
        </ol>
      )}
    </FichaSection>
  );
}

const ACTIVITY_LABEL: Record<AppointmentActivityItem["type"], string> = {
  created: "Creada",
  rescheduled: "Reagendada",
  service_changed: "Servicio cambiado",
  time_corrected: "Hora corregida",
  cancelled: "Cancelada",
  confirmed: "Confirmada",
  completed: "Completada",
  no_show: "Marcada como inasistencia",
  note: "Actualización del contacto",
  other: "Actualización",
};
const ACTOR_LABEL: Record<AppointmentActivityItem["actor"], string> = {
  team: "por el equipo",
  public: "· Reserva en línea",
  agent: "por el agente de reservas",
  system: "por el sistema",
};

/**
 * Reseña (a completed appointment): two steps on purpose — «Crear enlace de reseña» asks the server,
 * then «Copiar enlace» writes to the clipboard inside its own click (Safari refuses a write after an
 * await), and «Abrir en WhatsApp» opens a chat with the text drafted (wa.me never sends by itself).
 */
function ReviewSection({ load, siteName, phone, clientName }: { load: ReviewLinkLoader; siteName: string; phone: string | null; clientName: string }) {
  const { s, create, copy } = useReviewLink(load);
  const wa = s.state === "ready" ? whatsappHref(phone && !phone.includes("@") ? phone : null, reviewShareText(siteName, s.url)) : null;
  const first = clientName.replace(/^\s*[[(][^\])]*[\])]\s*/, "").split(/\s+/)[0] || "el cliente";
  return (
    <FichaSection title="Reseña" testId="review" action={s.state === "ready" && s.answered ? <span className="text-[0.75rem] font-medium text-success">Respondida</span> : undefined}>
      {s.state === "error" ? (
        <p role="alert" className="text-[0.8125rem] leading-5 text-warn">
          {s.error}
        </p>
      ) : (
        <p className="text-[0.8125rem] leading-5 text-muted">
          {s.state === "ready" && s.answered
            ? "Ya respondió esta reseña. Se publica solo después de que la apruebes."
            : `Envíale a ${first} el enlace para que deje su opinión. Se publica solo después de que la apruebes.`}
        </p>
      )}
      {s.state === "ready" ? (
        <div className="mt-2 flex flex-col gap-2">
          <input
            readOnly
            value={s.url}
            aria-label="Enlace de reseña"
            onFocus={(e) => e.currentTarget.select()}
            className="u-focus h-[36px] truncate rounded-lg border border-line-strong bg-surface px-3 text-[0.75rem] text-foreground"
          />
          <div className="flex gap-2">
            <button type="button" className={`${FICHA_SECONDARY_CLS} h-[36px] flex-1`} onClick={copy}>
              {s.copied ? "Enlace copiado" : "Copiar enlace"}
            </button>
            {wa ? (
              <a href={wa} target="_blank" rel="noopener noreferrer" className={`${FICHA_SECONDARY_CLS} h-[36px] flex-1`}>
                Abrir en WhatsApp
              </a>
            ) : null}
          </div>
          <span aria-live="polite" className="sr-only">
            {s.copied ? "Enlace copiado" : ""}
          </span>
        </div>
      ) : (
        <button type="button" className={`${FICHA_SECONDARY_CLS} mt-2 h-[36px]`} aria-busy={s.state === "loading" || undefined} onClick={() => s.state !== "loading" && create()}>
          {s.state === "loading" ? "Creando enlace…" : s.state === "error" ? "Reintentar" : "Crear enlace de reseña"}
        </button>
      )}
    </FichaSection>
  );
}
