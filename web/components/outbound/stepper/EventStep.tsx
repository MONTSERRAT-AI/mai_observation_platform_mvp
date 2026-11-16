"use client";

/**
 * hooks-2 — step 1 «¿Cuándo?»: the registry's events as radio cards grouped Citas · Pagos ·
 * Conversaciones. hooks-3 enables the «Programados» group: choosing it asks «¿Cuánto tiempo?»
 * (number + minutos/horas/días) and «antes de que empiece la cita / después de que la cita se
 * completa», summarized live ("60 minutos antes de que empiece la cita"), with «Más opciones»
 * (skip late bookings, quiet hours). In edit mode the event / anchor is fixed (the API refuses a
 * change) — a scheduled trigger's timing stays editable.
 */
import { CheckRow, Field, INPUT } from "@/components/ui/controls";
import { Notice } from "@/components/ui/module/FormKit";
import { ENTITY_GROUP_LABEL, ENTITY_ORDER, SCHEDULED_CARD, SCHEDULED_GROUP_LABEL, SCHEDULE_COPY } from "@/lib/outbound/labels";
import { UNIT_LABEL, scheduleSummary, type OffsetUnit, type ScheduleState } from "@/lib/outbound/stepper";
import type { QuietHours, RegistryAnchor, RegistryEvent } from "@/lib/outbound/types";
import { StatusChip } from "../kit";

export const EVENT_FIXED_NOTE = "El evento no se puede cambiar en una automatización que ya existe. Si quieres avisar otro evento, crea una nueva.";
export const ANCHOR_FIXED_NOTE = "El momento (antes de la cita o después de completarla) no se puede cambiar. Sí puedes cambiar cuánto tiempo.";

function RadioCard({
  name,
  label,
  description,
  checked,
  disabled,
  onSelect,
  badge,
}: {
  name: string;
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onSelect?: () => void;
  badge?: string;
}) {
  return (
    <label
      className={`flex min-h-[56px] items-start gap-3 rounded-sch-card border px-3.5 py-3 transition-colors ${
        checked ? "border-ink bg-subtle" : "border-line"
      } ${disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-subtle/60"} has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ink`}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        disabled={disabled}
        onChange={() => onSelect?.()}
        className="mt-0.5 size-4 shrink-0 accent-[var(--ink)]"
      />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-[0.875rem] font-medium text-foreground">{label}</span>
          {badge ? <StatusChip tone="muted">{badge}</StatusChip> : null}
        </span>
        <span className="mt-0.5 block text-xs leading-relaxed text-muted">{description}</span>
      </span>
    </label>
  );
}

const SELECT = `${INPUT} pr-8`;
const DEFAULT_QUIET: QuietHours = { start: "21:00", end: "08:00", mode: "defer" };

export interface ScheduleHandlers {
  onAnchor: (a: RegistryAnchor) => void;
  onAmount: (v: string) => void;
  onUnit: (u: OffsetUnit) => void;
  onSkip: (v: boolean) => void;
  onQuiet: (q: QuietHours | null) => void;
}

