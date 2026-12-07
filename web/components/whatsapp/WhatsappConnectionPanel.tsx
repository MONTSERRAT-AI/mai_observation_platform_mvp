"use client";

/**
 * saas-2.4 — «Conexión de WhatsApp». One component, two views decided on the SERVER
 * (src/connections/whatsapp.ts → ConnectionPageView):
 *  - owner (the client's Dueño): each number with its status, quality, last health check and, when
 *    it needs it, «requiere atención» with the reason. Nothing to fill in.
 *  - staff (MAI): the same, plus the manual form (token, WABA id, number id), the six checks with a
 *    green/red mark and the reason, «Suscribir», the test send and its «¿Te llegó?», ids, the token's
 *    «…last4» and the recent health/test history.
 * The Embedded Signup «Conectar WhatsApp» button goes in the `embedded-signup` slot; it stays hidden
 * until MAI is a Tech Provider (view.signupAvailable is always false in this piece).
 */
import { useState } from "react";
import { Button, CARD, Field, INPUT } from "@/components/ui/controls";
import { InlineError, RelTime, StatusChip } from "@/components/outbound/kit";
import type {
  CheckResultDTO, ConnectionLogDTO, ConnectionPageView, ConnectionStatus, OwnerConnectionDTO, StaffConnectionDTO,
} from "@worker/connections/types.js";

type Tone = "success" | "warn" | "error" | "muted" | "neutral";
const STATUS_TONE: Record<ConnectionStatus, Tone> = {
  configuring: "muted",
  checked_send_pending: "warn",
  ready_to_send: "success",
  connected: "success",
  attention: "error",
  disconnected: "muted",
};
const STEP_TITLES: Record<number, string> = {
  1: "El token es válido, de la app de MAI y de un usuario de sistema",
  2: "Tiene los dos permisos y cubren esta cuenta de WhatsApp",
  3: "El número es de esa cuenta y está activo",
  4: "La app de MAI está suscrita a la cuenta",
  5: "Prueba de lectura: plantillas",
  6: "Prueba de envío",
};
const SOURCE_LABEL: Record<ConnectionLogDTO["source"], string> = {
  check: "Comprobación",
  health_token: "Revisión diaria del token",
  health_number: "Revisión del número (cada 6 h)",
  test_send: "Envío de prueba",
};

async function post(url: string, body: unknown): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: r.ok, status: r.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: "Sin conexión. Vuelve a intentar." } };
  }
}

function Mark({ ok }: { ok: boolean | null }) {
  if (ok === true) return <span aria-label="Correcto" className="font-semibold text-[var(--status-confirmed-fg)]">✓</span>;
  if (ok === false) return <span aria-label="Falló" className="font-semibold text-[var(--status-no_show-fg)]">✕</span>;
  return <span aria-label="Pendiente" className="text-faint">–</span>;
}

