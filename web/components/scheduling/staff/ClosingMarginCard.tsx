"use client";

import { useId, useState } from "react";
import { Popover } from "@/components/ui/Popover";
import { Button } from "@/components/ui/controls";
import { ConfirmLayer } from "@/components/ui/module/ConfirmLayer";
import { applyClosingMarginToAllAction, setClosingMarginAction } from "@/lib/schedulingAdminActions";

/**
 * FASE 3 · PR B — «Permitir terminar después de la hora de salida» in a professional's Horario.
 *
 * Off by default. On: a service that STARTS inside their hours (and the site's) may END up to
 * «Margen» minutes after their end of shift, even after the site closes; breaks, time off,
 * closures and other appointments still block that time. The same rule runs everywhere the
 * engine books (bot, booking page, «Nueva cita», reschedule) — see availability.ts.
 *
 * The why lives behind ⓘ; the card itself is a switch, a number and a save. The bulk
 * «Aplicar este margen a todos los profesionales» is offered only to whoever may change the
 * whole site (canApplyAll — team.manage + hours.manage, checked again on the server).
 *
 * Callers KEY it on the stored value (marginKey), so a save here or the bulk one — which
 * refreshes the ficha — remounts it on what is now stored.
 */
export const marginKey = (staffId: string, m: { enabled: boolean; minutes: number }) => `${staffId}:${m.enabled ? 1 : 0}:${m.minutes}`;

export const MARGIN_PRESETS = [10, 15, 20, 30] as const;
const MIN = 5;
const MAX = 120;

export function validMargin(v: string): number | null {
  if (!/^\d+$/.test(v.trim())) return null;
  const n = Number(v);
  return n >= MIN && n <= MAX ? n : null;
}

