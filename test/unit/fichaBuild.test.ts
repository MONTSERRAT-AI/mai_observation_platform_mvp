import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildAppointmentFicha, buildPersonFicha, originChipView, type FichaViewer } from '../../web/lib/ficha/build.js';
import { AGENCY_PERMISSIONS, SYSTEM_ROLE_PERMISSIONS } from '../../web/lib/permissions/catalog.js';
import { AGENCY_VIEWER, PROFESSIONAL_VIEWER, SETTER_NO_MONEY_VIEWER, SETTER_VIEWER } from '../../web/lib/ficha/reviewVariants.js';
import { NOW, appointmentRaw, hoursFromNow, personRaw } from './support/fichaFixtures.js';

/**
 * ux-2 — every permission rule of the ficha system lives in lib/ficha/build.ts. These pin each one
 * to the rule the screens already enforce today (the builder moves rules; it never invents them).
 */

const viewer = (perms: Iterable<string>, extra: Partial<FichaViewer> = {}): FichaViewer => ({
  perms: new Set(perms) as FichaViewer['perms'],
  isAgency: false,
  isProfessional: false,
  ...extra,
});

test('person: the identity header never shows a raw id, and its chips are the shared ones', () => {
  const v = buildPersonFicha(personRaw(), SETTER_VIEWER, 'contactos', NOW);
  assert.equal(v.identity.name, 'Laura Gómez');
  assert.equal(v.identity.identityLine, '+57 300 1234567');
  assert.equal(v.identity.clientType?.label, 'Recurrente');
  assert.equal(v.identity.origin?.label, 'Anuncio');
  assert.equal(v.identity.origin?.detail, 'Promo corte');
  assert.ok(!JSON.stringify(v).includes('CO.STGC'), 'a business member never receives the channel id');
  const agency = buildPersonFicha(personRaw(), AGENCY_VIEWER, 'contactos', NOW);
  assert.ok(agency.technical?.some((t) => t.value === 'CO.STGC1A2B3C4D'), 'the agency finds it under «Detalles técnicos»');
});

test('person: quick actions in order, each gated like its screen', () => {
  assert.deepEqual(buildPersonFicha(personRaw(), SETTER_VIEWER, 'inbox', NOW).actions.map((a) => a.key), ['conversation', 'book', 'record']);
  // No WhatsApp thread (a booking-page contact): Conversación stays first, disabled, with the reason.
  const noThread = buildPersonFicha({ ...personRaw(), conversationId: null, messages: [] }, SETTER_VIEWER, 'contactos', NOW).actions;
  assert.deepEqual(noThread.map((a) => [a.key, a.href === null]), [['conversation', true], ['book', false], ['record', false]]);
  assert.equal(noThread[0].disabledReason, 'Esta persona aún no ha escrito por WhatsApp');
  // No inbox.view → no Conversación and no messages.
  const noInbox = viewer([...SYSTEM_ROLE_PERMISSIONS.setter].filter((k) => k !== 'inbox.view'));
  const v = buildPersonFicha(personRaw(), noInbox, 'pipeline', NOW);
  assert.deepEqual(v.actions.map((a) => a.key), ['book', 'record']);
  assert.equal(v.messages, null);
  // A module that is off hides its door even with the permission.
  const raw = personRaw();
  raw.modules.scheduling = false;
  const off = buildPersonFicha(raw, SETTER_VIEWER, 'contactos', NOW);
  assert.ok(!off.actions.some((a) => a.key === 'book'));
  assert.equal(off.next, null);
  assert.equal(off.visits, null);
});

test('person: a professional login sees no contact points and no Inbox/CRM doors (the Agenda rule)', () => {
  const v = buildPersonFicha(personRaw(), PROFESSIONAL_VIEWER, 'agenda', NOW);
  assert.equal(v.identity.identityLine, null);
  assert.deepEqual(v.actions.map((a) => a.key), ['book']);
  assert.equal(v.notes, null, 'no contacts.view');
  assert.equal(v.sale, null, 'no pipeline.view');
});

test('money: the sale payment only with payments.view; nothing else changes', () => {
  const withMoney = buildPersonFicha(personRaw(), SETTER_VIEWER, 'pipeline', NOW);
  const noMoney = buildPersonFicha(personRaw(), SETTER_NO_MONEY_VIEWER, 'pipeline', NOW);
  assert.deepEqual(withMoney.sale?.payment, { amount: '$45.000', method: 'Efectivo' });
  assert.equal(noMoney.sale?.payment, null);
  assert.deepEqual({ ...noMoney, sale: { ...noMoney.sale, payment: null } }, { ...withMoney, sale: { ...withMoney.sale, payment: null } });
});

