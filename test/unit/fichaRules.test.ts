import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  fichaHref,
  identityLine,
  NO_CONVERSATION_REASON,
  isRawChannelId,
  PERSON_SECTION_ORDER,
  personInitials,
  personTitle,
  quickActions,
  saleSteps,
  staffInitialsOf,
  timeInStage,
} from '../../web/lib/ficha/rules.js';
import { fichaDate, fichaDay, fichaDuration, fichaSpan, fichaTimeRange } from '../../web/lib/ficha/format.js';
import { forceLongText, forceNoConversation, forceNoOrigin, forceUsernameOnly, SETTER_NO_MONEY_VIEWER, SETTER_VIEWER } from '../../web/lib/ficha/reviewVariants.js';
import { NOW, TZ, personRaw } from './support/fichaFixtures.js';

/** ux-2 — the ficha system's pure rules (docs/ux/ficha-system.md). */

test('identity: a raw channel id is never a title nor the identity line', () => {
  assert.ok(isRawChannelId('CO.STGC1A2B3C4D'));
  assert.ok(!isRawChannelId('+573001234567'));
  assert.deepEqual(personTitle({ name: 'CO.STGC1A2B3C4D', whatsappUsername: null }), { name: 'Sin nombre', placeholder: true });
  assert.deepEqual(personTitle({ name: '+57 300 123 4567', whatsappUsername: null }), { name: 'Sin nombre', placeholder: true }, 'a phone is never the title');
  assert.deepEqual(personTitle({ name: '.', whatsappUsername: 'vale.r' }), { name: '@vale.r', placeholder: false });
  assert.deepEqual(personTitle({ name: 'Laura Gómez', whatsappUsername: 'laura' }), { name: 'Laura Gómez', placeholder: false });
  assert.equal(identityLine({ phoneDisplay: 'CO.STGC1', whatsappUsername: null, email: null, title: 'Sin nombre' }), null);
});

test('identity line: phone, else @usuario (not repeated under an @ title), else email', () => {
  assert.equal(identityLine({ phoneDisplay: '+57 300 1234567', whatsappUsername: 'laura', email: 'l@x.co', title: 'Laura' }), '+57 300 1234567');
  assert.equal(identityLine({ phoneDisplay: null, whatsappUsername: 'laura', email: 'l@x.co', title: 'Laura' }), '@laura');
  assert.equal(identityLine({ phoneDisplay: null, whatsappUsername: 'laura', email: 'l@x.co', title: '@laura' }), 'l@x.co');
  assert.equal(identityLine({ phoneDisplay: null, whatsappUsername: 'laura', email: null, title: '@laura' }), null);
});

test('initials: two letters from a name, one from a handle, # for a number, ? for nobody', () => {
  assert.equal(personInitials('Laura Gómez Ruiz', false, true), 'LR');
  assert.equal(personInitials('@vale.r', false, false), 'V');
  assert.equal(personInitials('Sin nombre', true, true), '#');
  assert.equal(personInitials('Sin nombre', true, false), '?');
  assert.equal(staffInitialsOf('ana maría lópez'), 'AM');
});

test('quick actions: Conversación (always first), Agendar, Abrir ficha completa — MAI never calls', () => {
  const all = quickActions({ clientId: 'c1', contactId: 'p1', canOpenInbox: true, conversationId: 'v1', canBook: true, canOpenRecord: true });
  assert.deepEqual(all.map((a) => a.label), ['Conversación', 'Agendar', 'Abrir ficha completa']);
  assert.deepEqual(all.map((a) => a.href), ['/clients/c1/inbox?c=v1', '/clients/c1/scheduling/agenda?book=p1', '/clients/c1/contacts/p1']);
  assert.deepEqual(all.map((a) => a.disabledReason), [null, null, null]);
  for (const a of all) assert.ok(a.name.toLocaleLowerCase('es').includes(a.label.toLocaleLowerCase('es')), `${a.key}: the full name contains the visible label (label in name)`);
  assert.ok(!all.some((a) => /llamar|tel:/i.test(`${a.label} ${a.name} ${a.href}`)), 'no call action');
  assert.equal('call' in fichaHref, false, 'no tel: link builder');
  // No conversation yet: still first, disabled, with the reason as the tooltip.
  const none = quickActions({ clientId: 'c1', contactId: 'p1', canOpenInbox: true, conversationId: null, canBook: true, canOpenRecord: true });
  assert.deepEqual(none.map((a) => a.key), ['conversation', 'book', 'record']);
  assert.equal(none[0].href, null);
  assert.equal(none[0].disabledReason, 'Esta persona aún no ha escrito por WhatsApp');
  assert.equal(NO_CONVERSATION_REASON, 'Esta persona aún no ha escrito por WhatsApp');
  // A viewer who can't open the Inbox gets no Conversación at all (not a false reason).
  const noInbox = quickActions({ clientId: 'c1', contactId: 'p1', canOpenInbox: false, conversationId: 'v1', canBook: false, canOpenRecord: true });
  assert.deepEqual(noInbox.map((a) => a.key), ['record']);
});

