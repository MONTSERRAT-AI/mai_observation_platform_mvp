import { connection } from "next/server";
import { notFound, redirect } from "next/navigation";
import { resolveTurnsAccess } from "@/lib/assistantTurnsAccess";
import { TurnDetailView } from "@/components/turns/TurnDetailView";
import { getClientTimezone } from "@worker/db/repositories/pipeline.js";
import { getTurnDetail } from "@worker/agentTurns/view.js";
import { listQueryFrom } from "@/lib/assistantTurnsLinks";

/**
 * saas-5a — /clients/{id}/asistente/turnos/{turnId} — one turn as a timeline in plain words, for MAI
 * staff (404 for everyone else, and for a turn of another client or tenant). The alert emails of a
 * failed / stale turn and of a failed send link here.
 */
export const dynamic = "force-dynamic";

export default async function AssistantTurnPage({ params, searchParams }: { params: Promise<{ clientId: string; turnId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const { clientId, turnId } = await params;
  const access = await resolveTurnsAccess(clientId);
  if (!access.ok) {
    if (access.status === 401) redirect("/login");
    notFound();
  }
  const { scope, client } = access;
  const [turn, tz] = await Promise.all([getTurnDetail(scope.tenantId, client.id, turnId), getClientTimezone(scope.tenantId, client.id)]);
  if (!turn) notFound();
  // The list it was opened from travels in the query (lib/assistantTurnsLinks.ts): «volver» rebuilds it.
  return <TurnDetailView clientId={client.id} clientName={client.name} turn={turn} timeZone={tz} list={listQueryFrom(await searchParams)} />;
}