test('origin needs campaigns.view (the contacts-list rule); sale actions need pipeline.edit', () => {
  const noCampaigns = viewer([...SYSTEM_ROLE_PERMISSIONS.setter].filter((k) => k !== 'campaigns.view'));
  assert.equal(buildPersonFicha(personRaw(), noCampaigns, 'inbox', NOW).identity.origin, null);
  const readOnly = viewer([...SYSTEM_ROLE_PERMISSIONS.setter].filter((k) => k !== 'pipeline.edit'));
  assert.deepEqual(buildPersonFicha(personRaw(), readOnly, 'pipeline', NOW).sale?.actions, { qualify: false, unqualify: false, lose: false, reopen: false });
  assert.equal(buildPersonFicha(personRaw(), SETTER_VIEWER, 'pipeline', NOW).sale?.actions.lose, true);
});

test('person sections: next appointment with the professional photo, visits, last two messages, business data in Spanish labels', () => {
  const v = buildPersonFicha(personRaw(), SETTER_VIEWER, 'contactos', NOW);
  assert.equal(v.next?.id, 'a-next');
  assert.equal(v.next?.staff?.photoUrl, 'https://cdn.example.com/juan.jpg');
  assert.equal(v.next?.staff?.initials, 'JP');
  assert.match(v.next!.href!, /\/clients\/c1\/scheduling\/agenda\?date=\d{4}-\d{2}-\d{2}&appt=a-next$/);
  assert.deepEqual({ a: v.visits?.attended, n: v.visits?.noShows }, { a: 1, n: 1 });
  assert.deepEqual(v.messages?.items.map((m) => m.text), ['Sí, a las 10:00.', 'Perfecto']);
  assert.deepEqual(v.businessData, [{ label: 'Barbero preferido', value: 'Ana' }], 'empty fields are skipped');
  assert.equal(v.consent?.actionLabel, 'Registrar');
  assert.equal(originChipView({ kind: 'organic_whatsapp', adName: null, adHeadline: null, adIsTest: null, campaignName: null }).title, 'Origen: WhatsApp orgánico', 'never «WhatsApp · WhatsApp»');
});

test('appointment: state control first; cancel and no-show only in the overflow, each with a confirmation', () => {
  const v = buildAppointmentFicha(appointmentRaw(), SETTER_VIEWER, NOW);
  assert.deepEqual(v.stateOptions?.map((o) => [o.key, o.disabled]), [['scheduled', false], ['confirmed', false], ['completed', true]], 'completar waits for the start');
  assert.equal(v.primary?.label, 'Confirmar cita');
  assert.deepEqual(v.overflow.map((o) => o.label), ['Cancelar cita', 'Marcar inasistencia']);
  for (const o of v.overflow) assert.ok(o.confirm.title.startsWith('¿') && o.confirm.confirmLabel === o.label);
  assert.equal(v.subtitle, 'Laura Gómez');
  assert.equal(v.rows.service.price, '$45.000', 'list price as the Agenda shows it today (agenda.view)');
  assert.ok(v.person?.actions.some((a) => a.key === 'conversation'), 'the WhatsApp conversation is one click away');
});

