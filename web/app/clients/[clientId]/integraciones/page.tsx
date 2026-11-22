import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { PageShell } from "@/components/ui/PageShell";
import { WhatsappMetaSettings } from "@/components/outbound/WhatsappMetaSettings";
import { WA_META_COPY } from "@/lib/outbound/labels";
import { resolveOutboundAccess } from "@/lib/outboundApi";
import { getClientTimezone } from "@worker/db/repositories/pipeline.js";

/**
 * WA-1 — /clients/{id}/integraciones — «Integraciones» (Ajustes). Today one card: «WhatsApp (Meta)»,
 * the read-only template connection the «Mensaje de WhatsApp» step reads from.
 *
 * Gate = resolveOutboundAccess, the one every /api/outbound/… route (including the connection API)
 * uses: the agency or the client's Dueño (`automations.outbound.manage`), never the default client.
 * A refusal is a real 404 (401 → /login); every API call re-checks it.
 */
export default async function ClientIntegrationsPage({ params }: { params: Promise<{ clientId: string }> }) {
  await connection();
  const { clientId } = await params;
  const access = await resolveOutboundAccess(clientId);
  if (!access.ok) {
    if (access.status === 401) redirect("/login");
    notFound();
  }
  const timeZone = await getClientTimezone(access.ctx.tenantId, clientId);
  return (
    <main className="flex min-h-0 w-full flex-1 flex-col gap-[var(--content-pad)]">
      <PageShell grow={false}>
        <div className="flex flex-col gap-1 px-3 py-2.5 sm:px-4">
          <h1 className="u-page-title text-[17px] font-semibold tracking-[-0.02em] text-foreground">{WA_META_COPY.settingsTitle}</h1>
          <p className="text-[0.8125rem] text-muted">{WA_META_COPY.settingsSummary}</p>
        </div>
      </PageShell>
      <div className="w-full max-w-3xl">
        <WhatsappMetaSettings clientId={clientId} timeZone={timeZone} />
      </div>
    </main>
  );
}
