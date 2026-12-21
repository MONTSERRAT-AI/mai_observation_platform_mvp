"use client";

/**
 * saas-2.4 — «Conexión de WhatsApp», the MAI-staff view. A vertical stepper:
 *   1 Datos de Meta → 2 Comprobaciones → 3 Prueba de envío → Conectada
 * Only the current step is open; a finished step folds to one line with a check. A check that has
 * not run is «pendiente», never failed; a failure says what happened and how to fix it (CHECK_FIX).
 * Once the connection is ready, the form folds into «Reemplazar token» and the ids, the token's last
 * four, the origin and the message routing go in a closed «Detalles técnicos». History is the side
 * panel. The token is never kept in the page after a successful check, and never shown.
 */
import { useState, type ReactNode } from "react";
import { Button, CARD, Field, INPUT, Segmented } from "@/components/ui/controls";
import { InlineError, RelTime, StatusChip } from "@/components/outbound/kit";
import {
  CHECK_FIX, plural, SEND_CAPACITY_STAFF, type CheckResultDTO, type ConnectionLogDTO, type ConnectionStatus, type StaffConnectionDTO,
} from "@worker/connections/types.js";
import { BusinessProfile, post, QualityRow, SidePanel, StepMark, type Mark } from "./connectionKit";
import type { AssistantSwitchView } from "@worker/assistant/types.js";
import { AssistantSwitchCard, AssistantSwitchHistory } from "./AssistantSwitchCard";
import { ActivationSection, EntrySection, ThreadNamespaceSection } from "./ConnectionOperations";

const CHECK_TITLE: Record<number, string> = {
  1: "Token del usuario de sistema de MAI",
  2: "Permisos sobre la cuenta de WhatsApp Business",
  3: "Número activo en esa cuenta",
  4: "MAI recibe los mensajes de la cuenta",
  5: "MAI puede leer la cuenta",
};
const STEPS = ["Datos de Meta", "Comprobaciones", "Prueba de envío", "Conectada"] as const;
type StepIndex = 0 | 1 | 2 | 3;

const STATUS_TONE: Record<ConnectionStatus, "success" | "warn" | "error" | "muted"> = {
  configuring: "muted",
  checked_send_pending: "warn",
  ready_to_send: "success",
  connected: "success",
  attention: "error",
  disconnected: "muted",
};
const SOURCE_LABEL: Record<ConnectionLogDTO["source"], string> = {
  check: "Comprobación",
  health_token: "Revisión diaria del token",
  health_number: "Revisión del número",
  test_send: "Envío de prueba",
  signup: "Alta con «Conectar WhatsApp»",
  namespace: "Hilos de n8n",
  activation: "Activación de la conexión",
  entry: "Entrada de mensajes",
  meta_notice: "Aviso de Meta",
  whatsapp_app: "Sincronización con WhatsApp Business",
};

type Check = { step: number; mark: Mark; reason: string; code: string; action?: "subscribe" };

function toChecks(results: Array<Pick<CheckResultDTO, "step" | "status" | "reason" | "code" | "action" | "detail">>): Check[] {
  return [1, 2, 3, 4, 5].map((step) => {
    const r = results.find((x) => x.step === step);
    if (!r || r.status === "skipped") return { step, mark: "pending", reason: r ? "Pendiente: se comprueba cuando pase el paso anterior." : "Pendiente.", code: "skipped" };
    if (r.status === "fail") return { step, mark: "fail", reason: r.reason, code: r.code, action: r.action };
    return { step, mark: r.detail?.warning ? "warn" : "ok", reason: r.reason, code: r.code };
  });
}
const logToResult = (r: ConnectionLogDTO) => ({
  step: r.step as CheckResultDTO["step"], status: (r.ok === null ? "skipped" : r.ok ? "ok" : "fail") as CheckResultDTO["status"], reason: r.reason, code: r.code, detail: r.detail,
});

