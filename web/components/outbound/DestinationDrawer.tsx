"use client";

/**
 * hooks-2 — the destination DETAIL drawer (the OpportunityDrawer shell: scrim + trapped aside,
 * full-height sheet on a phone). Name, full URL (copyable), status and its reason, the key rotation
 * window, which automatizaciones use it, the actions (Probar, Editar, Rotar clave, Pausar/Reanudar,
 * Eliminar), «Ver entregas», and the collapsed «Cómo conectarlo».
 *
 * Every write goes through useOutbound().api and patches the shared list (upsert/remove). While a
 * confirm or the one-time secret panel is open the drawer's own focus trap is paused, so Escape and
 * Tab belong to that layer; when that layer closes, focus goes back to the button that opened it
 * (not the drawer's first control).
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/controls";
import { OVERLAY_SCRIM, useTrappedPanel } from "@/components/ui/Overlay";
import { ConfirmLayer } from "@/components/ui/module/ConfirmLayer";
import { Notice } from "@/components/ui/module/FormKit";
import { COPY, DESTINATION_STATUS, deleteBlockedReason, lastStatusWord, successRateLabel } from "@/lib/outbound/labels";
import { exactTime } from "@/lib/outbound/format";
import type { DeliveryView, DestinationView } from "@/lib/outbound/types";
import { CopyButton, InlineError, RelTime, SecretPanel, StatusChip } from "./kit";
import { DestinationForm } from "./DestinationForm";
import { HowToConnect } from "./HowToConnect";
import { TestResult } from "./TestResult";
import { useOutbound } from "./OutboundData";

export const DESTINATION_DRAWER_COPY = {
  test: "Probar",
  testing: "Enviando prueba…",
  testHint: "Enviamos datos de ejemplo marcados como prueba. No le llegan a ningún cliente.",
  edit: "Editar",
  seeDeliveries: "Ver entregas",
  close: "Cerrar",
  pauseTitle: "¿Pausar este destino?",
  pausedToast: "Destino pausado",
  resumedToast: "Destino reanudado",
  deletedToast: "Destino eliminado",
  rotatedToast: "Clave rotada",
  updatedToast: "Cambios guardados",
  sectionAddress: "Dirección",
  sectionStatus: "Estado",
  sectionKey: "Clave para firmar",
  sectionUsedBy: "Lo usan",
  sectionActivity: "Últimos 7 días",
  keyHint: "Solo se muestra al crearla o rotarla. Si la perdiste, rótala.",
  previousKeyUntil: (when: string) => `La clave anterior funciona hasta ${when}. Después, solo la nueva.`,
  noTriggers: "Ninguna automatización lo usa todavía.",
  triggerOn: "Activa",
  triggerOff: "Desactivada",
  lastDelivery: "Último envío",
  successRate: "Entregas exitosas",
  noActivity: "Sin envíos en los últimos 7 días.",
  activityLoading: "Cargando…",
  activityError: "No se pudo cargar el historial de entregas.",
  pausedBody: "No enviamos nada mientras esté pausado.",
  editUrlNote: "Cambiar la dirección no cambia la clave.",
} as const;

const D = DESTINATION_DRAWER_COPY;

type Confirm = "rotate" | "pause" | "delete" | null;

/** Enabled automatizaciones that point at the destination — the API refuses DELETE while > 0. */
export function enabledUsers(triggers: readonly { destination_id: string | null; enabled: boolean }[], destinationId: string): number {
  return triggers.filter((t) => t.destination_id === destinationId && t.enabled).length;
}

