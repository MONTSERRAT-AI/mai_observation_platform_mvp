import Link from "next/link";
import { PageShell } from "@/components/ui/PageShell";
import { EmptyState, FacetPills } from "@/components/ui/primitives";
import { rowAnchor, turnHref, turnsHref, type ListQuery } from "@/lib/assistantTurnsLinks";
import { formatDuration, formatUsd } from "@worker/agentTurns/words.js";
import type { KindFilter, OutcomeFilter, TurnContact, TurnListRow, TurnSummary } from "@worker/agentTurns/view.js";
import type { AssistantMode } from "@worker/assistant/mode.js";
import { configWords, contactWords, count, Dot, LINK_BTN, OutcomeLine, PRIMARY_BTN, timeFormatter, dayFormatter } from "./turnsKit";

/**
 * saas-5a — «Turnos del asistente» list (server-rendered: the filters are links and a GET form, so
 * every view is a bookmarkable URL — the alert emails and the Inbox link land on one).
 * MAI staff only (the page checks). Customer text is shown here and nowhere else.
 */

export interface TurnsListProps {
  client: { id: string; name: string };
  mode: AssistantMode;
  timeZone: string;
  range: { desde: string; hasta: string; today: string };
  outcome: OutcomeFilter | null;
  kind: KindFilter | null;
  conversation: { id: string; contact: TurnContact } | null;
  summary: TurnSummary;
  rows: TurnListRow[];
  nextCursor: string | null;
  /** The cursor this view starts after (an older page), or null for the newest. */
  cursor?: string | null;
  hasWorkflows: boolean;
}

const MODE_LINE: Record<AssistantMode, { tone: "ok" | "warn" | "muted"; text: string }> = {
  mai: { tone: "ok", text: "El asistente de MAI responde a este cliente." },
  shadow: { tone: "warn", text: "Sombra: n8n responde y el asistente de MAI solo redacta, sin enviar." },
  n8n: { tone: "muted", text: "Hoy responde n8n. Estos son los turnos que el asistente de MAI hizo antes." },
};

const OUTCOME_LABEL: Record<OutcomeFilter, string> = { fallidos: "Fallidos", lentos: "Lentos", persona: "Pasó a una persona", sin_respuesta: "No respondió" };

function rangeWords(range: TurnsListProps["range"], tz: string): string {
  const fmt = dayFormatter(tz);
  const d = (day: string) => fmt.format(new Date(`${day}T12:00:00Z`));
  if (range.desde === range.hasta) return range.desde === range.today ? "Hoy" : d(range.desde);
  return `Del ${d(range.desde)} al ${d(range.hasta)}`;
}

