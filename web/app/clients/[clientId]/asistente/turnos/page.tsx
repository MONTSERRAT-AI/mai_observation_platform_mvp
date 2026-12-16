import { connection } from "next/server";
import { notFound, redirect } from "next/navigation";
import { resolveTurnsAccess } from "@/lib/assistantTurnsAccess";
import { TurnsList } from "@/components/turns/TurnsList";
import { getAssistantMode } from "@worker/assistant/mode.js";
import { addDays } from "@worker/scheduling/series.js";
import { getClientTimezone } from "@worker/db/repositories/pipeline.js";
import { countWorkflowsForClient } from "@worker/db/repositories/clients.js";
import {
  conversationLabel, isUuid, KIND_FILTERS, MAX_RANGE_DAYS, listTurns, localDay, OUTCOME_FILTERS, resolveRange, summarizeTurns,
  type KindFilter, type OutcomeFilter,
} from "@worker/agentTurns/view.js";

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * saas-5a — /clients/{id}/asistente/turnos — «Turnos del asistente»: one row per turn of the engine
 * (live and shadow) for MAI staff; everyone else gets a 404 (lib/assistantTurnsAccess.ts).
 * `?desde&hasta` (local days, default today, ≤ 31 days) `&resultado=fallidos|lentos|persona|sin_respuesta`
 * `&tipo=real|sombra` `&conversacion=<id>` `&despues=<cursor>` — bookmarkable (alert emails and the
 * Inbox link land here).
 */
export const dynamic = "force-dynamic";

export default async function AssistantTurnsPage({ params, searchParams }: { params: Promise<{ clientId: string }>; searchParams: Promise<SearchParams> }) {
  await connection();
  const { clientId } = await params;
  const access = await resolveTurnsAccess(clientId);
  if (!access.ok) {
    if (access.status === 401) redirect("/login");
    notFound();
  }
  const { scope, client } = access;
  const sp = await searchParams;
  const tz = await getClientTimezone(scope.tenantId, client.id);
  const now = new Date();
  // One conversation without dates (the Inbox link): its last 31 days, not just today.
  const convOnly = isUuid(first(sp.conversacion)) && !first(sp.desde) && !first(sp.hasta);
  const range = resolveRange(convOnly ? { desde: addDays(localDay(now, tz), -(MAX_RANGE_DAYS - 1)), hasta: localDay(now, tz) } : { desde: first(sp.desde), hasta: first(sp.hasta) }, tz, now);
  const o = first(sp.resultado);
  const outcome = (OUTCOME_FILTERS as readonly string[]).includes(o ?? "") ? (o as OutcomeFilter) : null;
  const k = first(sp.tipo);
  const kind = (KIND_FILTERS as readonly string[]).includes(k ?? "") ? (k as KindFilter) : null;
  const convParam = first(sp.conversacion);
  const contact = isUuid(convParam) ? await conversationLabel(scope.tenantId, client.id, convParam) : null;
  if (convParam && !contact) notFound();
  const conversation = contact && convParam ? { id: convParam, contact } : null;
  const filters = { tenantId: scope.tenantId, clientId: client.id, from: range.from, to: range.to, outcome, kind, conversationId: conversation?.id ?? null };
  const [mode, summary, page, workflows] = await Promise.all([
    getAssistantMode(scope.tenantId, client.id),
    summarizeTurns(filters),
    listTurns({ ...filters, cursor: first(sp.despues) ?? null }),
    countWorkflowsForClient(scope.tenantId, client.id),
  ]);
  return (
    <TurnsList
      client={client}
      mode={mode}
      timeZone={tz}
      range={{ desde: range.desde, hasta: range.hasta, today: localDay(now, tz) }}
      outcome={outcome}
      kind={kind}
      conversation={conversation}
      summary={summary}
      rows={page.rows}
      nextCursor={page.nextCursor}
      cursor={first(sp.despues) ?? null}
      hasWorkflows={workflows > 0}
    />
  );
}
