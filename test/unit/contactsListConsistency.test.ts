import { strict as assert } from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { test } from 'node:test';
import { identityLine, personInitials, personTitle } from '../../web/lib/ficha/rules.js';
import { formatInternational } from '../../web/lib/phone.js';
import { clientTypeView } from '../../web/lib/ficha/build.js';

/**
 * ux-4 D — the contacts list speaks the ficha's language: the phone through the shared formatter
 * (or «@usuario», never a raw id), the shared avatar, the shared client-type and origin chips in
 * sentence case, the ficha's visits wording, and the usual professional with the shared label.
 * Columns, sorting, filters and paging are untouched.
 */
const web = (rel: string) => readFileSync(new URL(`../../web/${rel}`, import.meta.url), 'utf8');
const table = web('components/contacts/ContactsTable.tsx');

test('the phone is formatted for reading, else @usuario; never the raw E.164 or a channel id', () => {
  assert.equal(formatInternational('+573001234567'), '+57 300 1234567');
  assert.ok(table.includes('{formatInternational(c.phone_e164) || c.phone_e164}'), 'desktop column');
  assert.ok(table.includes('identityLine({ phoneDisplay: c.phone_e164 ? formatInternational(c.phone_e164) || null : null'), 'phone-width rows');
  assert.equal(/u-mono[^"]*">\s*\{c\.phone_e164\}/.test(table), false, 'no raw mono phone');
  const t = personTitle({ name: null, whatsappUsername: 'laura.g' });
  assert.equal(t.name, '@laura.g');
  assert.equal(identityLine({ phoneDisplay: null, whatsappUsername: 'laura.g', email: null, title: t.name }), null, '«@usuario» is not repeated under an @ name');
  assert.equal(personTitle({ name: 'CO.STGA1B2C3D4E', whatsappUsername: null }).name, 'Sin nombre', 'a channel id is never the name');
});

test('the shared avatar, chips and professional label; the old ALL-CAPS chip and avatar are gone', () => {
  assert.ok(table.includes('<PersonAvatar initials={avatarInitials(c)} seed={c.id}'), 'the shared avatar, seeded by the contact');
  assert.ok(table.includes('<ClientTypeChip clientType={clientTypeView(c.customer_type)} />'), 'the shared client-type chip');
  assert.ok(table.includes('<OriginChip chip={chip} />'), 'the shared origin chip');
  assert.ok(table.includes('<StaffLabel staff={staffView(c.usual_staff_name, c.usual_staff_photo_url, c.usual_staff_id)!} />'), 'the usual professional with photo');
  assert.equal(existsSync(new URL('../../web/components/contacts/ContactAvatar.tsx', import.meta.url)), false, 'ContactAvatar deleted');
  assert.equal(web('components/ui/primitives.tsx').includes('export function CustomerTypeChip'), false, 'CustomerTypeChip deleted');
  assert.deepEqual(['sin_visitas', 'cliente', 'recurrente', 'inactivo'].map((k) => clientTypeView(k as never).label), ['Sin visitas', 'Cliente', 'Recurrente', 'Inactivo'], 'sentence case');
  assert.equal(personInitials('Laura Gómez', false, true), 'LG');
});

test('the ficha\'s wording: «Aún sin visitas» / «N veces», «Última visita», inasistencias, «Profesional habitual»', () => {
  assert.ok(table.includes('"Aún sin visitas"') && table.includes('`${c.visit_count} ${c.visit_count === 1 ? "vez" : "veces"}`'));
  assert.ok(table.includes('Última visita {formatDayMonthEs(c.last_visit_at)}'));
  assert.ok(table.includes('{c.no_show_count === 1 ? "inasistencia" : "inasistencias"}'));
  assert.ok(table.includes('barbero: "Profesional habitual"'));
});

test('columns, sorting, filters and paging are untouched', () => {
  for (const kept of ['<span role="columnheader" className={HEAD_CELL}>Nombre</span>', '<span role="columnheader" className={HEAD_CELL}>Teléfono</span>', 'aria-sort={sort === "visits" ? "descending" : undefined}', 'hrefWith({ sort: sort === "visits" ? undefined : "visits", page: undefined })', 'optionalColumns.map((k) =>']) {
    assert.ok(table.includes(kept), kept);
  }
});
