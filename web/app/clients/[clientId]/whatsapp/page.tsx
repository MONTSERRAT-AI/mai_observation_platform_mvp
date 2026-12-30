import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { PageShell } from "@/components/ui/PageShell";
import { WhatsappConnectionPanel } from "@/components/whatsapp/WhatsappConnectionPanel";
import { resolveWhatsappConnectionAccess } from "@/lib/whatsappConnectionAccess";
import { buildConnectionPageView } from "@worker/connections/whatsapp.js";
import { buildAssistantSwitchView, whoAnswers } from "@worker/assistant/switch.js";
import { getClientById } from "@worker/db/repositories/clients.js";
import { getClientTimezone } from "@worker/db/repositories/pipeline.js";
import { isClientModuleEnabled } from "@worker/db/repositories/clientModules.js";
import { can, getSessionScope } from "@/lib/access";

/**
 * saas-2.4 — /clients/{id}/whatsapp — «Conexión de WhatsApp» (Ajustes).
 *
 * The connection belongs to the client: its Dueño sees status, number, quality, health and any
 * «requiere atención» with the reason. MAI staff additionally see the manual form (token, WABA id,
 * number id), the six checks, the test send and the token's last four. Every other role: 404.
 * The view is built on the server for the viewer, so the Dueño's payload never holds staff fields.
 * MAI_SUPPORT_WHATSAPP (digits, optional) is the number the Dueño's «Escribir al equipo de MAI» opens.
 * saas-2.6: MAI staff also get «Quién responde el WhatsApp» (n8n / sombra / MAI) and its history; it is
 * built only for staff, so the Dueño's payload never holds it.
 */
export default async function WhatsappConnectionPage({ params }: { params: Promise<{ clientId: string }> }) {
  await connection();
  const { clientId } = await params;
  const access = await resolveWhatsappConnectionAccess(clientId, { staffOnly: false });
  if (!access.ok) {
    if (access.status === 401) redirect("/login");
    notFound();
  }
  const scope = await getSessionScope();
  const staffViewer = access.ctx.viewer === "staff";
  const [view, timeZone, inbox, assistant, answeredBy] = await Promise.all([
    buildConnectionPageView(access.ctx.tenantId, clientId, access.ctx.viewer),
    getClientTimezone(access.ctx.tenantId, clientId),
    isClientModuleEnabled(access.ctx.tenantId, clientId, "inbox"),
    staffViewer
      ? getClientById({ tenantId: access.ctx.tenantId, clientId }).then((c) => buildAssistantSwitchView(access.ctx.tenantId, clientId, c?.name ?? "este cliente"))
      : Promise.resolve(null),
    // saas-ES: the Dueño reads who really answers their customers (a bot, or their team from the Inbox).
    staffViewer ? Promise.resolve("bot" as const) : whoAnswers(access.ctx.tenantId, clientId),
  ]);
  const support = /^[1-9]\d{7,14}$/.test(process.env.MAI_SUPPORT_WHATSAPP ?? "") ? process.env.MAI_SUPPORT_WHATSAPP! : null;
  const inboxHref = inbox && scope && can(scope, "inbox.view", clientId) ? `/clients/${clientId}/inbox` : null;
  const staff = view.viewer === "staff";
  return (
    <main className="flex min-h-0 w-full flex-1 flex-col gap-[var(--content-pad)]">
      <PageShell grow={false}>
        <div className="flex flex-col gap-1 px-3 py-2.5 sm:px-4">
          <h1 className="u-page-title text-[17px] font-semibold tracking-[-0.02em] text-foreground">Conexión de WhatsApp</h1>
          <p className="text-[0.8125rem] text-muted">
            {staff
              ? "Conecta el número del negocio y compruébalo antes de que MAI atienda por él."
              : answeredBy === "team"
                ? "El número de WhatsApp de tu negocio: los mensajes de tus clientes llegan al Inbox de MAI."
                : "El número por el que MAI atiende a tus clientes."}
          </p>
        </div>
      </PageShell>
      <div className="w-full">
        <WhatsappConnectionPanel clientId={clientId} timeZone={timeZone} initial={view} support={support} inboxHref={inboxHref} assistant={assistant} answeredBy={answeredBy} />
      </div>
    </main>
  );
}
