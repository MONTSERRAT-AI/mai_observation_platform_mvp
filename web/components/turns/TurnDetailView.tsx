import { Fragment } from "react";
import Link from "next/link";
import { PageShell } from "@/components/ui/PageShell";
import { backToListHref, turnsHref, type ListQuery } from "@/lib/assistantTurnsLinks";
import { formatDuration, formatUsd } from "@worker/agentTurns/words.js";
import { buildTimeline, senderWords, type Mark, type TimelineItem } from "@worker/agentTurns/timeline.js";
import type { TurnDetail } from "@worker/agentTurns/view.js";
import { configWords, contactWords, dayFormatter, Fact, LINK_BTN, OutcomeLine, RawBlock, secondsFormatter, timeFormatter } from "./turnsKit";

/**
 * saas-5a — one turn of the assistant, as a timeline in plain words (server-rendered; the expandable
 * blocks are native <details>, so nothing needs JavaScript). MAI staff only (the page checks). The
 * technical detail (codes, request ids, prompt) is collapsed at the end.
 */

const MARK_CLS: Record<Mark, string> = {
  ok: "border-success/40 bg-success/10 text-[var(--status-confirmed-fg)]",
  warn: "border-warn/40 bg-warn-soft text-warn",
  fail: "border-danger/40 bg-danger/10 text-[var(--status-no_show-fg)]",
  muted: "border-line-strong bg-surface text-faint",
};

function MarkDot({ mark }: { mark: Mark }) {
  const label = mark === "ok" ? "Bien" : mark === "fail" ? "Falló" : mark === "warn" ? "Aviso" : undefined;
  return (
    <span aria-label={label} className={`relative z-[1] inline-flex size-[22px] shrink-0 items-center justify-center rounded-full border ${MARK_CLS[mark]}`}>
      {mark === "ok" ? (
        <svg viewBox="0 0 16 16" className="size-3" aria-hidden><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
      ) : mark === "fail" ? (
        <svg viewBox="0 0 16 16" className="size-3" aria-hidden><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
      ) : mark === "warn" ? (
        <span aria-hidden className="text-[0.6875rem] font-bold">!</span>
      ) : (
        <span aria-hidden className="size-1.5 rounded-full bg-current" />
      )}
    </span>
  );
}

function Bubble({ text, side, tone = "neutral", meta }: { text: string | null; side: "in" | "out"; tone?: "neutral" | "draft"; meta?: string | null }) {
  return (
    <div className={`flex ${side === "out" ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[min(32rem,100%)] rounded-2xl px-3.5 py-2 text-[0.875rem] leading-relaxed ${
          side === "in" ? "rounded-tl-md bg-chip text-foreground" : tone === "draft" ? "rounded-tr-md border border-dashed border-line-strong bg-surface text-foreground" : "rounded-tr-md border border-line bg-subtle text-foreground"
        }`}
      >
        <p className="whitespace-pre-wrap break-words">{text ?? "Sin texto"}</p>
        {meta ? <p className="mt-1 text-right text-[0.6875rem] text-muted">{meta}</p> : null}
      </div>
    </div>
  );
}

