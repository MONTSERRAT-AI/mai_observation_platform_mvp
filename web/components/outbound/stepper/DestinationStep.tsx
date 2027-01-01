"use client";

/**
 * hooks-2 — step 3 «¿A dónde?»: pick an existing destination (name, host, status) or create one
 * inline. A new destination's signing secret is shown ONCE in <SecretPanel>, which only «Ya la
 * guardé» dismisses; the new destination is then the selected one.
 */
import { DIRECT_REMINDER } from "@/lib/outbound/stepper";
import { useState } from "react";
import { Notice } from "@/components/ui/module/FormKit";
import { SkeletonRows, LoadError } from "@/components/ui/module/States";
import { Button } from "@/components/ui/controls";
import { DESTINATION_STATUS } from "@/lib/outbound/labels";
import { splitUrl } from "@/lib/outbound/format";
import type { DestinationView, DestinationWithSecret } from "@/lib/outbound/types";
import { DestinationForm } from "../DestinationForm";
import { SecretPanel, StatusChip } from "../kit";
import { useOutbound } from "../OutboundData";

export const CREATE_NEW = "Crear uno nuevo";
export const NO_DESTINATIONS = "Aún no tienes destinos. Pega la dirección de tu automatización para crear el primero.";
export const PAUSED_NOTE = "Este destino está pausado: no recibirá nada hasta que lo reanudes en «Destinos». Puedes elegirlo igual.";
export const LIMIT_NOTE = (n: number) => `Ya tienes ${n} destinos, el máximo. Elige uno de la lista.`;

export function DestinationStep({
  value,
  onSelect,
  onCreateNew,
  onDirect,
}: {
  onDirect?: () => void;
  value: string | null;
  onSelect: (d: DestinationView) => void;
  /** «Crear uno nuevo» chosen: nothing is selected until the new one exists. */
  onCreateNew: () => void;
}) {
  const { destinations, registry, reloadDestinations } = useOutbound();
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<DestinationWithSecret | null>(null);

  if (destinations.state === "loading") return <SkeletonRows rows={3} label="Cargando destinos…" />;
  if (destinations.state === "error")
    return (
      <LoadError body={destinations.error}>
        <Button onClick={() => void reloadDestinations()}>Reintentar</Button>
      </LoadError>
    );

  const list = destinations.data;
  const limit = registry.state === "ready" ? registry.data.limits.destinations : Infinity;
  const atLimit = list.length >= limit;
  const showForm = !atLimit && (creating || (!onDirect && list.length === 0));
  const selected = list.find((d) => d.id === value) ?? null;

  function created(r: DestinationWithSecret) {
    onSelect(r.destination);
    setCreating(false);
    setSecret(r);
  }

  return (
    <div className="flex flex-col gap-4">
      {list.length > 0 || onDirect ? (
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="sr-only">Destinos</legend>
          {onDirect ? (
            <label className="flex min-h-[56px] cursor-pointer items-center gap-3 rounded-sch-card border border-line px-3.5 py-2.5">
              <input type="radio" name="destino" checked={value === DIRECT_REMINDER && !creating}
                onChange={() => { setCreating(false); onDirect(); }} className="u-focus size-4 accent-[var(--ink)]" />
              <span>WhatsApp de MAI <span className="block text-xs text-muted">Envío directo con una plantilla, sin URL.</span></span>
            </label>
          ) : null}
          {list.map((d) => {
            const st = DESTINATION_STATUS[d.status];
            const { host, path } = splitUrl(d.url);
            const on = value === d.id && !creating;
            return (
              <label
                key={d.id}
                className={`flex min-h-[56px] cursor-pointer items-center gap-3 rounded-sch-card border px-3.5 py-2.5 transition-colors hover:bg-subtle/60 ${on ? "border-ink bg-subtle" : "border-line"}`}
              >
                <input
                  type="radio"
                  name="destino"
                  checked={on}
                  onChange={() => {
                    setCreating(false);
                    onSelect(d);
                  }}
                  className="u-focus size-4 shrink-0 accent-[var(--ink)]"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[0.875rem] font-medium text-foreground">{d.name}</span>
                  <span className="u-mono block truncate text-xs text-muted" title={d.url}>
                    {host}
                    <span className="text-faint">{path}</span>
                  </span>
                </span>
                <StatusChip tone={st.tone}>{st.label}</StatusChip>
              </label>
            );
          })}
          {!atLimit ? (
            <label
              className={`flex min-h-[48px] cursor-pointer items-center gap-3 rounded-sch-card border border-dashed px-3.5 py-2.5 transition-colors hover:bg-subtle/60 ${creating ? "border-ink bg-subtle" : "border-line-strong"}`}
            >
              <input type="radio" name="destino" checked={creating} onChange={() => {
                  setCreating(true);
                  onCreateNew();
                }} className="u-focus size-4 shrink-0 accent-[var(--ink)]" />
              <span className="text-[0.875rem] font-medium text-foreground">{CREATE_NEW}</span>
            </label>
          ) : null}
        </fieldset>
      ) : (
        <p className="text-sm text-muted">{NO_DESTINATIONS}</p>
      )}

      {atLimit ? <Notice>{LIMIT_NOTE(list.length)}</Notice> : null}

      {showForm ? (
        <div className="rounded-sch-card border border-line p-4">
          <DestinationForm compact submitLabel="Crear destino" onCreated={created} onCancel={list.length > 0 ? () => setCreating(false) : undefined} />
        </div>
      ) : null}

      {selected && !creating && selected.status !== "active" ? <Notice tone="warn">{PAUSED_NOTE}</Notice> : null}

      {secret ? <SecretPanel secret={secret.secret} destinationName={secret.destination.name} onDone={() => setSecret(null)} /> : null}
    </div>
  );
}
