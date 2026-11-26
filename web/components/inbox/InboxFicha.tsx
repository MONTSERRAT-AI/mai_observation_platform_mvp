"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import type { InboxFichaResponse } from "@/lib/ficha/model";
import { PersonFicha, UnlinkedPersonFicha } from "@/components/ficha/PersonFicha";
import { FichaShell } from "@/components/ficha/FichaShell";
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

  return (
    <FichaShell
      label="Ficha del cliente"
      presentation="embedded"
      onClose={onClose}
      header={
        state.status === "error" ? (
          <p className="pr-9 text-[0.9375rem] font-semibold">Ficha del cliente</p>
        ) : (
          <div className="flex items-center gap-3 pr-9" aria-busy="true" aria-label="Cargando la ficha">
            <span className="size-10 shrink-0 animate-pulse rounded-full bg-chip motion-reduce:animate-none" />
            <span className="h-4 w-1/2 animate-pulse rounded bg-chip motion-reduce:animate-none" />
          </div>
        )
      }
    >
      {state.status === "error" ? (
        <div className="px-5 py-4">
          <p className="text-[0.8125rem] text-muted">No se pudieron cargar los datos del contacto.</p>
          <button
            type="button"
            onClick={() => void load()}
            className="u-focus mt-2 inline-flex h-9 items-center rounded-lg border border-line-strong px-3 text-[0.8125rem] font-medium text-foreground hover:bg-subtle"
          >
            Reintentar
          </button>
        </div>
      ) : (
        <div className="px-5 py-4">
          <span className="block h-20 animate-pulse rounded-lg bg-chip motion-reduce:animate-none" />
        </div>
      )}
    </FichaShell>
  );
}
