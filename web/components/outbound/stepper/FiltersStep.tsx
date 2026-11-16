"use client";

/**
 * hooks-2 — step 2 «¿Para cuáles?»: only the filters the chosen event offers, each a row of toggle
 * chips with «Todos» first (= the key absent, the default). A live sentence says what will be sent.
 */
import { FILTER_LABEL } from "@/lib/outbound/labels";
import { summarySentence } from "@/lib/outbound/sentence";
import { filterOptions, visibleFilterKeys } from "@/lib/outbound/stepper";
import type { OutboundCatalog, OutboundFilterKey, Registry, RegistryEvent, TriggerFilters } from "@/lib/outbound/types";

export const NO_FILTERS = "Este evento no tiene filtros; avisamos siempre.";
export const ALL_LABEL = "Todos";
export const FILTER_HINT = "Marca uno o varios. Sin marcar, avisamos de todos.";

const CHIP =
  "u-focus inline-flex min-h-[44px] items-center gap-1.5 rounded-full border px-3 text-[0.8125rem] font-medium transition-colors lg:min-h-[2.125rem]";
const chipClass = (on: boolean, inactive = false) =>
  `${CHIP} ${on ? "border-ink bg-ink text-ink-fg" : `border-line-strong bg-surface hover:bg-subtle ${inactive ? "text-muted" : "text-foreground"}`}`;

export function FiltersStep({
  event,
  registry,
  catalog,
  filters,
  onToggle,
  onClear,
}: {
  event: RegistryEvent;
  registry: Registry;
  catalog: OutboundCatalog;
  filters: TriggerFilters;
  onToggle: (key: OutboundFilterKey, value: string) => void;
  onClear: (key: OutboundFilterKey) => void;
}) {
  const keys = visibleFilterKeys(event, catalog, filters);
  const sentence = summarySentence(event.type, event.filter_keys, filters, catalog);
  return (
    <div className="flex flex-col gap-6">
      <p aria-live="polite" className="rounded-sch-card border border-line bg-subtle px-4 py-3 text-[0.9375rem] font-medium text-foreground">
        <span className="sr-only">Se enviarán: </span>
        <span data-testid="summary-sentence">{sentence}</span>
      </p>
      {keys.length === 0 ? (
        <p className="text-sm text-muted">{NO_FILTERS}</p>
      ) : (
        keys.map((key) => {
          const selected = filters[key] ?? [];
          const opts = filterOptions(key, registry, catalog, selected);
          return (
            <fieldset key={key} className="flex min-w-0 flex-col gap-1.5">
              <legend className="mb-1.5 text-[0.8125rem] font-medium text-foreground">{FILTER_LABEL[key]}</legend>
              {opts.length === 0 ? (
                <p className="text-xs text-muted">No hay opciones todavía; avisamos de todos.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5" role="group" aria-label={FILTER_LABEL[key]}>
                  <button type="button" aria-pressed={selected.length === 0} onClick={() => onClear(key)} className={chipClass(selected.length === 0)}>
                    {ALL_LABEL}
                  </button>
                  {opts.map((o) => {
                    const on = selected.includes(o.value);
                    return (
                      <button key={o.value} type="button" aria-pressed={on} onClick={() => onToggle(key, o.value)} className={chipClass(on, o.inactive)}>
                        {on ? <span aria-hidden>✓</span> : null}
                        {o.label}
                      </button>
                    );
                  })}
                </div>
              )}
              <span className="text-xs text-muted">{FILTER_HINT}</span>
            </fieldset>
          );
        })
      )}
    </div>
  );
}