export function TurnsList(p: TurnsListProps) {
  const { client, mode, timeZone, range, outcome, kind, conversation, summary, rows, nextCursor } = p;
  const base = { desde: range.desde === range.today && range.hasta === range.today ? null : range.desde, hasta: range.desde === range.today && range.hasta === range.today ? null : range.hasta,
    resultado: outcome, tipo: kind, conversacion: conversation?.id ?? null };
  const href = (over: Record<string, string | null>) => turnsHref(client.id, { ...base, ...over });
  // The list's whole state, carried by every row so the turn's «volver» lands back here (and on the row).
  const listQuery: ListQuery = Object.fromEntries(Object.entries({ ...base, despues: p.cursor ?? null }).filter(([, v]) => v)) as ListQuery;
  const time = timeFormatter(timeZone);
  const day = dayFormatter(timeZone);
  const multiDay = range.desde !== range.hasta;
  const modeLine = MODE_LINE[mode];
  const shadowHref = `/sombra?cliente=${client.id}${range.desde === range.hasta ? `&dia=${range.desde}` : ""}`;

  return (
    <main className="flex w-full shrink-0 flex-col gap-[var(--content-pad)]" data-testid="turns-page">
      <PageShell grow={false}>
        <div className="flex flex-col gap-3 px-3 py-3 sm:flex-row sm:items-start sm:justify-between sm:px-4">
          <div className="flex min-w-0 flex-col gap-1">
            <h1 className="u-page-title text-[17px] font-semibold tracking-[-0.02em] text-foreground">Turnos del asistente</h1>
            <p className="text-[0.8125rem] text-muted">Lo que el asistente recibió, hizo y respondió en cada turno de {client.name}.</p>
            <p className="mt-1 flex items-center gap-2 text-[0.8125rem] text-foreground" data-testid="turns-mode" data-mode={mode}>
              <Dot tone={modeLine.tone} />
              {modeLine.text}
            </p>
          </div>
          <div className="flex min-w-0 flex-wrap gap-2 sm:shrink-0">
            {mode === "shadow" ? <Link href={shadowHref} className={LINK_BTN}>Comparar con n8n</Link> : null}
            {p.hasWorkflows ? <Link href={`/clients/${client.id}/workflows`} className={LINK_BTN}>{mode === "mai" ? "Actividad de automatizaciones (historial de n8n)" : "Actividad de automatizaciones (n8n)"}</Link> : null}
          </div>
        </div>
      </PageShell>

      <PageShell grow={false} clip={false}>
        <div className="flex flex-col gap-3 px-3 py-3 sm:px-4">
          <form method="get" action={`/clients/${client.id}/asistente/turnos`} className="flex flex-wrap items-end gap-2" aria-label="Fechas">
            {outcome ? <input type="hidden" name="resultado" value={outcome} /> : null}
            {kind ? <input type="hidden" name="tipo" value={kind} /> : null}
            {conversation ? <input type="hidden" name="conversacion" value={conversation.id} /> : null}
            <label className="flex flex-col gap-1 text-xs text-muted">
              Desde
              <input type="date" name="desde" defaultValue={range.desde} max={range.today} className="u-focus h-[44px] rounded-sch-control border border-line-strong bg-surface px-2.5 text-sm text-foreground lg:h-[36px]" />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted">
              Hasta
              <input type="date" name="hasta" defaultValue={range.hasta} max={range.today} className="u-focus h-[44px] rounded-sch-control border border-line-strong bg-surface px-2.5 text-sm text-foreground lg:h-[36px]" />
            </label>
            <button type="submit" className={PRIMARY_BTN}>Ver</button>
            {range.desde !== range.today || range.hasta !== range.today ? (
              <Link href={turnsHref(client.id, { resultado: outcome, tipo: kind, conversacion: conversation?.id ?? null })} className={LINK_BTN}>Hoy</Link>
            ) : null}
            <span className="text-xs text-faint sm:ml-1 sm:self-center">Hasta 31 días.</span>
          </form>

          <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
            <FacetPills
              label="Resultado"
              className="-mx-1"
              items={[
                { key: "todos", label: "Todos", href: href({ resultado: null }), active: outcome === null },
                ...(["fallidos", "lentos", "persona", "sin_respuesta"] as const).map((k) => ({
                  key: k, label: OUTCOME_LABEL[k], href: href({ resultado: k }), active: outcome === k,
                  count: k === "fallidos" ? summary.failed : k === "lentos" ? summary.slow : k === "persona" ? summary.handedOver : summary.notAnswered,
                })),
              ]}
            />
            {(summary.live > 0 && summary.shadow > 0) || kind ? (
              <FacetPills
                label="Tipo de turno"
                className="-mx-1"
                items={[
                  { key: "ambos", label: "Reales y sombra", href: href({ tipo: null }), active: kind === null },
                  { key: "real", label: "Solo reales", href: href({ tipo: "real" }), active: kind === "real" },
                  { key: "sombra", label: "Solo sombra", href: href({ tipo: "sombra" }), active: kind === "sombra" },
                ]}
              />
            ) : null}
          </div>

          {conversation ? (
            <p className="flex flex-wrap items-center gap-2 text-[0.8125rem]">
              <span className="text-muted">Solo la conversación con</span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-chip py-0.5 pl-2.5 pr-1 font-medium text-foreground" data-testid="turns-conversation-chip">
                {contactWords(conversation.contact).title}
                <Link href={href({ conversacion: null })} aria-label="Quitar el filtro de conversación" className="u-focus inline-flex size-6 items-center justify-center rounded-full text-muted hover:bg-subtle hover:text-foreground">
                  <svg viewBox="0 0 16 16" aria-hidden className="size-3"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
                </Link>
              </span>
              <Link href={`/clients/${client.id}/inbox?c=${encodeURIComponent(conversation.id)}`} className="text-[0.8125rem] font-medium text-foreground underline decoration-line-strong underline-offset-4 hover:decoration-foreground">Abrir en el Inbox</Link>
            </p>
          ) : null}

          <p className="text-[0.8125rem] text-muted" data-testid="turns-summary">
            <span className="font-semibold text-foreground">{rangeWords(range, timeZone)}</span>
            {": "}
            {summary.turns === 1 ? "1 turno" : `${summary.turns} turnos`}
            {summary.answered ? `, ${count(summary.answered, "respondido", "respondidos")}` : ""}
            {summary.drafted ? `, ${count(summary.drafted, "borrador", "borradores")}` : ""}
            {summary.handedOver ? `, ${summary.handedOver} a una persona` : ""}
            {summary.failed ? `, ${count(summary.failed, "fallido", "fallidos")}` : ""}
            {". "}
            Costo {formatUsd(summary.costUsd)}
            {summary.p95Ms !== null ? `, 95 % respondidos en ${formatDuration(summary.p95Ms)} o menos` : ""}.
          </p>
        </div>
      </PageShell>

      {/* Sized to its rows (never flex-1 + clip): the shell's scroll container scrolls the whole page. */}
      <PageShell grow={false}>
        {rows.length === 0 ? (
          <div className="p-4">
            <EmptyState
              title={outcome || conversation ? "Ningún turno con este filtro en estas fechas." : "El asistente no tuvo turnos en estas fechas."}
              hint={mode !== "shadow" && mode !== "mai" && summary.turns === 0 ? "Este cliente lo atiende n8n: sus conversaciones están en «Actividad de automatizaciones»." : "Prueba con otro rango de fechas o quita el filtro."}
            />
          </div>
        ) : (
          <ol className="divide-y divide-line" data-testid="turns-list">
            {rows.map((t) => {
              const who = contactWords(t.contact);
              const at = new Date(t.createdAt);
              return (
                <li key={t.id} id={rowAnchor(t.id)} data-turn={t.id} data-outcome-tone={t.outcome.tone} className="scroll-mt-[var(--content-pad)]">
                  <Link
                    href={turnHref(client.id, t.id, listQuery)}
                    className="u-focus group grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 px-3 py-3 no-underline transition-colors hover:bg-subtle sm:px-4 lg:grid-cols-[5.5rem_minmax(0,1.1fr)_minmax(0,1.3fr)_10rem] lg:items-start"
                  >
                    <span className="col-span-2 flex items-baseline gap-2 text-xs text-muted lg:col-span-1 lg:flex-col lg:gap-0.5">
                      <span className="font-semibold text-foreground [font-variant-numeric:tabular-nums]">{time.format(at)}</span>
                      {multiDay ? <span>{day.format(at)}</span> : null}
                      {t.kind === "shadow" ? <span className="rounded-full border border-line-strong px-1.5 text-[0.6875rem] font-medium leading-4 text-muted lg:mt-1">Sombra</span> : null}
                    </span>
                    <span className="col-span-2 flex min-w-0 flex-col gap-1 lg:col-span-1">
                      <span className="flex min-w-0 items-baseline gap-2">
                        <span className="truncate text-[0.8125rem] font-semibold text-foreground">{who.title}</span>
                        {who.sub ? <span className="hidden truncate text-xs text-faint sm:inline">{who.sub}</span> : null}
                      </span>
                      <span className="line-clamp-2 whitespace-pre-line break-words text-[0.8125rem] text-foreground/90">{t.customerText ? `«${t.customerText}»` : "Sin texto"}</span>
                    </span>
                    <span className="col-span-2 flex min-w-0 flex-col gap-1 lg:col-span-1">
                      <OutcomeLine tone={t.outcome.tone} label={t.outcome.label} reason={t.outcome.reason} />
                      {t.replyText ? <span className="line-clamp-2 whitespace-pre-line break-words pl-4 text-xs text-muted">«{t.replyText}»</span> : null}
                    </span>
                    <span className="col-span-2 flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-muted lg:col-span-1 lg:flex-col lg:items-end lg:gap-0.5 lg:text-right">
                      <span className={`[font-variant-numeric:tabular-nums] ${t.slow ? "font-semibold text-warn" : "text-foreground"}`}>
                        {formatDuration(t.durationMs)}{t.slow ? " · lento" : ""}
                      </span>
                      <span className="[font-variant-numeric:tabular-nums]">{formatUsd(t.costUsd)}</span>
                      <span className="max-w-full break-words text-faint" title="Modelo">{t.model ?? "Sin modelo"}</span>
                      {t.configVersionNo ? <span className="text-faint" title={`Configuración: ${configWords(t)}`}>versión {t.configVersionNo}</span> : null}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ol>
        )}
        {nextCursor || p.cursor ? (
          <div className="flex flex-wrap gap-2 border-t border-line px-3 py-3 sm:px-4">
            {p.cursor ? <Link href={href({})} className={LINK_BTN}>Volver a los más recientes</Link> : null}
            {nextCursor ? <Link href={href({ despues: nextCursor })} className={LINK_BTN} data-testid="turns-more">Ver turnos más antiguos</Link> : null}
          </div>
        ) : null}
      </PageShell>
    </main>
  );
}
