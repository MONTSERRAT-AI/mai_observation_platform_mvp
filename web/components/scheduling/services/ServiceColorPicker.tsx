"use client";

import { useId } from "react";
import { SERVICE_COLOR_LABEL, SERVICE_COLORS, serviceColorClass } from "@/lib/serviceColor";

/**
 * fase-2 A — the colour of a service: one of the curated palette (no free colour picker). A
 * radio group of swatches, each drawn as the Agenda block it will paint (fill + hairline), so
 * what is picked is what the agenda shows; the name is the accessible name and the tooltip.
 * Native radios: arrows move, Space picks, the focus ring is the shared `u-focus`. 44 px targets
 * on touch widths, 32 px from `lg`.
 */
export function ServiceColorPicker({ name, value, onChange, idPrefix }: { name: string; value: string; onChange: (color: string) => void; idPrefix?: string }) {
  const auto = useId();
  return (
    <div className="flex flex-wrap gap-1.5" data-service-color-picker="">
      {SERVICE_COLORS.map((c, i) => {
        const id = i === 0 && idPrefix ? idPrefix : `${auto}-${c}`;
        const on = c === value;
        return (
          <label key={c} htmlFor={id} title={SERVICE_COLOR_LABEL[c]} className="u-focus relative inline-flex cursor-pointer rounded-full">
            <input id={id} type="radio" name={name} value={c} checked={on} onChange={() => onChange(c)} aria-label={SERVICE_COLOR_LABEL[c]} className="peer sr-only" />
            <span
              aria-hidden
              data-color={c}
              className={`${serviceColorClass(c)} inline-flex size-[44px] items-center justify-center rounded-full border bg-[var(--svc-fill)] transition-shadow motion-reduce:transition-none lg:size-8 ${
                on ? "border-[var(--svc-ink)] shadow-[0_0_0_2px_var(--surface),0_0_0_4px_var(--foreground)]" : "border-[var(--svc-edge)] hover:border-[var(--svc-dot)]"
              }`}
            >
              {on ? (
                <svg viewBox="0 0 16 16" className="size-4 text-[var(--svc-ink)]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3.5 8.5l3 3 6-7" />
                </svg>
              ) : null}
            </span>
          </label>
        );
      })}
    </div>
  );
}
