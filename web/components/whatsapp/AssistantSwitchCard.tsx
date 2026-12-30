"use client";

/**
 * saas-2.6 — «Quién responde el WhatsApp», MAI staff only (the server never sends it to the Dueño).
 * The current mode, who changed it and when, the three options with their prerequisites, and a
 * confirmation that says in plain words what will happen to the client's messages. The server
 * checks everything again on confirm (src/assistant/switch.ts); a refusal comes back with its reason
 * and lands in the history. Going back to n8n never has a prerequisite.
 */
import { useState } from "react";
import { Button, CARD, ConfirmDialog, Field, TEXTAREA, useModalLayer } from "@/components/ui/controls";
import { InlineError, RelTime, StatusChip } from "@/components/outbound/kit";
import type { AssistantMode } from "@worker/assistant/mode.js";
import {
  ASSISTANT_MODE_LABEL, PREREQUISITE_LABEL, type AssistantAuditEntry, type AssistantModeOption, type AssistantSwitchView,
} from "@worker/assistant/types.js";
import { post, SidePanel, StepMark } from "./connectionKit";

const MODE_TONE: Record<AssistantMode, "muted" | "warn" | "success"> = { n8n: "muted", shadow: "warn", mai: "success" };

function Checks({ option, usesN8n }: { option: AssistantModeOption; usesN8n: boolean }) {
  if (!option.checks.length) {
    return <p className="text-[0.8125rem] text-muted">{usesN8n ? "Sin requisitos: volver a n8n siempre se puede." : "Sin requisitos: siempre se puede."}</p>;
  }
  return (
    <ul className="flex flex-col gap-1.5" data-testid="assistant-checks">
      {option.checks.map((c) => (
        <li key={c.key} className="flex gap-2" data-check={c.key} data-ok={c.ok}>
          <StepMark mark={c.ok ? "ok" : "fail"} />
          <div className="min-w-0">
            <p className="text-[0.8125rem] font-medium text-foreground">{PREREQUISITE_LABEL[c.key]}</p>
            <p className="text-[0.8125rem] text-muted">{c.detail}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function AssistantSwitchCard({ clientId, view, timeZone, onChange }: {
  clientId: string; view: AssistantSwitchView; timeZone: string; onChange: (v: AssistantSwitchView) => void;
}) {
  const [target, setTarget] = useState<AssistantModeOption | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { layerRef } = useModalLayer(target !== null);

  const close = () => { setTarget(null); setReason(""); };
  const confirm = async () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    const r = await post(`/api/whatsapp-connection/${clientId}/assistant-mode`, { to: target.mode, reason });
    setBusy(false);
    if (r.data.assistant) onChange(r.data.assistant as AssistantSwitchView);
    if (r.ok) { close(); return; }
    if (r.status === 409) close();
    setError(typeof r.data.error === "string" ? `No se cambió: ${r.data.error}` : "No se pudo cambiar. Vuelve a intentar.");
  };
  const needsReason = target !== null && target.mode !== "n8n";
  // saas-C1: a business without n8n — the default mode is «no bot», not «n8n».
  const usesN8n = view.usesN8n !== false;

  return (
    <section className={`${CARD} p-5 sm:p-6`} data-testid="assistant-switch" data-mode={view.mode}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[0.9375rem] font-semibold text-foreground">Quién responde el WhatsApp</h2>
          <p className="mt-0.5 text-[0.8125rem] text-muted">Solo lo ve y lo cambia el equipo de MAI. El negocio no ve este interruptor.</p>
        </div>
        <StatusChip tone={MODE_TONE[view.mode]}>{view.label}</StatusChip>
      </div>

      <div className="mt-4 rounded-sch-control border border-line px-3.5 py-3">
        <p className="text-[0.875rem] font-medium text-foreground" data-testid="assistant-current">{view.summary}</p>
        <p className="mt-0.5 text-xs text-faint">
          {view.changedAt ? (
            <>Cambiado {view.changedBy ? <>por {view.changedBy} </> : null}<RelTime iso={view.changedAt} timeZone={timeZone} /></>
          ) : usesN8n ? "Nunca se ha cambiado: n8n es el valor de siempre." : "Nunca se ha cambiado."}
        </p>
      </div>

      {error ? <div className="mt-3"><InlineError>{error}</InlineError></div> : null}

      <ol className="mt-4 flex flex-col divide-y divide-line rounded-sch-control border border-line" data-testid="assistant-options">
        {view.options.map((o) => {
          const current = o.mode === view.mode;
          return (
            <li key={o.mode} className="flex flex-col gap-3 px-3.5 py-3.5 sm:flex-row sm:items-start" data-option={o.mode} data-allowed={o.allowed} aria-current={current || undefined}>
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-2 text-[0.875rem] font-semibold text-foreground">
                  {o.label}
                  {current ? <span className="text-xs font-medium text-muted">· activo</span> : null}
                </p>
                <p className="mt-0.5 text-[0.8125rem] text-muted">{o.summary}</p>
                {!current ? <div className="mt-2.5"><Checks option={o} usesN8n={usesN8n} /></div> : null}
              </div>
              {!current ? (
                <div className="shrink-0">
                  <Button size="sm" variant={o.mode === "n8n" ? "primary" : "secondary"} disabled={!o.allowed || busy} onClick={() => { setError(null); setTarget(o); }}>
                    {o.mode === "n8n" && usesN8n ? "Volver a n8n" : `Cambiar a «${o.label}»`}
                  </Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>

      {target ? (
        <div className="fixed inset-0 z-50">
          <ConfirmDialog
            layerRef={layerRef}
            id="assistant-confirm"
            title={`¿Cambiar a «${target.label}»?`}
            tone="primary"
            confirmLabel={target.mode === "n8n" && usesN8n ? "Sí, volver a n8n" : "Sí, cambiar"}
            pending={busy}
            onCancel={close}
            onConfirm={() => { if (!needsReason || reason.trim()) void confirm(); }}
            body={
              <ul className="flex list-disc flex-col gap-1.5 pl-4" data-testid="assistant-consequence">
                {target.consequence.map((line) => <li key={line}>{line}</li>)}
              </ul>
            }
          >
            <Field label={needsReason ? "Motivo del cambio" : "Motivo del cambio (opcional)"}>
              <textarea className={TEXTAREA} rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} data-testid="assistant-reason" />
            </Field>
            {needsReason && !reason.trim() ? <p className="mt-1.5 text-xs text-faint">Escribe por qué, queda en el historial.</p> : null}
            {error ? <div className="mt-3"><InlineError>{error}</InlineError></div> : null}
          </ConfirmDialog>
        </div>
      ) : null}
    </section>
  );
}

const OUTCOME_LABEL: Record<AssistantAuditEntry["outcome"], string> = { applied: "Aplicado", refused: "Rechazado" };

export function AssistantSwitchHistory({ entries, timeZone, usesN8n = true }: { entries: AssistantAuditEntry[]; timeZone: string; usesN8n?: boolean }) {
  return (
    <SidePanel title="Historial de quién responde" testId="assistant-history">
      {!entries.length ? (
        <p className="text-[0.8125rem] text-muted">{usesN8n ? "Nadie ha cambiado el interruptor. Este cliente siempre ha estado en n8n." : "Nadie ha cambiado el interruptor."}</p>
      ) : (
        <ol className="flex flex-col gap-3.5">
          {entries.map((e) => {
            const failed = e.checks.find((c) => c.key === e.refusalCode);
            return (
              <li key={e.id} className="flex gap-2.5" data-outcome={e.outcome}>
                <StepMark mark={e.outcome === "applied" ? "ok" : "fail"} />
                <div className="min-w-0">
                  <p className="text-[0.8125rem] font-medium text-foreground">
                    {ASSISTANT_MODE_LABEL[e.from]} → {ASSISTANT_MODE_LABEL[e.to]} · {OUTCOME_LABEL[e.outcome]}
                  </p>
                  <p className="text-xs text-faint">
                    {e.actorName ?? "Usuario eliminado"} · <RelTime iso={e.at} timeZone={timeZone} />
                  </p>
                  {e.reason ? <p className="mt-0.5 line-clamp-2 text-[0.8125rem] text-muted">«{e.reason}»</p> : null}
                  {failed ? <p className="mt-0.5 text-[0.8125rem] text-foreground"><span className="font-medium">Por qué no:</span> {failed.detail}</p> : null}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </SidePanel>
  );
}
