import { connection } from "next/server";
import Link from "next/link";
import { requireClientModulePage } from "@/lib/clientModuleAccess";
import { displayContactName } from "@/lib/contactName";
import {
  listClientEscalations,
  listEscalationHandlers,
  type ClientEscalationRow,
} from "@worker/db/repositories/handoff.js";

/**
 * PHASE 2 §1 — "Escalados": every escalation (open and past) for a client, reconstructed from
 * conversation_mode_transitions (no data loss). Shows when it escalated, why, who handled it, how it
 * ended, and how long the customer waited. Filter by date range, outcome and person. Anyone with
 * inbox access can see it (Owner / Setter / agency); Staff has no inbox access and is 404'd upstream.
 */

const OUTCOME_LABEL: Record<ClientEscalationRow["outcome"], string> = {
  taken: "Atendida por una persona",
  dismissed: "Devuelta al bot por una persona",
  auto_return: "Devuelta automáticamente (24 h)",
  pending: "Esperando",
};
const OUTCOME_CLASS: Record<ClientEscalationRow["outcome"], string> = {
  taken: "text-emerald-700",
  dismissed: "text-foreground",
  auto_return: "text-amber-700",
  pending: "text-danger",
};
const OUTCOMES = ["taken", "dismissed", "auto_return", "pending"] as const;

function fmtWait(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}
const fmtWhen = (d: Date) =>
  new Date(d).toLocaleString("es-CO", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export default async function EscalationsPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  await connection();
  const { clientId } = await params;
  const sp = await searchParams;
  const { scope, client } = await requireClientModulePage(clientId, "inbox", "inbox.view");

  const from = sp.from?.trim() || undefined;
  const to = sp.to?.trim() || undefined;
  const outcome = OUTCOMES.includes(sp.outcome as (typeof OUTCOMES)[number])
    ? (sp.outcome as ClientEscalationRow["outcome"])
    : undefined;
  const person = sp.person?.trim() || undefined;

  const [rows, handlers] = await Promise.all([
    listClientEscalations(scope.tenantId, client.id, {
      fromIso: from ? `${from}T00:00:00.000Z` : undefined,
      toIso: to ? `${to}T23:59:59.999Z` : undefined,
      outcome: outcome ?? null,
      handledByUserId: person ?? null,
    }),
    listEscalationHandlers(scope.tenantId, client.id),
  ]);

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-5 px-4 py-6 sm:px-6">
      <Link
        href={`/clients/${client.id}/inbox`}
        className="u-th inline-flex w-fit items-center gap-1.5 rounded-md py-1 transition-colors hover:text-foreground"
      >
        ← Inbox
      </Link>
      <div className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight">Escalados</h1>
        <p className="text-sm text-muted">
          Cada vez que el bot pidió ayuda: cuándo, por qué, quién la atendió, cómo terminó y cuánto
          esperó el cliente.
        </p>
      </div>

      <form method="get" className="flex flex-wrap items-end gap-3 rounded-xl border border-line p-4">
        <label className="flex flex-col gap-1 text-[13px]">
          <span className="font-medium">Desde</span>
          <input type="date" name="from" defaultValue={from} className="u-focus h-[36px] rounded-[9px] border border-line-strong bg-transparent px-2 outline-none" />
        </label>
        <label className="flex flex-col gap-1 text-[13px]">
          <span className="font-medium">Hasta</span>
          <input type="date" name="to" defaultValue={to} className="u-focus h-[36px] rounded-[9px] border border-line-strong bg-transparent px-2 outline-none" />
        </label>
        <label className="flex flex-col gap-1 text-[13px]">
          <span className="font-medium">Resultado</span>
          <select name="outcome" defaultValue={outcome ?? ""} className="u-focus h-[36px] rounded-[9px] border border-line-strong bg-transparent px-2 outline-none">
            <option value="">Todos</option>
            {OUTCOMES.map((o) => (
              <option key={o} value={o}>{OUTCOME_LABEL[o]}</option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[13px]">
          <span className="font-medium">Persona</span>
          <select name="person" defaultValue={person ?? ""} className="u-focus h-[36px] rounded-[9px] border border-line-strong bg-transparent px-2 outline-none">
            <option value="">Todas</option>
            {handlers.map((h) => (
              <option key={h.user_id} value={h.user_id}>{h.name ?? "—"}</option>
            ))}
          </select>
        </label>
        <button type="submit" className="h-[36px] rounded-lg bg-emerald-600 px-4 text-sm font-medium text-white transition-colors hover:bg-emerald-500">
          Filtrar
        </button>
        <Link href={`/clients/${client.id}/inbox/escalations`} className="u-th h-[36px] rounded-lg px-3 text-sm leading-[36px] transition-colors hover:text-foreground">
          Limpiar
        </Link>
      </form>

      <p className="text-[13px] text-muted">{rows.length} escalado{rows.length === 1 ? "" : "s"}</p>

      <div className="overflow-x-auto rounded-xl border border-line">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-line text-left text-[12.5px] text-muted">
              <th className="px-3 py-2 font-medium">Cliente</th>
              <th className="px-3 py-2 font-medium">Escaló</th>
              <th className="px-3 py-2 font-medium">Motivo</th>
              <th className="px-3 py-2 font-medium">Resultado</th>
              <th className="px-3 py-2 font-medium">Persona</th>
              <th className="px-3 py-2 font-medium text-right">Esperó</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr><td colSpan={6} className="px-3 py-8 text-center text-muted">Sin escalados en este filtro.</td></tr>
            ) : (
              rows.map((r) => (
                <tr key={r.id} className="border-b border-line/60 last:border-0">
                  <td className="px-3 py-2">
                    <Link href={`/clients/${client.id}/inbox/${r.conversation_id}`} className="hover:underline">
                      {displayContactName({ name: r.contact_name, whatsappUsername: r.contact_whatsapp_username })}
                    </Link>
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap text-muted">{fmtWhen(r.escalated_at)}</td>
                  <td className="px-3 py-2 text-muted">{(r.detail ?? "").trim() || (r.reason_code ?? "").trim() || "—"}</td>
                  <td className={`px-3 py-2 ${OUTCOME_CLASS[r.outcome]}`}>{OUTCOME_LABEL[r.outcome]}</td>
                  <td className="px-3 py-2 text-muted">{r.handled_by_name ?? (r.outcome === "auto_return" ? "—" : "")}</td>
                  <td className="px-3 py-2 whitespace-nowrap text-right tabular-nums">{fmtWait(Number(r.wait_seconds))}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </main>
  );
}
