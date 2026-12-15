import { connection } from "next/server";
import { notFound } from "next/navigation";
import { getSessionScope, hasFullAccess } from "@/lib/access";
import { ShadowReview } from "@/components/shadow/ShadowReview";
import {
  clientTimeZone, dayBounds, listShadowTurns, localDay, shadowClients, SHADOW_FLAGS, summarize, type ShadowFlag,
} from "@worker/shadow/review.js";

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * /sombra — saas-S: the shadow review for MAI STAFF (the agency tier, like the switch): one row per
 * shadow turn — what the customer wrote, what n8n replied and did, what MAI would have replied and
 * done, timings, cost, and the automatic flags (src/shadow/review.ts). Anyone else gets the same 404
 * as a page that does not exist. Tenant-scoped.
 * `?cliente=<id>&dia=YYYY-MM-DD&marcadas=1&marca=<flag>` is bookmarkable (the daily email links here).
 */
export const dynamic = "force-dynamic";

export default async function ShadowPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await connection();
  const scope = await getSessionScope();
  if (!scope || !hasFullAccess(scope)) notFound();
  const sp = await searchParams;
  const clients = await shadowClients(scope.tenantId);
  const asked = first(sp.cliente);
  const client = clients.find((c) => c.id === asked) ?? clients.find((c) => c.mode === "shadow") ?? clients[0] ?? null;
  if (asked && UUID.test(asked) && !clients.some((c) => c.id === asked)) notFound();

  if (!client) return <ShadowReview clients={[]} client={null} day="" turns={[]} summary={null} onlyFlagged={false} flag={null} />;
  const tz = await clientTimeZone(scope.tenantId, client.id);
  const dayParam = first(sp.dia);
  const day = dayParam && DAY.test(dayParam) ? dayParam : localDay(new Date(), tz);
  const { from, to } = dayBounds(day, tz);
  const all = await listShadowTurns({ tenantId: scope.tenantId, clientId: client.id, from, to, limit: 1000 });
  const flagParam = first(sp.marca);
  const flag = (SHADOW_FLAGS as readonly string[]).includes(flagParam ?? "") ? (flagParam as ShadowFlag) : null;
  const onlyFlagged = first(sp.marcadas) === "1";
  const turns = all.filter((t) => (flag ? t.flags.includes(flag) : onlyFlagged ? t.flags.some((f) => f !== "bsuid") : true));
  return <ShadowReview clients={clients} client={client} day={day} turns={turns} summary={summarize(all)} onlyFlagged={onlyFlagged} flag={flag} />;
}
