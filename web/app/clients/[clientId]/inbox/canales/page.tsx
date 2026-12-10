import { connection } from "next/server";
import { ChannelsOverview } from "@/components/inbox/ChannelsOverview";
import { requireClientModulePage } from "@/lib/clientModuleAccess";
import { can } from "@/lib/access";
import { listChannelAccounts } from "@worker/db/repositories/inboxChannels.js";
import { channelAvailability } from "@worker/inboxChannels/meta.js";

/**
 * Inbox › «Canales»: a read-only view of the channels this business has connected. Connecting or
 * disconnecting stays in Ajustes › Conexión de WhatsApp (one place to connect); this page only
 * reads the same accounts the Inbox already uses.
 */
export default async function ChannelsPage({ params }: { params: Promise<{ clientId: string }> }) {
  await connection();
  const { clientId } = await params;
  const { scope } = await requireClientModulePage(clientId, "inbox", "inbox.view");
  return (
    <ChannelsOverview
      clientId={clientId}
      accounts={await listChannelAccounts(scope.tenantId, clientId)}
      availability={channelAvailability()}
      canManage={can(scope, "inbox.channels.manage", clientId)}
    />
  );
}