/** «¿Cuánto tiempo?» + «Más opciones» for a scheduled trigger. */
export function ScheduleOptions({
  anchors,
  schedule,
  anchorFixed,
  error,
  h,
}: {
  anchors: readonly RegistryAnchor[];
  schedule: ScheduleState;
  anchorFixed: boolean;
  error?: string | null;
  h: ScheduleHandlers;
}) {
  const anchor = anchors.find((a) => a.key === schedule.anchor) ?? null;
  const summary = scheduleSummary(schedule, anchor?.label);
  const q = schedule.quietHours;
  return (
    <fieldset className="flex min-w-0 flex-col gap-4 rounded-sch-card border border-line px-3.5 py-3.5">
      <legend className="px-1 text-[0.8125rem] font-semibold text-foreground">{SCHEDULE_COPY.howLong}</legend>
      <div className="grid gap-3 sm:grid-cols-[7rem_9rem_minmax(0,1fr)]">
        <Field label={SCHEDULE_COPY.amountLabel} error={error ?? undefined}>
          <input
            className={INPUT}
            inputMode="numeric"
            value={schedule.amount}
            onChange={(e) => h.onAmount(e.target.value)}
            aria-invalid={!!error || undefined}
            autoComplete="off"
          />
        </Field>
        <Field label={SCHEDULE_COPY.unitLabel}>
          <select className={SELECT} value={schedule.unit} onChange={(e) => h.onUnit(e.target.value as OffsetUnit)}>
            {(Object.keys(UNIT_LABEL) as OffsetUnit[]).map((u) => (
              <option key={u} value={u}>
                {UNIT_LABEL[u]}
              </option>
            ))}
          </select>
        </Field>
        <Field label={SCHEDULE_COPY.momentLabel}>
          <select
            className={SELECT}
            value={schedule.anchor}
            disabled={anchorFixed}
            onChange={(e) => {
              const next = anchors.find((a) => a.key === e.target.value);
              if (next) h.onAnchor(next);
            }}
          >
            {anchors.map((a) => (
              <option key={a.key} value={a.key}>
                {a.label}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {anchorFixed ? <p className="text-xs text-muted">{ANCHOR_FIXED_NOTE}</p> : null}
      <p aria-live="polite" className="text-[0.875rem] font-medium text-foreground" data-testid="schedule-summary">
        {summary}
      </p>

      <details className="group" open={!!q || undefined}>
        <summary className="u-focus cursor-pointer rounded-sm text-[0.8125rem] font-medium text-muted hover:text-foreground">{SCHEDULE_COPY.moreOptions}</summary>
        <div className="mt-2 flex flex-col gap-1">
          {schedule.direction === "before" ? (
            <CheckRow checked={schedule.skipIfCreatedAfterFire} onChange={() => h.onSkip(!schedule.skipIfCreatedAfterFire)} hint={SCHEDULE_COPY.skipLateHint}>
              {SCHEDULE_COPY.skipLate}
            </CheckRow>
          ) : null}
          <CheckRow checked={!!q} onChange={() => h.onQuiet(q ? null : DEFAULT_QUIET)} hint={SCHEDULE_COPY.quietHint}>
            {SCHEDULE_COPY.quiet}
          </CheckRow>
          {q ? (
            <div className="grid gap-3 px-2 pt-1 sm:grid-cols-3">
              <Field label={SCHEDULE_COPY.quietFrom}>
                <input type="time" className={INPUT} value={q.start} onChange={(e) => h.onQuiet({ ...q, start: e.target.value })} />
              </Field>
              <Field label={SCHEDULE_COPY.quietTo}>
                <input type="time" className={INPUT} value={q.end} onChange={(e) => h.onQuiet({ ...q, end: e.target.value })} />
              </Field>
              <Field label={SCHEDULE_COPY.quietMode}>
                <select className={SELECT} value={q.mode} onChange={(e) => h.onQuiet({ ...q, mode: e.target.value as QuietHours["mode"] })}>
                  <option value="defer">{SCHEDULE_COPY.quietDefer}</option>
                  <option value="skip">{SCHEDULE_COPY.quietSkip}</option>
                </select>
              </Field>
            </div>
          ) : null}
        </div>
      </details>
    </fieldset>
  );
}

export function EventStep({
  events,
  anchors = [],
  value,
  kind = "event",
  schedule = null,
  readOnly,
  scheduleError,
  onSelect,
  ...rest
}: {
  events: readonly RegistryEvent[];
  anchors?: readonly RegistryAnchor[];
  value: string | null;
  kind?: "event" | "scheduled";
  schedule?: ScheduleState | null;
  readOnly: boolean;
  scheduleError?: string | null;
  onSelect: (e: RegistryEvent) => void;
} & Partial<ScheduleHandlers>) {
  const h: ScheduleHandlers = {
    onAnchor: rest.onAnchor ?? (() => {}),
    onAmount: rest.onAmount ?? (() => {}),
    onUnit: rest.onUnit ?? (() => {}),
    onSkip: rest.onSkip ?? (() => {}),
    onQuiet: rest.onQuiet ?? (() => {}),
  };
  const scheduled = kind === "scheduled" && !!schedule;

  if (readOnly) {
    if (scheduled) {
      return (
        <div className="flex flex-col gap-3">
          <RadioCard name="evento" label={SCHEDULED_CARD.label} description={SCHEDULED_CARD.description} checked disabled />
          <ScheduleOptions anchors={anchors} schedule={schedule!} anchorFixed error={scheduleError} h={h} />
        </div>
      );
    }
    const ev = events.find((e) => e.type === value);
    return (
      <div className="flex flex-col gap-3">
        <RadioCard name="evento" label={ev?.label ?? value ?? "Evento"} description={ev?.description ?? ""} checked disabled />
        <Notice>{EVENT_FIXED_NOTE}</Notice>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-6">
      {ENTITY_ORDER.map((entity) => {
        const group = events.filter((e) => e.entity === entity);
        if (!group.length) return null;
        return (
          <fieldset key={entity} className="flex min-w-0 flex-col gap-2">
            <legend className="mb-2 text-[0.8125rem] font-semibold text-foreground">{ENTITY_GROUP_LABEL[entity]}</legend>
            <div className="grid gap-2 md:grid-cols-2">
              {group.map((e) => (
                <RadioCard
                  key={e.type}
                  name="evento"
                  label={e.label}
                  description={e.description}
                  checked={kind === "event" && value === e.type}
                  onSelect={() => onSelect(e)}
                />
              ))}
            </div>
          </fieldset>
        );
      })}
      {anchors.length ? (
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="mb-2 text-[0.8125rem] font-semibold text-foreground">{SCHEDULED_GROUP_LABEL}</legend>
          <div className="grid gap-2 md:grid-cols-2">
            <RadioCard
              name="evento"
              label={SCHEDULED_CARD.label}
              description={SCHEDULED_CARD.description}
              checked={scheduled}
              onSelect={() => {
                if (!scheduled) h.onAnchor(anchors[0]);
              }}
            />
          </div>
          {scheduled ? <ScheduleOptions anchors={anchors} schedule={schedule!} anchorFixed={false} error={scheduleError} h={h} /> : null}
        </fieldset>
      ) : null}
    </div>
  );
}
