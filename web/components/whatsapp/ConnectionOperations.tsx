"use client";

/**
 * saas-C2 — the MAI-staff operations under a stored connection (docs/saas/produccion/3 and 4). Each
 * operation is one section with what it does now, the one button that changes it and, after a
 * change, the server's answer. Every change lands in the connection's history (side panel).
 *
 *  - «Hilos de n8n» (C2-1): which n8n workflow's threads this number continues once its messages
 *    arrive by MAI. Gallery: its bot's workflow id.
 *  - «Activación» (C2-2): turn the connection off without deleting it, with a reason; «Reactivar»
 *    runs the five checks again with the stored token.
 *  - «Entrada de mensajes» (C2-4): «Mover entrada a MAI», «Devolver entrada a n8n» and, once moved,
 *    «Restaurar entrada» (primary when the entry watcher saw the override change; it always writes
 *    MAI's own address again and reads it back). The way back is one click.
 */
import { useState } from "react";
import { Button, Field, INPUT } from "@/components/ui/controls";
import { InlineError, RelTime } from "@/components/outbound/kit";
import type { AssistantSwitchView } from "@worker/assistant/types.js";

type AssistantMode = AssistantSwitchView["mode"];
import { ENTRY_WATCH_WORDS, plural, type StaffConnectionDTO } from "@worker/connections/types.js";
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

// ── C2-2: deactivate without deleting ────────────────────────────────────────────────────────────

export function ActivationSection({ clientId, c, assistantMode, timeZone, onChange }: {
  clientId: string; c: StaffConnectionDTO; assistantMode: AssistantMode | null; timeZone: string; onChange: (c: StaffConnectionDTO) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const off = c.status === "disconnected";
  const last = c.recent.find((e) => e.source === "activation") ?? null;
  const blocker = assistantMode === "mai"
    ? "MAI está respondiendo por este negocio. Pasa el interruptor a n8n antes de desactivar."
    : c.webhookRoute !== "app" ? "La entrada del número está en MAI. Devuélvela a n8n antes de desactivar." : null;

  async function deactivate() {
    setBusy(true); setError(null);
    const r = await post(`/api/whatsapp-connection/${clientId}/deactivate`, { account_id: c.id, reason: reason.trim() });
    setBusy(false);
    if (!r.ok) { setError(String(r.data.error ?? "No se pudo desactivar.")); return; }
    setConfirming(false); setReason("");
    onChange(r.data.connection as StaffConnectionDTO);
  }
  async function reactivate() {
    setBusy(true); setError(null);
    const r = await post(`/api/whatsapp-connection/${clientId}/check`, { account_id: c.id });
    setBusy(false);
    if (r.data.connection) onChange(r.data.connection as StaffConnectionDTO);
    if (!r.ok) { setError(String(r.data.error ?? "No se pudo comprobar.")); return; }
    if (!r.data.passed) setError("Alguna comprobación falló: la conexión sigue desactivada. Mira cuál arriba, arréglala y vuelve a intentar.");
  }

  if (off) {
    return (
      <Section title="Activación" testId="wa-activation">
        <p className="text-[0.8125rem] text-foreground" data-testid="wa-activation-state">
          Desactivada{last?.code === "deactivated" ? <> <RelTime iso={last.createdAt} timeZone={timeZone} /></> : null}. MAI no recibe ni envía mensajes por este número; el token y el historial siguen guardados.
        </p>
        {last?.code === "deactivated" && typeof last.detail.reason === "string" ? (
          <p className="text-[0.8125rem] text-muted">Motivo: {last.detail.reason}</p>
        ) : null}
        {error ? <InlineError>{error}</InlineError> : null}
        <div>
          <Button variant="primary" loading={busy} loadingLabel="Comprobando…" onClick={() => void reactivate()}>Reactivar</Button>
        </div>
        <p className="text-xs text-muted">Reactivar vuelve a correr las cinco comprobaciones con el token guardado. Solo si pasan, la conexión vuelve a funcionar.</p>
      </Section>
    );
  }

  return (
    <Section title="Activación" testId="wa-activation">
      {confirming ? (
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); if (reason.trim()) void deactivate(); }} data-testid="wa-deactivate-confirm">
          <ul className="flex max-w-prose list-disc flex-col gap-1 pl-5 text-[0.8125rem] text-muted">
            <li>MAI deja de recibir y enviar mensajes por este número.</li>
            <li>No se borra nada: el token, los ids, los hilos y el historial se quedan.</li>
            <li>No toca Meta ni n8n.</li>
          </ul>
          <div className="max-w-md">
            <Field label="Motivo" hint="Queda en el historial.">
              <input className={INPUT} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
          </div>
          {error ? <InlineError>{error}</InlineError> : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" loading={busy} loadingLabel="Desactivando…" disabled={!reason.trim()}>Desactivar</Button>
            <Button variant="tertiary" disabled={busy} onClick={() => { setConfirming(false); setError(null); }}>Cancelar</Button>
          </div>
        </form>
      ) : (
        <>
          <p className="text-[0.8125rem] text-muted">Desactivar apaga la conexión sin borrarla. Se puede reactivar después.</p>
          {blocker ? <p className="text-[0.8125rem] text-muted" data-testid="wa-deactivate-blocked">{blocker}</p> : null}
          {error ? <InlineError>{error}</InlineError> : null}
          <div>
            <Button disabled={blocker !== null} onClick={() => setConfirming(true)}>Desactivar conexión</Button>
          </div>
        </>
      )}
    </Section>
  );
}

