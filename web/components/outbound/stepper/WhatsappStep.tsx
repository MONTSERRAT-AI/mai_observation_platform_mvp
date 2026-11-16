"use client";

/**
 * hooks-3 — optional step «Mensaje de WhatsApp» (appointment triggers, event or scheduled). The owner
 * pastes the template text exactly as Meta approved it; one row per detected {{n}} picks a field
 * and a fallback; quick-reply payload rows follow. A phone-style preview renders the message with
 * REAL data from the preview route (the next send for a scheduled trigger), debounced. Nothing is
 * sent from here.
 */
import { useEffect, useRef, useState } from "react";
import { Button, Field, INPUT, TEXTAREA } from "@/components/ui/controls";
import { WHATSAPP_COPY } from "@/lib/outbound/labels";
import { placeholders, toUnsaved, type StepperState, type WaParam, type WhatsappState } from "@/lib/outbound/stepper";
import type { PreviewResult, RegistryEvent, RegistryWhatsapp } from "@/lib/outbound/types";
import { useOutbound } from "../OutboundData";

const SELECT = `${INPUT} pr-8`;
const FALLBACK_LANGUAGES: RegistryWhatsapp["languages"] = [{ code: "es_CO", label: "Español (Colombia)" }];

export interface WhatsappHandlers {
  onEnable: () => void;
  onDisable: () => void;
  onPatch: (patch: Partial<Omit<WhatsappState, "params">>) => void;
  onParam: (index: number, patch: Partial<WaParam>) => void;
}

type PreviewLoad = { state: "idle" } | { state: "loading" } | { state: "ready"; data: PreviewResult } | { state: "error"; error: string };

