"use client";

/**
 * «Mensaje de WhatsApp» (appointment triggers, event or scheduled).
 *
 * WA-1: with a WhatsApp (Meta) connection the owner PICKS one of the business's approved templates
 * (a searchable list read from Meta, cached by MAI); MAI fills name, language, header, body and
 * buttons. The owner only maps each variable to a field (Meta's example value shown next to it) and
 * chooses, in plain Spanish, what each quick-reply button does. Raw payloads appear only under
 * «Ver detalles técnicos». Without a connection: a card to connect, plus «Configurar a mano».
 *
 * hooks-3 «manual» mode (paste the approved text, type the payloads) stays available under
 * «Avanzado», exactly as before. A phone-style preview renders header, body and buttons with REAL
 * data from the preview route, debounced. Nothing is sent from here.
 */
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Field, INPUT, TEXTAREA, buttonClass } from "@/components/ui/controls";
import { templateCategoryLabel, templateDisplayName, templateLanguageLabel, templateStatusLabel } from "@worker/inboxTemplates/model.js";
import { WA_META_COPY as M, WHATSAPP_COPY } from "@/lib/outbound/labels";
import { placeholders, quickReplyButtons, toUnsaved, type StepperState, type WaParam, type WhatsappState } from "@/lib/outbound/stepper";
import type { MetaTemplateView, PreviewResult, RegistryButtonAction, RegistryEvent, RegistryField, RegistryWhatsapp, TemplateList } from "@/lib/outbound/types";
import { useOutbound } from "../OutboundData";
import { RelTime, StatusChip } from "../kit";
import { WhatsAppTemplateBubble } from "../../whatsapp/WhatsAppTemplateBubble";
import { bubbleFromMetaView } from "@worker/whatsappMeta/bubble.js";

const SELECT = `${INPUT} pr-8`;
const FALLBACK_LANGUAGES: RegistryWhatsapp["languages"] = [{ code: "es_CO", label: "Español (Colombia)" }];
const FALLBACK_ACTIONS: RegistryButtonAction[] = [{ key: "none", label: "Sin acción", payload: null, entities: ["appointment", "payment", "conversation"] }];

export interface WhatsappHandlers {
  onEnable: (mode: "meta" | "manual") => void;
  onDisable: () => void;
  onPatch: (patch: Partial<Omit<WhatsappState, "params">>) => void;
  onParam: (index: number, patch: Partial<WaParam>) => void;
  /** WA-1 */
  onUseManual: () => void;
  onUseMeta: () => void;
  onPick: (view: MetaTemplateView) => void;
  /** The catalog loaded: refresh the saved pick's examples/status. */
  onCatalog: (view: MetaTemplateView) => void;
  onHeaderParam: (patch: Partial<WaParam>) => void;
  onButtonAction: (index: number, action: string) => void;
}

type PreviewLoad = { state: "idle" } | { state: "loading" } | { state: "ready"; data: PreviewResult } | { state: "error"; error: string };
type CatalogLoad = { state: "loading" } | { state: "ready"; data: TemplateList } | { state: "error"; error: string };