function ItemBody({ item, timeZone }: { item: TimelineItem; timeZone: string }) {
  const b = item.body;
  if (!b) return null;
  const secs = secondsFormatter(timeZone);
  switch (b.kind) {
    case "messages":
      return (
        <div className="mt-2 flex flex-col gap-1.5">
          {b.messages.length === 0 ? <p className="text-[0.8125rem] text-muted">Los mensajes ya no están en el Inbox.</p> : null}
          {b.messages.map((m) => (
            <Bubble key={m.id} side="in" text={m.contentType === "text" ? m.text : `[${m.contentType}] ${m.text ?? ""}`.trim()} meta={secs.format(new Date(m.at))} />
          ))}
        </div>
      );
    case "model":
      return (
        <div className="mt-1">
          <p className="text-[0.8125rem] text-foreground">{b.decision}</p>
          <p className="mt-0.5 text-xs text-muted [font-variant-numeric:tabular-nums]">
            {(b.tokens.in + b.tokens.out).toLocaleString("es-CO")} tokens · {formatUsd(b.costUsd)}
          </p>
          {b.text && b.toolCalls.length ? <RawBlock summary="Ver lo que escribió" value={b.text} /> : null}
          {b.toolCalls.length ? <RawBlock summary="Ver lo que pidió" value={b.toolCalls} /> : null}
        </div>
      );
    case "tool":
      return (
        <div className="mt-1 flex flex-col gap-0.5 text-[0.8125rem]">
          {b.asked ? <p className="break-words"><span className="text-muted">Pidió: </span>{b.asked}</p> : null}
          {b.got ? <p className="break-words"><span className="text-muted">Recibió: </span>{b.got}</p> : null}
          {b.simulated ? <p className="text-xs text-muted">Simulado: en borrador no escribe nada.</p> : null}
          <RawBlock summary="Ver todo lo que pidió" value={b.rawArguments} />
          <RawBlock summary="Ver todo lo que recibió" value={b.rawOutput} />
        </div>
      );
    case "bubble":
      return (
        <div className="mt-2">
          <Bubble side="out" tone={b.draft ? "draft" : "neutral"} text={b.text} meta={b.state} />
        </div>
      );
    case "text":
      return b.text ? <p className="mt-1 text-[0.8125rem] text-muted">{b.text}</p> : null;
    case "error":
      return (
        <div className="mt-2 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2.5" data-testid="turn-error">
          <p className="text-[0.8125rem] font-medium text-foreground">{b.plain}</p>
          {b.code || b.detail || b.raw ? (
            <details className="group mt-1.5">
              <summary className="u-focus inline-flex cursor-pointer select-none items-center gap-1 rounded text-xs font-medium text-muted hover:text-foreground">
                <svg viewBox="0 0 16 16" aria-hidden className="size-3 transition-transform group-open:rotate-90"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                Detalle técnico
              </summary>
              <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                {b.code ? <><dt className="text-muted">Código</dt><dd className="u-mono break-all text-foreground">{b.code}</dd></> : null}
                {b.detail ? <><dt className="text-muted">Detalle</dt><dd className="break-words text-foreground">{b.detail}</dd></> : null}
              </dl>
              {b.raw ? <RawBlock summary="Ver los datos del paso" value={b.raw} /> : null}
            </details>
          ) : null}
        </div>
      );
  }
}

const STRETCH: Array<[string, string]> = [
  ["from_last_inbound_ms", "Desde el último mensaje"],
  ["from_first_inbound_ms", "Desde el primer mensaje"],
  ["wait_ms", "Espera"],
  ["model_ms", "Modelo"],
  ["tools_ms", "Herramientas"],
  ["send_ms", "Envío"],
];

