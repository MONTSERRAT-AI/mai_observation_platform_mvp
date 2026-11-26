"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import type { InboxFichaResponse } from "@/lib/ficha/model";
import { PersonFicha, PersonFichaLoading, UnlinkedPersonFicha } from "@/components/ficha/PersonFicha";
import { usePersonFichaActions } from "@/components/contacts/usePersonFichaActions";
import { linkConversationContactAction } from "@/lib/inboxContactActions";

/**
 * INBOX → «Ficha del cliente» (ux-3 B): the shared «Desde Inbox» person ficha — Próxima cita,
 * Venta, Notas, Etiquetas, the same header as everywhere, no footer (the quick actions cover it).
 *
 * The data comes from the session-authed, client-scoped route, which BUILDS the view for this
 * viewer on the server: contact details only with contacts.view, the sale only with pipeline.view,
 * the raw channel id only for agency users. Notes and tags use the real actions; each write
 * reloads the ficha from the server.
 *
 * It fills the column (xl) or the drawer (md–xl, full screen on a phone) the workspace gives it.
 */
export function InboxFicha({ clientId, conversationId, onClose }: { clientId: string; conversationId: string; onClose?: () => void }) {
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; data?: InboxFichaResponse }>({ status: "loading" });
  const [linking, startLink] = useTransition();
  const [linkErr, setLinkErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/inbox/${clientId}/conversations/${conversationId}/contact`, { cache: "no-store" });
      if (!res.ok) {
        setState({ status: "error" });
        return;
      }
      setState({ status: "ready", data: (await res.json()) as InboxFichaResponse });
    } catch {
      setState({ status: "error" });
    }
  }, [clientId, conversationId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- setState is async (post-fetch), not a sync cascade
    void load();
  }, [load]);

  const data = state.data;
  const contactId = data?.kind === "person" ? (data.view.identity.contactId ?? "") : "";
  const refresh = useCallback(() => void load(), [load]);
  const { onIntent, message } = usePersonFichaActions({ clientId, contactId, refresh });

  if (state.status === "ready" && data?.kind === "person")
    return <PersonFicha view={data.view} presentation="embedded" onClose={onClose} onIntent={onIntent} message={message} />;

  if (state.status === "ready" && data?.kind === "unlinked")
    return (
      <UnlinkedPersonFicha
        identity={data.identity}
        technical={data.technical}
        canLink={data.canLink}
        linking={linking}
        error={linkErr}
        onClose={onClose}
        onLink={() => {
          setLinkErr(null);
          startLink(async () => {
            const r = await linkConversationContactAction(clientId, conversationId);
            if (!r.ok) setLinkErr(r.error);
            else await load();
          });
        }}
      />
    );

  return <PersonFichaLoading onClose={onClose} error={state.status === "error"} onRetry={() => void load()} />;
}
