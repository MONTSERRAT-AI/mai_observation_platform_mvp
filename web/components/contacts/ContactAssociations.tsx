"use client";

import { Panel } from "@/components/ui/primitives";
import { CRM_COPY } from "@/lib/contactLabels";
import { IconCalendar, IconInternal, SectionHeading } from "./form/formPrimitives";
import type { AppointmentSummary, TagView } from "@/lib/contactShared";
import { AppointmentsSection } from "./shared/AppointmentsSection";
import { TagsSection } from "./shared/TagsSection";

/**
 * The record's RIGHT rail (C-4): next/upcoming/past appointments and tags — assembled from
 * the SHARED sections (so the inbox panel renders the same pieces). Every action respects
 * the module + access gates server-side. (§5 retired Tareas — the tasks section is gone.)
 *
 * The two PRIMARY actions that used to sit on top of this rail now live in the record's
 * compact header, so each appears exactly once per page. The rail is purely
 * associations; the appointment actions inside AppointmentsSection are unchanged.
 */
export function ContactAssociations({
  clientId,
  contactId,
  appointments,
  tags,
  tagCatalogue,
  canManageTags,
  schedulingEnabled,
  onChanged,
}: {
  clientId: string;
  contactId: string;
  appointments: AppointmentSummary;
  tags: TagView[];
  tagCatalogue: TagView[];
  canManageTags: boolean;
  /** Accepted for the caller's convenience but no longer rendered here: the
   *  conversation shortcut moved to the record header (one per page). */
  mostRecentConversationId: string | null;
  schedulingEnabled: boolean;
  onChanged?: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      {schedulingEnabled ? (
        <Panel className="shadow-[var(--shadow-card)]">
          <div className="flex flex-col gap-3 p-3">
            <SectionHeading title={CRM_COPY.headings.appointments} icon={<IconCalendar />} />
            <AppointmentsSection clientId={clientId} appointments={appointments} onChanged={onChanged} showHistory returnContactId={contactId} />
          </div>
        </Panel>
      ) : null}

      <Panel className="shadow-[var(--shadow-card)]">
        <div className="flex flex-col gap-3 p-3">
          <SectionHeading title={CRM_COPY.headings.tags} icon={<IconInternal />} />
          <TagsSection
            clientId={clientId}
            contactId={contactId}
            tags={tags}
            catalogue={tagCatalogue}
            canManageCatalog={canManageTags}
            onChanged={onChanged}
          />
        </div>
      </Panel>
    </div>
  );
}
