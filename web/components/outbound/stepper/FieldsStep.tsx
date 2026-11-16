"use client";

/**
 * hooks-2 — step 4 «¿Qué datos?»: a checkbox per field of the event (recommended ones preselected,
 * personal ones marked), and beside it a live PREVIEW of the JSON built from the business's most
 * recent real record (debounced; nothing is sent).
 */
import { useEffect, useRef, useState } from "react";
import { CheckItem, CheckList } from "@/components/ui/module/FormKit";
import { Chip } from "@/components/ui/primitives";
import { COPY } from "@/lib/outbound/labels";
import { prettyJson } from "@/lib/outbound/format";
import type { PreviewResult, RegistryEvent } from "@/lib/outbound/types";
import { CodeBlock, InlineError } from "../kit";
import { useOutbound } from "../OutboundData";

export const PERSONAL_CHIP = "Datos personales";
export const RESET_FIELDS = "Volver a los recomendados";
export const PREVIEW_LABEL = "Vista previa";
export const PREVIEW_DEBOUNCE_MS = 300;
export const PREVIEW_UPDATED = "Vista previa actualizada";

export type PreviewState = { state: "loading" } | { state: "error"; error: string } | { state: "ready"; data: PreviewResult };

function usePreview(eventType: string, fields: readonly string[]) {
  const { api } = useOutbound();
  const [nonce, setNonce] = useState(0);
  const reqKey = `${eventType}|${fields.join(",")}|${nonce}`;
  // The latest answer, tagged with the request it answers; anything else reads as «loading».
  const [res, setRes] = useState<{ reqKey: string; value: PreviewState } | null>(null);
  const latest = useRef(reqKey);
  useEffect(() => {
    latest.current = reqKey;
    const [type, list] = reqKey.split("|");
    if (!list) return;
    const t = setTimeout(async () => {
      const r = await api.preview({ event_type: type, fields: list.split(",") });
      if (latest.current !== reqKey) return; // a newer request superseded this one
      setRes({ reqKey, value: r.ok ? { state: "ready", data: r.data } : { state: "error", error: r.error } });
    }, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [api, reqKey]);
  const preview: PreviewState = res && res.reqKey === reqKey ? res.value : { state: "loading" };
  return { preview, retry: () => setNonce((n) => n + 1) };
}

const EMPTY_FIELDS = "Marca al menos un dato para ver cómo se verá.";
const NO_RECORDS = "Aún no hay registros de este tipo para previsualizar.";

/** The short screen-reader message for the preview. Empty while loading (no chatter per toggle) and
 *  on error (InlineError is already role=alert; saying it twice would double the announcement). */
export function previewAnnouncement(count: number, preview: PreviewState): string {
  if (count === 0) return EMPTY_FIELDS;
  if (preview.state !== "ready") return "";
  if (!preview.data.payload) return preview.data.message ?? NO_RECORDS;
  return `${PREVIEW_UPDATED}: ${count === 1 ? "1 dato" : `${count} datos`}`;
}

export function FieldsStep({
  event,
  fields,
  error,
  onToggle,
  onReset,
}: {
  event: RegistryEvent;
  fields: readonly string[];
  /** Validation message (no field chosen) after a «Siguiente». */
  error?: string | null;
  onToggle: (key: string) => void;
  onReset: () => void;
}) {
  const { preview, retry } = usePreview(event.type, fields);
  const isDefault = fields.length === event.default_fields.length && event.default_fields.every((f) => fields.includes(f));
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="mb-2 flex w-full items-center justify-between gap-2">
          <span className="text-[0.8125rem] font-medium text-foreground">
            Datos a enviar <span className="font-normal text-muted">({fields.length} de {event.fields.length})</span>
          </span>
        </legend>
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted">Los recomendados ya están marcados. Los datos personales solo se envían si los marcas.</p>
          {!isDefault ? (
            <button type="button" onClick={onReset} className="u-focus shrink-0 rounded-sm text-xs font-medium text-muted underline underline-offset-2 hover:text-foreground">
              {RESET_FIELDS}
            </button>
          ) : null}
        </div>
        <CheckList>
          {event.fields.map((f) => (
            <CheckItem
              key={f.key}
              checked={fields.includes(f.key)}
              onChange={() => onToggle(f.key)}
              hint={<span className="u-mono">{f.key}</span>}
            >
              <span className="flex flex-wrap items-center gap-2">
                {f.label}
                {f.personal ? <Chip tone="warn">{PERSONAL_CHIP}</Chip> : null}
              </span>
            </CheckItem>
          ))}
        </CheckList>
        {error ? (
          <span role="alert" className="text-xs text-danger">
            {error}
          </span>
        ) : null}
      </fieldset>

      <section aria-label={PREVIEW_LABEL} className="flex min-w-0 flex-col gap-2 lg:sticky lg:top-4 lg:self-start">
        <h3 className="text-[0.8125rem] font-medium text-foreground">{PREVIEW_LABEL}</h3>
        {/* The JSON itself is NOT in a live region (it would be read out whole on every toggle);
            a short always-mounted sr-only message says what changed instead. */}
        <p role="status" aria-live="polite" className="sr-only" data-testid="preview-live">
          {previewAnnouncement(fields.length, preview)}
        </p>
        <div aria-busy={preview.state === "loading" || undefined}>
          {fields.length === 0 ? (
            <p className="rounded-lg border border-line bg-subtle px-3 py-6 text-center text-sm text-muted">{EMPTY_FIELDS}</p>
          ) : preview.state === "loading" ? (
            <div className="flex h-40 flex-col gap-2 rounded-lg border border-line bg-subtle p-3">
              <span className="sr-only">Cargando vista previa…</span>
              {[60, 40, 75, 50, 30].map((w, i) => (
                <span key={i} aria-hidden className="h-3 rounded bg-chip motion-safe:animate-pulse" style={{ width: `${w}%` }} />
              ))}
            </div>
          ) : preview.state === "error" ? (
            <InlineError onRetry={retry}>{preview.error}</InlineError>
          ) : preview.data.payload ? (
            <CodeBlock label="JSON" code={prettyJson(null, preview.data.payload)} copyText={JSON.stringify(preview.data.payload)} maxHeight="28rem" />
          ) : (
            <p className="rounded-lg border border-line bg-subtle px-3 py-6 text-center text-sm text-muted">
              {preview.data.message ?? NO_RECORDS}
            </p>
          )}
        </div>
        <p className="text-[0.8125rem] font-medium text-foreground">{COPY.previewCaption}</p>
        <p className="text-xs text-muted">{COPY.previewNote} Algunos datos pueden ir vacíos si tu registro más reciente no los tiene.</p>
      </section>
    </div>
  );
}
