import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { CreateNoteInput, CreateTagInput, parse } from '../../web/lib/crmValidation.js';

/**
 * Pure strict validators for the CRM actions — no coercion, unknown keys rejected.
 * Recovered from PR #2 (C-3), adapted: the ChangeStageInput case was removed — stage
 * validation lives in C-2's contactActionValidation now, not crmValidation.
 */
const UUID = '5f0c3d54-1234-4abc-9def-0123456789ab';

test('note: valid passes; empty/whitespace body + unknown keys rejected', () => {
  assert.ok(parse(CreateNoteInput, { clientId: UUID, contactId: UUID, body: 'hi' }).ok);
  assert.equal(parse(CreateNoteInput, { clientId: UUID, contactId: UUID, body: '   ' }).ok, false, 'blank body');
  assert.equal(parse(CreateNoteInput, { clientId: UUID, contactId: UUID, body: 'hi', extra: 1 }).ok, false, 'unknown key');
  assert.equal(parse(CreateNoteInput, { clientId: 'not-a-uuid', contactId: UUID, body: 'hi' }).ok, false, 'bad uuid');
});

// §5 retired Tareas — CreateTaskInput no longer exists, so there is nothing to validate here.

test('tag: color enum enforced', () => {
  assert.ok(parse(CreateTagInput, { clientId: UUID, name: 'VIP', color: 'amber' }).ok);
  assert.equal(parse(CreateTagInput, { clientId: UUID, name: 'VIP', color: 'chartreuse' }).ok, false);
});
