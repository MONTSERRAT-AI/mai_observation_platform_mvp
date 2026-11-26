"use client";

import { useCallback, useState } from "react";
import { addNoteAction, attachTagAction, detachTagAction } from "@/lib/crmActions";
import { deleteContactAction, dismissCandidateAction, mergeContactsAction } from "@/lib/contactActions";
import type { FichaIntent } from "@/components/ficha/sections";

/**
 * The REAL actions behind a person's ficha (ux-3). The ficha components only report intents; this
 * hook runs the existing server actions for them — each action re-checks its own permission on
 * the server (crmActions: contacts.edit; merge / dismiss / delete: contacts.delete), so a button
 * the builder showed by mistake would still be refused.
 *
 * After a write the caller refreshes (the server rebuilds the view with fresh data). A refused or
 * failed action becomes the ficha's status line, and the intent resolves `false` so a section
 * keeps what the person typed.
 */
export function usePersonFichaActions(opts: {
  clientId: string;
  contactId: string;
  /** Re-run the screen's loaders (router.refresh, or the Inbox panel's own reload). */
  refresh: () => void;
  /** Intents the screen handles itself (edit, consent, the sale…). Return true when handled. */
  local?: (i: FichaIntent) => boolean;
  /** After a delete, or after a merge that folded THIS contact into the other one. */
  onGone?: (survivorId: string | null) => void;
}) {
  const { clientId, contactId, refresh, local, onGone } = opts;
  const [message, setMessage] = useState<{ tone: "neutral" | "warn"; text: string } | null>(null);

  const onIntent = useCallback(
    async (i: FichaIntent): Promise<boolean> => {
      if (local?.(i)) return true;
      setMessage(null);
      let r: { ok: boolean; error?: string };
      let survivor: string | null | undefined;
      switch (i.type) {
        case "add_note":
          r = await addNoteAction(clientId, contactId, i.body);
          break;
        case "add_tag":
          r = await attachTagAction(clientId, contactId, i.tagId);
          break;
        case "remove_tag":
          r = await detachTagAction(clientId, contactId, i.tagId);
          break;
        case "merge":
          r = await mergeContactsAction(clientId, i.keepId, i.duplicateId);
          if (i.duplicateId === contactId) survivor = i.keepId;
          break;
        case "dismiss_duplicate":
          r = await dismissCandidateAction(clientId, i.candidateId);
          break;
        case "delete_contact":
          r = await deleteContactAction(clientId, contactId);
          survivor = null;
          break;
        default:
          return true;
      }
      if (!r.ok) {
        setMessage({ tone: "warn", text: spanishError(r.error) });
        return false;
      }
      if (survivor !== undefined && onGone) onGone(survivor);
      else refresh();
      return true;
    },
    [clientId, contactId, refresh, local, onGone],
  );

  return { onIntent, message, setMessage };
}

/** The server actions answer some refusals with an English token; the ficha speaks Spanish. */
function spanishError(error: string | undefined): string {
  if (!error || /^(Not found|Invalid input|Not allowed)\.?$/i.test(error)) return "No se pudo guardar. Recarga la página e inténtalo otra vez.";
  return error;
}
