import { strict as assert } from 'node:assert';
import { test, after, afterEach } from 'node:test';
import { dom } from './support/dom.js';
import { buildPersonFicha, type FichaViewer, type PersonRaw } from '../../web/lib/ficha/build.js';
import { SYSTEM_ROLE_PERMISSIONS, type PermissionKey } from '../../web/lib/permissions/catalog.js';
import { AGENCY_VIEWER, PROFESSIONAL_VIEWER, SETTER_VIEWER } from '../../web/lib/ficha/reviewVariants.js';
import { fichaViewerFor } from '../../web/lib/ficha/viewer.js';
import { NOW, hoursFromNow, personRaw } from './support/fichaFixtures.js';
import type { FichaIntent } from '../../web/components/ficha/sections.js';

/**
 * ux-3 — the rolled-out person fichas, PER ROLE: which sections, quick actions, footer buttons and
 * «Más acciones» items each login gets. The server side of the same matrix (what fields come back)
 * is test/integration/fichaPermissions.test.ts.
 */
const d = await dom();
const { PersonFicha } = await import('../../web/components/ficha/PersonFicha.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const OWNER: FichaViewer = { perms: SYSTEM_ROLE_PERMISSIONS.owner, isAgency: false, isProfessional: false };
const CUSTOM: FichaViewer = { perms: new Set<PermissionKey>(['contacts.view', 'contacts.edit']), isAgency: false, isProfessional: false };
const ROLES: Array<[string, FichaViewer]> = [
  ['agencia', AGENCY_VIEWER],
  ['Dueño', OWNER],
  ['Recepción (Setter)', SETTER_VIEWER],
  ['Profesional', PROFESSIONAL_VIEWER],
  ['rol personalizado «Solo contactos»', CUSTOM],
];

function raw(): PersonRaw {
  const r = personRaw();
  r.tagCatalogue = [...r.tags, { id: 't2', name: 'Referido', color: 'blue' }];
  r.duplicates = [{ candidateId: 'd1', keepId: 'p1', duplicateId: 'p2', otherName: 'Laura G.' }];
  r.contact.origin.campaignId = 'camp1';
  r.campaignsModule = true;
  return r;
}

const sections = () => d.all('[data-ficha-section]').map((s) => s.getAttribute('data-ficha-section'));
const actions = () => d.all('[data-quick-action]').map((a) => a.getAttribute('data-quick-action'));
const footerButtons = () => d.all('[data-ficha-footer] button').map((b) => b.getAttribute('aria-label') ?? d.textOf(b));

const EXPECT: Record<string, { sections: string[]; actions: string[]; footer: string[] }> = {
  agencia: {
    sections: ['next', 'visits', 'sale', 'messages', 'appointments', 'notes', 'tags', 'business-data', 'consent', 'technical'],
    actions: ['conversation', 'book', 'record'],
    footer: ['Más acciones', 'Editar contacto'],
  },
  Dueño: {
    sections: ['next', 'visits', 'sale', 'messages', 'appointments', 'notes', 'tags', 'business-data', 'consent'],
    actions: ['conversation', 'book', 'record'],
    footer: ['Editar contacto'],
  },
  'Recepción (Setter)': {
    sections: ['next', 'visits', 'sale', 'messages', 'appointments', 'notes', 'tags', 'business-data', 'consent'],
    actions: ['conversation', 'book', 'record'],
    footer: ['Editar contacto'],
  },
  Profesional: { sections: ['next', 'visits', 'appointments'], actions: ['book'], footer: [] },
  'rol personalizado «Solo contactos»': {
    sections: ['notes', 'tags', 'business-data', 'consent'],
    actions: ['record'],
    footer: ['Editar contacto'],
  },
};

for (const [label, viewer] of ROLES) {
  test(`Contactos ficha, ${label}: sections, quick actions and footer`, async () => {
    await d.render(d.h(PersonFicha, { view: buildPersonFicha(raw(), viewer, 'contactos', NOW), presentation: 'embedded' }));
    const e = EXPECT[label];
    assert.deepEqual(sections(), e.sections, 'sections, in the Contactos order, no tabs');
    assert.equal(document.querySelector('[role="tablist"]'), null, 'Citas and Notas are sections, not tabs');
    assert.deepEqual(actions(), e.actions, 'quick actions');
    assert.deepEqual(footerButtons(), e.footer, 'footer');
    const html = document.body.innerHTML;
    assert.ok(!/tel:|Llamar/.test(html), 'MAI does not call');
    if (label !== 'agencia') assert.ok(!html.includes('CO.STGC'), 'no raw channel id for a business login');
    if (label === 'Profesional') assert.ok(!html.includes('+57'), 'no phone for a professional');
    if (label === 'rol personalizado «Solo contactos»') {
      assert.equal(document.querySelector('[data-ficha-chip="origin"]'), null, 'no origin without campaigns.view');
      assert.ok(!html.includes('45.000'), 'no money');
    }
  });
}

test('Contactos ficha, agency: «Más acciones» — merge (asks first), not the same person, delete (asks first)', async () => {
  const got: FichaIntent[] = [];
  await d.render(d.h(PersonFicha, { view: buildPersonFicha(raw(), AGENCY_VIEWER, 'contactos', NOW), presentation: 'embedded', onIntent: (i: FichaIntent) => void got.push(i) }));
  await d.click(d.getButton('Más acciones'));
  assert.deepEqual(d.all('[role="menuitem"]').map((m) => d.textOf(m)), ['Fusionar con Laura G.', 'No es la misma persona que Laura G.', 'Eliminar contacto']);
  await d.click(d.all('[role="menuitem"]')[2]);
  assert.equal(got.length, 0, 'delete waits for the confirmation');
  const dialog = document.querySelector('[role="alertdialog"]')!;
  assert.match(d.textOf(dialog), /¿Eliminar este contacto\?/);
  assert.equal(document.activeElement?.textContent, 'Volver', '«Volver» is focused first');
  await d.click(d.getButton('Eliminar contacto', dialog));
  assert.deepEqual(got, [{ type: 'delete_contact' }]);
  await d.click(d.getButton('Más acciones'));
  await d.click(d.all('[role="menuitem"]')[1]);
  assert.deepEqual(got[1], { type: 'dismiss_duplicate', candidateId: 'd1' }, 'dismissing needs no confirmation');
});

test('Contactos ficha: the origin chip and the sale link through to their screens; each appointment opens itself', async () => {
  await d.render(d.h(PersonFicha, { view: buildPersonFicha(raw(), SETTER_VIEWER, 'contactos', NOW), presentation: 'embedded' }));
  const origin = document.querySelector<HTMLAnchorElement>('a[data-ficha-chip="origin"]');
  assert.equal(origin?.getAttribute('href'), '/clients/c1/campaigns/camp1', 'an ad origin opens its campaign');
  assert.equal(document.querySelector('[data-ficha-section="sale"] a')?.getAttribute('href'), '/clients/c1/pipeline?opp=o1');
  const appts = d.all<HTMLAnchorElement>('[data-ficha-section="next"] a[aria-label^="Abrir la cita"], [data-ficha-section="appointments"] a');
  assert.ok(appts.length >= 2);
  for (const a of appts) assert.match(a.getAttribute('href') ?? '', /scheduling\/agenda\?date=\d{4}-\d{2}-\d{2}&appt=a-/, 'the appointment itself, not just the day');
  // Without a campaign the chip leads to the contacts who came the same way.
  const r = raw();
  r.contact.origin = { kind: 'organic_whatsapp', adName: null, adHeadline: null, adIsTest: null, campaignName: null, campaignId: null };
  await d.cleanup();
  await d.render(d.h(PersonFicha, { view: buildPersonFicha(r, SETTER_VIEWER, 'contactos', NOW), presentation: 'embedded' }));
  assert.equal(document.querySelector('a[data-ficha-chip="origin"]')?.getAttribute('href'), '/clients/c1/contacts?origin=organico');
  // An origin that was never classified draws no chip (no invented «Desconocido»).
  r.contact.origin.kind = null;
  await d.cleanup();
  await d.render(d.h(PersonFicha, { view: buildPersonFicha(r, SETTER_VIEWER, 'contactos', NOW), presentation: 'embedded' }));
  assert.equal(document.querySelector('[data-ficha-chip="origin"]'), null);
});

test('Etiquetas: «Agregar etiqueta» offers the business\'s other tags; × takes one off (real intents)', async () => {
  const got: FichaIntent[] = [];
  await d.render(d.h(PersonFicha, { view: buildPersonFicha(raw(), SETTER_VIEWER, 'contactos', NOW), presentation: 'embedded', onIntent: (i: FichaIntent) => void got.push(i) }));
  await d.click(d.getButton('Agregar etiqueta'));
  const picker = document.querySelector('[data-ficha-tag-picker]')!;
  assert.deepEqual(d.all('button', picker).map((b) => b.getAttribute('aria-label')), ['Agregar la etiqueta Referido'], 'only the tags not on the person');
  await d.click(d.getButton(/Referido/, picker));
  await d.click(d.getButton(/Quitar la etiqueta VIP|×/));
  assert.deepEqual(got, [{ type: 'add_tag', tagId: 't2' }, { type: 'remove_tag', tagId: 't1' }]);
});

test('Notas: a refused save keeps what was typed and shows why', async () => {
  const view = buildPersonFicha(raw(), SETTER_VIEWER, 'contactos', NOW);
  await d.render(d.h(PersonFicha, { view, presentation: 'embedded', onIntent: async () => false, message: { tone: 'warn', text: 'Ya no tienes permiso para hacer esto.' } }));
  await d.click(d.getButton('Agregar nota'));
  await d.type(document.querySelector('#ficha-note'), 'Llamar el lunes');
  await d.click(d.getButton('Guardar nota'));
  await d.flush();
  assert.equal(document.querySelector<HTMLTextAreaElement>('#ficha-note')?.value, 'Llamar el lunes');
  assert.equal(d.textOf(document.querySelector('[data-ficha-message]')), 'Ya no tienes permiso para hacer esto.');
});

test('fichaViewerFor: the login\'s scope → the ficha viewer (nothing outside its business)', () => {
  const perms = new Set<PermissionKey>(['contacts.view']);
  assert.deepEqual(fichaViewerFor({ memberClientId: null, schedulingStaffId: null, permissions: perms }, 'c1'), { perms, isAgency: true, isProfessional: false });
  assert.equal(fichaViewerFor({ memberClientId: 'c2', schedulingStaffId: null, permissions: perms }, 'c1').perms.size, 0, 'another business: no permissions at all');
  assert.equal(fichaViewerFor({ memberClientId: 'c1', schedulingStaffId: 's1', permissions: perms }, 'c1').isProfessional, true);
});

// ── ux-3 B: Inbox «Ficha del cliente» ─────────────────────────────────────────────────

const INBOX_ONLY: FichaViewer = { perms: new Set<PermissionKey>(['inbox.view', 'inbox.reply']), isAgency: false, isProfessional: false };
const INBOX_EXPECT: Array<[string, FichaViewer, string[], string[]]> = [
  ['agencia', AGENCY_VIEWER, ['next', 'sale', 'notes', 'tags', 'technical'], ['conversation', 'book', 'record']],
  ['Dueño', OWNER, ['next', 'sale', 'notes', 'tags'], ['conversation', 'book', 'record']],
  ['Recepción (Setter)', SETTER_VIEWER, ['next', 'sale', 'notes', 'tags'], ['conversation', 'book', 'record']],
  ['rol personalizado «Solo conversaciones»', INBOX_ONLY, [], ['conversation']],
];
for (const [label, viewer, secs, acts] of INBOX_EXPECT) {
  test(`Inbox ficha, ${label}: Próxima cita, Venta, Notas, Etiquetas — no footer`, async () => {
    await d.render(d.h(PersonFicha, { view: buildPersonFicha(raw(), viewer, 'inbox', NOW), presentation: 'embedded', onClose: () => {} }));
    assert.deepEqual(sections(), secs);
    assert.deepEqual(actions(), acts);
    assert.equal(document.querySelector('[data-ficha-footer]'), null, 'no footer: the quick actions cover it');
    assert.ok(!/tel:|Llamar/.test(document.body.innerHTML));
    if (label !== 'agencia') assert.ok(!document.body.innerHTML.includes('CO.STGC'));
  });
}

test('Inbox, unlinked conversation: same header, «Vincular contacto» only for who may link; «Detalles técnicos» for the agency', async () => {
  const { UnlinkedPersonFicha } = await import('../../web/components/ficha/PersonFicha.js');
  const identity = { contactId: null, name: 'Sin nombre', nameIsPlaceholder: true, identityLine: '+57 310 9998877', initials: '#', avatarSeed: 'cv1', clientType: null, origin: null };
  let linked = 0;
  await d.render(d.h(UnlinkedPersonFicha, { identity, technical: null, canLink: true, onLink: () => void linked++ }));
  assert.equal(d.textOf(document.querySelector('[data-ficha-identity-line]')), '+57 310 9998877');
  await d.click(d.getButton('Vincular contacto'));
  assert.equal(linked, 1);
  assert.equal(document.querySelector('[data-ficha-section="technical"]'), null);
  await d.cleanup();
  await d.render(d.h(UnlinkedPersonFicha, { identity: { ...identity, identityLine: null }, technical: [{ label: 'ID del canal', value: 'CO.STGC5555AAAA' }], canLink: false }));
  assert.equal(d.findButton('Vincular contacto'), null, 'no link button without inbox.reply');
  assert.ok(document.querySelector('[data-ficha-section="technical"]'), 'the id lives under «Detalles técnicos»');
  assert.equal(document.querySelector('[data-ficha-identity-line]'), null, 'never as the identity line');
});

// ── ux-3 C: Pipeline sale drawer ─────────────────────────────────────────────────────

function leadRaw(): PersonRaw {
  const r = raw();
  r.sale = { ...r.sale!, stage: 'lead', status: 'open', stamps: { lead: r.sale!.stamps.lead, qualified: null, booked: null, attended: null, paid: null }, payment: null };
  return r;
}
const PIPE_READER: FichaViewer = { perms: new Set<PermissionKey>(['contacts.view', 'pipeline.view']), isAgency: false, isProfessional: false };
const PIPELINE_EXPECT: Array<[string, FichaViewer, string[], string[]]> = [
  ['agencia', AGENCY_VIEWER, ['sale', 'messages', 'next'], ['Marcar perdida', 'Calificar']],
  ['Dueño', OWNER, ['sale', 'messages', 'next'], ['Marcar perdida', 'Calificar']],
  ['Recepción (Setter)', SETTER_VIEWER, ['sale', 'messages', 'next'], ['Marcar perdida', 'Calificar']],
  ['rol personalizado «Pipeline lectura»', PIPE_READER, ['sale'], []],
];
for (const [label, viewer, secs, footer] of PIPELINE_EXPECT) {
  test(`Pipeline drawer, ${label}: Venta first; Calificar / Marcar perdida only with pipeline.edit`, async () => {
    await d.render(d.h(PersonFicha, { view: buildPersonFicha(leadRaw(), viewer, 'pipeline', NOW), presentation: 'embedded', onClose: () => {} }));
    assert.deepEqual(sections(), secs);
    assert.deepEqual(footerButtons(), footer);
    assert.equal(document.querySelector('[data-ficha-section="sale"] a'), null, 'no «Abrir venta» inside the sale');
    const progress = document.querySelector('[data-sale-progress]')!;
    assert.equal(progress.querySelectorAll('li').length, 5, 'the compact horizontal progress');
    assert.match(d.textOf(document.querySelector('[data-ficha-section="sale"]')), /d en Lead/, 'time in stage');
    assert.equal(d.all('[data-origin-chip]').length, viewer === PIPE_READER ? 0 : 1, 'ONE origin chip (no «WhatsApp · WhatsApp»)');
  });
}

test('Pipeline drawer: a lost sale keeps its stage marker and offers «Reabrir venta» in «Más acciones»', async () => {
  const r = raw();
  r.sale = { ...r.sale!, stage: 'qualified', status: 'lost', lostReason: 'precio', closedAt: hoursFromNow(-48), stamps: { ...r.sale!.stamps, qualified: hoursFromNow(-72), booked: null }, payment: null, reopenWindowDays: 30 };
  const got: FichaIntent[] = [];
  await d.render(d.h(PersonFicha, { view: buildPersonFicha(r, SETTER_VIEWER, 'pipeline', NOW), presentation: 'embedded', onIntent: (i: FichaIntent) => void got.push(i) }));
  assert.deepEqual(d.all('[data-step-state]').map((s) => s.getAttribute('data-step-state')), ['done', 'lost', 'todo', 'todo', 'todo']);
  assert.match(d.textOf(document.querySelector('[data-ficha-section="sale"]')), /Perdida/);
  await d.click(d.getButton('Más acciones'));
  await d.click(d.all('[role="menuitem"]').find((m) => d.textOf(m) === 'Reabrir venta')!);
  assert.deepEqual(got, [{ type: 'sale', action: 'reopen' }]);
});

// ── ux-3 D: the full contact page ─────────────────────────────────────────────────────

function recordRaw(): PersonRaw {
  const r = raw();
  r.profile = { lifetimeValue: '90000.00', averageTicket: '45000.00', usualStaffName: 'Ana María', usualServiceName: 'Corte', avgDaysBetweenVisits: 21 };
  return r;
}
const RECORD_EXPECT: Array<[string, FichaViewer, string[], string[], boolean]> = [
  ['agencia', AGENCY_VIEWER, ['next', 'sale', 'messages', 'activity'], ['visits', 'appointments', 'notes', 'tags', 'business-data', 'consent', 'technical'], true],
  ['Dueño', OWNER, ['next', 'sale', 'messages', 'activity'], ['visits', 'appointments', 'notes', 'tags', 'business-data', 'consent'], true],
  ['Recepción (Setter)', SETTER_VIEWER, ['next', 'sale', 'messages', 'activity'], ['visits', 'appointments', 'notes', 'tags', 'business-data', 'consent'], true],
  ['rol personalizado «Solo contactos»', CUSTOM, ['activity'], ['notes', 'tags', 'business-data', 'consent'], false],
];
for (const [label, viewer, main, side, money] of RECORD_EXPECT) {
  test(`Full contact page, ${label}: the ficha's header and sections in two columns`, async () => {
    const { PersonRecord } = await import('../../web/components/ficha/PersonRecord.js');
    const view = buildPersonFicha(recordRaw(), viewer, 'record', NOW);
    await d.render(d.h(PersonRecord, { view, slots: { activity: d.h('p', { 'data-timeline': '' }, 'Línea de tiempo') } }));
    assert.equal(document.querySelector('[data-ficha-person] h1')?.textContent, 'Laura Gómez', 'the shared header, as the page title');
    const col = (c: string) => d.all(`[data-record-column="${c}"] > [data-record-section]`).map((s) => s.getAttribute('data-record-section'));
    assert.deepEqual(col('main'), main.map((k) => (k === 'business-data' ? 'businessData' : k)));
    assert.deepEqual(col('side'), side.map((k) => (k === 'business-data' ? 'businessData' : k)));
    assert.ok(!d.all('[data-quick-action]').some((a) => a.getAttribute('data-quick-action') === 'record'), 'no «Abrir ficha completa» on the full record');
    assert.equal(/Ha gastado/.test(document.body.textContent ?? ''), money, money ? 'customer value with payments.view' : 'no customer value without it');
    assert.ok(document.querySelector('[data-timeline]'), 'the timeline sits in «Actividad»');
    assert.ok(!/tel:|Llamar/.test(document.body.innerHTML));
  });
}

test('Full contact page: the phone order is ONE column (PERSON_SECTION_ORDER.record) from the same DOM', async () => {
  const { PersonRecord } = await import('../../web/components/ficha/PersonRecord.js');
  const { PERSON_SECTION_ORDER } = await import('../../web/lib/ficha/rules.js');
  await d.render(d.h(PersonRecord, { view: buildPersonFicha(recordRaw(), SETTER_VIEWER, 'record', NOW), slots: { activity: d.h('p', null, 'x') } }));
  const byOrder = d.all('[data-record-section]').sort((a, b) => Number(a.style.order) - Number(b.style.order)).map((s) => s.getAttribute('data-record-section'));
  assert.deepEqual(byOrder, PERSON_SECTION_ORDER.record.filter((k) => byOrder.includes(k)));
  assert.deepEqual(byOrder.slice(0, 3), ['next', 'visits', 'sale'], 'Próxima cita, Visitas, Venta first on a phone — the Contactos order');
});