// ── C2-4: the message entry ──────────────────────────────────────────────────────────────────────

export function EntrySection({ clientId, c, assistantMode, timeZone, onChange }: {
  clientId: string; c: StaffConnectionDTO; assistantMode: AssistantMode | null; timeZone: string; onChange: (c: StaffConnectionDTO) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<"move" | "return" | "restore" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const moved = c.webhookRoute === "phone_override";
  const ready = c.status === "ready_to_send" || c.status === "connected";
  const watchChanged = moved && c.entryWatch?.status === "changed";
  const moveBlocker = !ready ? "La conexión tiene que estar «Lista para enviar» o «Conectada»."
    : assistantMode !== "mai" ? "Primero pasa el interruptor a «MAI responde»: si los mensajes llegaran a MAI con n8n respondiendo, nadie los contestaría."
    : null;

  async function act(action: "move" | "return" | "restore") {
    setBusy(action); setError(null);
    const r = await post(`/api/whatsapp-connection/${clientId}/entry`, { account_id: c.id, action });
    if (r.ok) {
      setConfirming(false);
      onChange(r.data.connection as StaffConnectionDTO);
    } else {
      setError(String(r.data.error ?? "No se pudo cambiar la entrada."));
      // A Meta failure is in the history: refresh the connection so it shows.
      const v = await fetch(`/api/whatsapp-connection/${clientId}`).then((x) => (x.ok ? x.json() : null)).catch(() => null) as { connections?: StaffConnectionDTO[] } | null;
      const fresh = v?.connections?.find((x) => x.id === c.id);
      if (fresh) onChange(fresh);
    }
    setBusy(null);
  }

  if (c.webhookRoute === "waba_override") {
    return (
      <Section title="Entrada de mensajes" testId="wa-entry">
        <p className="text-[0.8125rem] text-muted">La cuenta entera entra por MAI desde su alta con «Conectar WhatsApp». Su entrada no se cambia desde aquí.</p>
      </Section>
    );
  }

  return (
    <Section title="Entrada de mensajes" testId="wa-entry">
      <p className="text-[0.8125rem] text-foreground" data-testid="wa-entry-state" data-route={c.webhookRoute}>
        {moved
          ? <>Los mensajes de este número llegan directo a MAI (desvío por número{c.overrideSetAt ? <> desde <RelTime iso={c.overrideSetAt} timeZone={timeZone} /></> : null}).</>
          : "Los mensajes de este número llegan por la app de MAI hacia n8n, sin desvío."}
      </p>
      {watchChanged ? (
        <p className="rounded-sch-control bg-warn-soft px-3.5 py-2.5 text-[0.8125rem] text-warn" role="status" data-testid="wa-entry-watch">
          {ENTRY_WATCH_WORDS[c.entryWatch?.reason ?? ""] ?? "El vigía vio que la entrada del número cambió en Meta."}
        </p>
      ) : null}
      {confirming ? (
        <div className="flex flex-col gap-3" data-testid="wa-entry-confirm">
          <ul className="flex max-w-prose list-disc flex-col gap-1 pl-5 text-[0.8125rem] text-muted">
            <li>Meta empieza a entregar los mensajes de este número a MAI en lugar de n8n. Puede tardar unos minutos; mientras tanto, los que lleguen por n8n los contesta MAI por el puente.</li>
            <li>Solo se cambia este número: ni la cuenta ni la app de MAI.</li>
            <li>Para volver, «Devolver entrada a n8n» y después el interruptor a «n8n responde».</li>
          </ul>
          {error ? <InlineError>{error}</InlineError> : null}
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" loading={busy === "move"} loadingLabel="Moviendo…" disabled={busy !== null} onClick={() => void act("move")}>Mover entrada a MAI</Button>
            <Button variant="tertiary" disabled={busy !== null} onClick={() => { setConfirming(false); setError(null); }}>Cancelar</Button>
          </div>
        </div>
      ) : (
        <>
          {!moved && moveBlocker ? <p className="text-[0.8125rem] text-muted" data-testid="wa-entry-blocked">{moveBlocker}</p> : null}
          {error ? <InlineError>{error}</InlineError> : null}
          <div className="flex flex-wrap gap-2">
            {moved ? (
              <>
                <Button variant={watchChanged ? "primary" : "secondary"} loading={busy === "restore"} loadingLabel="Restaurando…" disabled={busy !== null || assistantMode !== "mai"} onClick={() => void act("restore")}>Restaurar entrada</Button>
                <Button variant={watchChanged ? "secondary" : "primary"} loading={busy === "return"} loadingLabel="Devolviendo…" disabled={busy !== null} onClick={() => void act("return")}>Devolver entrada a n8n</Button>
              </>
            ) : (
              <Button disabled={moveBlocker !== null} onClick={() => setConfirming(true)}>Mover entrada a MAI</Button>
            )}
          </div>
        </>
      )}
    </Section>
  );
}
