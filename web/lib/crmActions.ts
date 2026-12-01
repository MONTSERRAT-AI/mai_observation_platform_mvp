"use server";

import { revalidatePath } from "next/cache";
import { resolveClientModuleContext } from "./clientModuleAccess";
import {
  parse,
  CreateNoteInput,
  UpdateNoteInput,
  NoteRefInput,
  CreateTagInput,
  RenameTagInput,
  TagLinkInput,
} from "./crmValidation";
import { NO_PERMISSION } from "./access";
import { canEditNote, canManageTagCatalog, type CrmActor } from "./crmPermissions";
import { createNote, getNoteById, updateNote, softDeleteNote } from "@worker/db/repositories/contactNotes.js";
import { createTag, renameTag, attachTag, detachTag } from "@worker/db/repositories/contactTags.js";
import { getContactTimeline, type TimelineSource, type TimelinePage } from "@worker/db/repositories/contactTimeline.js";
import { isUuid } from "./crmValidation";
import { loadModules, narrowTimelineSources, timelineSourcesFor } from "./ficha/load";
import { fichaViewerFor } from "./ficha/viewer";

/**
 * Operational-CRM write actions (C-3): notes, tasks, tags on a contact. Every action
 * (1) validates strictly via crmValidation (bad input → 422/failure), (2) funnels
 * through the central `crm` module gate (session → canAccessClient → non-default
 * client → crm enabled; deny-by-default), (3) applies the ROLE rules in crmPermissions,
 * and (4) calls a repo that writes the entity + its crm_activity_events audit row in
 * ONE transaction. Everything is tenant + client scoped at the data layer.
 */

export type CrmResult = { ok: true; id?: string } | { ok: false; error: string };

/** Keyset "Load more" for the contact timeline (gated by the crm module + client). */
export async function loadContactTimelineAction(
  clientId: string,
  contactId: string,
  cursor: string | null,
  kinds: TimelineSource[],
): Promise<{ ok: true; page: TimelinePage } | { ok: false }> {
  if (!isUuid(contactId)) return { ok: false };
  const resolved = await resolveClientModuleContext(clientId, "crm", "contacts.view");
  if (!resolved.ok) return { ok: false };
  const { scope, client } = resolved.context;
  // ux-3 D: the same sources the page showed (messages need inbox.view, appointments agenda.view).
  const allowed = timelineSourcesFor(await loadModules(scope.tenantId, client.id), fichaViewerFor(scope, client.id));
  const narrowed = narrowTimelineSources(kinds, allowed);
  if (narrowed.length === 0) return { ok: true, page: { items: [], nextCursor: null } };
  const page = await getContactTimeline(scope.tenantId, client.id, contactId, { cursor: cursor ?? undefined, kinds: narrowed, limit: 15 });
  return { ok: true, page };
}
const GENERIC = "Not found.";
const INVALID = "Invalid input.";
const DENIED = "Not allowed.";

/** The crm module + the permission (contacts.view to read, contacts.edit for every
 *  write). A refused permission inside the login's own business comes back as
 *  `forbidden` so the caller can say so (NO_PERMISSION) instead of "Not found". */
async function gate(
  clientId: string,
  permission: "contacts.view" | "contacts.edit" = "contacts.edit",
): Promise<{ ok: true; tenantId: string; clientId: string; actor: CrmActor } | { ok: false; error: string }> {
  const resolved = await resolveClientModuleContext(clientId, "crm", permission);
  if (!resolved.ok) return { ok: false, error: resolved.forbidden ? NO_PERMISSION : GENERIC };
  const { scope, client } = resolved.context;
  return { ok: true, tenantId: scope.tenantId, clientId: client.id, actor: { userId: scope.userId, permissions: scope.permissions } };
}

function touch(clientId: string, contactId?: string) {
  revalidatePath(`/clients/${clientId}/contacts`);
  if (contactId) revalidatePath(`/clients/${clientId}/contacts/${contactId}`);
}

// ── Notes ──────────────────────────────────────────────────────────────────────
export async function addNoteAction(clientId: string, contactId: string, body: string): Promise<CrmResult> {
  const v = parse(CreateNoteInput, { clientId, contactId, body });
  if (!v.ok) return { ok: false, error: INVALID };
  const g = await gate(clientId);
  if (!g.ok) return { ok: false, error: g.error };
  const row = await createNote({ tenantId: g.tenantId, clientId: g.clientId, contactId, body: v.value.body, createdByUserId: g.actor.userId });
  if (!row) return { ok: false, error: GENERIC };
  touch(g.clientId, contactId);
  return { ok: true, id: row.id };
}

