import { notFound } from "next/navigation";
import { connection } from "next/server";
import type { Metadata } from "next";
import { isStagingEnv } from "@worker/egress.js";
import { query } from "@worker/db/client.js";
import { listClientsForTenant } from "@worker/db/repositories/clients.js";
import { getAccessScope, hasFullAccess } from "@/lib/access";
import { isUuid } from "@/lib/clientModuleValidation";
import { loadFichaReview } from "@/lib/ficha/review";
import { FichaReview } from "@/components/ficha/review/FichaReview";

export const metadata: Metadata = { title: "Revisión de fichas · M_AI" };

/**
 * /dev/fichas — the ux-2 REVIEW PAGE: the new ficha system drawn with real data, one ficha per
 * context plus the cases that break layouts. Nothing in production uses these fichas yet.
 *
 * Two gates, both required, both a 404 (the page does not exist for anyone else):
 *   1. the environment — staging (src/egress.ts isStagingEnv) or a local dev server; never the
 *      production deployment;
 *   2. the viewer — an AGENCY user (tenant owner/admin, hasFullAccess). Business members never.
 * It only READS, scoped to the viewer's tenant; every button on it is inert.
 */
export default async function FichaReviewPage({ searchParams }: { searchParams: Promise<{ client?: string }> }) {
  await connection();
  if (!(isStagingEnv() || process.env.NODE_ENV !== "production")) notFound();
  const scope = await getAccessScope();
  if (!hasFullAccess(scope)) notFound();

  const sp = await searchParams;
  const clients = await listClientsForTenant(scope.tenantId);
  if (clients.length === 0) notFound();
  // Default: the business with the most contacts (where the cases are likeliest to exist).
  let client = sp.client && isUuid(sp.client) ? clients.find((c) => c.id === sp.client) : undefined;
  if (!client) {
    const r = await query<{ client_id: string }>(
      `SELECT client_id FROM contacts WHERE tenant_id = $1 GROUP BY client_id ORDER BY count(*) DESC LIMIT 1`,
      [scope.tenantId],
    );
    client = clients.find((c) => c.id === r.rows[0]?.client_id) ?? clients[0];
  }

  const data = await loadFichaReview(scope.tenantId, client.id, client.name, scope.userId, new Date());
  return <FichaReview data={data} clients={clients.map((c) => ({ id: c.id, name: c.name }))} />;
}
