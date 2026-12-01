"use client";

import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import type { PersonFichaView } from "@/lib/ficha/model";
import type { ContactEditPayload } from "@/lib/contactPanel";
import { PersonRecord } from "@/components/ficha/PersonRecord";
import type { FichaIntent } from "@/components/ficha/sections";
import { ContactEditForm } from "@/components/contacts/form/ContactEditForm";
import { ContactTimeline, type TimelineItemView } from "./ContactTimeline";
import { OriginAssignForm } from "./OriginAssignForm";
import { usePersonFichaActions } from "./usePersonFichaActions";

/**
 * The full contact page (ux-3 D): the shared ficha laid out for a page (components/ficha/
 * PersonRecord) — same header, chips, sections and actions as everywhere, built on the server for
 * this viewer. This host only provides what a page has and a drawer does not: the timeline
 * («Actividad»), the origin editor for an unclassified origin, and the contact editor.
 */
export function ContactRecordPage({
  view,
  edit,
  listHref,
  timeline,
  origin,
}: {
  view: PersonFichaView;
  edit: ContactEditPayload | null;
  /** Back to the list (after a delete, or a merge that folded this contact into another). */
  listHref: string;
  timeline: { items: TimelineItemView[]; cursor: string | null; appointmentTimezones: Record<string, string> } | null;
  /** Only for campaigns.manage AND an unset/unknown/import origin. */
  origin: { campaigns: Array<{ id: string; name: string }> } | null;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const contactId = view.identity.contactId ?? "";
  const refresh = useCallback(() => router.refresh(), [router]);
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
  const onGone = useCallback(
    (survivor: string | null) => router.push(survivor ? `/clients/${view.clientId}/contacts/${survivor}` : listHref),
    [router, view.clientId, listHref],
  );
  const { onIntent, message } = usePersonFichaActions({ clientId: view.clientId, contactId, refresh, local, onGone });

  return (
    <>
      <PersonRecord
        view={view}
        onIntent={onIntent}
        message={message}
        slots={{
          activity: timeline ? (
            <ContactTimeline
              bare
              clientId={view.clientId}
              contactId={contactId}
              initialItems={timeline.items}
              initialCursor={timeline.cursor}
              appointmentTimezones={timeline.appointmentTimezones}
            />
          ) : undefined,
          originEditor: origin ? <OriginAssignForm clientId={view.clientId} contactId={contactId} campaigns={origin.campaigns} onSaved={refresh} /> : undefined,
        }}
      />
      {editing && edit ? (
        <ContactEditForm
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
      ) : null}
    </>
  );
}