test('review variant: «sin conversación» drops the thread and its messages only', () => {
  const raw = personRaw();
  const v = forceNoConversation(raw);
  assert.equal(v.conversationId, null);
  assert.deepEqual(v.messages, []);
  assert.equal(v.contact.name, raw.contact.name);
  assert.notEqual(raw.conversationId, null, 'the original is untouched');
});

test('context decides the ORDER of the sections, never which component draws them', () => {
  assert.deepEqual(PERSON_SECTION_ORDER.inbox, ['next', 'sale', 'notes', 'tags', 'technical'], '«Detalles técnicos» is agency-only (build.ts)');
  assert.deepEqual(PERSON_SECTION_ORDER.pipeline, ['sale', 'messages', 'next']);
  assert.equal(PERSON_SECTION_ORDER.pipeline[0], 'sale', 'Pipeline: the sale first');
  assert.ok(PERSON_SECTION_ORDER.contactos.length >= 9, 'Contactos: the full ficha');
});

test('sale progress: done / skipped / current / lost / todo, and time in stage for open sales', () => {
  const stamps = { lead: '2025-03-01T12:00:00Z', qualified: null, booked: '2025-03-07T12:00:00Z', attended: null, paid: null };
  assert.deepEqual(saleSteps('booked', 'open', stamps, NOW).map((s) => s.state), ['done', 'skipped', 'current', 'todo', 'todo']);
  assert.deepEqual(saleSteps('booked', 'lost', stamps, NOW).map((s) => s.state), ['done', 'skipped', 'lost', 'todo', 'todo']);
  const won = { ...stamps, attended: '2025-03-08T12:00:00Z', paid: '2025-03-08T13:00:00Z' };
  assert.deepEqual(saleSteps('paid', 'won', won, NOW).map((s) => s.state), ['done', 'skipped', 'done', 'done', 'done']);
  assert.equal(timeInStage('booked', 'open', stamps.booked, NOW), '3 d en Reservó');
  assert.equal(timeInStage('booked', 'lost', stamps.booked, NOW), null);
});

test('dates: site timezone, Spanish short names, year only when not this year', () => {
  assert.equal(fichaDay('2025-03-13T15:00:00Z', TZ, NOW), 'Jue 13 mar');
  assert.equal(fichaDay('2024-12-31T15:00:00Z', TZ, NOW), 'Mar 31 dic 2024');
  assert.equal(fichaDate('2025-03-01T15:00:00Z', TZ, NOW), '1 mar');
  assert.equal(fichaTimeRange('2025-03-13T15:00:00Z', '2025-03-13T15:45:00Z', TZ), '10:00 – 10:45');
  assert.equal(fichaDuration(90), '1 h 30 min');
  assert.equal(fichaDuration(45), '45 min');
  assert.equal(fichaSpan('2025-03-09T15:00:00Z', NOW), '1 d');
});

test('links between screens carry the business and open the exact record', () => {
  assert.equal(fichaHref.appointment('c1', 'a1', '2025-03-13'), '/clients/c1/scheduling/agenda?date=2025-03-13&appt=a1');
  assert.equal(fichaHref.sale('c1', 'o1'), '/clients/c1/pipeline?opp=o1');
  assert.equal(fichaHref.conversation('c1', 'v1'), '/clients/c1/inbox?c=v1');
});

test('review variants change a COPY, and the no-money viewer is Recepción minus payments.view only', () => {
  const raw = personRaw();
  const before = JSON.stringify(raw);
  const handle = forceUsernameOnly(raw);
  assert.equal(handle.contact.phoneE164, null);
  assert.equal(handle.contact.name, null);
  assert.ok(handle.contact.whatsappUsername);
  assert.ok(forceLongText(raw).contact.name!.length > 50);
  assert.equal(forceNoOrigin(raw).contact.origin.kind, null);
  assert.equal(JSON.stringify(raw), before, 'the source is untouched');
  assert.ok(SETTER_VIEWER.perms.has('payments.view'), 'the default Recepción role does see payments');
  assert.ok(!SETTER_NO_MONEY_VIEWER.perms.has('payments.view'));
  assert.deepEqual([...SETTER_VIEWER.perms].filter((k) => !SETTER_NO_MONEY_VIEWER.perms.has(k)), ['payments.view']);
});
