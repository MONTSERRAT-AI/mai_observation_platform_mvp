"use client";

/**
 * hooks-2 — the DELIVERY DETAIL drawer (Entregas). Same shell as the pipeline's OpportunityDrawer: a
 * right-hand panel on desktop, a full-screen sheet on a phone. It answers "¿llegó?" in plain words
 * first (status + what went wrong + the next retry / why it is on hold), then the facts, the EXACT
 * JSON that was sent (shown pretty, copied byte-for-byte), what the receiver answered, and every
 * attempt as a timeline. «Reenviar» lives in the footer behind a confirmation; a successful resend
 * hands the NEW delivery to the parent, which switches the drawer to it.
 *
 * No navigation here: opening another delivery (the original of a resend) and closing are callbacks.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { OVERLAY_SCRIM, useTrappedPanel } from "@/components/ui/Overlay";
import { Button } from "@/components/ui/controls";
import { ConfirmLayer } from "@/components/ui/module/ConfirmLayer";
import { useOutbound, type Loadable } from "@/components/outbound/OutboundData";
import { CodeBlock, CopyButton, InlineError, NextAttempt, RelTime, StatusChip } from "@/components/outbound/kit";
import { testProblem } from "@/components/outbound/TestResult";
import { COPY, DELIVERY_DISPLAY, TEST_BADGE, deliveryDisplay, eventShort, type DeliveryDisplay } from "@/lib/outbound/labels";
import { latencyLabel, prettyJson } from "@/lib/outbound/format";
import type { DeliveryDetail, DeliveryView, DestinationView } from "@/lib/outbound/types";

/** The names the API joins onto each delivery (kept even after the trigger/destination is deleted). */
export type NamedDelivery = DeliveryView & { trigger_name?: string | null; destination_name?: string | null };

export const DELIVERY_COPY = {
  bodyPurged: "El contenido ya no se conserva (más de 30 días).",
  onHold: "En espera: el destino está pausado; no se enviará hasta reanudarlo.",
  resendQueued: "Reenvío en cola",
  resendPausedReason: "El destino está pausado. Reanúdalo en Destinos para poder reenviar; si no, el reenvío solo esperaría y vencería.",
  resendDeletedReason: "El destino de esta entrega se eliminó.",
  loadError: "No se pudo cargar la entrega.",
  externalId: "ID en tu automatización",
} as const;

/** "Llegó bien…", "No llegó: …" — the one sentence an owner reads first. */
export function deliveryHeadline(d: DeliveryView, display: DeliveryDisplay): string {
  const problem = () => testProblem({ last_status_code: d.last_status_code, last_error: d.last_error ?? "No pudimos hacerla llegar." });
  switch (display) {
    case "succeeded":
      return d.transport === "meta" ? "Llegó bien. MAI lo envió directo por WhatsApp y Meta lo confirmó." : "Llegó bien. Tu automatización respondió OK.";
    case "failed":
      return `No llegó. ${problem()}`;
    case "expired":
      // hooks-3: a scheduled occurrence missed while the worker was down carries its own reason.
      if (d.occurrence && d.attempt_count === 0 && d.last_error) return `No se envió: ${d.last_error}`;
      return `Venció: dejamos de intentar después de 24 horas. ${d.attempt_count > 0 ? problem() : "Nunca se pudo enviar."}`;
    case "cancelled":
      return d.last_error ? `No se envió: ${d.last_error}` : "Se canceló antes de enviarse.";
    case "unconfirmed":
      // saas-4A-4: MAI sent it straight to Meta and never got a confirmation; it is never resent automatically.
      return d.last_error ?? "Sin confirmar: Meta no confirmó el envío. No se reenvía solo; revisa el chat antes de reenviarlo.";
    case "queued":
      return "En cola: se enviará en un momento.";
    case "sending":
      return "Enviándose ahora.";
    case "retrying":
      return `El intento ${d.attempt_count} falló; lo volveremos a intentar. ${problem()}`;
    case "on_hold":
      return DELIVERY_COPY.onHold;
  }
}

/** Why «Reenviar» is unavailable, or null when it can be offered. Only finished, real deliveries
 *  are resendable; a paused/deleted destination would just park (and later expire) the copy. */
export function resendBlockedReason(d: DeliveryDetail, dest: DestinationView | null, destinationsKnown: boolean): string | null {
  if (d.body === null && d.payload === null) return DELIVERY_COPY.bodyPurged;
  if (destinationsKnown && !dest) return DELIVERY_COPY.resendDeletedReason;
  if (dest && dest.status !== "active") return DELIVERY_COPY.resendPausedReason;
  return null;
}

export const canOfferResend = (d: Pick<DeliveryView, "is_test" | "status">) =>
  !d.is_test && (d.status === "succeeded" || d.status === "failed" || d.status === "expired");

