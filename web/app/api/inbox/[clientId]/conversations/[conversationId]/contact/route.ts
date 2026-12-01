import { resolveInboxAccess } from "@/lib/inboxData";
import { can } from "@/lib/access";
import { getConversationForClient } from "@worker/db/repositories/handoff.js";
import { isUuid } from "@/lib/clientModuleValidation";
import { loadPersonFicha, unlinkedIdentity } from "@/lib/ficha/load";
import { fichaViewerFor } from "@/lib/ficha/viewer";
import type { InboxFichaResponse } from "@/lib/ficha/model";

/**
 * GET /api/inbox/[clientId]/conversations/[conversationId]/contact
 *
 * The Inbox «Ficha del cliente» (ux-3 B): the shared «Desde Inbox» person ficha, BUILT on the
 * server for the login's real scope (lib/ficha/load loadPersonFicha), so what comes back is
 * exactly what this viewer may see:
 *
 *   - the person's identity from the CONTACT (stored name, @usuario, stored phone formatted for
 *     reading) — never the conversation reference as identity;
 *   - contact details (notes, tags, client type, origin, business data, the full record) only
 *     with `contacts.view` and the CRM module — the key that gates «la ficha» in the permission
 *     catalog. Inbox access alone (inbox.view) gives the name and the phone the conversation
 *     already shows, nothing more (ux-2 audit gap 2);
 *   - the sale with `pipeline.view` (its amount with `payments.view`); Próxima cita with
 *     `agenda.view`; the raw channel id only to agency users, under «Detalles técnicos».
 *
 * A conversation that isn't this client's is a 404 (indistinguishable from missing). One with no
 * linked contact — or a contact outside this client — returns the unlinked identity and whether
 * this viewer may link one (inbox.reply, as the action requires).
 */
export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ clientId: string; conversationId: string }> },
): Promise<Response> {
  const { clientId, conversationId } = await params;
  const id = decodeURIComponent(conversationId);
  if (!isUuid(id)) return Response.json({ error: "not_found" }, { status: 404 });

  const access = await resolveInboxAccess(clientId);
  if (!access.ok) return Response.json({ error: "forbidden" }, { status: access.status });

  const conversation = await getConversationForClient(access.scope.tenantId, clientId, id);
  if (!conversation) return Response.json({ error: "not_found" }, { status: 404 });

  const viewer = fichaViewerFor(access.scope, clientId);
  const view = conversation.contact_id
    ? await loadPersonFicha(access.scope.tenantId, clientId, conversation.contact_id, viewer, "inbox", { conversationId: conversation.id })
    : null;

  const body: InboxFichaResponse = view
    ? { kind: "person", view }
    : {
        kind: "unlinked",
        clientId,
        identity: unlinkedIdentity({ conversationId: conversation.id, conversationRef: conversation.conversation_ref }),
        canLink: can(access.scope, "inbox.reply", clientId),
        technical: viewer.isAgency ? [{ label: "ID del canal", value: conversation.conversation_ref }] : null,
      };
  return Response.json(body);
}
