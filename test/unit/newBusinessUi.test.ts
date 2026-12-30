import { strict as assert } from 'node:assert';
import { after, afterEach, test } from 'node:test';
import { dom } from './support/dom.js';

/**
 * saas-C1 in happy-dom — «Nuevo negocio» without n8n (the dialog is pure UI; the server steps come
 * in as callbacks):
 *  - name + Dueño email → creates the business, then invites the Dueño with THAT client id; the
 *    summary says what comes next and shows the invitation link with «Copiar enlace»;
 *  - without an email → no invitation, the summary has no link;
 *  - an invalid email keeps «Crear negocio» disabled; nothing is created;
 *  - the invitation fails → the business still exists and the summary says how to invite later;
 *  - the creation fails → the error is shown, nothing else runs;
 *  - no step talks about n8n or flows.
 */
const d = await dom();
const { NewBusinessDialog, NEW_BUSINESS_COPY } = await import('../../web/components/NewBusinessDialog.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const CLIENT = '33333333-3333-4333-8333-333333333333';
const LINK = 'http://127.0.0.1:3000/invite/accept?token=fake-token-for-test';

type InviteResult = { ok: true; acceptUrl: string; line: string } | { ok: false; error: string };
function harness(opts: { create?: { ok: boolean; error?: string; clientId?: string }; invite?: InviteResult } = {}) {
  const log = { created: [] as string[], invited: [] as Array<[string, string]>, done: 0 };
  const props = {
    r2Enabled: false,
    busy: false,
    onCancel: () => {},
    onDone: () => { log.done++; },
    onCreate: async (name: string) => { log.created.push(name); return opts.create ?? { ok: true, clientId: CLIENT }; },
    onUploadLogo: async () => ({ ok: true }),
    onInviteOwner: async (clientId: string, email: string) => {
      log.invited.push([clientId, email]);
      return opts.invite ?? { ok: true, acceptUrl: LINK, line: 'No enviamos el correo en este entorno: copia el enlace.' };
    },
  };
  return { log, props };
}

const nameInput = () => document.querySelector<HTMLInputElement>('input[placeholder="Nombre del negocio"]');
const ownerInput = () => document.querySelector<HTMLInputElement>('#new-business-owner');
const testid = (id: string) => document.querySelector(`[data-testid="${id}"]`);

test('name + Dueño email: creates, invites that business, and shows the link to copy', async () => {
  const { log, props } = harness();
  await d.render(d.h(NewBusinessDialog, props));
  await d.type(nameInput(), 'Barbería Norte');
  await d.type(ownerInput(), 'dueno@norte.test');
  await d.click(d.getButton('Crear negocio'));
  await d.flush(5);
  assert.deepEqual(log.created, ['Barbería Norte']);
  assert.deepEqual(log.invited, [[CLIENT, 'dueno@norte.test']]);
  assert.equal(d.textOf(testid('new-business-next')), NEW_BUSINESS_COPY.next);
  const invite = testid('new-business-invite');
  assert.ok(invite, 'the invitation block is shown');
  assert.match(d.textOf(invite), /dueno@norte\.test como Dueño/);
  assert.equal(invite!.querySelector<HTMLInputElement>('input')!.value, LINK);
  await d.click(d.getButton(NEW_BUSINESS_COPY.copy));
  assert.deepEqual(d.copied.slice(-1), [LINK]);
  assert.ok(d.findButton(NEW_BUSINESS_COPY.copied));
  await d.click(d.getButton('Listo'));
  assert.equal(log.done, 1);
});

test('without an email: no invitation, and the summary has no link', async () => {
  const { log, props } = harness();
  await d.render(d.h(NewBusinessDialog, props));
  await d.type(nameInput(), 'Barbería Sur');
  await d.click(d.getButton('Crear negocio'));
  await d.flush(5);
  assert.deepEqual(log.created, ['Barbería Sur']);
  assert.deepEqual(log.invited, []);
  assert.ok(testid('new-business-next'));
  assert.equal(testid('new-business-invite'), null);
});

test('an invalid email keeps «Crear negocio» disabled; nothing is created', async () => {
  const { log, props } = harness();
  await d.render(d.h(NewBusinessDialog, props));
  await d.type(nameInput(), 'Barbería Este');
  await d.type(ownerInput(), 'no-es-un-correo');
  assert.equal(d.getButton('Crear negocio').disabled, true);
  await d.click(d.getButton('Crear negocio'));
  assert.deepEqual(log.created, []);
});

test('the invitation fails: the business exists and the summary says how to invite later', async () => {
  const { log, props } = harness({ invite: { ok: false, error: 'Esta persona ya tiene una invitación pendiente.' } });
  await d.render(d.h(NewBusinessDialog, props));
  await d.type(nameInput(), 'Barbería Oeste');
  await d.type(ownerInput(), 'dueno@oeste.test');
  await d.click(d.getButton('Crear negocio'));
  await d.flush(5);
  assert.equal(log.created.length, 1);
  assert.match(d.textOf(testid('new-business-invite-error')), /quedó creado.*Esta persona ya tiene una invitación pendiente\..*Equipo/);
  assert.equal(testid('new-business-invite'), null);
});

test('the creation fails: the error is shown and nothing else runs', async () => {
  const { log, props } = harness({ create: { ok: false, error: 'No encontramos una dirección libre para la página de la sede.' } });
  await d.render(d.h(NewBusinessDialog, props));
  await d.type(nameInput(), 'Barbería Centro');
  await d.type(ownerInput(), 'dueno@centro.test');
  await d.click(d.getButton('Crear negocio'));
  await d.flush(5);
  assert.deepEqual(log.invited, []);
  assert.match(d.textOf(document.body), /No encontramos una dirección libre/);
  assert.equal(testid('new-business-next'), null);
});

test('no step of the dialog talks about n8n or flows', async () => {
  const { props } = harness();
  await d.render(d.h(NewBusinessDialog, props));
  assert.doesNotMatch(d.textOf(document.body), /n8n|flujo|workflow/i);
  await d.type(nameInput(), 'Barbería Plaza');
  await d.type(ownerInput(), 'dueno@plaza.test');
  await d.click(d.getButton('Crear negocio'));
  await d.flush(5);
  assert.doesNotMatch(d.textOf(document.body), /n8n|flujo|workflow/i);
  for (const v of Object.values(NEW_BUSINESS_COPY)) {
    const text = typeof v === 'function' ? v('x@y.z') : v;
    assert.doesNotMatch(text, /n8n|flujo|workflow/i);
  }
});