export function TurnDetailView({ clientId, clientName, turn, timeZone, list }: {
  clientId: string; clientName: string; turn: TurnDetail; timeZone: string;
  /** The list this turn was opened from (its filters and page), for «volver». */
  list?: ListQuery;
}) {
  const items = buildTimeline(turn);
  const who = contactWords(turn.contact);
  const at = new Date(turn.createdAt);
  const time = timeFormatter(timeZone);
  const secs = secondsFormatter(timeZone);
  const day = dayFormatter(timeZone);
  const dayIso = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  const models = turn.steps.filter((s) => s.kind === "model_call");
  const round1 = models.find((s) => typeof (s.payload as Record<string, unknown> | null)?.instructions === "string");
  const prompt = round1 ? (round1.payload as Record<string, string>) : null;
  const config = configWords(turn);

  return (
    <main className="flex w-full shrink-0 flex-col gap-[var(--content-pad)]" data-testid="turn-detail" data-status={turn.status} data-kind={turn.kind}>
      <PageShell grow={false}>
        <div className="flex flex-col gap-3 px-3 py-3 sm:px-4">
          <Link href={backToListHref(clientId, turn.id, list ?? {}, dayIso)} data-testid="turn-back" className="u-focus inline-flex w-fit items-center gap-1 rounded text-[0.8125rem] font-medium text-muted no-underline hover:text-foreground">
            <svg viewBox="0 0 16 16" aria-hidden className="size-3.5"><path d="M10 4L6 8l4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
            Turnos de {clientName}
          </Link>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex min-w-0 flex-col gap-1">
              <h1 className="u-page-title text-[17px] font-semibold tracking-[-0.02em] text-foreground">
                Turno de las {time.format(at)}
                {turn.kind === "shadow" ? <span className="ml-2 align-middle rounded-full border border-line-strong px-2 py-[0.1rem] text-[0.6875rem] font-medium leading-4 text-muted">Sombra</span> : null}
              </h1>
              <p className="text-[0.8125rem] text-muted">
                <span className="first-letter:uppercase">{day.format(at)}</span> · {who.title}{who.sub ? ` (${who.sub})` : ""}
              </p>
              <div className="mt-2" data-testid="turn-outcome">
                <OutcomeLine tone={turn.outcome.tone} label={turn.outcome.label} reason={turn.outcome.reason} size="md" />
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              <Link href={`/clients/${clientId}/inbox?c=${encodeURIComponent(turn.conversationId)}`} className={LINK_BTN}>Abrir en el Inbox</Link>
              <Link href={turnsHref(clientId, { conversacion: turn.conversationId, desde: dayIso })} className={LINK_BTN}>Turnos de esta conversación</Link>
              {turn.kind === "shadow" ? <Link href={`/sombra?cliente=${clientId}&dia=${dayIso}#turno-${turn.id}`} className={LINK_BTN}>Comparar con n8n</Link> : null}
            </div>
          </div>
        </div>
      </PageShell>

      <div className="grid min-w-0 gap-[var(--content-pad)] lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start">
        <PageShell grow={false} ariaLabel="Lo que pasó en el turno">
          <ol className="relative flex flex-col px-3 py-4 sm:px-5" data-testid="turn-timeline">
            {items.map((item, i) => (
              <li key={item.key} className="relative grid grid-cols-[22px_minmax(0,1fr)] gap-x-3 pb-5 last:pb-1" data-mark={item.mark}>
                {i < items.length - 1 ? <span aria-hidden className="absolute bottom-0 left-[10.5px] top-[22px] w-px bg-line" /> : null}
                <MarkDot mark={item.mark} />
                <div className="min-w-0 pt-0.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <h2 className="text-[0.875rem] font-semibold text-foreground">{item.title}</h2>
                    <span className="text-xs text-faint [font-variant-numeric:tabular-nums]">
                      {[item.at ? secs.format(new Date(item.at)) : null, item.durationMs !== null ? formatDuration(item.durationMs) : null].filter(Boolean).join(" · ")}
                    </span>
                  </div>
                  <ItemBody item={item} timeZone={timeZone} />
                </div>
              </li>
            ))}
          </ol>
        </PageShell>

        <div className="flex flex-col gap-[var(--content-pad)]">
          <PageShell grow={false} ariaLabel="Resumen del turno">
            <dl className="px-4 py-2" data-testid="turn-facts">
              <Fact label="Duración" hint="Desde el último mensaje del cliente hasta la respuesta">{formatDuration(turn.durationMs)}{turn.slow ? " · lento" : ""}</Fact>
              <Fact label="Costo">{formatUsd(turn.costUsd)}</Fact>
              <Fact label="Tokens" hint="Entrada / salida">{(turn.tokens.in + turn.tokens.out).toLocaleString("es-CO")}</Fact>
              <Fact label="Modelo">{turn.model ?? "—"}</Fact>
              <Fact label="Configuración">{config || "—"}</Fact>
            </dl>
          </PageShell>

          {turn.context.length ? (
            <PageShell grow={false}>
              <details className="group px-4 py-3">
                <summary className="u-focus flex cursor-pointer select-none items-center justify-between gap-2 rounded text-[0.875rem] font-semibold text-foreground">
                  Historial que vio el asistente
                  <span className="text-xs font-normal text-muted">{turn.context.length} mensajes</span>
                </summary>
                <ol className="mt-3 flex max-h-96 flex-col gap-2 overflow-auto text-[0.8125rem]">
                  {turn.context.map((m) => (
                    <li key={m.id} className="flex flex-col">
                      <span className="text-xs text-muted">{senderWords(m.sender)} · {secs.format(new Date(m.at))}</span>
                      <span className="whitespace-pre-wrap break-words text-foreground">{m.text ?? `[${m.contentType}]`}</span>
                    </li>
                  ))}
                </ol>
              </details>
            </PageShell>
          ) : null}

          <PageShell grow={false}>
            <details className="group px-4 py-3" data-testid="turn-technical">
              <summary className="u-focus flex cursor-pointer select-none items-center justify-between gap-2 rounded text-[0.875rem] font-semibold text-foreground">
                Detalle técnico
                <span className="text-xs font-normal text-muted">Para el equipo de MAI</span>
              </summary>
              <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
                <dt className="text-muted">Turno</dt><dd className="u-mono break-all text-foreground">{turn.id}</dd>
                <dt className="text-muted">Estado</dt><dd className="u-mono text-foreground">{turn.status}{turn.kind === "shadow" ? " · shadow" : ""} · {turn.outputMode}</dd>
                {turn.errorCode ? <><dt className="text-muted">Código</dt><dd className="u-mono break-all text-foreground">{turn.errorCode}</dd></> : null}
                {turn.errorDetail ? <><dt className="text-muted">Detalle</dt><dd className="break-words text-foreground">{turn.errorDetail}</dd></> : null}
                <dt className="text-muted">Intentos</dt><dd className="text-foreground">{turn.attemptNo}</dd>
                <dt className="text-muted">Recibido</dt><dd className="text-foreground">{secs.format(new Date(turn.lastInboundAt))}</dd>
                {turn.finishedAt ? <><dt className="text-muted">Terminó</dt><dd className="text-foreground">{secs.format(new Date(turn.finishedAt))}</dd></> : null}
                {STRETCH.filter(([k]) => typeof turn.timings[k] === "number").map(([k, label]) => (
                  <Fragment key={k}><dt className="text-muted">{label}</dt><dd className="text-foreground [font-variant-numeric:tabular-nums]">{formatDuration(turn.timings[k])}</dd></Fragment>
                ))}
                <dt className="text-muted">Tokens</dt>
                <dd className="text-foreground [font-variant-numeric:tabular-nums]">
                  {turn.tokens.in.toLocaleString("es-CO")} entrada ({turn.tokens.cached.toLocaleString("es-CO")} en caché) · {turn.tokens.out.toLocaleString("es-CO")} salida ({turn.tokens.reasoning.toLocaleString("es-CO")} razonamiento)
                </dd>
                {turn.promptHash ? <><dt className="text-muted">Huella del prompt</dt><dd className="u-mono break-all text-foreground">{turn.promptHash.slice(0, 16)}…</dd></> : null}
                {models.map((m, i) => m.requestId ? (
                  <Fragment key={m.seq}><dt className="text-muted">Petición {i + 1}</dt><dd className="u-mono break-all text-foreground">{m.requestId}</dd></Fragment>
                ) : null)}
              </dl>
              {prompt ? <RawBlock summary="Ver prompt armado" value={`${prompt.instructions}\n\n──────── mensaje del turno ────────\n\n${prompt.user ?? ""}`} /> : null}
            </details>
          </PageShell>
        </div>
      </div>
    </main>
  );
}
