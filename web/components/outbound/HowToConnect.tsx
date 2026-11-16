"use client";

/**
 * hooks-2 — «Cómo conectarlo»: the receiver contract, collapsed by default inside the destination
 * detail. Short owner-readable headings; the technical detail (headers, envelope, verification code)
 * sits inside. The snippets live in web/lib/outbound/snippets.ts and are executed by a unit test
 * against the real signer, so what is shown here is proven to work.
 */
import type { ReactNode } from "react";
import { CodeBlock } from "./kit";
import {
  DUPLICATES_RULE,
  ENVELOPE_EXAMPLE,
  N8N_VERIFY_SNIPPET,
  NODE_VERIFY_SNIPPET,
  REQUEST_HEADERS,
  SIGNATURE_FORMULA,
} from "@/lib/outbound/snippets";

export const HOW_TO_CONNECT_COPY = {
  title: "Cómo conectarlo",
  subtitle: "Para quien configura tu automatización.",
  n8nTitle: "Si usas n8n",
  n8nBody:
    "Usa la URL de producción («Production URL») del nodo Webhook, con el flujo activo. La URL de prueba solo funciona mientras el editor está escuchando.",
  n8nRawBody:
    "En el nodo Webhook, abre Options y activa «Raw Body». Es obligatorio para comprobar la firma: la firma se calcula sobre los datos exactos que enviamos, y sin esa opción n8n solo te entrega el JSON ya leído.",
  sendsTitle: "Qué enviamos",
  sendsBody: "Un POST con los datos en JSON cada vez que pasa lo que elegiste en la automatización.",
  verifyTitle: "Cómo comprobar que viene de MAI",
  verifyBody:
    "Cada envío lleva una firma hecha con la clave de este destino. Comprobarla evita que otra persona le envíe datos falsos a tu automatización.",
  verifySteps: [
    "Usa el cuerpo crudo, tal como llegó, antes de leerlo como JSON.",
    "Calcula HMAC-SHA256 con la clave completa (incluido «whsec_», como texto, sin decodificar) sobre «t.cuerpo», en hexadecimal.",
    "Compárala con cada v1 del encabezado (en una rotación hay dos), en tiempo constante.",
    "Rechaza el envío si t tiene más de 5 minutos de diferencia con tu reloj.",
  ],
  n8nCodeLabel: "n8n — nodo Code (JavaScript)",
  n8nCodeNote:
    "Antes, activa «Raw Body» en las opciones del nodo Webhook (sin eso la firma nunca coincide). Si tienes n8n en tu propio servidor, permite crypto con NODE_FUNCTION_ALLOW_BUILTIN=crypto.",
  nodeCodeLabel: "Node.js",
  answerTitle: "Qué debe responder",
  answerBody: "Cualquier respuesta 2xx en menos de 10 segundos. Si tarda más o falla, reintentamos durante 24 horas.",
  answerOptional: "Opcional: responde JSON con {\"external_id\": \"…\"} para verlo en el registro de entregas.",
  duplicatesTitle: "Envíos repetidos",
  headersLabel: "Encabezados",
  envelopeLabel: "Cuerpo (JSON)",
} as const;

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h4 className="text-[0.8125rem] font-semibold text-foreground">{title}</h4>
      {children}
    </section>
  );
}

const P = "text-[0.8125rem] leading-relaxed text-muted";

export function HowToConnect({ defaultOpen = false }: { defaultOpen?: boolean }) {
  const c = HOW_TO_CONNECT_COPY;
  return (
    <details open={defaultOpen || undefined} className="group rounded-lg border border-line bg-surface">
      <summary className="u-focus flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-3 rounded-lg px-3.5 py-2.5 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0">
          <span className="block text-[0.875rem] font-semibold text-foreground">{c.title}</span>
          <span className="block text-xs text-muted">{c.subtitle}</span>
        </span>
        <svg aria-hidden viewBox="0 0 16 16" className="size-4 shrink-0 text-faint transition-transform group-open:rotate-90" fill="none" stroke="currentColor" strokeWidth="1.6">
          <path d="M6 3.5 10.5 8 6 12.5" />
        </svg>
      </summary>

      <div className="flex flex-col gap-5 border-t border-line px-3.5 pb-4 pt-3.5">
        <Part title={c.n8nTitle}>
          <p className={P}>{c.n8nBody}</p>
          <p className={P}>{c.n8nRawBody}</p>
        </Part>

        <Part title={c.sendsTitle}>
          <p className={P}>{c.sendsBody}</p>
          <dl aria-label={c.headersLabel} className="grid grid-cols-1 gap-y-2 rounded-lg border border-line bg-subtle px-3 py-2.5 text-xs">
            {REQUEST_HEADERS.map((h) => (
              <div key={h.name} className="min-w-0">
                <dt className="u-mono break-all text-foreground">
                  {h.name}: <span className="text-muted">{h.value}</span>
                </dt>
                <dd className="text-muted">{h.note}</dd>
              </div>
            ))}
          </dl>
          <CodeBlock label={c.envelopeLabel} code={ENVELOPE_EXAMPLE} maxHeight="16rem" />
        </Part>

        <Part title={c.verifyTitle}>
          <p className={P}>{c.verifyBody}</p>
          <ol className="ml-4 list-decimal space-y-1 text-[0.8125rem] leading-relaxed text-muted">
            {c.verifySteps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          <pre className="u-mono overflow-auto rounded-lg border border-line bg-subtle px-3 py-2 text-[0.71875rem] text-foreground">{SIGNATURE_FORMULA}</pre>
          <p className="text-xs text-muted">{c.n8nCodeNote}</p>
          <CodeBlock label={c.n8nCodeLabel} code={N8N_VERIFY_SNIPPET} maxHeight="18rem" />
          <CodeBlock label={c.nodeCodeLabel} code={NODE_VERIFY_SNIPPET} maxHeight="18rem" />
        </Part>

        <Part title={c.answerTitle}>
          <p className={P}>{c.answerBody}</p>
          <p className={P}>{c.answerOptional}</p>
        </Part>

        <Part title={c.duplicatesTitle}>
          <p className={P}>{DUPLICATES_RULE}</p>
        </Part>
      </div>
    </details>
  );
}