export function ClosingMarginCard(props: {
  clientId: string;
  staffId: string;
  staffName: string;
  siteId: string;
  siteName: string;
  margin: { enabled: boolean; minutes: number };
  canEdit: boolean;
  canApplyAll: boolean;
  onSaved: (message: string) => void;
}) {
  const headId = useId();
  const [enabled, setEnabled] = useState(props.margin.enabled);
  const [minutes, setMinutes] = useState(String(props.margin.minutes));
  const [state, setState] = useState<"idle" | "saving" | "applying">("idle");
  const [error, setError] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);

  const n = validMargin(minutes);
  const dirty = enabled !== props.margin.enabled || (n ?? -1) !== props.margin.minutes;
  const invalid = n === null;

  const save = async () => {
    if (invalid) {
      setError(`Escribe entre ${MIN} y ${MAX} minutos.`);
      return;
    }
    setState("saving");
    setError(null);
    const r = await setClosingMarginAction(props.clientId, props.staffId, { enabled, minutes: n });
    setState("idle");
    if (!r.ok) return setError(r.error ?? "No se pudo guardar.");
    props.onSaved(enabled ? `${props.staffName} puede terminar hasta ${n} min después de su hora de salida.` : `${props.staffName} termina dentro de su horario.`);
  };

  const applyAll = async () => {
    if (invalid) return;
    setState("applying");
    setError(null);
    const r = await applyClosingMarginToAllAction(props.clientId, props.siteId, { enabled, minutes: n });
    setState("idle");
    setConfirmAll(false);
    if (!r.ok) return setError(r.error ?? "No se pudo aplicar.");
    props.onSaved(`Margen aplicado a ${r.count ?? 0} profesionales de ${props.siteName}.`);
  };

  return (
    <section aria-labelledby={headId} className="flex flex-col gap-3 rounded-[14px] px-5 py-4 shadow-[inset_0_0_0_1px_var(--line)]">
      <div className="flex items-center gap-2">
        <h3 id={headId} className="min-w-0 flex-1 text-[15px] font-medium">
          Hora de salida
        </h3>
        <MarginInfo />
      </div>

      <label className="flex items-start gap-3">
        <input
          type="checkbox"
          role="switch"
          checked={enabled}
          disabled={!props.canEdit || state !== "idle"}
          onChange={(e) => setEnabled(e.target.checked)}
          className="u-ag-switch mt-0.5"
        />
        <span className="text-[14px]">Permitir terminar después de la hora de salida</span>
      </label>

      <div className={`flex flex-wrap items-center gap-2 ${enabled ? "" : "opacity-60"}`}>
        <label htmlFor={`${headId}-min`} className="text-[13px] text-muted">
          Margen
        </label>
        <div role="group" aria-label="Márgenes frecuentes" className="flex flex-wrap gap-1.5">
          {MARGIN_PRESETS.map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={n === v}
              disabled={!props.canEdit || !enabled || state !== "idle"}
              onClick={() => setMinutes(String(v))}
              className={`u-focus inline-flex h-[36px] items-center rounded-[10px] border px-3 text-[13px] font-medium tabular-nums transition-colors ${
                n === v ? "border-[var(--ink)] bg-[var(--ink)] text-[var(--ink-fg)]" : "border-[var(--line-strong)] bg-[var(--surface)] hover:bg-[var(--subtle)]"
              }`}
            >
              {v} min
            </button>
          ))}
        </div>
        <span className="inline-flex h-[36px] items-center gap-1.5 rounded-[10px] border border-[var(--line-strong)] bg-[var(--surface)] px-2.5">
          <input
            id={`${headId}-min`}
            inputMode="numeric"
            value={minutes}
            disabled={!props.canEdit || !enabled || state !== "idle"}
            aria-invalid={enabled && invalid}
            onChange={(e) => setMinutes(e.target.value)}
            className="w-[3ch] bg-transparent text-right text-[14px] tabular-nums outline-none focus-visible:outline-solid"
          />
          <span className="text-[13px] text-muted">min</span>
        </span>
      </div>

      {error ? (
        <p role="alert" className="text-[13px] text-[var(--danger)]">
          {error}
        </p>
      ) : null}

      {props.canEdit ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" onClick={() => void save()} disabled={!dirty || state !== "idle"} loading={state === "saving"} loadingLabel="Guardando…">
            Guardar
          </Button>
          {props.canApplyAll ? (
            <Button size="sm" onClick={() => setConfirmAll(true)} disabled={invalid || state !== "idle"}>
              Aplicar este margen a todos los profesionales
            </Button>
          ) : null}
        </div>
      ) : null}

      {confirmAll && n !== null ? (
        <ConfirmLayer
          id="closing-margin-all"
          title="¿Aplicar a todos los profesionales?"
          body={enabled ? `Todos los profesionales de ${props.siteName} podrán terminar hasta ${n} min después de su hora de salida.` : `Ningún profesional de ${props.siteName} podrá terminar después de su hora de salida.`}
          cancelLabel="Volver"
          confirmLabel="Aplicar a todos"
          tone="primary"
          pending={state === "applying"}
          onCancel={() => setConfirmAll(false)}
          onConfirm={() => void applyAll()}
        />
      ) : null}
    </section>
  );
}

function MarginInfo() {
  return (
    <Popover
      label="Cómo funciona el margen"
      align="right"
      contentWidth={288}
      sheetOnMobile
      renderTrigger={({ ref, open, toggle, controls }) => (
        <button
          ref={ref}
          type="button"
          onClick={toggle}
          aria-expanded={open}
          aria-controls={controls}
          aria-label="Cómo funciona el margen"
          className="u-focus inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-subtle hover:text-foreground aria-expanded:bg-subtle aria-expanded:text-foreground"
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
            <circle cx="8" cy="8" r="6.2" />
            <path d="M8 7.2v4M8 4.9v.2" />
          </svg>
        </button>
      )}
    >
      <div className="flex flex-col gap-2 p-3.5 text-xs leading-relaxed text-muted">
        <p className="text-[0.8125rem] font-semibold leading-snug text-foreground">Terminar después de la hora de salida</p>
        <p>La cita debe empezar dentro del horario del profesional y de la sede. Con el margen, puede terminar hasta esos minutos después de su hora de salida, aunque la sede ya haya cerrado.</p>
        <p>Ejemplo: sale a las 19:00 con 20 min de margen. Un servicio de 50 min a las 18:30 sí (termina 19:20); a las 18:40, no (terminaría 19:30).</p>
        <p>Aplica al bot, la página de reservas y la agenda.</p>
      </div>
    </Popover>
  );
}
