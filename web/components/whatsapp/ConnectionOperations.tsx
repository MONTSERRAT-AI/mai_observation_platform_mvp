"use client";

/**
 * saas-C2 — the MAI-staff operations under a stored connection (docs/saas/produccion/3 and 4). Each
 * operation is one section with what it does now, the one button that changes it and, after a
 * change, the server's answer. Every change lands in the connection's history (side panel).
 *
 *  - «Hilos de n8n» (C2-1): which n8n workflow's threads this number continues once its messages
 *    arrive by MAI. Gallery: its bot's workflow id.
 */
import { useState } from "react";
import { Button, Field, INPUT } from "@/components/ui/controls";
import { InlineError } from "@/components/outbound/kit";
import { plural, type StaffConnectionDTO } from "@worker/connections/types.js";
import { post } from "./connectionKit";

function Section({ title, testId, children }: { title: string; testId: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-t border-line pt-4" data-testid={testId}>
      <h3 className="text-[0.875rem] font-semibold text-foreground">{title}</h3>
      {children}
    </section>
  );
}

// ── C2-1: the n8n thread namespace ───────────────────────────────────────────────────────────────

export function ThreadNamespaceSection({ clientId, c, onChange }: { clientId: string; c: StaffConnectionDTO; onChange: (c: StaffConnectionDTO) => void }) {
  const current = c.threadNamespace;
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(current?.workflowId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = c.webhookRoute !== "app";

  async function save(workflowId: string | null) {
    setBusy(true); setError(null);
    const r = await post(`/api/whatsapp-connection/${clientId}/thread-namespace`, { account_id: c.id, workflow_id: workflowId });
    setBusy(false);
    if (!r.ok) { setError(String(r.data.error ?? "No se pudo guardar.")); return; }
    const next = r.data.connection as StaffConnectionDTO;
    setEditing(false);
    setValue(next.threadNamespace?.workflowId ?? "");
    onChange(next);
  }

  return (
    <Section title="Hilos de n8n" testId="wa-thread-namespace">
      <p className="max-w-prose text-[0.8125rem] text-muted">
        Si este número ya conversaba por un workflow de n8n, los mensajes que entren por MAI siguen en esas mismas conversaciones. Sin esto, cada cliente empezaría una conversación nueva.
      </p>
      {editing ? (
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); if (value.trim()) void save(value.trim()); }}>
          <div className="max-w-sm">
            <Field label="Id del workflow de n8n" hint="Está en la dirección del workflow en n8n, después de /workflow/.">
              <input className={INPUT} autoComplete="off" spellCheck={false} value={value} onChange={(e) => setValue(e.target.value.replace(/\s+/g, ""))} />
            </Field>
          </div>
          {error ? <InlineError>{error}</InlineError> : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" loading={busy} loadingLabel="Guardando…" disabled={!value.trim()}>Guardar</Button>
            <Button variant="tertiary" disabled={busy} onClick={() => { setEditing(false); setError(null); setValue(current?.workflowId ?? ""); }}>Cancelar</Button>
          </div>
        </form>
      ) : (
        <>
          <p className="text-[0.8125rem] text-foreground" data-testid="wa-thread-namespace-value">
            {current
              ? <>Sigue en los hilos de {current.workflowName ? <>«{current.workflowName}» </> : null}<span className="break-all [font-variant-numeric:tabular-nums]">({current.workflowId})</span>: {plural(current.conversations, "conversación", "conversaciones")}.</>
              : "Sin hilos de n8n: los mensajes que entren por MAI abren conversaciones propias de este número."}
          </p>
          {locked ? (
            <p className="text-[0.8125rem] text-muted">No se puede cambiar mientras la entrada del número está en MAI. Devuélvela a n8n primero.</p>
          ) : null}
          {error ? <InlineError>{error}</InlineError> : null}
          <div className="flex flex-wrap gap-2">
            <Button disabled={locked || busy} onClick={() => setEditing(true)}>{current ? "Cambiar" : "Poner hilos de n8n"}</Button>
            {current ? <Button variant="tertiary" disabled={locked} loading={busy} loadingLabel="Quitando…" onClick={() => void save(null)}>Quitar</Button> : null}
          </div>
        </>
      )}
    </Section>
  );
}
