"use client";

/**
 * WA-1 — Ajustes → Integraciones → «WhatsApp (Meta)». The business pastes its WhatsApp Business
 * Account id and a System User token that holds ONLY whatsapp_business_management. «Guardar y
 * probar» validates against Meta BEFORE storing (server); the token is then never shown again —
 * only «…» + its last 4 characters. «Probar conexión» re-checks the saved one. MAI only READS
 * templates with it; sending stays in the business's automation.
 *
 * saas-4A-3: when the catalog is read through the client's WhatsApp CONNECTION (src/whatsappMeta/source.ts)
 * this card shows «Conectado por la conexión de WhatsApp» instead of the token form; when that
 * connection is on another WABA, the token keeps being used and the card says why.
 */
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { Button, CARD, Field, INPUT } from "@/components/ui/controls";
import { ConfirmLayer } from "@/components/ui/module/ConfirmLayer";
import { WA_META_COPY as M } from "@/lib/outbound/labels";
import { outboundClient } from "@/lib/outbound/client";
import type { ConnectionState } from "@/lib/outbound/types";
import { InlineError, RelTime, StatusChip } from "./kit";

type Load = { state: "loading" } | { state: "ready"; data: ConnectionState } | { state: "error"; error: string };

export function connectionStatusLine(c: ConnectionState): { tone: "success" | "error" | "muted"; label: string; detail: string | null } {
  if (!c.connected) return { tone: "muted", label: "Sin conectar", detail: null };
  if (c.status === "invalid") return { tone: "error", label: M.statusInvalid, detail: c.last_error };
  if (c.status === "unchecked") return { tone: "muted", label: M.statusUnchecked, detail: null };
  return { tone: "success", label: M.statusOk, detail: M.approvedCount(c.templates_approved) };
}

