"use client";

import { useState } from "react";
import type { ApptBrief, ConsentView, FieldItem, MessageView, NoteItem, SaleStep, SaleView, TagItem, VisitsView } from "@/lib/ficha/model";
import { tagChipClass } from "@/lib/tagColors";
import { StaffAvatar } from "./Avatars";
import { ApptStatusChip, QuietChip } from "./Chips";
import { FICHA_PRIMARY_CLS, FICHA_SECONDARY_CLS, FichaRow, FichaRows, FichaSection, SectionButton, SectionLink } from "./FichaShell";

/**
 * The SHARED SECTIONS (docs/ux/ficha-system.md §Secciones). One component each, reused by every
 * ficha. They render a view and report intents upward (`onIntent`); none of them fetches.
 */

export type FichaIntent =
  | { type: "add_note"; body: string }
  | { type: "add_tag"; tagId: string }
  | { type: "remove_tag"; tagId: string }
  | { type: "merge"; candidateId: string; keepId: string; duplicateId: string }
  | { type: "dismiss_duplicate"; candidateId: string }
  | { type: "delete_contact" }
  | { type: "link_contact" }
  | { type: "retry" }
  | { type: "consent" }
  | { type: "edit_contact" }
  | { type: "sale"; action: "qualify" | "unqualify" | "lose" | "reopen" }
  | { type: "appointment"; action: string; value?: string }
  | { type: "edit_row"; row: "when" | "service" | "staff" }
  | { type: "new_appointment"; action: "create" };

// ── Próxima cita ───────────────────────────────────────────────────────────────────

/** One appointment as a compact two-line row; the whole row opens it in the agenda. */
export function ApptRow({ appt, emphasis = false }: { appt: ApptBrief; emphasis?: boolean }) {
  const body = (
    <>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <p className={`truncate text-[0.8125rem] leading-5 tabular-nums ${emphasis ? "font-semibold text-foreground" : "text-foreground"}`}>
          {appt.dayLabel} · {appt.timeLabel}
        </p>
        <ApptStatusChip status={appt.status} label={appt.statusLabel} unclosed={appt.unclosed} />
      </div>
      <div className="flex min-w-0 items-center gap-1.5 text-[0.8125rem] leading-5 text-muted">
        <span className="min-w-0 truncate" title={appt.service}>
          {appt.service}
        </span>
        {appt.staff ? (
          <>
            <span aria-hidden className="shrink-0 text-faintest">
              ·
            </span>
            <span className="inline-flex max-w-[45%] shrink-0 items-center gap-1.5">
              <StaffAvatar staff={appt.staff} size="xs" />
              <span className="truncate" title={appt.staff.name}>
                {appt.staff.name}
              </span>
            </span>
          </>
        ) : null}
      </div>
    </>
  );
  const cls = "-mx-2 block rounded-lg px-2 py-1.5";
  return appt.href ? (
    <a href={appt.href} className={`u-focus ${cls} transition-colors hover:bg-subtle motion-reduce:transition-none`} aria-label={`Abrir la cita del ${appt.dayLabel}, ${appt.timeLabel}`}>
      {body}
    </a>
  ) : (
    <div className={cls}>{body}</div>
  );
}

export function FichaNextAppointment({ next }: { next: ApptBrief | null }) {
  return (
    <FichaSection title="Próxima cita" testId="next" action={next?.href ? <SectionLink href={next.href}>Abrir cita</SectionLink> : undefined}>
      {next ? <ApptRow appt={next} emphasis /> : <p className="py-1 text-[0.8125rem] text-faint">Sin citas próximas.</p>}
    </FichaSection>
  );
}

// ── Visitas ────────────────────────────────────────────────────────────────────────

export function FichaVisits({ visits }: { visits: VisitsView }) {
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  return (
    <FichaSection title="Visitas" testId="visits">
      <FichaRows>
        <FichaRow label="Asistencia">
          <span className="truncate tabular-nums">
            {visits.attended === 0 ? "Aún sin visitas" : n(visits.attended, "vez", "veces")}
            {visits.noShows > 0 ? <span className="text-warn"> · {n(visits.noShows, "inasistencia", "inasistencias")}</span> : null}
          </span>
        </FichaRow>
        {visits.lastVisitLabel ? <FichaRow label="Última visita">{visits.lastVisitLabel}</FichaRow> : null}
        {visits.value ? (
          <FichaRow label="Ha gastado">
            <span className="truncate tabular-nums">
              {visits.value.spent}
              {visits.value.average ? <span className="text-muted"> · {visits.value.average} por visita</span> : null}
            </span>
          </FichaRow>
        ) : null}
        {visits.habits?.staff ? (
          <FichaRow label="Profesional habitual">
            <span className="truncate" title={visits.habits.staff}>
              {visits.habits.staff}
            </span>
          </FichaRow>
        ) : null}
        {visits.habits?.service ? (
          <FichaRow label="Servicio habitual">
            <span className="truncate" title={visits.habits.service}>
              {visits.habits.service}
            </span>
          </FichaRow>
        ) : null}
        {visits.habits?.cadence ? <FichaRow label="Viene">{visits.habits.cadence}</FichaRow> : null}
      </FichaRows>
    </FichaSection>
  );
}

