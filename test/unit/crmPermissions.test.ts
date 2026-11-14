import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  canEditNote,
  canManageTagCatalog,
  type CrmActor,
} from '../../web/lib/crmPermissions.js';
import { AGENCY_PERMISSIONS, SYSTEM_ROLE_PERMISSIONS } from '../../web/lib/permissions/catalog.js';

/**
 * Pure role rules for CRM actions. Recovered from PR #2 (C-3), adapted: canChangeOwner/
 * canChangeStage were removed — owner/stage changes go through C-2's contactActions
 * (owner/admin gated there), not crmPermissions.
 */
// The rules read PERMISSIONS (contacts.manage_others, contacts.tags) — each actor is its
// role's permission set, exactly as getAccessScope resolves it.
const owner: CrmActor = { userId: 'u-owner', permissions: AGENCY_PERMISSIONS };
const admin: CrmActor = { userId: 'u-admin', permissions: AGENCY_PERMISSIONS };
// Limited members (Recepción / Profesional) keep the narrow rules.
const memberA: CrmActor = { userId: 'u-a', permissions: SYSTEM_ROLE_PERMISSIONS.setter };
const memberB: CrmActor = { userId: 'u-b', permissions: SYSTEM_ROLE_PERMISSIONS.staff };
// MF-1 item 5: a Client Owner has FULL CRM control inside their client.
const clientOwner: CrmActor = { userId: 'u-co', permissions: SYSTEM_ROLE_PERMISSIONS.owner };

test('notes: author edits own; another member cannot; owner/admin can', () => {
  const note = { created_by_user_id: 'u-a' };
  assert.equal(canEditNote(memberA, note), true, 'author');
  assert.equal(canEditNote(memberB, note), false, 'other member');
  assert.equal(canEditNote(owner, note), true);
  assert.equal(canEditNote(admin, note), true);
});

// §5 retired Tareas — canManageTask / resolveAssignee are gone, so there are no task-permission cases.

test('tag catalogue: full-access (agency + Client Owner) only', () => {
  assert.equal(canManageTagCatalog(owner), true);
  assert.equal(canManageTagCatalog(admin), true);
  assert.equal(canManageTagCatalog(clientOwner), true, 'Client Owner manages the catalogue');
  assert.equal(canManageTagCatalog(memberA), false, 'setter cannot');
  assert.equal(canManageTagCatalog(memberB), false, 'staff cannot');
});

test('MF-1 item 5: a Client Owner has FULL CRM control inside their client', () => {
  const foreignNote = { created_by_user_id: 'someone-else' };
  assert.equal(canEditNote(clientOwner, foreignNote), true, 'edits any note');
  // A limited member is unchanged: still only their own note.
  assert.equal(canEditNote(memberA, foreignNote), false, 'setter still limited to own note');
});
