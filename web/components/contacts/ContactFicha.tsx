"use client";

import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import type { PersonFichaView } from "@/lib/ficha/model";
import type { ContactEditPayload } from "@/lib/contactPanel";
import { PersonFicha } from "@/components/ficha/PersonFicha";
import type { FichaIntent } from "@/components/ficha/sections";
import { ContactEditForm } from "@/components/contacts/form/ContactEditForm";
import { usePersonFichaActions } from "./usePersonFichaActions";

/**
 * CONTACTOS → the selected person's ficha (ux-3), docked beside the list (FichaDock, ux-4 A)
 * from 768px up, full screen on a phone. It is the shared «Desde Contactos» ficha — every section, Citas
 * and Notas as sections (no tabs) — built on the SERVER for this viewer (lib/ficha/load
 * loadPersonFicha), so a field the viewer may not see never reaches this component.
 *
 * Selection is `?c=` (a navigation), so closing is a navigation too. «Editar contacto» (and
 * «Registrar» on Mensajería) swaps the ficha for the ONE contact editor in the same lane.
 */
export function ContactFicha({
  view,
  edit,
  closeHref,
  selectHref,
  openEdit = false,
}: {
  view: PersonFichaView;
  /** The editor's payload (contacts.edit only); null = no editor. */
  edit: ContactEditPayload | null;
  /** The list without `?c=`. */
  closeHref: string;
  /** The list with another contact selected — `__CONTACT__` stands for its id (after a merge
   *  folded this one into the other). */
  selectHref: string;
  /** `?edit=1`: open straight into the editor (the list's «+ Agregar número»). */
  openEdit?: boolean;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(openEdit && edit !== null);
  const contactId = view.identity.contactId ?? "";

  const local = useCallback(
    (i: FichaIntent) => {
      if ((i.type === "edit_contact" || i.type === "consent") && edit) {
        setEditing(true);
        return true;
      }
      return false;
    },
    [edit],
  );
  const refresh = useCallback(() => router.refresh(), [router]);
  const onGone = useCallback(
    (survivor: string | null) => router.push(survivor ? selectHref.replace("__CONTACT__", survivor) : closeHref, { scroll: false }),
    [router, selectHref, closeHref],
  );
  const { onIntent, message } = usePersonFichaActions({ clientId: view.clientId, contactId, refresh, local, onGone });

  if (editing && edit)
    return (
      <ContactEditForm
        placement="lane"
        clientId={view.clientId}
        initial={edit.initial}
        fieldDefs={edit.fieldDefs}
        tags={edit.tags}
        tagCatalogue={edit.tagCatalogue}
        notes={edit.notes}
        canDelete={edit.canDelete}
        canManageTagCatalog={edit.canManageTagCatalog}
        onClose={() => {
          setEditing(false);
          router.refresh();
        }}
      />
    );

  return (
    <PersonFicha
      view={view}
      presentation="docked"
      onClose={() => router.push(closeHref, { scroll: false })}
      onIntent={onIntent}
      message={message}
    />
  );
}