/** Checks 1–6 as a list; `sixth` describes the send test when it is not in `results`. */
function CheckList({ results, sixth, onSubscribe, busy }: {
  results: Array<Pick<CheckResultDTO, "step" | "status" | "reason" | "action">>;
  sixth: { ok: boolean | null; reason: string } | null;
  onSubscribe?: () => void;
  busy?: boolean;
}) {
  const rows = [...results.map((r) => ({ step: r.step, ok: r.status === "skipped" ? null : r.status === "ok", reason: r.reason, action: r.action }))];
  if (sixth && !rows.some((r) => r.step === 6)) rows.push({ step: 6, ok: sixth.ok, reason: sixth.reason, action: undefined });
  return (
    <ol className="flex flex-col divide-y divide-line rounded-sch-control border border-line" data-testid="wa-checks">
      {rows.map((r) => (
        <li key={r.step} className="flex gap-3 px-3 py-2.5 text-[0.8125rem]" data-step={r.step} data-ok={String(r.ok)}>
          <Mark ok={r.ok} />
          <div className="min-w-0 flex-1">
            <p className="font-medium text-foreground">{r.step}. {STEP_TITLES[r.step]}</p>
            <p className="text-muted">{r.reason}</p>
            {r.action === "subscribe" && onSubscribe ? (
              <div className="mt-2">
                <Button size="sm" disabled={busy} onClick={onSubscribe}>Suscribir</Button>
              </div>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

function sendStep(c: StaffConnectionDTO): { ok: boolean | null; reason: string } {
  if (c.sendVerifiedAt) return { ok: true, reason: "Un mensaje de prueba llegó. La conexión puede enviar." };
  const last = c.recent.find((r) => r.source === "test_send");
  if (last) return { ok: last.ok === true ? true : last.ok === false ? false : null, reason: last.reason };
  return { ok: null, reason: "Falta: envía un mensaje de prueba a un teléfono tuyo." };
}

// ── one connection ────────────────────────────────────────────────────────────────────────────────

function OwnerFacts({ c, timeZone }: { c: OwnerConnectionDTO; timeZone: string }) {
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="u-mono text-[0.9375rem] font-semibold text-foreground">{c.displayPhone ?? "Número sin dato"}</p>
          {c.verifiedName ? <p className="text-[0.8125rem] text-muted">{c.verifiedName}</p> : null}
        </div>
        <StatusChip tone={STATUS_TONE[c.status]}>{c.statusLabel}</StatusChip>
      </div>
      {c.attentionReason ? (
        <p role="alert" className="rounded-sch-control bg-danger/10 px-3.5 py-2.5 text-[0.8125rem] text-[var(--status-no_show-fg)]">
          <span className="font-semibold">Requiere atención:</span> {c.attentionReason}
        </p>
      ) : c.healthIssue ? (
        <p className="rounded-sch-control bg-warn-soft px-3.5 py-2.5 text-[0.8125rem] text-warn">{c.healthIssue}</p>
      ) : null}
      <dl className="grid gap-x-6 gap-y-1 text-[0.8125rem] sm:grid-cols-2">
        <div className="flex gap-2"><dt className="text-muted">Calidad</dt><dd className="text-foreground">{c.qualityLabel ?? "—"}</dd></div>
        <div className="flex gap-2"><dt className="text-muted">Última revisión</dt><dd className="text-foreground"><RelTime iso={c.healthCheckedAt} timeZone={timeZone} /></dd></div>
      </dl>
    </>
  );
}

function StaffConnection({ clientId, c, timeZone, onChange }: { clientId: string; c: StaffConnectionDTO; timeZone: string; onChange: (c: StaffConnectionDTO) => void }) {
  const [busy, setBusy] = useState<"check" | "send" | "confirm" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [to, setTo] = useState("");
  const [kind, setKind] = useState<"text" | "template">(c.sendableTemplates.length ? "template" : "text");
  const [template, setTemplate] = useState(c.sendableTemplates[0] ? `${c.sendableTemplates[0].name}|${c.sendableTemplates[0].language}` : "");
  const pending = c.recent.find((r) => r.source === "test_send" && r.ok === null && r.code === "accepted") ?? null;
  const canSend = c.status === "checked_send_pending" || c.status === "ready_to_send" || c.status === "connected";

  async function recheck() {
    setBusy("check"); setError(null);
    const r = await post(`/api/whatsapp-connection/${clientId}/check`, { account_id: c.id });
    setBusy(null);
    if (r.data.connection) onChange(r.data.connection as StaffConnectionDTO);
    if (!r.ok) setError(String(r.data.error ?? "No se pudo comprobar."));
  }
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

  return (
    <>
      <dl className="grid gap-x-6 gap-y-1 rounded-sch-control bg-subtle px-3 py-2.5 text-xs sm:grid-cols-2" data-testid="wa-staff-facts">
        <div className="flex gap-2"><dt className="text-muted">WABA</dt><dd className="u-mono text-foreground">{c.wabaId}</dd></div>
        <div className="flex gap-2"><dt className="text-muted">Id del número</dt><dd className="u-mono text-foreground">{c.phoneNumberId}</dd></div>
        <div className="flex gap-2"><dt className="text-muted">Token</dt><dd className="u-mono text-foreground">{c.tokenHint}</dd></div>
        <div className="flex gap-2"><dt className="text-muted">Caduca</dt><dd className="text-foreground">{c.tokenExpiresAt ? new Date(c.tokenExpiresAt).toLocaleDateString("es-CO") : "No caduca"}</dd></div>
        <div className="flex gap-2"><dt className="text-muted">Origen</dt><dd className="text-foreground">{c.origin === "embedded_signup" ? "Conexión automática" : "Manual"}</dd></div>
        <div className="flex gap-2"><dt className="text-muted">Mensajes entrantes</dt><dd className="text-foreground">{c.webhookRoute === "app" ? "URL general de la app (sin desvío)" : "Desvío por número"}</dd></div>
      </dl>

      <CheckList results={c.lastRun.filter((r) => r.step !== null && r.step <= 5).map((r) => ({ step: r.step as CheckResultDTO["step"], status: r.ok === null ? "skipped" : r.ok ? "ok" : "fail", reason: r.reason }))} sixth={sendStep(c)} />

      {canSend ? (
        <div className="flex flex-col gap-3 rounded-sch-control border border-line px-3 py-3">
          <p className="text-[0.8125rem] font-medium text-foreground">Prueba de envío</p>
          <p className="text-xs text-muted">Se envía a un teléfono tuyo. No aparece en el Inbox del negocio; solo queda en este historial.</p>
          {pending ? (
            <div className="flex flex-wrap items-center gap-2" data-testid="wa-confirm">
              <span className="text-[0.8125rem] text-foreground">{pending.reason}</span>
              <Button size="sm" disabled={busy !== null} onClick={() => void confirm(true)}>Sí, llegó</Button>
              <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void confirm(false)}>No llegó</Button>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
              <Field label="Teléfono de prueba" hint="Con indicativo, solo números: 573001234567">
                <input className={`${INPUT} u-mono`} inputMode="tel" autoComplete="off" value={to} onChange={(e) => setTo(e.target.value)} />
              </Field>
              <Field label="Qué enviar" hint={kind === "text" ? "Solo si ese teléfono le escribió al número en las últimas 24 h" : "Plantillas aprobadas sin datos que llenar"}>
                <select className={INPUT} value={kind === "text" ? "text" : template} onChange={(e) => (e.target.value === "text" ? setKind("text") : (setKind("template"), setTemplate(e.target.value)))}>
                  {c.sendableTemplates.map((t) => <option key={`${t.name}|${t.language}`} value={`${t.name}|${t.language}`}>Plantilla: {t.name} ({t.language})</option>)}
                  <option value="text">Texto</option>
                </select>
              </Field>
              <Button disabled={busy !== null || !to.trim()} onClick={() => void send()}>{busy === "send" ? "Enviando…" : "Enviar prueba"}</Button>
            </div>
          )}
        </div>
      ) : null}

      {error ? <InlineError>{error}</InlineError> : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={busy !== null} onClick={() => void recheck()}>{busy === "check" ? "Comprobando…" : "Volver a comprobar"}</Button>
      </div>

      {c.recent.length ? (
        <details className="text-[0.8125rem]">
          <summary className="cursor-pointer font-medium text-foreground">Historial de salud y pruebas ({c.recent.length})</summary>
          <ul className="mt-2 flex flex-col gap-1.5" data-testid="wa-history">
            {c.recent.map((r) => (
              <li key={r.id} className="flex gap-2">
                <Mark ok={r.ok} />
                <span className="min-w-0"><span className="text-muted">{SOURCE_LABEL[r.source]} · <RelTime iso={r.createdAt} timeZone={timeZone} /></span> — {r.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

// ── the manual form (staff) ───────────────────────────────────────────────────────────────────────

function ManualForm({ clientId, onSaved, disabled }: { clientId: string; onSaved: (c: StaffConnectionDTO) => void; disabled: boolean }) {
  const [token, setToken] = useState("");
  const [wabaId, setWabaId] = useState("");
  const [phoneId, setPhoneId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<CheckResultDTO[] | null>(null);

  async function run(subscribe: boolean) {
    setBusy(true); setError(null);
    const r = await post(`/api/whatsapp-connection/${clientId}/check`, { token: token.trim(), waba_id: wabaId.trim(), phone_number_id: phoneId.trim(), subscribe });
    setBusy(false);
    if (!r.ok) { setError(String(r.data.error ?? "No se pudo comprobar.")); return; }
    setResults(r.data.results as CheckResultDTO[]);
    if (r.data.passed) {
      setToken(""); // stored encrypted on the server; never kept in the page
      onSaved(r.data.connection as StaffConnectionDTO);
    }
  }

  return (
    <section className={`${CARD} flex flex-col gap-4 p-4 sm:p-5`} aria-labelledby="wa-manual-title" data-testid="wa-manual-form">
      <div>
        <h2 id="wa-manual-title" className="text-[0.9375rem] font-semibold text-foreground">Conectar un número (solo equipo de MAI)</h2>
        <p className="mt-1 max-w-prose text-[0.8125rem] text-muted">
          Pega el token del usuario de sistema de MAI, el id de la cuenta de WhatsApp (WABA) y el id del número. MAI hace las comprobaciones en orden y solo guarda el token si las cinco primeras salen bien. El token nunca se vuelve a mostrar.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Id de la cuenta de WhatsApp (WABA)">
          <input className={`${INPUT} u-mono`} inputMode="numeric" autoComplete="off" value={wabaId} onChange={(e) => setWabaId(e.target.value.replace(/\s+/g, ""))} />
        </Field>
        <Field label="Id del número">
          <input className={`${INPUT} u-mono`} inputMode="numeric" autoComplete="off" value={phoneId} onChange={(e) => setPhoneId(e.target.value.replace(/\s+/g, ""))} />
        </Field>
        <div className="sm:col-span-2">
          <Field label="Token del usuario de sistema" hint="Con los permisos whatsapp_business_management y whatsapp_business_messaging.">
            <input className={`${INPUT} u-mono`} type="password" autoComplete="off" spellCheck={false} value={token} onChange={(e) => setToken(e.target.value)} />
          </Field>
        </div>
      </div>
      {error ? <InlineError>{error}</InlineError> : null}
      <div className="flex flex-wrap gap-2">
        <Button disabled={disabled || busy || !token.trim() || !wabaId || !phoneId} onClick={() => void run(false)}>{busy ? "Comprobando…" : "Comprobar y guardar"}</Button>
      </div>
      {results ? <CheckList results={results} sixth={results.every((r) => r.status === "ok") ? { ok: null, reason: "Falta: envía un mensaje de prueba desde la conexión guardada." } : null} onSubscribe={() => void run(true)} busy={busy} /> : null}
    </section>
  );
}

// ── the page ─────────────────────────────────────────────────────────────────────────────────────

export function WhatsappConnectionPanel({ clientId, timeZone, initial }: { clientId: string; timeZone: string; initial: ConnectionPageView }) {
  const [view, setView] = useState(initial);
  const staff = view.viewer === "staff";
  const replace = (c: StaffConnectionDTO) =>
    setView((v) => (v.viewer === "staff" ? { ...v, connections: v.connections.some((x) => x.id === c.id) ? v.connections.map((x) => (x.id === c.id ? c : x)) : [...v.connections, c] } : v));

  return (
    <div className="flex flex-col gap-[var(--content-pad)]" data-viewer={view.viewer}>
      {/* Embedded Signup («Conectar WhatsApp») goes here when MAI is a Tech Provider. Hidden for now. */}
      <div data-slot="embedded-signup" hidden={!view.signupAvailable} />

      {!view.configured ? (
        <p className={`${CARD} px-4 py-3 text-[0.8125rem] text-muted`} data-testid="wa-not-configured">
          {staff
            ? `No configurado: faltan las variables de Meta en este servidor (${view.viewer === "staff" ? view.missingVariables.join(", ") : ""}). No se hace ninguna llamada a Meta.`
            : "La conexión de WhatsApp todavía no está disponible. El equipo de MAI la activa por ti."}
        </p>
      ) : null}

      {view.connections.length === 0 && !staff ? (
        <p className={`${CARD} px-4 py-3 text-[0.8125rem] text-muted`} data-testid="wa-empty">
          Tu número de WhatsApp todavía no está conectado a MAI. El equipo de MAI lo conecta por ti.
        </p>
      ) : null}

      {view.connections.map((c) => (
        <section key={c.id} className={`${CARD} flex flex-col gap-3 p-4 sm:p-5`} data-testid="wa-connection">
          <OwnerFacts c={c} timeZone={timeZone} />
          {view.viewer === "staff" ? <StaffConnection clientId={clientId} c={c as StaffConnectionDTO} timeZone={timeZone} onChange={replace} /> : null}
        </section>
      ))}

      {view.viewer === "staff" ? <ManualForm clientId={clientId} onSaved={replace} disabled={!view.configured} /> : null}
    </div>
  );
}