// ── Citas (the full list, Contactos only) ───────────────────────────────────────────

export function FichaCitas({ upcoming, past, total, allHref }: { upcoming: ApptBrief[]; past: ApptBrief[]; total: number; allHref: string | null }) {
  if (upcoming.length === 0 && past.length === 0) return null;
  return (
    <FichaSection
      title="Citas"
      testId="appointments"
      action={allHref && total > upcoming.length + past.length + 1 ? <SectionLink href={allHref}>{`Ver todas (${total})`}</SectionLink> : undefined}
    >
      {upcoming.length > 0 ? (
        <>
          <p className="pt-0.5 text-[0.75rem] text-faint">También próximas</p>
          {upcoming.map((a) => (
            <ApptRow key={a.id} appt={a} />
          ))}
        </>
      ) : null}
      {past.length > 0 ? (
        <>
          <p className="pt-1 text-[0.75rem] text-faint">Anteriores</p>
          {past.map((a) => (
            <ApptRow key={a.id} appt={a} />
          ))}
        </>
      ) : null}
    </FichaSection>
  );
}

// ── Venta ──────────────────────────────────────────────────────────────────────────

const STEP_BAR: Record<SaleStep["state"], string> = {
  done: "bg-foreground/35",
  current: "bg-foreground",
  lost: "bg-warn",
  skipped: "border border-dashed border-line-strong",
  todo: "bg-line",
};

const STEP_STATE_WORD: Record<SaleStep["state"], string> = {
  done: "completada",
  current: "etapa actual",
  lost: "se perdió aquí",
  skipped: "saltada",
  todo: "pendiente",
};

/** The five stages as one compact horizontal progress — the sale at a glance. */
export function SaleProgress({ steps }: { steps: SaleStep[] }) {
  return (
    <ol className="grid grid-cols-5 gap-1" aria-label="Progreso de la venta" data-sale-progress>
      {steps.map((s) => (
        <li key={s.key} className="min-w-0" aria-current={s.state === "current" ? "step" : undefined} data-step-state={s.state} title={s.atLabel ? `${s.label} · ${s.atLabel}` : s.label}>
          <span aria-hidden className={`block h-1 rounded-full ${STEP_BAR[s.state]}`} />
          <span
            className={`mt-1.5 block truncate text-[0.6875rem] leading-4 ${
              s.state === "current" ? "font-semibold text-foreground" : s.state === "lost" ? "font-semibold text-warn" : s.state === "done" ? "text-muted" : "text-faint"
            }`}
          >
            {s.label}
          </span>
          <span className="sr-only">: {STEP_STATE_WORD[s.state]}</span>
        </li>
      ))}
    </ol>
  );
}

export function FichaSale({ sale }: { sale: SaleView }) {
  const note = sale.reopenNote ? <p className="mt-2 text-[0.75rem] leading-4 text-faint">{sale.reopenNote}</p> : null;
  return (
    <FichaSection title="Venta" testId="sale" action={sale.href ? <SectionLink href={sale.href}>Abrir venta</SectionLink> : undefined}>
      <SaleProgress steps={sale.steps} />
      <div className="mt-2.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[0.8125rem] leading-5">
        {sale.status === "lost" ? <QuietChip tone="warn">Perdida</QuietChip> : sale.status === "won" ? <QuietChip tone="ok">Ganada</QuietChip> : null}
        {sale.inStageLabel ? <span className="text-muted tabular-nums">{sale.inStageLabel}</span> : null}
      </div>
      {sale.lost || sale.qualification || sale.payment ? (
        <FichaRows>
          {sale.lost ? (
            <FichaRow label="Motivo" hint={sale.lost.note}>
              <span className="truncate">
                {sale.lost.reason}
                {sale.lost.atLabel ? <span className="text-muted"> · {sale.lost.atLabel}</span> : null}
              </span>
            </FichaRow>
          ) : null}
          {sale.qualification?.service ? (
            <FichaRow label="Le interesa">
              <span className="truncate" title={sale.qualification.service}>
                {sale.qualification.service}
              </span>
            </FichaRow>
          ) : null}
          {sale.qualification?.timeframe ? <FichaRow label="Plazo">{sale.qualification.timeframe}</FichaRow> : null}
          {sale.payment ? (
            <FichaRow label="Pagó">
              <span className="tabular-nums">
                {sale.payment.amount}
                {sale.payment.method ? <span className="text-muted"> · {sale.payment.method}</span> : null}
              </span>
            </FichaRow>
          ) : null}
        </FichaRows>
      ) : null}
      {note}
    </FichaSection>
  );
}

