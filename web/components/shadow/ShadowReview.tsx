import Link from "next/link";
import { SHADOW_FLAG_LABEL, SHADOW_FLAGS, WRITE_LABEL, type ShadowFlag, type ShadowSummary, type ShadowTurn } from "@worker/shadow/review.js";

/**
 * saas-S — the shadow review table (server-rendered; filters are a plain GET form and links).
 * Customer text is shown here, to MAI staff only, and nowhere else.
 */

const time = new Intl.DateTimeFormat("es-CO", { hour: "numeric", minute: "2-digit", second: "2-digit", timeZone: "America/Bogota" });
const secs = (ms: number | null) => (ms == null ? "—" : `${(ms / 1000).toFixed(1)} s`);

const STATUS_LABEL: Record<string, string> = {
  drafted: "Borrador", superseded: "Reemplazado por un mensaje nuevo", skipped_mode: "Sin borrador", stale: "Tarde (más de 60 min)",
  capped: "Tope de uso", failed: "Falló", unknown: "Sin confirmar",
};
const SKIP_LABEL: Record<string, string> = { not_bot: "una persona ya atendía", switch_off: "el interruptor cambió", no_reply: "el modelo no respondió" };

function actionText(a: { kind: string; detail?: string }): string {
  if (a.kind === "escalate") return "pasar a una persona";
  return WRITE_LABEL[a.kind as keyof typeof WRITE_LABEL] ?? a.kind;
}

function hrefFor(base: Record<string, string | undefined>): string {
  const q = new URLSearchParams(Object.entries(base).filter(([, v]) => v) as [string, string][]);
  return `/sombra?${q.toString()}`;
}

export function ShadowReview(props: {
  clients: Array<{ id: string; name: string; mode: string }>;
  client: { id: string; name: string; mode: string } | null;
  day: string;
  turns: ShadowTurn[];
  summary: ShadowSummary | null;
  onlyFlagged: boolean;
  flag: ShadowFlag | null;
}) {
  const { clients, client, day, turns, summary, onlyFlagged, flag } = props;
  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-6">
      <h1 className="text-xl font-semibold">Sombra</h1>
      <p className="mt-1 text-sm text-muted">
        n8n responde a los clientes; MAI solo redacta lo que habría respondido y hecho, sin enviar ni escribir nada. Una fila por turno.
      </p>

      {!client ? (
        <p className="mt-6 rounded-xl border border-line bg-surface p-4 text-sm">Ningún cliente está en sombra todavía.</p>
      ) : (
        <>
          <form method="get" action="/sombra" className="mt-4 flex flex-wrap items-end gap-3 text-sm">
            <label className="flex flex-col gap-1">
              <span className="text-muted">Cliente</span>
              <select name="cliente" defaultValue={client.id} className="h-9 rounded-lg border border-line bg-surface px-2">
                {clients.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}{c.mode === "shadow" ? " (en sombra)" : ""}</option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-muted">Día</span>
              <input type="date" name="dia" defaultValue={day} className="h-9 rounded-lg border border-line bg-surface px-2" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-muted">Marca</span>
              <select name="marca" defaultValue={flag ?? ""} className="h-9 rounded-lg border border-line bg-surface px-2">
                <option value="">Todas</option>
                {SHADOW_FLAGS.map((f) => <option key={f} value={f}>{SHADOW_FLAG_LABEL[f]}</option>)}
              </select>
            </label>
            <label className="flex h-9 items-center gap-2">
              <input type="checkbox" name="marcadas" value="1" defaultChecked={onlyFlagged} />
              <span>Solo turnos marcados</span>
            </label>
            <button type="submit" className="h-9 rounded-lg border border-line bg-surface-elevated px-3 font-medium">Ver</button>
          </form>

          {summary && (
            <section className="mt-4 rounded-xl border border-line bg-surface p-4 text-sm" aria-label="Resumen del día">
              <p>
                <b>{summary.turns}</b> turnos · {summary.drafted} borradores · <b>{summary.flagged}</b> marcados · {summary.costUsd.toFixed(4)} USD
              </p>
              <ul className="mt-2 flex flex-wrap gap-2">
                {SHADOW_FLAGS.filter((f) => summary.byFlag[f] > 0).map((f) => (
                  <li key={f}>
                    <Link href={hrefFor({ cliente: client.id, dia: day, marca: f })} className="inline-flex rounded-full border border-line px-2.5 py-1 text-xs hover:bg-surface-elevated">
                      {SHADOW_FLAG_LABEL[f]}: {summary.byFlag[f]}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {turns.length === 0 ? (
            <p className="mt-4 text-sm text-muted">No hay turnos con este filtro.</p>
          ) : (
            <ol className="mt-4 flex flex-col gap-3">
              {turns.map((t) => (
                <li key={t.id} id={`turno-${t.id}`} className="rounded-xl border border-line bg-surface p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                    <span>{time.format(new Date(t.at))}</span>
                    <span>
                      {STATUS_LABEL[t.status] ?? t.status}
                      {t.status === "skipped_mode" && t.errorCode ? ` · ${SKIP_LABEL[t.errorCode] ?? t.errorCode}` : ""}
                    </span>
                    <span>MAI {secs(t.engineMs)} · n8n {secs(t.n8nMs)}</span>
                    <span>{t.costUsd.toFixed(4)} USD</span>
                    <Link href={`/clients/${client.id}/inbox?c=${encodeURIComponent(t.conversationId)}`} className="underline">Conversación</Link>
                  </div>
                  {t.flags.length > 0 && (
                    <ul className="mt-2 flex flex-wrap gap-1.5">
                      {t.flags.map((f) => (
                        <li key={f} className={`rounded-full px-2 py-0.5 text-xs ${f === "bsuid" ? "border border-line text-muted" : "bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-100"}`}>
                          {SHADOW_FLAG_LABEL[f]}
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="mt-2 grid gap-3 md:grid-cols-3">
                    <div className="min-w-0">
                      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Cliente</h3>
                      <p className="mt-1 whitespace-pre-wrap break-words">{t.customerText || "—"}</p>
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">n8n respondió</h3>
                      <p className="mt-1 whitespace-pre-wrap break-words">{t.n8nReply ?? "—"}</p>
                      {t.n8nActions.length > 0 && <p className="mt-1 text-xs">Hizo: {t.n8nActions.map((a) => actionText({ kind: a })).join(", ")}</p>}
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">MAI habría respondido</h3>
                      <p className="mt-1 whitespace-pre-wrap break-words">{t.engineReply ?? "—"}</p>
                      {t.engineNotice && <p className="mt-1 whitespace-pre-wrap break-words text-xs">Aviso de paso a una persona: {t.engineNotice}</p>}
                      {t.engineActions.length > 0 && (
                        <ul className="mt-1 text-xs">
                          {t.engineActions.map((a, i) => (
                            <li key={i} className="break-words">Habría hecho: {actionText(a)}{a.detail ? ` — ${a.detail}` : ""}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </main>
  );
}