export function DestinationDrawer({
  destination: d,
  onClose,
  onOpenDeliveries,
  onNotice,
  onDeleted,
  initialMode = "view",
}: {
  destination: DestinationView;
  onClose: () => void;
  onOpenDeliveries: (f: { trigger_id?: string; destination_id?: string }) => void;
  /** A short confirmation for the page toast («Destino pausado»). */
  onNotice?: (msg: string) => void;
  /** Called after a successful delete, before onClose — the list moves focus off the removed row. */
  onDeleted?: (id: string) => void;
  initialMode?: "view" | "edit";
}) {
  const { api, timeZone, triggers, summary: summaryState, reloadSummary, upsertDestination, removeDestination, destinationSummary } = useOutbound();
  const [mode, setMode] = useState<"view" | "edit">(initialMode);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [pending, setPending] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: true; delivery: DeliveryView } | { ok: false; error: string } | null>(null);

  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);
  const close = useCallback(() => closeRef.current(), []);
  const layerOpen = confirm !== null || secret !== null;
  const panelRef = useTrappedPanel({ active: !layerOpen, onClose: close });
  // The button that opened the confirm / secret layer. Declared AFTER the trap so this effect runs
  // after the trap re-engages (which focuses the drawer's first control) and wins.
  const returnToRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (layerOpen) return;
    const el = returnToRef.current;
    returnToRef.current = null;
    // Gone (e.g. «Pausar» once paused): the trap's own first-control focus stands.
    if (el && el.isConnected && !(el as HTMLButtonElement).disabled) el.focus({ preventScroll: true });
  }, [layerOpen]);

  const status = DESTINATION_STATUS[d.status];
  const allTriggers = triggers.state === "ready" ? triggers.data : null;
  const users = allTriggers ? allTriggers.filter((t) => t.destination_id === d.id) : [];
  const enabledCount = allTriggers ? enabledUsers(allTriggers, d.id) : 0;
  const summary = destinationSummary(d.id);
  // Mount time is precise enough: the window is 24 h and the drawer remounts per destination.
  const [openedAt] = useState(() => Date.now());
  const rotating = d.previous_secret_expires_at && Date.parse(d.previous_secret_expires_at) > openedAt ? d.previous_secret_expires_at : null;

  function openConfirm(c: Confirm) {
    const active = document.activeElement;
    returnToRef.current = active instanceof HTMLElement && panelRef.current?.contains(active) ? active : null;
    setConfirmError(null);
    setConfirm(c);
  }

  async function runTest() {
    if (testing) return;
    setTesting(true);
    setTest(null);
    const r = await api.testDestination(d.id, {});
    setTesting(false);
    setTest(r.ok ? { ok: true, delivery: r.data } : { ok: false, error: r.error });
  }

  async function resume() {
    setActionError(null);
    setPending(true);
    const r = await api.resumeDestination(d.id);
    setPending(false);
    if (!r.ok) return setActionError(r.error);
    upsertDestination(r.data);
    onNotice?.(D.resumedToast);
  }

  async function onConfirm() {
    if (pending) return;
    setPending(true);
    setConfirmError(null);
    if (confirm === "rotate") {
      const r = await api.rotateSecret(d.id);
      setPending(false);
      if (!r.ok) return setConfirmError(r.error);
      upsertDestination(r.data.destination);
      setConfirm(null);
      setSecret(r.data.secret);
      return;
    }
    if (confirm === "pause") {
      const r = await api.pauseDestination(d.id);
      setPending(false);
      if (!r.ok) return setConfirmError(r.error);
      upsertDestination(r.data);
      setConfirm(null);
      onNotice?.(D.pausedToast);
      return;
    }
    if (confirm === "delete") {
      const r = await api.deleteDestination(d.id);
      setPending(false);
      // A 409 means an automatización was switched on meanwhile: show the server's words.
      if (!r.ok) return setConfirmError(r.error);
      setConfirm(null);
      onDeleted?.(d.id);
      removeDestination(d.id);
      onNotice?.(D.deletedToast);
      close();
      return;
    }
    setPending(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <button type="button" aria-label={D.close} className={OVERLAY_SCRIM} onClick={close} />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Destino — ${d.name}`}
        tabIndex={-1}
        className="u-drawer-in relative z-50 flex h-full w-full flex-col border-l border-line bg-surface shadow-xl sm:max-w-[30rem]"
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-base font-semibold text-foreground">{d.name}</h2>
              <StatusChip tone={status.tone}>{status.label}</StatusChip>
            </div>
            <p className="u-mono mt-1 truncate text-xs text-muted" title={d.url}>
              {d.url}
            </p>
          </div>
          <Button size="sm" variant="tertiary" onClick={close}>
            {D.close}
          </Button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          {mode === "edit" ? (
            <div className="flex flex-col gap-3">
              <DestinationForm
                initial={d}
                submitLabel={COPY.saveChanges}
                onCancel={() => setMode("view")}
                onUpdated={() => {
                  setMode("view");
                  onNotice?.(D.updatedToast);
                }}
              />
              <p className="text-xs text-muted">{D.editUrlNote}</p>
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              {d.status !== "active" ? (
                <div className="flex flex-col gap-2">
                  {d.status === "auto_paused" ? (
                    <div role="alert" className="rounded-lg border border-danger/35 bg-danger/10 px-3 py-2.5 text-[0.8125rem] text-danger">
                      <p className="font-medium">
                        {status.label}
                        {d.auto_paused_reason ? `: ${d.auto_paused_reason}` : "."}
                      </p>
                      <p className="mt-0.5 text-[var(--status-no_show-fg)]">{D.pausedBody}</p>
                    </div>
                  ) : (
                    <Notice>{D.pausedBody}</Notice>
                  )}
                  <div>
                    <Button variant="primary" size="sm" loading={pending && confirm === null} loadingLabel="Reanudando…" onClick={resume}>
                      {COPY.resume}
                    </Button>
                  </div>
                </div>
              ) : null}
              {actionError ? <InlineError>{actionError}</InlineError> : null}

              <Section title={D.sectionAddress}>
                <p className="u-mono break-all text-[0.8125rem] text-foreground">{d.url}</p>
                <div className="mt-2">
                  <CopyButton text={d.url} label="Copiar dirección" />
                </div>
              </Section>

              <Section title={D.sectionActivity}>
                {summaryState.state === "loading" ? (
                  <p className="text-[0.8125rem] text-muted">{D.activityLoading}</p>
                ) : summaryState.state === "error" ? (
                  <InlineError onRetry={() => void reloadSummary()}>{D.activityError}</InlineError>
                ) : summary && summary.total_7d > 0 ? (
                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[0.8125rem]">
                    <dt className="text-muted">{D.lastDelivery}</dt>
                    <dd className="flex flex-wrap items-center gap-1.5 text-foreground">
                      <RelTime iso={summary.last_delivery_at} timeZone={timeZone} />
                      {lastStatusWord(summary.last_status) ? <span className="text-muted">· {lastStatusWord(summary.last_status)}</span> : null}
                    </dd>
                    <dt className="text-muted">{D.successRate}</dt>
                    <dd className="tabular-nums text-foreground">
                      {successRateLabel(summary.success_rate_7d)} <span className="text-muted">de {summary.total_7d}</span>
                    </dd>
                  </dl>
                ) : (
                  <p className="text-[0.8125rem] text-muted">{D.noActivity}</p>
                )}
                <div className="mt-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      onOpenDeliveries({ destination_id: d.id });
                      close();
                    }}
                  >
                    {D.seeDeliveries}
                  </Button>
                </div>
              </Section>

              <Section title={D.test}>
                <p className="mb-2 text-[0.8125rem] text-muted">{D.testHint}</p>
                <Button size="sm" variant="secondary" loading={testing} loadingLabel={D.testing} onClick={runTest}>
                  {COPY.testSend}
                </Button>
                {/* Persistent live region: the result is announced whatever TestResult renders. */}
                <div role="status" aria-live="polite">
                  {test ? <div className="mt-2">{test.ok ? <TestResult delivery={test.delivery} /> : <InlineError>{test.error}</InlineError>}</div> : null}
                </div>
              </Section>

              <Section title={D.sectionKey}>
                <p className="text-[0.8125rem] text-muted">{D.keyHint}</p>
                {rotating ? <p className="mt-1.5 text-[0.8125rem] text-foreground">{D.previousKeyUntil(exactTime(rotating, timeZone))}</p> : null}
                <div className="mt-2">
                  <Button size="sm" variant="secondary" onClick={() => openConfirm("rotate")}>
                    {COPY.rotate}
                  </Button>
                </div>
              </Section>

              <Section title={D.sectionUsedBy}>
                {triggers.state === "loading" ? (
                  <p className="text-[0.8125rem] text-muted">Cargando…</p>
                ) : triggers.state === "error" ? (
                  <InlineError>{triggers.error}</InlineError>
                ) : users.length === 0 ? (
                  <p className="text-[0.8125rem] text-muted">{D.noTriggers}</p>
                ) : (
                  <ul className="flex flex-col divide-y divide-line-soft rounded-lg border border-line">
                    {users.map((t) => (
                      <li key={t.id} className="flex items-center justify-between gap-3 px-3 py-2 text-[0.8125rem]">
                        <span className="min-w-0 truncate text-foreground">{t.name}</span>
                        <span className={`shrink-0 text-xs ${t.enabled ? "text-foreground" : "text-muted"}`}>{t.enabled ? D.triggerOn : D.triggerOff}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>

              <HowToConnect />
            </div>
          )}
        </div>

        {mode === "view" ? (
          <footer className="flex shrink-0 flex-col gap-2 border-t border-line px-4 py-3 sm:px-5">
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="secondary" onClick={() => setMode("edit")}>
                {D.edit}
              </Button>
              {d.status === "active" ? (
                <Button size="sm" variant="secondary" onClick={() => openConfirm("pause")}>
                  {COPY.pause}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="tertiary"
                className="ml-auto"
                disabled={allTriggers === null || enabledCount > 0}
                aria-describedby={enabledCount > 0 ? `dest-del-why-${d.id}` : undefined}
                onClick={() => openConfirm("delete")}
              >
                {COPY.deleteDestination}
              </Button>
            </div>
            {enabledCount > 0 ? (
              <p id={`dest-del-why-${d.id}`} className="text-xs text-muted">
                {deleteBlockedReason(enabledCount)}
              </p>
            ) : null}
          </footer>
        ) : null}
      </aside>

      {confirm === "rotate" ? (
        <ConfirmLayer
          id="dest-rotate"
          title={COPY.rotateTitle}
          body={COPY.rotateBody}
          cancelLabel="Cancelar"
          confirmLabel={COPY.rotate}
          tone="primary"
          pending={pending}
          onCancel={() => setConfirm(null)}
          onConfirm={onConfirm}
        >
          {confirmError ? <InlineError>{confirmError}</InlineError> : null}
        </ConfirmLayer>
      ) : null}
      {confirm === "pause" ? (
        <ConfirmLayer
          id="dest-pause"
          title={D.pauseTitle}
          body={COPY.pausedNoBackfill}
          cancelLabel="Cancelar"
          confirmLabel={COPY.pause}
          tone="primary"
          pending={pending}
          onCancel={() => setConfirm(null)}
          onConfirm={onConfirm}
        >
          {confirmError ? <InlineError>{confirmError}</InlineError> : null}
        </ConfirmLayer>
      ) : null}
      {confirm === "delete" ? (
        <ConfirmLayer
          id="dest-delete"
          title={COPY.deleteDestinationTitle}
          body={COPY.deleteDestinationBody}
          cancelLabel="Cancelar"
          confirmLabel={COPY.deleteDestination}
          tone="destructive"
          pending={pending}
          onCancel={() => setConfirm(null)}
          onConfirm={onConfirm}
        >
          {confirmError ? <InlineError>{confirmError}</InlineError> : null}
        </ConfirmLayer>
      ) : null}
      {secret ? (
        <SecretPanel
          secret={secret}
          destinationName={d.name}
          rotated
          onDone={() => {
            setSecret(null);
            onNotice?.(D.rotatedToast);
          }}
        />
      ) : null}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-1.5 text-[0.625rem] font-semibold uppercase tracking-wide text-faint">{title}</h3>
      {children}
    </section>
  );
}