// ── Últimos mensajes ───────────────────────────────────────────────────────────────

export function FichaMessages({ items, href }: { items: MessageView[]; href: string | null }) {
  return (
    <FichaSection title="Últimos mensajes" testId="messages" action={href ? <SectionLink href={href}>Abrir conversación</SectionLink> : undefined}>
      {items.length === 0 ? (
        <p className="py-1 text-[0.8125rem] text-faint">Sin mensajes todavía.</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {items.map((m) => (
            <li key={m.id} className={`rounded-lg px-3 py-2 ${m.fromCustomer ? "bg-subtle" : "border border-line-soft"}`}>
              <p className="flex items-center justify-between gap-2 text-[0.6875rem] leading-4 text-faint">
                <span className="font-medium text-muted">{m.senderLabel}</span>
                <span className="tabular-nums">{m.atLabel}</span>
              </p>
              <p className="mt-0.5 line-clamp-2 break-words text-[0.8125rem] leading-5 text-foreground">{m.text}</p>
            </li>
          ))}
        </ul>
      )}
    </FichaSection>
  );
}

// ── Notas ──────────────────────────────────────────────────────────────────────────

/** What a ficha's owner does with an intent. Returning `false` (or a promise of it) means it
 *  failed, so a section keeps what the person typed. */
export type FichaIntentHandler = (i: FichaIntent) => void | boolean | Promise<void | boolean>;

export function FichaNotes({ items, total, canAdd, onIntent }: { items: NoteItem[]; total: number; canAdd: boolean; onIntent?: FichaIntentHandler }) {
  const [composing, setComposing] = useState(false);
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);
  return (
    <FichaSection
      title={total > 0 ? `Notas (${total})` : "Notas"}
      testId="notes"
      action={canAdd && !composing ? <SectionButton onClick={() => setComposing(true)}>Agregar nota</SectionButton> : undefined}
    >
      {composing ? (
        <form
          className="mb-2 flex flex-col gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!body.trim() || saving) return;
            setSaving(true);
            const ok = await onIntent?.({ type: "add_note", body: body.trim() });
            setSaving(false);
            if (ok === false) return;
            setBody("");
            setComposing(false);
          }}
        >
          <label className="sr-only" htmlFor="ficha-note">
            Nota
          </label>
          <textarea
            id="ficha-note"
            autoFocus
            rows={3}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Escribe una nota para el equipo"
            className="u-focus w-full resize-none rounded-lg border border-line-strong bg-surface px-3 py-2 text-[0.8125rem] leading-5 text-foreground placeholder:text-faint"
          />
          <div className="flex justify-end gap-2">
            <button type="button" className={FICHA_SECONDARY_CLS} onClick={() => (setComposing(false), setBody(""))}>
              Cancelar
            </button>
            <button type="submit" className={FICHA_PRIMARY_CLS} disabled={!body.trim() || saving}>
              {saving ? "Guardando…" : "Guardar nota"}
            </button>
          </div>
        </form>
      ) : null}
      {items.length === 0 && !composing ? (
        <p className="py-1 text-[0.8125rem] text-faint">Sin notas.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((n) => (
            <li key={n.id}>
              <p className="line-clamp-3 whitespace-pre-wrap break-words text-[0.8125rem] leading-5 text-foreground">{n.body}</p>
              <p className="text-[0.75rem] leading-4 text-faint">{n.meta}</p>
            </li>
          ))}
        </ul>
      )}
    </FichaSection>
  );
}

// ── Etiquetas ──────────────────────────────────────────────────────────────────────

/**
 * The person's tags. With `canEdit`: each tag has a quiet «×» that takes it off, and «Agregar
 * etiqueta» opens the business's other tags right under the section — one tap adds one. Creating
 * a NEW tag stays in the contact editor (it needs contacts.tags).
 */
