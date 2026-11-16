"use client";

/**
 * hooks-2 — step 1 «¿Cuándo?»: the registry's events as radio cards grouped Citas · Pagos ·
 * Conversaciones, then the «Programados — próximamente» group shown disabled. In edit mode the event
 * is fixed (the API refuses a change), so it is shown read-only with a note.
 */
import { Notice } from "@/components/ui/module/FormKit";
import { ENTITY_GROUP_LABEL, ENTITY_ORDER, SCHEDULED_GROUP_LABEL, SCHEDULED_PLACEHOLDERS } from "@/lib/outbound/labels";
import type { RegistryEvent } from "@/lib/outbound/types";
import { StatusChip } from "../kit";

export const EVENT_FIXED_NOTE = "El evento no se puede cambiar en una automatización que ya existe. Si quieres avisar otro evento, crea una nueva.";
export const SOON = "Próximamente";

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

export function EventStep({
  events,
  value,
  readOnly,
  onSelect,
}: {
  events: readonly RegistryEvent[];
  value: string | null;
  readOnly: boolean;
  onSelect: (e: RegistryEvent) => void;
}) {
  if (readOnly) {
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
                <RadioCard key={e.type} name="evento" label={e.label} description={e.description} checked={value === e.type} onSelect={() => onSelect(e)} />
              ))}
            </div>
          </fieldset>
        );
      })}
      <fieldset disabled className="flex min-w-0 flex-col gap-2">
        <legend className="mb-2 text-[0.8125rem] font-semibold text-muted">{SCHEDULED_GROUP_LABEL}</legend>
        <div className="grid gap-2 md:grid-cols-2">
          {SCHEDULED_PLACEHOLDERS.map((p) => (
            <RadioCard key={p.label} name="evento-programado" label={p.label} description={p.description} checked={false} disabled badge={SOON} />
          ))}
        </div>
      </fieldset>
    </div>
  );
}