export function DeliveryDrawer({
  deliveryId,
  onClose,
  onOpenDelivery,
  onResent,
}: {
  deliveryId: string;
  onClose: () => void;
  /** Open another delivery in the drawer (the original of a resend). */
  onOpenDelivery: (id: string) => void;
  /** A resend succeeded: the parent shows the NEW delivery (list + toast, and the drawer when
   *  `drawerOpen` — false when the owner closed this drawer before the reply arrived). */
  onResent: (created: DeliveryView, drawerOpen: boolean) => void;
}) {
  const { api, timeZone, eventDef, destinationById, destinations } = useOutbound();
  const [detail, setDetail] = useState<Loadable<DeliveryDetail>>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendError, setResendError] = useState<string | null>(null);

  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);
  const close = useCallback(() => closeRef.current(), []);
  const panelRef = useTrappedPanel({ active: !confirming, onClose: close });
  // A resend reply can land after the owner closed the drawer: it must not reopen it.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    api.getDelivery(deliveryId).then((r) => {
      if (!alive) return;
      setDetail(r.ok ? { state: "ready", data: r.data } : { state: "error", error: r.error });
    });
    return () => {
      alive = false;
    };
  }, [api, deliveryId, attempt]);

  const retry = () => {
    setDetail({ state: "loading" });
    setAttempt((n) => n + 1);
  };

  const d = detail.state === "ready" ? (detail.data as DeliveryDetail & NamedDelivery) : null;
  const dest = d ? destinationById(d.destination_id) : null;
  const display = d ? deliveryDisplay(d, dest?.status) : null;
  const label = d ? (eventDef(d.event_type)?.label ?? eventShort(d.event_type)) : "Entrega";
  const destName = d ? (d.destination_name ?? dest?.name ?? "tu destino") : "tu destino";
  const triggerName = d ? (d.trigger_name ?? (d.is_test ? TEST_BADGE : "—")) : "—";
  const blocked = d ? resendBlockedReason(d, dest, destinations.state === "ready") : null;

  async function confirmResend() {
    if (!d) return;
    setResending(true);
    setResendError(null);
    const r = await api.resend(d.id);
    if (!mounted.current) {
      if (r.ok) onResent(r.data, false);
      return;
    }
    setResending(false);
    setConfirming(false);
    if (r.ok) onResent(r.data, true);
    else setResendError(r.error);
  }

  return (
    <>
      <div className="fixed inset-0 z-50 flex justify-end">
        <button type="button" aria-label="Cerrar" tabIndex={-1} className={OVERLAY_SCRIM} onClick={close} />
        <aside
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-label={`Entrega — ${label}`}
          tabIndex={-1}
          className="u-drawer-in relative z-50 flex h-full w-full flex-col border-l border-line bg-surface shadow-xl sm:max-w-[30rem]"
        >
          <header className="flex shrink-0 items-start justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold text-foreground">{label}</h2>
              {d && display ? (
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <StatusChip tone={DELIVERY_DISPLAY[display].tone}>{DELIVERY_DISPLAY[display].label}</StatusChip>
                  {d.is_test ? <StatusChip tone="muted">{TEST_BADGE}</StatusChip> : null}
                  <span className="text-xs text-muted">
                    <RelTime iso={d.created_at} timeZone={timeZone} />
                    {" · "}
                    {destName}
                  </span>
                </div>
              ) : null}
            </div>
            <button
              type="button"
              onClick={close}
              aria-label="Cerrar"
              className="u-focus -mr-1 shrink-0 rounded-lg p-1.5 text-muted transition hover:bg-subtle hover:text-foreground"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
                <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
            {detail.state === "error" ? (
              <InlineError onRetry={retry}>{detail.error || DELIVERY_COPY.loadError}</InlineError>
            ) : !d || !display ? (
              <div role="status" className="space-y-3">
                <span className="sr-only">Cargando la entrega…</span>
                {[0, 1, 2].map((i) => (
                  <div key={i} aria-hidden className="h-16 animate-pulse rounded-lg bg-subtle" />
                ))}
              </div>
            ) : (
              <div className="flex flex-col gap-5">
                <Section title="Resultado">
                  <p
                    className={`text-[0.8125rem] leading-relaxed ${display === "failed" || display === "expired" ? "text-danger" : "text-foreground"}`}
                    data-testid="delivery-headline"
                  >
                    {deliveryHeadline(d, display)}
                  </p>
                  {display === "retrying" && d.next_attempt_at ? (
                    <p className="mt-1 text-xs text-muted">
                      <NextAttempt iso={d.next_attempt_at} timeZone={timeZone} />
                    </p>
                  ) : null}
                </Section>

                <Section title="Detalle">
                  <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5 text-xs">
                    <Fact label="Disparador">{triggerName}</Fact>
                    <Fact label="Destino">{destName}</Fact>
                    <Fact label="Respuesta">
                      <span className="tabular-nums">{d.last_status_code ?? "Sin respuesta"}</span>
                    </Fact>
                    <Fact label="Tiempo">
                      <span className="tabular-nums">{latencyLabel(d.last_latency_ms)}</span>
                    </Fact>
                    <Fact label="Intentos">
                      <span className="tabular-nums">{d.attempt_count}</span>
                    </Fact>
                    {d.external_id ? (
                      <Fact label={DELIVERY_COPY.externalId}>
                        <span className="u-mono break-all">{d.external_id}</span>
                      </Fact>
                    ) : null}
                    <Fact label="ID del evento">
                      <span className="u-mono break-all">{d.event_id ?? "—"}</span>
                    </Fact>
                    <Fact label="ID de la entrega">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="u-mono break-all" data-testid="delivery-id">
                          {d.id}
                        </span>
                        <CopyButton text={d.id} label="Copiar ID" />
                      </span>
                    </Fact>
                    {d.resent_from_delivery_id ? (
                      <Fact label="Reenvío de">
                        <button
                          type="button"
                          onClick={() => onOpenDelivery(d.resent_from_delivery_id!)}
                          className="u-focus rounded-sm text-left font-medium text-foreground underline underline-offset-2"
                        >
                          Ver la entrega original
                        </button>
                      </Fact>
                    ) : null}
                  </dl>
                </Section>

                <Section title="Datos enviados">
                  {d.body !== null ? (
                    <CodeBlock code={prettyJson(d.body)} copyText={d.body} label="JSON enviado" />
                  ) : (
                    <p className="rounded-lg bg-subtle px-3 py-2 text-xs text-muted">{DELIVERY_COPY.bodyPurged}</p>
                  )}
                </Section>

                {d.last_response_excerpt ? (
                  <Section title="Lo que respondió">
                    <CodeBlock code={d.last_response_excerpt} label={`Respuesta ${d.last_status_code ?? ""}`.trim()} maxHeight="10rem" wrap />
                  </Section>
                ) : null}

                <Section title="Intentos">
                  {d.attempts.length === 0 ? (
                    <p className="text-xs text-muted">{display === "on_hold" ? DELIVERY_COPY.onHold : "Aún no hay intentos."}</p>
                  ) : (
                    <ol className="flex flex-col gap-0" aria-label="Intentos de envío">
                      {d.attempts.map((a, i) => {
                        const ok = a.status_code !== null && a.status_code >= 200 && a.status_code < 300 && !a.error;
                        const last = i === d.attempts.length - 1;
                        return (
                          <li key={a.attempt_number} className="flex items-start gap-2.5">
                            <div className="flex flex-col items-center self-stretch">
                              <span className={`mt-1 size-2 shrink-0 rounded-full ${ok ? "bg-success" : "bg-foreground"}`} />
                              {!last ? <span className="w-px flex-1 bg-line-strong" /> : null}
                            </div>
                            <div className="min-w-0 flex-1 pb-3">
                              <div className="flex items-baseline justify-between gap-2">
                                <span className="text-xs font-medium text-foreground">
                                  Intento {a.attempt_number} · {ok ? "OK" : "Falló"}
                                </span>
                                <RelTime iso={a.started_at} timeZone={timeZone} className="shrink-0 text-[0.6875rem] text-faint" />
                              </div>
                              <p className="mt-0.5 text-[0.6875rem] tabular-nums text-muted">
                                {a.status_code ?? "Sin respuesta"} · {latencyLabel(a.latency_ms)}
                              </p>
                              {a.error ? <p className="mt-0.5 break-words text-[0.6875rem] text-muted">{a.error}</p> : null}
                            </div>
                          </li>
                        );
                      })}
                      {display === "retrying" && d.next_attempt_at ? (
                        <li className="flex items-start gap-2.5">
                          <span className="mt-1 size-2 shrink-0 rounded-full border border-line-strong" />
                          <span className="text-xs text-muted">
                            <NextAttempt iso={d.next_attempt_at} timeZone={timeZone} />
                          </span>
                        </li>
                      ) : null}
                      {display === "on_hold" ? (
                        <li className="flex items-start gap-2.5">
                          <span className="mt-1 size-2 shrink-0 rounded-full border border-line-strong" />
                          <span className="text-xs text-muted">{DELIVERY_COPY.onHold}</span>
                        </li>
                      ) : null}
                    </ol>
                  )}
                </Section>
              </div>
            )}
          </div>

          {d && canOfferResend(d) ? (
            <footer className="flex shrink-0 flex-col gap-2 border-t border-line px-4 py-3 sm:px-5">
              {resendError ? <InlineError>{resendError}</InlineError> : null}
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={Boolean(blocked) || resending}
                  aria-describedby={blocked ? "resend-blocked" : undefined}
                  onClick={() => {
                    setResendError(null);
                    setConfirming(true);
                  }}
                >
                  {COPY.resend}
                </Button>
                {blocked ? (
                  <span id="resend-blocked" className="min-w-0 flex-1 text-[0.6875rem] text-muted">
                    {blocked}
                  </span>
                ) : null}
              </div>
            </footer>
          ) : null}
        </aside>
      </div>

      {confirming && d ? (
        <ConfirmLayer
          id="resend-delivery"
          title={COPY.resendTitle}
          body={COPY.resendBody(destName)}
          cancelLabel="Volver"
          confirmLabel={COPY.resend}
          tone="primary"
          pending={resending}
          onCancel={() => setConfirming(false)}
          onConfirm={confirmResend}
        />
      ) : null}
    </>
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

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 text-foreground">{children}</dd>
    </>
  );
}
