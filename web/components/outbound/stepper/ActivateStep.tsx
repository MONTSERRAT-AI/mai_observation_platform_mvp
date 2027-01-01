"use client";

/**
 * hooks-2 — step 5 «Probar y activar»: the name (prefilled «Cita creada → n8n»), a recap of the
 * choices, and «Enviar prueba» (a synchronous send of example data, up to ~15 s) with its result
 * inline. The activate / save button lives in the stepper footer.
 */
import type { ReactNode } from "react";
import { Button, Field, INPUT, Spinner } from "@/components/ui/controls";
import { COPY } from "@/lib/outbound/labels";
import { whenSentence } from "@/lib/outbound/sentence";
import { WHATSAPP_COPY } from "@/lib/outbound/labels";
import { splitUrl } from "@/lib/outbound/format";
import { NAME_MAX, WA_STEP, activeTemplate, offersWhatsapp, scheduleSummary, testPassed, testStale, type StepId, type StepperState } from "@/lib/outbound/stepper";
import type { DestinationView, OutboundCatalog } from "@/lib/outbound/types";
import { InlineError } from "../kit";
import { TestResult } from "../TestResult";

export const TEST_SENDING = "Enviando prueba…";
export const TEST_HINT = "Enviamos datos de ejemplo (marcados como prueba) a tu destino, para ver si responde bien.";
export const TEST_STALE = "Cambiaste algo después de la prueba. Envía otra para confirmar.";
export const CHANGE = "Cambiar";

function Recap({ label, children, step, onGo }: { label: string; children: ReactNode; step: StepId; onGo: (s: StepId) => void }) {
  return (
    <div className="flex items-start gap-3 py-2.5">
      <dt className="w-24 shrink-0 text-xs text-muted">{label}</dt>
      <dd className="min-w-0 flex-1 text-[0.8125rem] text-foreground">{children}</dd>
      <button type="button" onClick={() => onGo(step)} aria-label={`${CHANGE}: ${label}`} className="u-focus shrink-0 rounded-sm text-xs font-medium text-muted underline underline-offset-2 hover:text-foreground">
        {CHANGE}
      </button>
    </div>
  );
}

export function ActivateStep({
  state,
  catalog,
  destination,
  direct = false,
  nameError,
  testing,
  testError,
  anchorLabel = null,
  testPhone = "",
  onTestPhone,
  onName,
  onTest,
  onGo,
}: {
  state: StepperState;
  catalog: OutboundCatalog;
  destination: DestinationView | null;
  direct?: boolean;
  nameError?: string | null;
  testing: boolean;
  testError: string | null;
  /** hooks-3: completes the scheduled sentence ("60 minutos antes de que empiece la cita"). */
  anchorLabel?: string | null;
  /** hooks-3: the tester's own WhatsApp number (required when a template is set; never prefilled). */
  testPhone?: string;
  onTestPhone?: (v: string) => void;
  onName: (v: string) => void;
  onTest: () => void;
  onGo: (s: StepId) => void;
}) {
  const passed = testPassed(state);
  const stale = testStale(state);
  const template = activeTemplate(state);
  const when =
    state.kind === "scheduled" && state.schedule
      ? [scheduleSummary(state.schedule, anchorLabel), whenSentence(null, state.filters, catalog).split(" · ").slice(1).join(" · ")].filter(Boolean).join(" · ")
      : whenSentence(state.eventType, state.filters, catalog);
  return (
    <div className="flex flex-col gap-6">
      <Field label="Nombre" hint="Para reconocerla en la lista." error={nameError ?? undefined}>
        <input className={INPUT} value={state.name} maxLength={NAME_MAX} autoComplete="off" onChange={(e) => onName(e.target.value)} aria-invalid={!!nameError || undefined} />
      </Field>

      <dl className="divide-y divide-line-soft rounded-sch-card border border-line px-3.5">
        <Recap label="Cuándo" step={2} onGo={onGo}>
          {when}
        </Recap>
        <Recap label="A dónde" step={3} onGo={onGo}>
          {direct ? "WhatsApp de MAI" : destination ? (
            <>
              {destination.name} <span className="u-mono text-xs text-muted">{splitUrl(destination.url).host}</span>
            </>
          ) : (
            state.destinationName ?? "—"
          )}
        </Recap>
        <Recap label="Datos" step={4} onGo={onGo}>
          {state.fields.length === 1 ? "1 dato" : `${state.fields.length} datos`}
        </Recap>
        {offersWhatsapp(state.eventType) ? (
          <Recap label="WhatsApp" step={WA_STEP} onGo={onGo}>
            {template ? <span className="u-mono">{template.name || "—"}</span> : "Sin mensaje"}
          </Recap>
        ) : null}
      </dl>

      {!direct && <section aria-label="Prueba" className="flex flex-col gap-3">
        {template ? (
          <Field label={WHATSAPP_COPY.testPhone} hint={WHATSAPP_COPY.testPhoneHint}>
            <input
              className={INPUT}
              type="tel"
              inputMode="tel"
              autoComplete="off"
              value={testPhone}
              placeholder="+57 300 123 4567"
              onChange={(e) => onTestPhone?.(e.target.value)}
            />
          </Field>
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          {/* aria-disabled, not disabled, while sending: a disabled button drops focus to <body>
              for up to ~15 s. The early return keeps it inert. */}
          <Button
            variant={passed ? "secondary" : "primary"}
            onClick={() => {
              if (testing) return;
              onTest();
            }}
            disabled={!state.destinationId}
            aria-disabled={testing || undefined}
            aria-busy={testing || undefined}
            className="aria-disabled:cursor-progress"
          >
            {testing ? (
              <>
                <Spinner />
                {TEST_SENDING}
              </>
            ) : (
              COPY.testSend
            )}
          </Button>
          <p className="min-w-0 flex-1 text-xs text-muted">{TEST_HINT}</p>
        </div>
        {testError ? <InlineError>{testError}</InlineError> : null}
        {/* Always mounted, only its contents change: a live region inserted together with its
            text is often not announced. TestResult itself carries no role. */}
        <div role="status" aria-live="polite" data-testid="test-result-live">
          {state.lastTest && !testing ? (
            <div className={stale ? "opacity-70" : ""}>
              <TestResult delivery={state.lastTest.delivery} />
              {stale ? <p className="mt-1.5 text-xs text-muted">{TEST_STALE}</p> : null}
            </div>
          ) : null}
        </div>
      </section>}
    </div>
  );
}