/** The rendered message in a phone-ish frame: header, body, footer, buttons. */
export function PhonePreview({
  preview,
  header,
  buttons,
  footer = "",
  emptyText = WHATSAPP_COPY.previewEmpty,
}: {
  preview: PreviewLoad;
  header: string;
  buttons: number | string[];
  footer?: string;
  emptyText?: string;
}) {
  const wa = preview.state === "ready" ? preview.data.whatsapp : null;
  const text = wa && "text" in wa ? wa.text : null;
  const reason = wa && "reason" in wa ? wa.reason : null;
  const error = wa && "error" in wa ? wa.error : preview.state === "error" ? preview.error : null;
  const shownHeader = wa && "text" in wa && wa.header_text ? wa.header_text : header;
  const labels =
    wa && "button_labels" in wa && Array.isArray(wa.button_labels)
      ? wa.button_labels
      : Array.isArray(buttons)
        ? buttons
        : Array.from({ length: buttons }, (_, i) => WHATSAPP_COPY.buttonLabel(i + 1));
  return (
    <figure className="flex flex-col gap-2" aria-label={WHATSAPP_COPY.preview}>
      <figcaption className="text-[0.8125rem] font-semibold text-foreground">{WHATSAPP_COPY.preview}</figcaption>
      <div className="mx-auto w-full max-w-[22rem] rounded-[1.75rem] border border-line-strong bg-subtle p-3 shadow-[var(--shadow-float)]">
        <div className="mx-auto mb-3 h-1.5 w-16 rounded-full bg-line" aria-hidden />
        <div className="min-h-[9rem] rounded-2xl bg-surface/60 p-2.5">
          {text ? (
            <WhatsAppTemplateBubble header={shownHeader || null} body={text} footer={footer || null} buttons={labels} className="max-w-[92%]" />
          ) : (
            <p className="p-2 text-xs text-muted">{preview.state === "loading" ? "…" : (error ?? emptyText)}</p>
          )}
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
  review = null,
  h,
}: {
  state: StepperState;
  event: RegistryEvent;
  config: RegistryWhatsapp | null;
  /** WA-1: the saved trigger's «Necesita revisión» reason. */
  review?: string | null;
  h: WhatsappHandlers;
}) {
  const { api, clientId, timeZone } = useOutbound();
  const w = state.whatsapp;
  const [preview, setPreview] = useState<PreviewLoad>({ state: "idle" });
  const [catalog, setCatalog] = useState<CatalogLoad>({ state: "loading" });
  const [refreshing, setRefreshing] = useState(false);
  const seq = useRef(0);
  const unsaved = JSON.stringify(toUnsaved(state));
  const previewable = !!w && (w.mode === "meta" ? !!w.meta : !!w.body.trim());

  // The catalog: on open, refreshed from Meta first when the cache is older than 10 minutes.
  useEffect(() => {
    let live = true;
    void api.whatsappTemplates(true).then((r) => {
      if (!live) return;
      setCatalog(r.ok ? { state: "ready", data: r.data } : { state: "error", error: r.error });
    });
    return () => {
      live = false;
    };
  }, [api]);

  // A saved pick gets Meta's current examples/status once the catalog is here.
  const pickedId = w?.mode === "meta" ? (w.meta?.id ?? null) : null;
  const synced = useRef<string | null>(null);
  useEffect(() => {
    if (catalog.state !== "ready" || !pickedId || synced.current === pickedId) return;
    const view = catalog.data.templates.find((t) => t.id === pickedId);
    synced.current = pickedId;
    if (view) h.onCatalog(view);
  }, [catalog, pickedId, h]);

  useEffect(() => {
    if (!previewable) return;
    const id = ++seq.current;
    const t = setTimeout(() => {
      setPreview({ state: "loading" });
      void api.preview(JSON.parse(unsaved)).then((r) => {
        if (id !== seq.current) return;
        setPreview(r.ok ? { state: "ready", data: r.data } : { state: "error", error: r.error });
      });
    }, 400);
    return () => clearTimeout(t);
  }, [api, unsaved, previewable]);

  async function refresh() {
    setRefreshing(true);
    const r = await api.refreshWhatsappTemplates();
    setRefreshing(false);
    setCatalog(r.ok ? { state: "ready", data: r.data } : { state: "error", error: r.error });
  }

  const connection = catalog.state === "ready" ? catalog.data.connection : null;
  const connected = !!connection && connection.connected;
  const settingsHref = `/clients/${encodeURIComponent(clientId)}/integraciones`;
  const actions = (config?.button_actions?.length ? config.button_actions : FALLBACK_ACTIONS).filter((a) => a.entities.includes(event.entity));

  const reviewBanner = review ? (
    <div role="status" className="rounded-sch-card border border-warn/40 bg-warn-soft px-4 py-3 text-[0.8125rem]">
      <p className="font-semibold text-warn">{M.reviewBanner}</p>
      <p className="mt-0.5 text-foreground">{review}</p>
      <p className="mt-0.5 text-muted">{M.reviewNotPaused}</p>
    </div>
  ) : null;

  // ── nothing added yet ──
  if (!w) {
    if (catalog.state === "loading") return <p className="text-[0.8125rem] text-muted">{M.loading}</p>;
    if (catalog.state === "ready" && !connected) return <ConnectCard href={settingsHref} onManual={() => h.onEnable("manual")} />;
    // Connected → pick from Meta. The catalog could not be read → the hooks-3 hand form.
    return (
      <div className="flex flex-col items-start gap-3 rounded-sch-card border border-dashed border-line-strong px-4 py-5">
        <p className="text-[0.875rem] text-foreground">{connected ? M.connectBody : WHATSAPP_COPY.intro}</p>
        <p className="text-xs text-muted">{WHATSAPP_COPY.addHint}</p>
        <Button variant="secondary" onClick={() => h.onEnable(connected ? "meta" : "manual")}>
          {WHATSAPP_COPY.add}
        </Button>
      </div>
    );
  }

  const removeButton = (
    <Button variant="tertiary" size="sm" onClick={h.onDisable}>
      {WHATSAPP_COPY.remove}
    </Button>
  );

  // ── manual (hooks-3) ──
  if (w.mode === "manual") {
    return (
      <div className="flex flex-col gap-4">
        {reviewBanner}
        <ManualEditor state={state} w={w} event={event} config={config} preview={preview} h={h} removeButton={removeButton} />
        {connected ? (
          <div>
            <Button variant="secondary" size="sm" onClick={h.onUseMeta}>
              {M.useMeta}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  // ── meta, no connection (e.g. from a ready-made preset) ──
  if (catalog.state === "ready" && !connected) {
    return (
      <div className="flex flex-col gap-4">
        <ConnectCard href={settingsHref} onManual={h.onUseManual} />
        <div>{removeButton}</div>
      </div>
    );
  }

  const invalid = connection && connection.connected && connection.status === "invalid";
  const m = w.meta;

  return (
    // While picking, the grid of previews takes the full width (each card IS a preview); once a
    // template is chosen, the full-size phone preview with real data sits beside the form.
    <div className={m ? "grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]" : "flex flex-col gap-6"}>
      <div className="flex min-w-0 flex-col gap-5">
        {reviewBanner}
        {invalid ? (
          <div role="alert" className="rounded-sch-card border border-danger/35 bg-danger/10 px-4 py-3 text-[0.8125rem]">
            <p className="font-semibold text-[var(--status-no_show-fg)]">{M.invalidConnection}</p>
            {connection.last_error ? <p className="mt-0.5 text-foreground">{connection.last_error}</p> : null}
            <Link className="mt-1 inline-block font-medium underline underline-offset-2" href={settingsHref}>
              {M.fixConnection}
            </Link>
          </div>
        ) : null}

        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="max-w-prose text-[0.8125rem] text-muted">{M.connectBody}</p>
          {removeButton}
        </div>

        {!m ? (
          <TemplatePicker catalog={catalog} refreshing={refreshing} onRefresh={() => void refresh()} onPick={h.onPick} timeZone={timeZone} />
        ) : (
          <>
            <ChosenTemplate pick={m} onChange={() => h.onPatch({ meta: null })} />
            <MetaVariables w={w} event={event} h={h} />
            <MetaButtons w={w} actions={actions} h={h} />
            <TechnicalDetails w={w} actions={config?.button_actions ?? FALLBACK_ACTIONS} />
          </>
        )}

        <details className="rounded-sch-card border border-line px-4 py-3">
          <summary className="cursor-pointer text-[0.8125rem] font-semibold text-foreground">{M.advanced}</summary>
          <p className="mt-2 text-xs text-muted">{M.advancedHint}</p>
          <div className="mt-2">
            <Button variant="secondary" size="sm" onClick={h.onUseManual}>
              {M.manualCta}
            </Button>
          </div>
        </details>
      </div>

      {m ? <PhonePreview preview={preview} header={m.header_text ?? ""} buttons={m.buttons.map((b) => b.text)} footer={m.footer ?? ""} emptyText={M.previewEmpty} /> : null}
    </div>
  );
}

// ── pieces ────────────────────────────────────────────────────────────────────

function ConnectCard({ href, onManual }: { href: string; onManual: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3 rounded-sch-card border border-dashed border-line-strong px-4 py-5">
      <p className="text-[0.9375rem] font-semibold text-foreground">{M.connectTitle}</p>
      <p className="max-w-prose text-[0.8125rem] text-muted">{M.connectBody}</p>
      <div className="flex flex-wrap gap-2">
        <Link href={href} className={buttonClass({ variant: "primary" })}>
          {M.connectCta}
        </Link>
        <Button variant="secondary" onClick={onManual}>
          {M.manualCta}
        </Button>
      </div>
    </div>
  );
}

const statusTone = (s: string) => (s === "APPROVED" ? "success" : s === "REJECTED" || s === "DISABLED" ? "error" : s === "PAUSED" || s === "PENDING" || s === "IN_APPEAL" ? "warn" : "muted");

function TemplatePicker({
  catalog,
  refreshing,
  onRefresh,
  onPick,
  timeZone,
}: {
  catalog: CatalogLoad;
  refreshing: boolean;
  onRefresh: () => void;
  onPick: (v: MetaTemplateView) => void;
  timeZone: string;
}) {
  const [q, setQ] = useState("");
  const list = useMemo(() => {
    if (catalog.state !== "ready") return [];
    const needle = q.trim().toLocaleLowerCase("es");
    return needle
      ? catalog.data.templates.filter((t) => t.name.toLocaleLowerCase("es").includes(needle) || templateDisplayName(t.name).toLocaleLowerCase("es").includes(needle))
      : catalog.data.templates;
  }, [catalog, q]);
  const fetchedAt = catalog.state === "ready" && catalog.data.connection.connected ? catalog.data.connection.templates_fetched_at : null;

  return (
    <section className="flex flex-col gap-3" aria-label={M.pickTitle}>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0 flex-1">
          <Field label={M.search}>
            <input className={INPUT} type="search" value={q} placeholder={M.searchPlaceholder} onChange={(e) => setQ(e.target.value)} />
          </Field>
        </div>
        <div className="flex items-center gap-2 pb-1">
          {fetchedAt ? (
            <span className="text-xs text-muted">
              {M.refreshedAt} <RelTime iso={fetchedAt} timeZone={timeZone} />
            </span>
          ) : null}
          <Button variant="secondary" size="sm" disabled={refreshing} onClick={onRefresh}>
            {refreshing ? M.refreshing : M.refresh}
          </Button>
        </div>
      </div>
      {catalog.state === "ready" && catalog.data.refresh_error ? <p className="text-xs text-danger">{catalog.data.refresh_error}</p> : null}
      {catalog.state === "loading" ? <p className="text-[0.8125rem] text-muted">{M.loading}</p> : null}
      {catalog.state === "error" ? <p className="text-[0.8125rem] text-danger">{`${M.loadError} ${catalog.error}`}</p> : null}
      {catalog.state === "ready" && catalog.data.templates.length === 0 ? <p className="text-[0.8125rem] text-muted">{M.empty}</p> : null}
      {catalog.state === "ready" && catalog.data.templates.length > 0 && list.length === 0 ? <p className="text-[0.8125rem] text-muted">{M.noMatch}</p> : null}
      {list.length ? (
        // wa-2: a grid of previews — each template drawn as the customer will see it, filled with
        // Meta's example values, so the business recognises it by its look. 1 column on phones.
        <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-label={M.pickTitle} data-testid="wa-template-grid">
          {list.map((t) => {
            const b = bubbleFromMetaView(t);
            return (
              <li key={t.id} className="min-w-0">
                <button
                  type="button"
                  disabled={!t.usable}
                  aria-disabled={!t.usable}
                  onClick={() => onPick(t)}
                  className={`u-focus flex h-full w-full min-w-0 flex-col gap-2 rounded-sch-card border border-line bg-surface p-3 text-left transition-colors ${
                    t.usable ? "hover:border-line-strong hover:bg-subtle" : "cursor-not-allowed opacity-60 grayscale"
                  }`}
                >
                  <span className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
                    <span className="min-w-0 font-semibold break-words text-foreground">{templateDisplayName(t.name)}</span>
                    <StatusChip tone={statusTone(t.status)}>{templateStatusLabel(t.status)}</StatusChip>
                  </span>
                  <span className="text-xs text-muted">
                    {templateLanguageLabel(t.language)} · {templateCategoryLabel(t.category)}
                  </span>
                  <span className="block flex-1 rounded-xl bg-subtle p-2" aria-hidden>
                    <WhatsAppTemplateBubble compact header={b.header} media={b.media} body={b.body} footer={b.footer} buttons={b.buttons} className="max-w-[94%]" />
                  </span>
                  {t.reason ? <span className="text-xs font-medium text-[var(--status-no_show-fg)]">{t.reason}</span> : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

function ChosenTemplate({ pick, onChange }: { pick: NonNullable<WhatsappState["meta"]>; onChange: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-sch-card border border-line bg-subtle px-4 py-3">
      <div className="min-w-0">
        <p className="text-xs text-muted">{M.chosen}</p>
        <p className="font-semibold text-foreground">{templateDisplayName(pick.name)}</p>
        <p className="text-xs text-muted">
          {templateLanguageLabel(pick.language)}
          {pick.category ? ` · ${templateCategoryLabel(pick.category)}` : ""}
        </p>
        {!pick.usable && pick.reason ? <p className="mt-1 text-xs text-danger">{pick.reason}</p> : null}
      </div>
      <Button variant="tertiary" size="sm" onClick={onChange}>
        {M.change}
      </Button>
    </div>
  );
}

function VariableRow({
  token,
  example,
  value,
  event,
  onChange,
}: {
  token: string;
  example: string;
  value: WaParam;
  event: RegistryEvent;
  onChange: (patch: Partial<WaParam>) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="grid items-end gap-2 sm:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1fr)]">
        <span className="pb-3 text-[0.8125rem]">
          <span className="u-mono font-semibold text-foreground">{`{{${token}}}`}</span>
          <span className="block truncate text-xs text-muted" title={example}>
            {M.example(example)}
          </span>
        </span>
        <Field label={WHATSAPP_COPY.field}>
          <select className={SELECT} value={value.field} aria-invalid={!value.field || undefined} onChange={(e) => onChange({ field: e.target.value })}>
            <FieldOptions fields={event.fields} />
          </select>
        </Field>
        <Field label={WHATSAPP_COPY.fallback}>
          <input className={INPUT} value={value.fallback} maxLength={200} placeholder={WHATSAPP_COPY.fallbackPlaceholder} onChange={(e) => onChange({ fallback: e.target.value })} />
        </Field>
      </div>
      <RawTimeWarning field={value.field} fields={event.fields} onSwitch={(key) => onChange({ field: key })} />
    </div>
  );
}

/** A raw ISO timestamp, as a customer would read it ("2026-11-23T10:00:00-05:00"). */
export const isRawTimestamp = (f: Pick<RegistryField, "example">): boolean => typeof f.example === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(f.example);

/**
 * wa-2 — the variable menu: what a customer should read first (with an example, «Hora de la cita
 * (3:30 p.m.)»), then ids / ISO timestamps / codes under «Técnico». Same keys and values as before.
 */
export function FieldOptions({ fields }: { fields: readonly RegistryField[] }) {
  const main = fields.filter((f) => !f.technical);
  const technical = fields.filter((f) => f.technical);
  return (
    <>
      <option value="">{WHATSAPP_COPY.pickField}</option>
      <optgroup label={WHATSAPP_COPY.fieldGroupMain}>
        {main.map((f) => (
          <option key={f.key} value={f.key}>
            {f.example !== null && f.example !== "" ? `${f.label} (${f.example})` : f.label}
          </option>
        ))}
      </optgroup>
      {technical.length ? (
        <optgroup label={WHATSAPP_COPY.fieldGroupTechnical}>
          {technical.map((f) => (
            <option key={f.key} value={f.key}>
              {f.label}
            </option>
          ))}
        </optgroup>
      ) : null}
    </>
  );
}

/** Under a variable mapped to a raw ISO timestamp: how the customer would read it + a one-click switch. */
export function RawTimeWarning({ field, fields, onSwitch }: { field: string; fields: readonly RegistryField[]; onSwitch: (key: string) => void }) {
  const f = fields.find((x) => x.key === field);
  if (!f || !isRawTimestamp(f)) return null;
  const human = f.human ? fields.find((x) => x.key === f.human) : undefined;
  return (
    <div role="status" data-testid="wa-raw-time-warning" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-sch-card border border-warn/40 bg-warn-soft px-3 py-2 text-xs sm:ml-[7.5rem]">
      <span className="min-w-0 break-words text-foreground">{WHATSAPP_COPY.rawTimeWarning(String(f.example), !!human)}</span>
      {human ? (
        <Button variant="secondary" size="sm" onClick={() => onSwitch(human.key)}>
          {WHATSAPP_COPY.rawTimeSwitch(human.label)}
        </Button>
      ) : null}
    </div>
  );
}

const EMPTY: WaParam = { field: "", fallback: "" };

function MetaVariables({ w, event, h }: { w: WhatsappState; event: RegistryEvent; h: WhatsappHandlers }) {
  const m = w.meta!;
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="mb-1 text-[0.8125rem] font-semibold text-foreground">{WHATSAPP_COPY.variables}</legend>
      {m.header_var ? (
        <>
          <p className="text-xs font-medium text-muted">{M.headerVariable}</p>
          <VariableRow token={m.header_var.index} example={m.header_var.example} value={w.headerParam} event={event} onChange={h.onHeaderParam} />
        </>
      ) : null}
      {m.body_vars.length === 0 && !m.header_var ? <p className="text-xs text-muted">{WHATSAPP_COPY.noVariables}</p> : null}
      {m.body_vars.map((v, i) => (
        <VariableRow key={`${v.index}-${i}`} token={v.index} example={v.example} value={w.params[i + 1] ?? EMPTY} event={event} onChange={(patch) => h.onParam(i + 1, patch)} />
      ))}
      {m.body_vars.length || m.header_var ? <p className="text-xs text-muted">{WHATSAPP_COPY.fallbackHint}</p> : null}
    </fieldset>
  );
}

function MetaButtons({ w, actions, h }: { w: WhatsappState; actions: RegistryButtonAction[]; h: WhatsappHandlers }) {
  const m = w.meta!;
  if (m.buttons.length === 0) return null;
  // Meta button index → its position among the quick replies (the buttonActions slot).
  const slot = new Map(quickReplyButtons(m).map((b, i) => [b.index, i]));
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="mb-1 text-[0.8125rem] font-semibold text-foreground">{M.buttons}</legend>
      <p className="text-xs text-muted">{M.buttonsHint}</p>
      {m.buttons.map((b) => {
        if (b.type !== "QUICK_REPLY") {
          return (
            <div key={b.index} className="flex flex-wrap items-center justify-between gap-2 rounded-sch-card border border-line px-3 py-2 text-[0.8125rem]">
              <span className="font-medium text-foreground">{b.text}</span>
              <span className="text-xs text-muted">
                {M.staticButton[b.type] ?? b.type}
                {b.phone_number ? ` · ${b.phone_number}` : b.url ? ` · ${b.url}` : ""}
              </span>
            </div>
          );
        }
        const at = slot.get(b.index) ?? 0;
        const value = w.buttonActions[at] ?? "";
        return (
          <div key={b.index} className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <span className="pb-3 text-[0.875rem] font-semibold text-foreground">«{b.text}»</span>
            <Field label={M.action}>
              <select className={SELECT} value={value} aria-invalid={!value || undefined} onChange={(e) => h.onButtonAction(at, e.target.value)}>
                <option value="">{M.pickAction}</option>
                {actions.map((a) => (
                  <option key={a.key} value={a.key}>
                    {a.label}
                  </option>
                ))}
              </select>
            </Field>
          </div>
        );
      })}
      {quickReplyButtons(m).length === 0 ? <p className="text-xs text-muted">{M.noButtons}</p> : null}
    </fieldset>
  );
}

function TechnicalDetails({ w, actions }: { w: WhatsappState; actions: RegistryButtonAction[] }) {
  const m = w.meta!;
  const byKey = new Map(actions.map((a) => [a.key, a]));
  const qr = quickReplyButtons(m);
  return (
    <details className="rounded-sch-card border border-line px-4 py-3 text-[0.8125rem]">
      <summary className="cursor-pointer font-semibold text-foreground">{M.technical}</summary>
      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
        <dt className="text-muted">{M.techName}</dt>
        <dd className="u-mono break-all">{m.name}</dd>
        <dt className="text-muted">{M.techLanguage}</dt>
        <dd className="u-mono">{m.language}</dd>
        <dt className="text-muted">{M.techId}</dt>
        <dd className="u-mono break-all">{m.id}</dd>
      </dl>
      {qr.length ? (
        <>
          <p className="mt-3 text-muted">{M.techPayloads}</p>
          <ul className="mt-1 flex flex-col gap-1">
            {qr.map((b, i) => {
              const a = byKey.get(w.buttonActions[i] ?? "");
              return (
                <li key={b.index} className="flex flex-wrap gap-x-2">
                  <span>«{b.text}» (índice {b.index}):</span>
                  <span className="u-mono break-all">{a ? (a.payload ?? M.techNoPayload) : "—"}</span>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
    </details>
  );
}

/** hooks-3 manual editor, unchanged in behaviour. */
function ManualEditor({
  w,
  event,
  config,
  preview,
  h,
  removeButton,
}: {
  state: StepperState;
  w: WhatsappState;
  event: RegistryEvent;
  config: RegistryWhatsapp | null;
  preview: PreviewLoad;
  h: WhatsappHandlers;
  removeButton: React.ReactNode;
}) {
  const indices = placeholders(w.body);
  const languages = config?.languages?.length ? config.languages : FALLBACK_LANGUAGES;
  const maxButtons = config?.quick_reply_max ?? 3;
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="flex min-w-0 flex-col gap-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="max-w-prose text-[0.8125rem] text-muted">{WHATSAPP_COPY.intro}</p>
          {removeButton}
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
            const p = w.params[n] ?? EMPTY;
            return (
              <div key={n} className="flex min-w-0 flex-col gap-1">
              <div className="grid items-end gap-2 sm:grid-cols-[3rem_minmax(0,1fr)_minmax(0,1fr)]">
                <span className="u-mono pb-3 text-[0.8125rem] font-semibold text-foreground">{`{{${n}}}`}</span>
                <Field label={WHATSAPP_COPY.field}>
                  <select className={SELECT} value={p.field} aria-invalid={!p.field || undefined} onChange={(e) => h.onParam(n, { field: e.target.value })}>
                    <FieldOptions fields={event.fields} />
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
              <RawTimeWarning field={p.field} fields={event.fields} onSwitch={(key) => h.onParam(n, { field: key })} />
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