function Fix({ code }: { code: string }) {
  const fix = CHECK_FIX[code];
  return fix ? <p className="mt-1 text-[0.8125rem] text-foreground"><span className="font-medium">Cómo arreglarlo:</span> {fix}</p> : null;
}

function CheckList({ checks, running }: { checks: Check[]; running: boolean }) {
  const firstPending = checks.findIndex((c) => c.mark === "pending");
  return (
    <ol className="flex flex-col divide-y divide-line rounded-sch-control border border-line" data-testid="wa-checks">
      {checks.map((c, i) => (
        <li key={c.step} className="flex gap-3 px-3.5 py-3" data-step={c.step} data-mark={c.mark}>
          <StepMark mark={running && (firstPending === -1 ? true : i >= firstPending) ? "running" : c.mark} n={c.step} />
          <div className="min-w-0 flex-1">
            <p className={`text-[0.8125rem] font-medium ${c.mark === "pending" ? "text-muted" : "text-foreground"}`}>{CHECK_TITLE[c.step]}</p>
            {c.mark === "pending" && running ? null : <p className="mt-0.5 text-[0.8125rem] text-muted">{c.reason}</p>}
            {c.mark === "fail" ? <Fix code={c.code} /> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** One stepper row: folded (done / upcoming) or open (current). */
function Step({ i, current, summary, children }: { i: StepIndex; current: StepIndex; summary?: ReactNode; children?: ReactNode }) {
  const done = i < current;
  const open = i === current;
  const last = i === 3;
  return (
    <li className="relative flex gap-3.5" data-step-index={i} data-state={done ? "done" : open ? "current" : "upcoming"} aria-current={open ? "step" : undefined}>
      {!last ? <span aria-hidden className="absolute bottom-0 left-[10.5px] top-[30px] w-px bg-line" /> : null}
      <div className="relative pt-0.5"><StepMark mark={done || (open && last) ? "ok" : open ? "current" : "pending"} n={i + 1} /></div>
      <div className={`min-w-0 flex-1 ${last ? "" : "pb-6"}`}>
        <h3 className={`flex min-h-[26px] items-center text-[0.9375rem] ${open ? "font-semibold text-foreground" : done ? "font-medium text-foreground" : "font-medium text-muted"}`}>{STEPS[i]}</h3>
        {done && summary ? <p className="mt-0.5 truncate text-[0.8125rem] text-muted">{summary}</p> : null}
        {open ? <div className="mt-3 flex flex-col gap-4">{children}</div> : null}
      </div>
    </li>
  );
}

// ── step 1: the Meta data ─────────────────────────────────────────────────────────────────────────

type Draft = { wabaId: string; phoneId: string; token: string };

function DataForm({ draft, setDraft, onSubmit, onCancel, busy, disabled, replacing }: {
  draft: Draft; setDraft: (d: Draft) => void; onSubmit: () => void; onCancel?: () => void; busy: boolean; disabled: boolean; replacing: boolean;
}) {
  const ready = draft.token.trim() && draft.wabaId && draft.phoneId;
  return (
    <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); if (ready) onSubmit(); }} data-testid="wa-manual-form">
      <p className="max-w-prose text-[0.8125rem] text-muted">
        {replacing
          ? "Pega el token nuevo. Se comprueba antes de reemplazar el que está guardado; si algo falla, el actual sigue funcionando."
          : "Los dos ids están en el Administrador de WhatsApp del negocio. El token se guarda cifrado solo si pasan las cinco comprobaciones, y nunca se vuelve a mostrar."}
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Id de la cuenta de WhatsApp Business">
          <input className={INPUT} inputMode="numeric" autoComplete="off" value={draft.wabaId} readOnly={replacing} onChange={(e) => setDraft({ ...draft, wabaId: e.target.value.replace(/\s+/g, "") })} />
        </Field>
        <Field label="Id del número">
          <input className={INPUT} inputMode="numeric" autoComplete="off" value={draft.phoneId} readOnly={replacing} onChange={(e) => setDraft({ ...draft, phoneId: e.target.value.replace(/\s+/g, "") })} />
        </Field>
        <div className="sm:col-span-2">
          <Field label="Token del usuario de sistema de MAI" hint="Con los permisos whatsapp_business_management y whatsapp_business_messaging.">
            <input className={INPUT} type="password" autoComplete="off" spellCheck={false} value={draft.token} onChange={(e) => setDraft({ ...draft, token: e.target.value })} />
          </Field>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" disabled={disabled || !ready} loading={busy} loadingLabel="Comprobando…">
          {replacing ? "Comprobar y reemplazar" : "Comprobar"}
        </Button>
        {onCancel ? <Button variant="tertiary" onClick={onCancel} disabled={busy}>Cancelar</Button> : null}
      </div>
    </form>
  );
}

// ── step 3: the test send ─────────────────────────────────────────────────────────────────────────

function TestSend({ clientId, c, onChange }: { clientId: string; c: StaffConnectionDTO; onChange: (c: StaffConnectionDTO) => void }) {
  const [wrote, setWrote] = useState<"no" | "yes">("no");
  const [to, setTo] = useState("");
  const [template, setTemplate] = useState(c.sendableTemplates[0] ? `${c.sendableTemplates[0].name}|${c.sendableTemplates[0].language}` : "");
  const [busy, setBusy] = useState<"send" | "confirm" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lastSend = c.recent.find((r) => r.source === "test_send") ?? null;
  const pending = lastSend && lastSend.ok === null && lastSend.code === "accepted" ? lastSend : null;
  const rejected = lastSend && lastSend.ok === false ? lastSend : null;
  const kind = wrote === "yes" ? "text" : "template";
  const noTemplates = kind === "template" && c.sendableTemplates.length === 0;

  async function send() {
    setBusy("send"); setError(null);
    const [name, language] = template.split("|");
    const r = await post(`/api/whatsapp-connection/${clientId}/test-send`, { account_id: c.id, to, kind, ...(kind === "template" ? { template_name: name, template_language: language } : {}) });
    setBusy(null);
    if (r.data.connection) onChange(r.data.connection as StaffConnectionDTO);
    if (!r.ok) setError(String(r.data.error ?? "No se pudo enviar."));
  }
  async function confirm(received: boolean) {
    if (!pending) return;
    setBusy("confirm"); setError(null);
    const r = await post(`/api/whatsapp-connection/${clientId}/test-send/confirm`, { account_id: c.id, log_id: pending.id, received });
    setBusy(null);
    if (r.data.connection) onChange(r.data.connection as StaffConnectionDTO);
    if (!r.ok) setError(String(r.data.error ?? "No se pudo guardar."));
  }

  if (pending) {
    return (
      <div className="flex flex-col gap-3" data-testid="wa-confirm">
        <p className="text-[0.875rem] font-medium text-foreground">¿Te llegó el mensaje a {String(pending.detail.recipient ?? "tu teléfono")}?</p>
        <p className="max-w-prose text-[0.8125rem] text-muted">Meta lo aceptó, pero eso no prueba que llegó. Míralo en el teléfono y confírmalo.</p>
        {error ? <InlineError>{error}</InlineError> : null}
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" loading={busy === "confirm"} disabled={busy !== null} onClick={() => void confirm(true)}>Sí, llegó</Button>
          <Button disabled={busy !== null} onClick={() => void confirm(false)}>No llegó</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-testid="wa-test-send">
      <div className="rounded-sch-control bg-subtle px-4 py-3">
        <p className="text-[0.8125rem] font-semibold text-foreground">La regla de las 24 horas</p>
        <p className="mt-1 max-w-prose text-[0.8125rem] text-muted">
          WhatsApp solo deja enviar texto libre a un teléfono que le escribió a este número en las últimas 24 horas. A cualquier otro teléfono solo se le puede enviar una plantilla aprobada.
        </p>
      </div>

      {rejected ? (
        <div className="flex gap-3 rounded-sch-control border border-line px-3.5 py-3" data-testid="wa-send-failed">
          <StepMark mark="fail" />
          <div className="min-w-0">
            <p className="text-[0.8125rem] font-medium text-foreground">La última prueba no salió</p>
            <p className="mt-0.5 text-[0.8125rem] text-muted">{rejected.reason}</p>
            <Fix code={rejected.code} />
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <p className="text-[13px] font-medium text-foreground">¿Ese teléfono le escribió a este número en las últimas 24 horas?</p>
        <div className="self-start">
          <Segmented label="¿Escribió en las últimas 24 horas?" value={wrote} onChange={setWrote} options={[{ value: "no", label: "No" }, { value: "yes", label: "Sí" }]} />
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Teléfono de prueba" hint="Con indicativo del país, por ejemplo 573001234567.">
          <input className={INPUT} inputMode="tel" autoComplete="off" value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        {kind === "template" ? (
          <Field label="Plantilla" hint={noTemplates ? undefined : `${plural(c.sendableTemplates.length, "plantilla aprobada", "plantillas aprobadas")} sin datos que llenar.`}>
            {noTemplates ? (
              <p className="flex min-h-[40px] items-center text-[0.8125rem] text-muted">Esta cuenta no tiene plantillas aprobadas sin datos que llenar. Escríbele al número desde ese teléfono y elige «Sí».</p>
            ) : (
              <select className={INPUT} value={template} onChange={(e) => setTemplate(e.target.value)}>
                {c.sendableTemplates.map((t) => <option key={`${t.name}|${t.language}`} value={`${t.name}|${t.language}`}>{t.name} ({t.language})</option>)}
              </select>
            )}
          </Field>
        ) : (
          <Field label="Mensaje">
            <p className="flex min-h-[40px] items-center text-[0.8125rem] text-muted">Un texto corto de prueba de MAI.</p>
          </Field>
        )}
      </div>

      {error ? <InlineError>{error}</InlineError> : null}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
        <Button variant="primary" loading={busy === "send"} loadingLabel="Enviando…" disabled={busy !== null || !to.trim() || noTemplates} onClick={() => void send()}>
          Enviar prueba
        </Button>
        <p className="text-xs text-muted">No aparece en las conversaciones del negocio; solo queda en el historial.</p>
      </div>
    </div>
  );
}

// ── sending capacity (Meta health_status) ─────────────────────────────────────────────────────────

function SendCapacityNotice({ capacity }: { capacity: NonNullable<StaffConnectionDTO["sendCapacity"]> }) {
  if (!capacity.code) return null;
  const blocked = capacity.code !== "limited";
  return (
    <div className="flex gap-3 rounded-sch-control border border-line px-3.5 py-3" role="status" data-testid="wa-staff-send-capacity" data-code={capacity.code}>
      <StepMark mark={blocked ? "fail" : "warn"} />
      <div className="min-w-0">
        <p className="text-[0.8125rem] font-medium text-foreground">{blocked ? "No puede iniciar conversaciones" : "Envíos limitados"}</p>
        <p className="mt-0.5 text-[0.8125rem] text-muted">{SEND_CAPACITY_STAFF[capacity.code]}</p>
        {capacity.errors.length ? (
          <ul className="mt-1.5 flex flex-col gap-1 text-xs text-muted">
            {capacity.errors.map((e, i) => <li key={i}>{e.entity}{e.code !== null ? ` · ${e.code}` : ""}{e.description ? `: ${e.description}` : ""}</li>)}
          </ul>
        ) : null}
        {blocked ? <p className="mt-1 text-[0.8125rem] text-foreground">El Dueño ve el aviso con los pasos. La prueba de texto a un teléfono que escribió sí sale.</p> : null}
      </div>
    </div>
  );
}

// ── technical details ─────────────────────────────────────────────────────────────────────────────

function TechDetails({ c }: { c: StaffConnectionDTO }) {
  const rows: Array<[string, ReactNode]> = [
    ["Id de la cuenta de WhatsApp Business", c.wabaId],
    ["Id del número", c.phoneNumberId],
    ["Id de la app", c.appId],
    ["Token", c.tokenHint ? `Termina en ${c.tokenHint.replace("…", "")}` : "Sin token"],
    ["Vence", c.tokenExpiresAt ? new Date(c.tokenExpiresAt).toLocaleDateString("es-CO", { day: "numeric", month: "long", year: "numeric" }) : "No vence"],
    ["Origen", c.origin === "embedded_signup" ? "Conexión directa del negocio" : "Manual, por el equipo de MAI"],
    ["Entrada de mensajes", c.webhookRoute === "app" ? "Por la app de MAI, sin desvío por número" : c.webhookRoute === "waba_override" ? "Desvío de la cuenta (alta con «Conectar WhatsApp»)" : "Desvío por número"],
  ];
  return (
    <details className="group border-t border-line pt-4" data-testid="wa-tech-details">
      <summary className="u-focus flex cursor-pointer list-none items-center gap-2 rounded text-[0.8125rem] font-medium text-foreground [&::-webkit-details-marker]:hidden">
        <svg viewBox="0 0 16 16" aria-hidden className="size-3.5 text-muted transition-transform group-open:rotate-90"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
        Detalles técnicos
      </summary>
      <dl className="mt-3 grid gap-x-6 gap-y-2.5 text-[0.8125rem] sm:grid-cols-2">
        {rows.map(([k, v]) => (
          <div key={k} className="min-w-0">
            <dt className="text-xs text-muted">{k}</dt>
            <dd className="break-all text-foreground [font-variant-numeric:tabular-nums]">{v ?? "—"}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

// ── one connection (or a new one) ─────────────────────────────────────────────────────────────────

const EMPTY: Draft = { wabaId: "", phoneId: "", token: "" };

function ConnectionFlow({ clientId, c, configured, timeZone, onSaved, onCancel, assistantMode = null }: {
  clientId: string; c: StaffConnectionDTO | null; configured: boolean; timeZone: string; onSaved: (c: StaffConnectionDTO) => void; onCancel?: () => void;
  /** saas-C2-2: who answers now (deactivation is refused on «mai»). */
  assistantMode?: AssistantSwitchView["mode"] | null;
}) {
  const [draft, setDraft] = useState<Draft>(c ? { wabaId: c.wabaId ?? "", phoneId: c.phoneNumberId ?? "", token: "" } : EMPTY);
  const [editing, setEditing] = useState(false); // step 1 reopened («Cambiar datos» / «Reemplazar token»)
  const [results, setResults] = useState<CheckResultDTO[] | null>(null); // the latest run made on this page
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const status = c?.status ?? null;
  const replacing = editing && c !== null;
  const attentionRun = c && status === "attention" ? (c.lastRun.some((r) => r.ok === false) ? c.lastRun.map(logToResult) : []) : null;

  // Where the stepper is.
  let current: StepIndex;
  if (!c) current = results && !editing ? 1 : 0;
  else if (editing) current = 0;
  else if (results && !results.every((r) => r.status === "ok")) current = 1;
  else if (status === "attention" || status === "configuring" || status === "disconnected") current = 1;
  else if (status === "checked_send_pending") current = 2;
  else current = 3;

  async function run(subscribe: boolean, fromStored: boolean) {
    setBusy(true); setError(null);
    const body = fromStored && c ? { account_id: c.id, subscribe } : { token: draft.token.trim(), waba_id: draft.wabaId.trim(), phone_number_id: draft.phoneId.trim(), subscribe };
    const r = await post(`/api/whatsapp-connection/${clientId}/check`, body);
    setBusy(false);
    if (!r.ok) { setError(String(r.data.error ?? "No se pudo comprobar.")); return; }
    setResults(r.data.results as CheckResultDTO[]);
    setEditing(false);
    if (r.data.passed) setDraft((d) => ({ ...d, token: "" })); // stored encrypted on the server; never kept here
    if (r.data.connection) onSaved(r.data.connection as StaffConnectionDTO);
  }
  const fromStored = c !== null && !(draft.token.trim() && results && !results.every((x) => x.status === "ok"));

  const shownResults = results ?? attentionRun ?? (c ? c.lastRun.map(logToResult) : []);
  const checks = toChecks(shownResults);
  const failed = checks.find((x) => x.mark === "fail");
  const okCount = checks.filter((x) => x.mark === "ok" || x.mark === "warn").length;

  const dataSummary = draft.wabaId || c ? `Cuenta ${c?.wabaId ?? draft.wabaId} y número ${c?.phoneNumberId ?? draft.phoneId}${c?.tokenHint ? `, token que termina en ${c.tokenHint.replace("…", "")}` : ""}` : null;

  return (
    <section className={`${CARD} flex flex-col gap-6 p-5 sm:p-7`} data-testid="wa-connection" data-status={status ?? "new"}>
      {c ? (
        <BusinessProfile name={c.verifiedName} phone={c.displayPhone} aside={<StatusChip tone={STATUS_TONE[c.status]}>{c.statusLabel}</StatusChip>} />
      ) : (
        <div>
          <h2 className="text-[1.0625rem] font-semibold tracking-[-0.01em] text-foreground">Conectar un número</h2>
          <p className="mt-1 max-w-prose text-[0.875rem] text-muted">Solo el equipo de MAI ve este formulario. El negocio ve el estado de su conexión, nunca el token.</p>
        </div>
      )}

      {/* The notice only when the failure is not already on screen as a failed check below. */}
      {c?.status === "attention" && c.healthIssue && !attentionRun?.length && !results ? (
        <div className="flex gap-3 rounded-sch-control border border-line px-3.5 py-3" role="status" data-testid="wa-staff-attention">
          <StepMark mark="fail" />
          <div className="min-w-0">
            <p className="text-[0.8125rem] font-medium text-foreground">Requiere atención</p>
            <p className="mt-0.5 text-[0.8125rem] text-muted">{c.healthIssue}</p>
            <p className="mt-1 text-[0.8125rem] text-foreground">Arregla la causa en Meta y vuelve a comprobar, o reemplaza el token.</p>
          </div>
        </div>
      ) : c?.healthIssue ? (
        <p className="rounded-sch-control bg-warn-soft px-3.5 py-2.5 text-[0.8125rem] text-warn">{c.healthIssue}</p>
      ) : null}

      {c?.sendCapacity?.code ? <SendCapacityNotice capacity={c.sendCapacity} /> : null}

      <ol className="flex flex-col" data-testid="wa-stepper" data-current={current}>
        <Step i={0} current={current} summary={dataSummary}>
          <DataForm draft={draft} setDraft={setDraft} busy={busy} disabled={!configured} replacing={replacing}
            onSubmit={() => void run(false, false)}
            onCancel={replacing ? () => { setEditing(false); setDraft((d) => ({ ...d, token: "" })); } : !c && onCancel ? onCancel : undefined} />
          {error ? <InlineError>{error}</InlineError> : null}
        </Step>

        <Step i={1} current={current} summary={`${okCount === 5 ? "Las cinco salieron bien" : `${plural(okCount, "comprobación", "comprobaciones")} de 5 bien`}`}>
          {status === "attention" && !results && !attentionRun?.length ? (
            <p className="text-[0.8125rem] text-muted">Desde el aviso no se ha vuelto a comprobar. Las cinco comprobaciones quedan pendientes.</p>
          ) : null}
          <CheckList checks={checks} running={busy} />
          {error ? <InlineError>{error}</InlineError> : null}
          <div className="flex flex-wrap items-center gap-2">
            {failed?.action === "subscribe" ? (
              <Button variant="primary" loading={busy} loadingLabel="Suscribiendo…" disabled={!configured} onClick={() => void run(true, fromStored)}>Suscribir la app</Button>
            ) : (
              <Button variant="primary" loading={busy} loadingLabel="Comprobando…" disabled={!configured || (!fromStored && !draft.token.trim())} onClick={() => void run(false, fromStored)}>
                Volver a comprobar
              </Button>
            )}
            <Button variant="tertiary" disabled={busy} onClick={() => { setEditing(true); setResults(null); }}>
              {c ? "Reemplazar token" : "Cambiar datos"}
            </Button>
          </div>
        </Step>

        <Step i={2} current={current} summary={c?.sendVerifiedAt ? <>Llegó un mensaje de prueba <RelTime iso={c.sendVerifiedAt} timeZone={timeZone} /></> : undefined}>
          {c ? <TestSend clientId={clientId} c={c} onChange={onSaved} /> : null}
        </Step>

        <Step i={3} current={current}>
          {c ? (
            <>
              <p className="max-w-prose text-[0.875rem] text-foreground">
                {c.status === "connected"
                  ? "MAI atiende a los clientes del negocio por este número."
                  : "Las cinco comprobaciones y la prueba de envío salieron bien. El número está listo para enviar; el negocio sigue viendo «Estamos terminando de conectar tu número» hasta que MAI empiece a atender por él."}
              </p>
              <QualityRow quality={c.quality} checkedAt={c.healthCheckedAt} timeZone={timeZone} />
              {error ? <InlineError>{error}</InlineError> : null}
              <div className="flex flex-wrap gap-2">
                <Button loading={busy} loadingLabel="Comprobando…" disabled={!configured} onClick={() => void run(false, true)}>Volver a comprobar</Button>
                <Button variant="tertiary" disabled={busy} onClick={() => { setEditing(true); setResults(null); }}>Reemplazar token</Button>
              </div>
            </>
          ) : null}
        </Step>
      </ol>

      {c && !editing && status !== "configuring" && status !== "disconnected" ? <EntrySection clientId={clientId} c={c} assistantMode={assistantMode} timeZone={timeZone} onChange={onSaved} /> : null}
      {c && !editing && status !== "configuring" ? <ThreadNamespaceSection clientId={clientId} c={c} onChange={onSaved} /> : null}
      {c && !editing && status !== "configuring" ? <ActivationSection clientId={clientId} c={c} assistantMode={assistantMode} timeZone={timeZone} onChange={onSaved} /> : null}
      {c ? <TechDetails c={c} /> : null}
    </section>
  );
}

// ── side panel ────────────────────────────────────────────────────────────────────────────────────

function History({ entries, timeZone }: { entries: ConnectionLogDTO[]; timeZone: string }) {
  if (!entries.length) return <p className="text-[0.8125rem] text-muted">Todavía no hay comprobaciones, revisiones ni pruebas.</p>;
  return (
    <ol className="flex flex-col gap-3.5" data-testid="wa-history">
      {entries.map((r) => {
        const title = r.source === "check" ? (r.ok ? "Comprobación completa" : `Comprobación: falló «${CHECK_TITLE[r.step ?? 0] ?? "un paso"}»`) : SOURCE_LABEL[r.source];
        return (
          <li key={r.id} className="flex gap-2.5">
            <StepMark mark={r.ok === true ? "ok" : r.ok === false ? "fail" : "pending"} />
            <div className="min-w-0">
              <p className="text-[0.8125rem] font-medium text-foreground">{title}</p>
              <p className="text-xs text-faint"><RelTime iso={r.createdAt} timeZone={timeZone} /></p>
              <p className="mt-0.5 line-clamp-2 text-[0.8125rem] text-muted">{r.source === "check" && r.ok ? "Las cinco comprobaciones salieron bien." : r.reason}</p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

const WHERE = [
  ["Id de la cuenta y del número", "En el panel de la app de Meta: WhatsApp → Configuración de la API, o en el Administrador de WhatsApp del negocio."],
  ["Token", "Configuración del negocio → Usuarios del sistema → el usuario de MAI → Generar token, con la app de MAI y los dos permisos de WhatsApp."],
  ["Antes de empezar", "El negocio tiene que haber compartido su cuenta de WhatsApp con MAI como socio, y la cuenta tiene que estar asignada al usuario de sistema."],
] as const;

export function StaffConnectionView({ clientId, initial, configured, missingVariables, timeZone, assistant: initialAssistant }: {
  clientId: string; initial: StaffConnectionDTO[]; configured: boolean; missingVariables: string[]; timeZone: string;
  /** saas-2.6 — who answers the client's WhatsApp (staff only). */
  assistant: AssistantSwitchView | null;
}) {
  const [connections, setConnections] = useState(initial);
  const [assistant, setAssistant] = useState(initialAssistant);
  const [adding, setAdding] = useState(initial.length === 0);
  const replace = (c: StaffConnectionDTO) => {
    setConnections((list) => (list.some((x) => x.id === c.id) ? list.map((x) => (x.id === c.id ? c : x)) : [...list, c]));
    setAdding(false);
  };
  const history = connections.flatMap((c) => c.recent).sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt)).slice(0, 20);
  const onStepOne = adding || connections.length === 0;

  return (
    <div className="grid items-start gap-[var(--content-pad)] lg:grid-cols-[minmax(0,1fr)_320px]" data-viewer="staff">
      <div className="flex min-w-0 flex-col gap-[var(--content-pad)]">
        {!configured ? (
          <div className={`${CARD} px-5 py-4`} data-testid="wa-not-configured">
            <p className="text-[0.875rem] font-semibold text-foreground">Meta no está configurado en este servidor</p>
            <p className="mt-1 text-[0.8125rem] text-muted">
              Faltan estas variables en Railway: {missingVariables.join(", ")}. Mientras falten, esta página no hace ninguna llamada a Meta.
            </p>
          </div>
        ) : null}
        {assistant ? <AssistantSwitchCard clientId={clientId} view={assistant} timeZone={timeZone} onChange={setAssistant} /> : null}
        {connections.map((c) => (
          <ConnectionFlow key={c.id} clientId={clientId} c={c} configured={configured} timeZone={timeZone} onSaved={replace} assistantMode={assistant?.mode ?? null} />
        ))}
        {adding ? (
          <ConnectionFlow key="new" clientId={clientId} c={null} configured={configured} timeZone={timeZone} onSaved={replace}
            onCancel={connections.length ? () => setAdding(false) : undefined} />
        ) : (
          <div>
            <Button variant="tertiary" onClick={() => setAdding(true)}>Conectar otro número</Button>
          </div>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-[var(--content-pad)]">
        {onStepOne ? (
          <SidePanel title="Dónde están los datos" testId="wa-staff-where">
            <dl className="flex flex-col gap-3.5">
              {WHERE.map(([k, v]) => (
                <div key={k}>
                  <dt className="text-[0.8125rem] font-semibold text-foreground">{k}</dt>
                  <dd className="mt-0.5 text-[0.8125rem] text-muted">{v}</dd>
                </div>
              ))}
            </dl>
          </SidePanel>
        ) : null}
        {assistant ? <AssistantSwitchHistory entries={assistant.audit} timeZone={timeZone} usesN8n={assistant.usesN8n !== false} /> : null}
        <SidePanel title="Historial" testId="wa-staff-history">
          <History entries={history} timeZone={timeZone} />
        </SidePanel>
      </div>
    </div>
  );
}