export function FichaTags({
  items,
  canEdit,
  catalogue = [],
  onIntent,
}: {
  items: TagItem[];
  canEdit: boolean;
  /** The business's tags not on this person yet. */
  catalogue?: TagItem[];
  onIntent?: FichaIntentHandler;
}) {
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (i: { type: "add_tag" | "remove_tag"; tagId: string }) => {
    setBusy(i.tagId);
    const ok = await onIntent?.(i);
    setBusy(null);
    if (ok !== false && i.type === "add_tag" && catalogue.length <= 1) setPicking(false);
  };
  return (
    <FichaSection
      title="Etiquetas"
      testId="tags"
      action={
        canEdit ? (
          <SectionButton onClick={() => setPicking((p) => !p)} expanded={picking}>
            {picking ? "Listo" : "Agregar etiqueta"}
          </SectionButton>
        ) : undefined
      }
    >
      {items.length === 0 ? (
        <p className="py-1 text-[0.8125rem] text-faint">Sin etiquetas.</p>
      ) : (
        <ul className="flex flex-wrap gap-1.5">
          {items.map((t) => (
            <li
              key={t.id}
              className={`inline-flex h-6 max-w-full items-center gap-0.5 rounded-full pl-2.5 text-[0.75rem] font-medium ${canEdit ? "pr-0.5" : "pr-2.5"} ${tagChipClass(t.color)}`}
              title={t.name}
            >
              <span className="truncate">{t.name}</span>
              {canEdit ? (
                <button
                  type="button"
                  onClick={() => run({ type: "remove_tag", tagId: t.id })}
                  disabled={busy !== null}
                  aria-label={`Quitar la etiqueta ${t.name}`}
                  title={`Quitar «${t.name}»`}
                  className="u-focus inline-flex size-5 shrink-0 items-center justify-center rounded-full opacity-70 transition-opacity hover:opacity-100 disabled:opacity-40 motion-reduce:transition-none"
                >
                  <svg aria-hidden viewBox="0 0 12 12" className="size-2.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                    <path d="M3 3l6 6M9 3l-6 6" />
                  </svg>
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {picking ? (
        <div className="mt-2.5 rounded-lg border border-line-soft p-2" data-ficha-tag-picker>
          {catalogue.length === 0 ? (
            <p className="px-1 text-[0.8125rem] text-faint">No hay más etiquetas en el negocio.</p>
          ) : (
            <>
              <p className="px-1 pb-1.5 text-[0.75rem] text-faint">Toca una para agregarla.</p>
              <ul className="flex flex-wrap gap-1.5">
                {catalogue.map((t) => (
                  <li key={t.id} className="min-w-0 max-w-full">
                    <button
                      type="button"
                      onClick={() => run({ type: "add_tag", tagId: t.id })}
                      disabled={busy !== null}
                      title={t.name}
                      aria-label={`Agregar la etiqueta ${t.name}`}
                      className={`u-focus inline-flex h-6 max-w-full items-center rounded-full px-2.5 text-[0.75rem] font-medium transition-opacity hover:opacity-80 disabled:opacity-50 motion-reduce:transition-none ${tagChipClass(t.color)}`}
                    >
                      <span className="truncate">+ {t.name}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      ) : null}
    </FichaSection>
  );
}

// ── Datos del negocio ──────────────────────────────────────────────────────────────

export function FichaBusinessData({ fields }: { fields: FieldItem[] }) {
  return (
    <FichaSection title="Datos del negocio" testId="business-data">
      <FichaRows>
        {fields.map((f) => (
          <FichaRow key={f.label} label={f.label}>
            <span className="truncate" title={f.value}>
              {f.value}
            </span>
          </FichaRow>
        ))}
      </FichaRows>
    </FichaSection>
  );
}

// ── Consentimiento de mensajería ───────────────────────────────────────────────────

export function FichaConsent({ consent, onIntent }: { consent: ConsentView; onIntent?: FichaIntentHandler }) {
  return (
    <div className="px-5 py-2" data-ficha-section="consent">
      <FichaRows>
        <FichaRow label="Mensajería" onEdit={consent.actionLabel ? () => onIntent?.({ type: "consent" }) : undefined} editLabel={consent.actionLabel ?? undefined}>
          <span className={consent.state === "opted_out" ? "text-warn" : consent.state === "unknown" ? "text-muted" : ""}>
            {consent.label}
          </span>
        </FichaRow>
      </FichaRows>
    </div>
  );
}

