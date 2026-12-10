import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** SOURCE CONTRACT for the E-4 SAFE trims (additive; no removals). */
const web = (rel: string): string => readFileSync(fileURLToPath(new URL(`../../web/${rel}`, import.meta.url)), 'utf8');
// saas-3.1: the bot tools' logic lives in src/tools (the routes are thin adapters over it).
const tools = (rel: string): string => readFileSync(fileURLToPath(new URL(`../../src/tools/${rel}`, import.meta.url)), 'utf8');

test('staff_name on every appointment object (projection + all single routes)', () => {
  const api = tools('scheduling/common.ts');
  assert.ok(api.includes('staff_name: staffName'), 'projectAppointment includes staff_name');
  assert.ok(api.includes('export async function projectSingleAppointment'), 'single-appointment projector exists (one staff lookup)');
  for (const t of ['complete', 'no-show']) {
    assert.ok(web(`app/api/scheduling/v1/appointments/[id]/${t}/route.ts`).includes('projectSingleAppointment('), `${t} uses projectSingleAppointment`);
  }
  // saas-3.4-0: confirm's logic lives in src/tools/scheduling/confirm.ts
  assert.ok(tools('scheduling/confirm.ts').includes('projectSingleAppointment(scope, result.value'), 'confirm uses projectSingleAppointment');
  const changes = tools('scheduling/changes.ts');
  assert.equal(changes.match(/projectSingleAppointment\(scope, result\.value/g)?.length, 2, 'cancel + reschedule use projectSingleAppointment');
  const list = tools('scheduling/appointments.ts');
  assert.ok(list.includes('projectSingleAppointment(scope, result.value'), 'create uses projectSingleAppointment');
  assert.ok(list.includes('r.staff_name'), 'list passes the row staff_name (no per-row lookup)');
});

test('appointments list compact=true has the documented fields + is allowlisted', () => {
  assert.ok(/"compact"/.test(web('app/api/scheduling/v1/appointments/route.ts')), 'compact is in ALLOWED_PARAMS');
  const src = tools('scheduling/appointments.ts');
  assert.ok(src.includes('input.compact === "true"'), 'reads compact');
  for (const f of ['id:', 'status:', 'service_name:', 'staff_name:', 'day:', 'date_label:', 'start_label:', 'end_label:', 'time:', 'contact:']) {
    assert.ok(src.includes(f), `compact row has ${f}`);
  }
});

test('price_label on services (additive; raw price kept)', () => {
  const src = tools('scheduling/services.ts');
  assert.ok(src.includes('price: s.effective_price') && src.includes('price_label: priceLabelCOP('), 'raw price kept + price_label added');
});

test('compact CRM contact drops the listed fields, keeps labels', () => {
  const api = tools('crm/contacts.ts');
  assert.ok(api.includes('export function toCompactContact'), 'toCompactContact exists');
  // The compact type must NOT carry the dropped fields.
  const compactType = api.slice(api.indexOf('export interface CompactContact'), api.indexOf('export function toCompactContact'));
  assert.ok(!/owner_user_id/.test(compactType), 'drops owner_user_id');
  assert.ok(!/public_reference/.test(compactType), 'drops next_appointment.public_reference');
  assert.ok(!/created_at_local|created_at:/.test(compactType), 'drops raw created_at pair');
  assert.ok(/start_label/.test(compactType) && /created_at_label/.test(compactType), 'keeps the spoken labels');
  for (const [rel, src] of [['app/api/crm/v1/contacts/[contactId]/route.ts', web('app/api/crm/v1/contacts/[contactId]/route.ts')], ['src/tools/crm/lookup.ts', tools('crm/lookup.ts')]]) {
    assert.ok(src.includes('toCompactContact(contact)') && src.includes('compact'), `${rel} applies compact`);
  }
});
