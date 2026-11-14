/**
 * PURE authorization decisions for operational-CRM actions (no server/DB imports —
 * unit-testable). The server actions still resolve the REAL session scope + client
 * access + `crm` module gate + the action's permission first (contacts.edit for every
 * write); this only encodes the record-level rules on top of an already authorized user.
 *
 * They read PERMISSIONS (web/lib/permissions/catalog.ts), never role names:
 *  - contacts.manage_others → edit ANY note (the agency holds it);
 *  - without it, notes: edit/delete only their OWN note (any CRM editor may create);
 *  - contacts.tags → create/rename tags in the catalogue (any CRM editor may attach/detach
 *    existing tags to a contact).
 */

export interface CrmActor {
  userId: string;
  /** The actor's permission keys on THIS client (already client-authorized). */
  permissions: ReadonlySet<string>;
}

export function isFullAccess(actor: CrmActor): boolean {
  return actor.permissions.has("contacts.manage_others");
}

export function canEditNote(actor: CrmActor, note: { created_by_user_id: string | null }): boolean {
  return isFullAccess(actor) || note.created_by_user_id === actor.userId;
}

export function canManageTagCatalog(actor: CrmActor): boolean {
  return actor.permissions.has("contacts.tags");
}
