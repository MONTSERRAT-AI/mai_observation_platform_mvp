"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  activateWebhookSecretAction,
  configureWebhookAction,
  deleteWebhookAction,
  discardWebhookSecretAction,
  prepareWebhookSecretAction,
  revealWebhookSecretAction,
  setWebhookEnabledAction,
  webhookReplyActivityAction,
  type ReplyActivity,
} from "@/lib/webhookActions";
import { validateWebhookUrl } from "@/lib/webhookUrl";

export interface WebhookView {
  url: string;
  enabled: boolean;
  lastDeliveryAt: string | null; // ISO
  lastDeliveryStatus: "sent" | "rejected" | "failed" | null;
  /** When the current secret was activated; null = never rotated. */
  secretRotatedAt: string | null;
  /** A prepared (not yet active) secret that can still be activated; null = none. */
  pendingPreparedAt: string | null;
  /** Human replies through this workflow in the last 30 minutes (counts only). */
  replies: ReplyActivity;
}

/** UTC on purpose: no locale/ICU differences between the server, CI and the browser. */
function fmtUtc(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

const DELIVERY_LABEL: Record<NonNullable<WebhookView["lastDeliveryStatus"]>, string> = {
  sent: "enviado",
  rejected: "rechazado",
  failed: "fallido",
};

const btn =
  "rounded-lg border border-black/10 px-3 py-1.5 text-sm transition-colors hover:bg-black/[0.04] disabled:opacity-50 dark:border-line-strong dark:hover:bg-subtle";
const btnSmall =
  "rounded-lg border border-black/10 px-2.5 py-1 text-xs transition-colors hover:bg-black/[0.04] disabled:opacity-50 dark:border-line-strong dark:hover:bg-subtle";

/**
 * The «Respuestas humanas» registration section on the workflow settings surface. Owner/
 * admin only (the settings page renders it only for full-access users; every action
 * re-checks server-side and is audited).
 *
 * ROTATION (saas-2.8) is two steps because Gallery's n8n receiver accepts one signature only —
 * there is no overlap: «Preparar clave nueva» shows the value once while MAI keeps signing
 * with the current one; the operator pastes it into n8n without saving; «Activar clave nueva»
 * swaps it in MAI and the operator saves n8n right away. The card shows the human replies of
 * the last 30 minutes so the rotation happens when nobody is replying.
 */
export function HandoffWebhook({
  workflowId,
  initial,
}: {
  workflowId: string;
  initial: WebhookView | null;
}) {
  const router = useRouter();
  const [url, setUrl] = useState(initial?.url ?? "");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // A secret on screen: the first one, a revealed one, or a freshly prepared one (pending=true).
  const [shown, setShown] = useState<{ value: string; pending: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const [activity, setActivity] = useState<ReplyActivity | null>(initial?.replies ?? null);
  const [confirmActivate, setConfirmActivate] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const configured = initial !== null;
  const hasPending = shown?.pending === true || Boolean(initial?.pendingPreparedAt);

  async function run(key: string, fn: () => Promise<void>) {
    setError(null);
    setNotice(null);
    setBusy(key);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  }

  const save = () =>
    run("save", async () => {
      const v = validateWebhookUrl(url);
      if (!v.ok) return setError(v.error);
      const res = await configureWebhookAction(workflowId, url);
      if (!res.ok) return setError(res.error);
      if (res.createdSecret) {
        setShown({ value: res.createdSecret, pending: false });
        setCopied(false);
      }
      router.refresh();
    });

  const reveal = () =>
    run("reveal", async () => {
      const res = await revealWebhookSecretAction(workflowId);
      if (!res.ok || !res.secret) return setError(res.error ?? "No se pudo mostrar la clave.");
      setShown({ value: res.secret, pending: false });
      setCopied(false);
    });

  const prepare = () =>
    run("prepare", async () => {
      const res = await prepareWebhookSecretAction(workflowId);
      if (!res.ok) return setError(res.error);
      setShown({ value: res.secret, pending: true });
      setActivity(res.activity);
      setCopied(false);
      setConfirmActivate(false);
      router.refresh();
    });

  const askActivate = () =>
    run("check", async () => {
      setActivity(await webhookReplyActivityAction(workflowId));
      setConfirmActivate(true);
    });

  const activate = () =>
    run("activate", async () => {
      setConfirmActivate(false);
      const res = await activateWebhookSecretAction(workflowId);
      if (!res.ok) return setError(res.error);
      setShown(null);
      setNotice(
        `Clave nueva activa desde ${fmtUtc(res.rotatedAt)}. Guarda ya el workflow en n8n y prueba con una respuesta humana a tu propia conversación.`,
      );
      router.refresh();
    });

  const discard = () =>
    run("discard", async () => {
      await discardWebhookSecretAction(workflowId);
      setShown(null);
      setConfirmActivate(false);
      router.refresh();
    });

  const toggle = () =>
    run("toggle", async () => {
      if (!initial) return;
      await setWebhookEnabledAction(workflowId, !initial.enabled);
      router.refresh();
    });

  const remove = () =>
    run("delete", async () => {
      setConfirmDelete(false);
      await deleteWebhookAction(workflowId);
      setShown(null);
      setUrl("");
      router.refresh();
    });

  async function copySecret() {
    if (!shown) return;
    try {
      await navigator.clipboard.writeText(shown.value);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section className="flex flex-col gap-4 border-t border-line pt-6">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold tracking-tight">Respuestas humanas</h2>
        <p className="text-sm text-neutral-500">
          Adónde envía MAI las respuestas del equipo para este flujo. Cada mensaje va firmado con una
          clave compartida (cabecera{" "}
          <code className="font-mono text-xs">X-Handoff-Signature: sha256=…</code>), y el flujo debe
          comprobar esa firma antes de enviar.
        </p>
      </div>

      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted">URL del webhook de envío</span>
        <div className="flex gap-2">
          <input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://tu-n8n.example.com/webhook/handoff-send"
            className="flex-1 rounded-lg border border-line bg-transparent px-3 py-2 font-mono text-sm outline-none focus:border-line-strong"
          />
          <button
            type="button"
            disabled={busy !== null || url.trim() === ""}
            onClick={save}
            className="shrink-0 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
          >
            {busy === "save" ? "Guardando…" : configured ? "Actualizar URL" : "Guardar"}
          </button>
        </div>
        <span className="text-xs text-faint">Debe ser https:// (http:// solo para localhost en desarrollo).</span>
      </label>

      {error ? (
        <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="rounded-lg border border-green-500/30 bg-green-500/10 px-3 py-2 text-sm text-success">
          {notice}
        </p>
      ) : null}

      {shown ? (
        <div data-testid="webhook-secret" className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-amber-700 dark:text-amber-400">
              {shown.pending ? "Clave nueva — todavía NO está activa" : "Clave de firma actual"}
            </span>
            <button type="button" onClick={copySecret} className={btnSmall}>
              {copied ? "Copiada ✓" : "Copiar"}
            </button>
          </div>
          <div className="mt-1 break-all font-mono text-xs">{shown.value}</div>
          <p className="mt-1 text-[11px] text-faint">
            {shown.pending
              ? "Se muestra una sola vez. MAI sigue firmando con la clave actual hasta que pulses «Activar clave nueva»."
              : "Pégala en la comprobación de firma del flujo. Las dos partes guardan la misma clave."}
          </p>
        </div>
      ) : null}

      {configured ? (
        <div className="flex flex-col gap-3 rounded-xl border border-black/10 p-4 dark:border-line">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] uppercase tracking-wider ${
                  initial.enabled ? "bg-green-500/15 text-success" : "bg-subtle text-neutral-500"
                }`}
              >
                {initial.enabled ? "activo" : "desactivado"}
              </span>
              {initial.lastDeliveryStatus ? (
                <span className="text-xs text-faint">
                  último envío: {DELIVERY_LABEL[initial.lastDeliveryStatus]}
                  {initial.lastDeliveryAt ? ` · ${fmtUtc(initial.lastDeliveryAt)}` : ""}
                </span>
              ) : (
                <span className="text-xs text-faint">sin envíos todavía</span>
              )}
              <span className="text-xs text-faint">
                · clave {initial.secretRotatedAt ? `rotada el ${fmtUtc(initial.secretRotatedAt)}` : "original (nunca rotada)"}
              </span>
            </div>
            <button type="button" disabled={busy !== null} onClick={toggle} className={btn}>
              {busy === "toggle" ? "…" : initial.enabled ? "Desactivar" : "Activar"}
            </button>
          </div>

          <div className="flex flex-col gap-2 rounded-lg bg-subtle/60 p-3">
            <span className="text-sm font-medium">Rotar la clave</span>
            <ol className="list-decimal space-y-0.5 pl-5 text-xs text-muted">
              <li>Elige un momento sin respuestas humanas en los últimos 30 minutos.</li>
              <li>«Preparar clave nueva» y cópiala. MAI todavía firma con la actual.</li>
              <li>Pégala en n8n, en el nodo de la firma, sin guardar.</li>
              <li>«Activar clave nueva» y, enseguida, guarda el workflow en n8n.</li>
            </ol>
            <p data-testid="reply-activity" className={`text-xs ${activity && activity.last30m > 0 ? "text-danger" : "text-faint"}`}>
              Respuestas humanas en los últimos 30 minutos: <strong>{activity?.last30m ?? 0}</strong>
              {activity?.lastAt ? ` · la última, ${fmtUtc(activity.lastAt)}` : " · ninguna registrada"}
            </p>
            {hasPending && !shown ? (
              <p className="text-xs text-muted">
                Hay una clave nueva preparada{initial.pendingPreparedAt ? ` el ${fmtUtc(initial.pendingPreparedAt)}` : ""}. Ya no se
                puede volver a mostrar: si no la copiaste, prepara otra.
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" disabled={busy !== null} onClick={prepare} className={btn}>
                {busy === "prepare" ? "…" : hasPending ? "Preparar otra clave" : "Preparar clave nueva"}
              </button>
              {hasPending ? (
                confirmActivate ? (
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-muted">
                      {activity && activity.last30m > 0
                        ? `Hubo ${activity.last30m} respuesta(s) humana(s) en los últimos 30 minutos. ¿Activar igualmente?`
                        : "La clave actual deja de valer al instante."}
                    </span>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={activate}
                      className="rounded-lg border border-amber-500/40 px-2.5 py-1 text-xs text-amber-700 transition-colors hover:bg-amber-500/10 disabled:opacity-50 dark:text-amber-400"
                    >
                      {busy === "activate" ? "…" : "Activar ahora"}
                    </button>
                    <button type="button" onClick={() => setConfirmActivate(false)} className={btnSmall}>
                      Cancelar
                    </button>
                  </span>
                ) : (
                  <>
                    <button type="button" disabled={busy !== null} onClick={askActivate} className={btn}>
                      {busy === "check" ? "…" : "Activar clave nueva"}
                    </button>
                    <button type="button" disabled={busy !== null} onClick={discard} className="rounded-lg px-3 py-1.5 text-sm text-neutral-500 transition-colors hover:text-danger disabled:opacity-50">
                      {busy === "discard" ? "…" : "Descartar"}
                    </button>
                  </>
                )
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={busy !== null} onClick={reveal} className={btn}>
              {busy === "reveal" ? "…" : "Mostrar clave actual"}
            </button>

            {confirmDelete ? (
              <span className="flex items-center gap-2">
                <span className="text-xs text-muted">¿Borrar este webhook?</span>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={remove}
                  className="rounded-lg border border-red-500/40 px-2.5 py-1 text-xs text-danger transition-colors hover:bg-red-500/10 disabled:opacity-50"
                >
                  {busy === "delete" ? "…" : "Borrar"}
                </button>
                <button type="button" onClick={() => setConfirmDelete(false)} className={btnSmall}>
                  Cancelar
                </button>
              </span>
            ) : (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => setConfirmDelete(true)}
                className="rounded-lg px-3 py-1.5 text-sm text-neutral-500 transition-colors hover:text-danger disabled:opacity-50"
              >
                Borrar
              </button>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