/** The rendered message in a phone-ish frame. */
export function PhonePreview({ preview, header, buttons }: { preview: PreviewLoad; header: string; buttons: number }) {
  const wa = preview.state === "ready" ? preview.data.whatsapp : null;
  const text = wa && "text" in wa ? wa.text : null;
  const reason = wa && "reason" in wa ? wa.reason : null;
  const error = wa && "error" in wa ? wa.error : preview.state === "error" ? preview.error : null;
  return (
    <figure className="flex flex-col gap-2" aria-label={WHATSAPP_COPY.preview}>
      <figcaption className="text-[0.8125rem] font-semibold text-foreground">{WHATSAPP_COPY.preview}</figcaption>
      <div className="mx-auto w-full max-w-[22rem] rounded-[1.75rem] border border-line-strong bg-subtle p-3 shadow-[var(--shadow-float)]">
        <div className="mx-auto mb-3 h-1.5 w-16 rounded-full bg-line" aria-hidden />
        <div className="min-h-[9rem] rounded-2xl bg-surface/60 p-2.5">
          {text ? (
            <div className="max-w-[92%] rounded-xl rounded-tl-sm border border-line bg-[color-mix(in_oklab,var(--success)_12%,var(--surface))] px-3 py-2 text-[0.8125rem] leading-relaxed text-foreground">
              {header ? <p className="mb-1 font-semibold">{header}</p> : null}
              <p className="whitespace-pre-wrap break-words" data-testid="wa-preview-text">
                {text}
              </p>
            </div>
          ) : (
            <p className="p-2 text-xs text-muted">{preview.state === "loading" ? "…" : error ?? WHATSAPP_COPY.previewEmpty}</p>
          )}
          {text && buttons > 0 ? (
            <div className="mt-1.5 flex max-w-[92%] flex-col gap-1">
              {Array.from({ length: buttons }, (_, i) => (
                <span key={i} className="rounded-xl border border-line bg-surface px-3 py-1.5 text-center text-xs font-medium text-muted">
                  {WHATSAPP_COPY.buttonLabel(i + 1)}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      </div>
      {text ? <p className="text-center text-xs text-muted">{WHATSAPP_COPY.previewSample}</p> : null}
      {text && reason ? (
        <p className="text-center text-xs text-danger">
          {WHATSAPP_COPY.previewNotSent} {reason}
        </p>
      ) : null}
      {text && error ? <p className="text-center text-xs text-danger">{error}</p> : null}
    </figure>
  );
}

export function WhatsappStep({
  state,
  event,
  config,
  h,
}: {
  state: StepperState;
  event: RegistryEvent;
  config: RegistryWhatsapp | null;
  h: WhatsappHandlers;
}) {
  const { api } = useOutbound();
  const w = state.whatsapp;
  const [preview, setPreview] = useState<PreviewLoad>({ state: "idle" });
  const seq = useRef(0);
  const unsaved = JSON.stringify(toUnsaved(state));

  useEffect(() => {
    if (!w || !w.body.trim()) return;
    const id = ++seq.current;
    const t = setTimeout(() => {
      setPreview({ state: "loading" });
      void api.preview(JSON.parse(unsaved)).then((r) => {
        if (id !== seq.current) return;
        setPreview(r.ok ? { state: "ready", data: r.data } : { state: "error", error: r.error });
      });
    }, 400);
    return () => clearTimeout(t);
  }, [api, unsaved, w]);

  if (!w) {
    return (
      <div className="flex flex-col items-start gap-3 rounded-sch-card border border-dashed border-line-strong px-4 py-5">
        <p className="text-[0.875rem] text-foreground">{WHATSAPP_COPY.intro}</p>
        <p className="text-xs text-muted">{WHATSAPP_COPY.addHint}</p>
        <Button variant="secondary" onClick={h.onEnable}>
          {WHATSAPP_COPY.add}
        </Button>
      </div>
    );
  }

  const indices = placeholders(w.body);
  const languages = config?.languages?.length ? config.languages : FALLBACK_LANGUAGES;
  const maxButtons = config?.quick_reply_max ?? 3;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="flex min-w-0 flex-col gap-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="max-w-prose text-[0.8125rem] text-muted">{WHATSAPP_COPY.intro}</p>
          <Button variant="tertiary" size="sm" onClick={h.onDisable}>
            {WHATSAPP_COPY.remove}
          </Button>
        </div>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
          <Field label={WHATSAPP_COPY.name} hint={WHATSAPP_COPY.nameHint}>
            <input
              className={`${INPUT} u-mono`}
              value={w.name}
              autoComplete="off"
              spellCheck={false}
              placeholder="recordatorio_cita"
              onChange={(e) => h.onPatch({ name: e.target.value })}
            />
          </Field>
          <Field label={WHATSAPP_COPY.language}>
            <select className={SELECT} value={w.language} onChange={(e) => h.onPatch({ language: e.target.value })}>
              {languages.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label} · {l.code}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field label={WHATSAPP_COPY.header} hint={WHATSAPP_COPY.headerHint} optional>
          <input className={INPUT} value={w.header} maxLength={60} onChange={(e) => h.onPatch({ header: e.target.value })} />
        </Field>
        <Field label={WHATSAPP_COPY.body} hint={WHATSAPP_COPY.bodyHint}>
          <textarea className={TEXTAREA} rows={5} maxLength={1024} value={w.body} onChange={(e) => h.onPatch({ body: e.target.value })} />
        </Field>

        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="mb-1 text-[0.8125rem] font-semibold text-foreground">{WHATSAPP_COPY.variables}</legend>
          {indices.length === 0 ? <p className="text-xs text-muted">{WHATSAPP_COPY.noVariables}</p> : null}
          {indices.map((n) => {
            const p = w.params[n] ?? { field: "", fallback: "" };
            return (
              <div key={n} className="grid items-end gap-2 sm:grid-cols-[3rem_minmax(0,1fr)_minmax(0,1fr)]">
                <span className="u-mono pb-3 text-[0.8125rem] font-semibold text-foreground">{`{{${n}}}`}</span>
                <Field label={WHATSAPP_COPY.field}>
                  <select className={SELECT} value={p.field} aria-invalid={!p.field || undefined} onChange={(e) => h.onParam(n, { field: e.target.value })}>
                    <option value="">{WHATSAPP_COPY.pickField}</option>
                    {event.fields.map((f) => (
                      <option key={f.key} value={f.key}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={WHATSAPP_COPY.fallback}>
                  <input
                    className={INPUT}
                    value={p.fallback}
                    maxLength={200}
                    placeholder={WHATSAPP_COPY.fallbackPlaceholder}
                    onChange={(e) => h.onParam(n, { fallback: e.target.value })}
                  />
                </Field>
              </div>
            );
          })}
          {indices.length ? <p className="text-xs text-muted">{WHATSAPP_COPY.fallbackHint}</p> : null}
        </fieldset>

        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="mb-1 text-[0.8125rem] font-semibold text-foreground">{WHATSAPP_COPY.buttons}</legend>
          <p className="text-xs text-muted">{WHATSAPP_COPY.buttonsHint}</p>
          {w.quickReplies.map((q, i) => (
            <div key={i} className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <Field label={WHATSAPP_COPY.buttonLabel(i + 1)}>
                  <input
                    className={`${INPUT} u-mono`}
                    value={q}
                    maxLength={256}
                    spellCheck={false}
                    onChange={(e) => h.onPatch({ quickReplies: w.quickReplies.map((x, j) => (j === i ? e.target.value : x)) })}
                  />
                </Field>
              </div>
              <Button variant="tertiary" size="sm" onClick={() => h.onPatch({ quickReplies: w.quickReplies.filter((_, j) => j !== i) })}>
                {WHATSAPP_COPY.removeButton}
              </Button>
            </div>
          ))}
          {w.quickReplies.length < maxButtons ? (
            <div>
              <Button variant="secondary" size="sm" onClick={() => h.onPatch({ quickReplies: [...w.quickReplies, "confirm:{appointment.id}"] })}>
                {WHATSAPP_COPY.addButton}
              </Button>
            </div>
          ) : null}
        </fieldset>
      </div>

      <PhonePreview preview={w.body.trim() ? preview : { state: "idle" }} header={w.header.trim()} buttons={w.quickReplies.length} />
    </div>
  );
}