test('appointment: the time-passed notice, the payment lock said once, and Cobro only with payments.view', () => {
  const passed = buildAppointmentFicha(appointmentRaw({ startAt: hoursFromNow(-3), endAt: hoursFromNow(-2) }), AGENCY_VIEWER, NOW);
  assert.equal(passed.notice?.text, 'Sin cerrar: ya terminó y nadie marcó qué pasó. No cuenta como atendida ni como próxima hasta que la cierres.');
  assert.deepEqual(passed.notice?.actions, ['completed', 'no_show'], 'Completar y cobrar · Inasistencia inline');
  assert.equal(passed.notice?.completeLabel, 'Completar y cobrar');
  assert.equal(passed.statusLabel, 'Sin cerrar', 'D3: the header says «Sin cerrar»; the row keeps its status');
  assert.equal(passed.status, 'scheduled');
  assert.equal(passed.unclosed, true);
  const paid = appointmentRaw({ status: 'completed', startAt: hoursFromNow(-3), endAt: hoursFromNow(-2), paymentLocked: true }, { state: 'recorded', total: '45000.00', method: 'Efectivo', recordedByMe: false, paidAt: hoursFromNow(-2) });
  const owner = buildAppointmentFicha(paid, { perms: AGENCY_PERMISSIONS, isAgency: true, isProfessional: false }, NOW);
  assert.equal(owner.rows.service.editable, false);
  assert.equal(owner.rows.staff.editable, false);
  assert.match(owner.rows.lockedHint!, /anúlalo/);
  assert.deepEqual([owner.payment?.stateLabel, owner.payment?.total], ['Cobro registrado', '$45.000']);
  assert.equal(owner.primary?.key, 'book_again');
  assert.equal(owner.overflow.length, 0, 'a completed appointment has no cancel/no-show');
  assert.equal(buildAppointmentFicha(paid, SETTER_NO_MONEY_VIEWER, NOW).payment, null);
  assert.ok(owner.technical?.some((t) => t.value === 'R-123'));
  assert.equal(buildAppointmentFicha(paid, SETTER_VIEWER, NOW).technical, null);
});

test('appointment: a professional login acts on its appointment but never sees the phone or changes the professional', () => {
  const v = buildAppointmentFicha(appointmentRaw(), PROFESSIONAL_VIEWER, NOW);
  assert.equal(v.person?.identity.identityLine, null);
  assert.equal(v.rows.staff.editable, false);
  assert.ok(!v.person?.actions.some((a) => a.key === 'conversation'));
  assert.ok(!JSON.stringify(v).includes('tel:'), 'MAI does not call');
  const walkIn = buildAppointmentFicha({ ...appointmentRaw({ contactId: null, origin: 'walk_in' }), person: null }, SETTER_VIEWER, NOW);
  assert.equal(walkIn.guestLabel, 'Atención sin cita');
  assert.equal(walkIn.rows.bookedVia, 'Atención sin cita');
});

test('appointment footer: the decided mapping, one primary per state', () => {
  const owner: FichaViewer = { perms: AGENCY_PERMISSIONS, isAgency: true, isProfessional: false };
  const noCharge = viewer([...AGENCY_PERMISSIONS].filter((k) => k !== 'payments.record'));
  const past = { startAt: hoursFromNow(-3), endAt: hoursFromNow(-2) };
  const foot = (raw: ReturnType<typeof appointmentRaw>, v: FichaViewer = owner) => {
    const p = buildAppointmentFicha(raw, v, NOW).primary;
    return p ? [p.key, p.label, Boolean(p.disabled)] : null;
  };
  // Sin confirmar, still ahead → «Confirmar cita».
  assert.deepEqual(foot(appointmentRaw()), ['confirm', 'Confirmar cita', false]);
  // Confirmada → «Completar y cobrar» (the single complete + charge operation); before the start it waits.
  assert.deepEqual(foot(appointmentRaw({ status: 'confirmed', ...past })), ['complete', 'Completar y cobrar', false]);
  assert.deepEqual(foot(appointmentRaw({ status: 'confirmed' })), ['complete', 'Completar y cobrar', true]);
  // Its time has passed, still unconfirmed → «Completar y cobrar» too.
  assert.deepEqual(foot(appointmentRaw(past)), ['complete', 'Completar y cobrar', false]);
  // Without payments.record nobody can charge: the same action only completes.
  assert.deepEqual(foot(appointmentRaw({ status: 'confirmed', ...past }), noCharge), ['complete', 'Marcar completada', false]);
  // Completada with no payment → «Registrar cobro»; completada and paid → «Reservar de nuevo».
  const pending = { state: 'pending' as const, total: null, method: null, recordedByMe: null, paidAt: null };
  assert.deepEqual(foot(appointmentRaw({ status: 'completed', ...past }, pending)), ['charge', 'Registrar cobro', false]);
  const paid = { state: 'recorded' as const, total: '45000.00', method: 'Efectivo', recordedByMe: true, paidAt: hoursFromNow(-2) };
  assert.deepEqual(foot(appointmentRaw({ status: 'completed', paymentLocked: true, ...past }, paid)), ['book_again', 'Reservar de nuevo', false]);
  // Without the right to act on it, no primary on a live appointment.
  assert.equal(foot(appointmentRaw({ canModify: false })), null);
});
