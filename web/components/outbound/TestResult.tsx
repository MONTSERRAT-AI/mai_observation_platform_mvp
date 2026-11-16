"use client";

/**
 * hooks-2 — the inline result of «Enviar prueba» (stepper step 5 and the Destinos «Probar» action):
 * OK or the problem in plain words, then status code, latency and the start of the response.
 */
import type { DeliveryView } from "@/lib/outbound/types";
import { latencyLabel } from "@/lib/outbound/format";

/** Plain-words explanation of a failed test, from the delivery's recorded error / status code. */
export function testProblem(d: Pick<DeliveryView, "last_error" | "last_status_code">): string {
  const code = d.last_status_code;
  if (code !== null && code >= 300 && code < 400) return "La dirección redirige; usa la URL final.";
  if (code === 404) return "Tu automatización respondió que esa dirección no existe (404). En n8n, usa la URL de producción de un flujo activo.";
  if (code === 401 || code === 403) return `Tu automatización rechazó el envío (${code}). Revisa si pide usuario o clave.`;
  return d.last_error ?? "No pudimos entregar la prueba.";
}

export function TestResult({ delivery }: { delivery: DeliveryView }) {
  const ok = delivery.status === "succeeded";
  return (
    // No role here: callers wrap it in an always-mounted live region (see ActivateStep).
    <div
      className={`rounded-lg border px-3 py-2.5 text-[0.8125rem] ${ok ? "border-success/35 bg-success/10" : "border-danger/35 bg-danger/10"}`}
    >
      <p className={`font-medium ${ok ? "text-[var(--status-confirmed-fg)]" : "text-[var(--status-no_show-fg)]"}`}>
        {ok ? "Llegó bien. Tu automatización respondió OK." : testProblem(delivery)}
      </p>
      <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted">
        <dt>Respuesta</dt>
        <dd className="tabular-nums text-foreground">{delivery.last_status_code ?? "Sin respuesta"}</dd>
        <dt>Tiempo</dt>
        <dd className="tabular-nums text-foreground">{latencyLabel(delivery.last_latency_ms)}</dd>
        {delivery.last_response_excerpt ? (
          <>
            <dt>Contestó</dt>
            <dd className="u-mono line-clamp-3 break-all text-foreground">{delivery.last_response_excerpt}</dd>
          </>
        ) : null}
      </dl>
    </div>
  );
}
