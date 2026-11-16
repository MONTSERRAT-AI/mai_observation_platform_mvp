"use client";

/**
 * hooks-2 — the stepper's step nav, ported from the public BookingFlow nav onto the app tokens:
 * one button per step (aria-current="step"), steps beyond reach disabled, a 3px bar with an ink
 * fill. On a phone the labels do not fit, so the bars stay and one compact line names the step.
 * hooks-3: the steps come from stepsFor() (the WhatsApp step only for appointment triggers); numbers
 * are positions, not step ids.
 */
import { STEPS, STEP_LABEL, stepAtOrBefore, type StepId } from "@/lib/outbound/stepper";

const COLS: Record<number, string> = { 5: "grid-cols-5", 6: "grid-cols-6" };

export function StepNav({ step, reach, steps = STEPS, onGo }: { step: StepId; reach: StepId; steps?: readonly StepId[]; onGo: (s: StepId) => void }) {
  const at = steps.indexOf(step) + 1;
  return (
    <div className="flex flex-col gap-2">
      <p aria-hidden className="text-[0.8125rem] text-muted sm:hidden">
        Paso {at} de {steps.length} · <span className="font-semibold text-foreground">{STEP_LABEL[step]}</span>
      </p>
      <nav aria-label="Pasos">
        <ol className={`m-0 grid list-none ${COLS[steps.length] ?? "grid-cols-5"} gap-1.5 p-0`}>
          {steps.map((n, i) => {
            const cur = n === step;
            const dis = !stepAtOrBefore(n, reach);
            return (
              <li key={n} className="min-w-0">
                <button
                  type="button"
                  disabled={dis}
                  aria-current={cur ? "step" : undefined}
                  onClick={() => onGo(n)}
                  className={`u-focus flex min-h-[44px] w-full flex-col items-start justify-center gap-1.5 rounded-sm bg-transparent p-0 text-left text-[13px] sm:min-h-11 ${
                    cur ? "font-semibold text-foreground" : dis ? "cursor-default text-faint" : "text-muted hover:text-foreground"
                  }`}
                >
                  <span aria-hidden className="relative block h-[3px] w-full overflow-hidden rounded-[2px] bg-line">
                    <span
                      className="absolute inset-0 origin-left bg-ink transition-transform duration-200 ease-out motion-reduce:transition-none"
                      style={{ transform: stepAtOrBefore(n, step) ? "scaleX(1)" : "scaleX(0)" }}
                    />
                  </span>
                  <span className="max-w-full truncate">
                    <span className="sr-only">
                      Paso {i + 1}: {STEP_LABEL[n]}
                    </span>
                    <span aria-hidden className="hidden sm:inline">
                      {STEP_LABEL[n]}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>
    </div>
  );
}