export function WhatsappMetaSettings({ clientId, timeZone }: { clientId: string; timeZone: string }) {
  const api = useMemo(() => outboundClient(clientId), [clientId]);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [wabaId, setWabaId] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<"save" | "check" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    let live = true;
    void api.whatsappConnection().then((r) => {
      if (!live) return;
      setLoad(r.ok ? { state: "ready", data: r.data } : { state: "error", error: r.error });
      if (r.ok && r.data.connected && r.data.source !== "connection") setWabaId(r.data.waba_id);
    });
    return () => {
      live = false;
    };
  }, [api]);

  async function save() {
    setError(null);
    setBusy("save");
    const r = await api.saveWhatsappConnection({ waba_id: wabaId.trim(), access_token: token.trim() });
    setBusy(null);
    if (r.ok) {
      setToken("");
      setLoad({ state: "ready", data: r.data });
    } else setError(r.error);
  }

  async function check() {
    setError(null);
    setBusy("check");
    const r = await api.checkWhatsappConnection();
    setBusy(null);
    if (r.ok) setLoad({ state: "ready", data: r.data });
    else setError(r.error);
  }

  async function remove() {
    setBusy("delete");
    const r = await api.deleteWhatsappConnection();
    setBusy(null);
    setConfirmDelete(false);
    if (r.ok) {
      setLoad({ state: "ready", data: { connected: false } });
      setWabaId("");
    } else setError(r.error);
  }

  const c = load.state === "ready" ? load.data : null;
  const line = c ? connectionStatusLine(c) : null;
  const viaConnection = !!c && c.connected && c.source === "connection";
  const canSave = /^\d{5,25}$/.test(wabaId.trim()) && token.trim().length >= 20 && busy === null;

  return (
    <section className={`${CARD} flex flex-col gap-4 p-4 sm:p-5`} aria-labelledby="wa-meta-title">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 id="wa-meta-title" className="text-[0.9375rem] font-semibold text-foreground">
            {M.cardTitle}
          </h2>
          <p className="mt-1 max-w-prose text-[0.8125rem] text-muted">{M.cardBody}</p>
        </div>
        {line ? (
          <StatusChip tone={line.tone}>{line.label}</StatusChip>
        ) : null}
      </div>

      {load.state === "loading" ? <p className="text-[0.8125rem] text-muted">…</p> : null}
      {load.state === "error" ? <InlineError>{load.error}</InlineError> : null}

      {c && c.connected ? (
        <p className="text-[0.8125rem] text-foreground" data-testid="wa-status-line">
          {line!.label}
          {line!.detail ? ` · ${line!.detail}` : ""}
          {" · "}
          {M.checked} {c.last_checked_at ? <RelTime iso={c.last_checked_at} timeZone={timeZone} /> : M.never}
          {c.waba_name ? <span className="block text-xs text-muted">{c.waba_name}</span> : null}
        </p>
      ) : null}

      {c && c.connected && c.source === "connection" ? (
        <div className="flex flex-col gap-1 text-[0.8125rem]" data-testid="wa-via-connection">
          <p className="font-semibold text-foreground">
            {M.viaConnection}
            {c.connection_label ? <span className="font-normal text-muted"> · {c.connection_label}</span> : null}
          </p>
          <p className="text-muted">{M.viaConnectionBody}</p>
          <Link className="font-medium underline underline-offset-2" href={`/clients/${encodeURIComponent(clientId)}/whatsapp`}>
            {M.viaConnectionLink}
          </Link>
        </div>
      ) : null}

      {c && c.connected && c.waba_mismatch ? (
        <p role="status" className="rounded-sch-card border border-warn/40 bg-warn-soft px-4 py-3 text-[0.8125rem] text-foreground" data-testid="wa-waba-mismatch">
          {M.wabaMismatch}
        </p>
      ) : null}

      {load.state === "ready" && !viaConnection ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={M.wabaId} hint={M.wabaIdHint}>
            <input className={`${INPUT} u-mono`} inputMode="numeric" autoComplete="off" value={wabaId} onChange={(e) => setWabaId(e.target.value.replace(/\s+/g, ""))} />
          </Field>
          <Field label={M.token} hint={c && c.connected ? M.tokenSaved(c.token_hint) : M.tokenHint}>
            <input
              className={`${INPUT} u-mono`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={token}
              placeholder={c && c.connected ? c.token_hint : ""}
              onChange={(e) => setToken(e.target.value)}
            />
          </Field>
        </div>
      ) : null}

      {error ? <InlineError>{error}</InlineError> : null}

      {load.state === "ready" ? (
        <div className="flex flex-wrap gap-2">
          {!viaConnection ? (
            <Button disabled={!canSave} onClick={() => void save()}>
              {busy === "save" ? M.saving : M.save}
            </Button>
          ) : null}
          {viaConnection ? (
            <Button variant="secondary" disabled={busy !== null} onClick={() => void check()}>
              {busy === "check" ? M.testing : M.test}
            </Button>
          ) : c && c.connected ? (
            <>
              <Button variant="secondary" disabled={busy !== null} onClick={() => void check()}>
                {busy === "check" ? M.testing : M.test}
              </Button>
              <Button variant="tertiary" disabled={busy !== null} onClick={() => setConfirmDelete(true)}>
                {M.remove}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}

      {!viaConnection ? (
      <details className="rounded-sch-card border border-line px-4 py-3 text-[0.8125rem]">
        <summary className="cursor-pointer font-semibold text-foreground">{M.helpTitle}</summary>
        <ol className="mt-2 list-decimal space-y-1 pl-5 text-foreground">
          {M.helpSteps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      </details>
      ) : null}

      {confirmDelete ? (
        <ConfirmLayer
          id="delete-wa-connection"
          title={M.removeConfirmTitle}
          body={M.removeConfirmBody}
          cancelLabel="Volver"
          confirmLabel={M.remove}
          tone="destructive"
          pending={busy === "delete"}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => void remove()}
        />
      ) : null}
    </section>
  );
}