export async function editNoteAction(clientId: string, noteId: string, body: string): Promise<CrmResult> {
  const v = parse(UpdateNoteInput, { clientId, noteId, body });
  if (!v.ok) return { ok: false, error: INVALID };
  const g = await gate(clientId);
  if (!g.ok) return { ok: false, error: g.error };
  const note = await getNoteById(g.tenantId, g.clientId, noteId);
  if (!note) return { ok: false, error: GENERIC };
  if (!canEditNote(g.actor, note)) return { ok: false, error: DENIED };
  const row = await updateNote({ tenantId: g.tenantId, clientId: g.clientId, noteId, body: v.value.body, actorUserId: g.actor.userId });
  if (!row) return { ok: false, error: GENERIC };
  touch(g.clientId, note.contact_id);
  return { ok: true };
}

export async function deleteNoteAction(clientId: string, noteId: string): Promise<CrmResult> {
  const v = parse(NoteRefInput, { clientId, noteId });
  if (!v.ok) return { ok: false, error: INVALID };
  const g = await gate(clientId);
  if (!g.ok) return { ok: false, error: g.error };
  const note = await getNoteById(g.tenantId, g.clientId, noteId);
  if (!note) return { ok: false, error: GENERIC };
  if (!canEditNote(g.actor, note)) return { ok: false, error: DENIED };
  await softDeleteNote({ tenantId: g.tenantId, clientId: g.clientId, noteId, actorUserId: g.actor.userId });
  touch(g.clientId, note.contact_id);
  return { ok: true };
}

// ── Tags ───────────────────────────────────────────────────────────────────────
export async function createTagAction(clientId: string, name: string, color: string): Promise<CrmResult> {
  const v = parse(CreateTagInput, { clientId, name, color });
  if (!v.ok) return { ok: false, error: INVALID };
  const g = await gate(clientId);
  if (!g.ok) return { ok: false, error: g.error };
  if (!canManageTagCatalog(g.actor)) return { ok: false, error: NO_PERMISSION };
  const r = await createTag({ tenantId: g.tenantId, clientId: g.clientId, name: v.value.name, color: v.value.color });
  if (!r.ok) return { ok: false, error: "A tag with that name already exists." };
  touch(g.clientId);
  return { ok: true, id: r.tag.id };
}

export async function renameTagAction(clientId: string, tagId: string, name?: string, color?: string): Promise<CrmResult> {
  const v = parse(RenameTagInput, { clientId, tagId, ...(name !== undefined ? { name } : {}), ...(color !== undefined ? { color } : {}) });
  if (!v.ok) return { ok: false, error: INVALID };
  const g = await gate(clientId);
  if (!g.ok) return { ok: false, error: g.error };
  if (!canManageTagCatalog(g.actor)) return { ok: false, error: NO_PERMISSION };
  const r = await renameTag({ tenantId: g.tenantId, clientId: g.clientId, tagId, name: v.value.name, color: v.value.color });
  if (!r || !r.ok) return { ok: false, error: GENERIC };
  touch(g.clientId);
  return { ok: true };
}

export async function attachTagAction(clientId: string, contactId: string, tagId: string): Promise<CrmResult> {
  const v = parse(TagLinkInput, { clientId, contactId, tagId });
  if (!v.ok) return { ok: false, error: INVALID };
  const g = await gate(clientId);
  if (!g.ok) return { ok: false, error: g.error };
  const r = await attachTag({ tenantId: g.tenantId, clientId: g.clientId, contactId, tagId, actorUserId: g.actor.userId });
  if (!r.ok) return { ok: false, error: GENERIC };
  touch(g.clientId, contactId);
  return { ok: true };
}

export async function detachTagAction(clientId: string, contactId: string, tagId: string): Promise<CrmResult> {
  const v = parse(TagLinkInput, { clientId, contactId, tagId });
  if (!v.ok) return { ok: false, error: INVALID };
  const g = await gate(clientId);
  if (!g.ok) return { ok: false, error: g.error };
  const r = await detachTag({ tenantId: g.tenantId, clientId: g.clientId, contactId, tagId, actorUserId: g.actor.userId });
  if (!r.ok) return { ok: false, error: GENERIC };
  touch(g.clientId, contactId);
  return { ok: true };
}
