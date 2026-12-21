import { strict as assert } from 'node:assert';
import { after, afterEach, beforeEach, test } from 'node:test';
import { dom } from './support/dom.js';

/**
 * saas-ES in happy-dom — the Dueño's «Conectar WhatsApp» with a fake Meta SDK (window.FB):
 *  - the SDK already present is initialised once with MAI's app, and no second script is injected;
 *  - one click opens Meta's window directly (FB.login with the signup configuration, code flow, v4);
 *  - FINISH (from facebook.com) + the window's code → /signup/complete with the session state, the
 *    code, the account and the number; whatever MAI answers is shown in the owner's words;
 *  - the code arriving BEFORE the account/number message still completes;
 *  - closing the window, Meta's CANCEL and Meta's ERROR end the attempt with plain words and
 *    /signup/cancel (with Meta's session logging), never /signup/complete;
 *  - saas-ES 3b: the coexistence path opens Meta with the Business-app switch, stores the path at
 *    /signup/begin, and completes even when Meta's finish names only the account;
 *  - a message from another origin is ignored;
 *  - the owner card: switched off → the 2.4 inactive button; switched on → the active button.
 */
const d = await dom();
const { ConnectWhatsappButton, BUTTON_COPY } = await import('../../web/components/whatsapp/ConnectWhatsappButton.js');
const { OwnerConnectionView, OWNER_ANSWER_COPY, OWNER_TEST_UI, OWNER_HISTORY_COPY, SIGNUP_CHOICES, COEXISTENCE_CHANGES } = await import('../../web/components/whatsapp/OwnerConnectionView.js');
after(() => d.cleanup());

const CLIENT = '22222222-2222-4222-8222-222222222222';
const WABA = '102030405060';
const PHONE = '1079483095237999';
const LAUNCH = { appId: '1308753707747423', configId: '1465903522188679', graphVersion: 'v25.0', extras: { version: 'v4', setup: {}, sessionInfoVersion: '3' } } as const;
const FB_ORIGIN = 'https://www.facebook.com';

type LoginCb = (r: { authResponse?: { code?: string } | null }) => void;
const fb = { inits: [] as Record<string, unknown>[], logins: [] as Record<string, unknown>[], cb: null as LoginCb | null };
beforeEach(() => {
  fb.inits = []; fb.logins = []; fb.cb = null;
  (window as unknown as { FB: unknown }).FB = {
    init: (o: Record<string, unknown>) => fb.inits.push(o),
    login: (cb: LoginCb, o: Record<string, unknown>) => { fb.cb = cb; fb.logins.push(o); },
  };
});
afterEach(() => d.cleanup());

const popup = async (event: string, data: Record<string, unknown>, origin = FB_ORIGIN) => {
  await d.act(async () => {
    window.dispatchEvent(new MessageEvent('message', { origin, data: JSON.stringify({ type: 'WA_EMBEDDED_SIGNUP', event, data }) }));
  });
};
const closeWindow = async (code?: string) => {
  await d.act(async () => { fb.cb!(code ? { authResponse: { code } } : { authResponse: null }); });
  await d.flush(5);
};
const notice = (host: HTMLElement) => d.textOf(host.querySelector('[data-testid="wa-signup-notice"]'));
const paths = () => d.calls.map((c) => c.url.replace(`/api/whatsapp-connection/${CLIENT}/signup/`, ''));

function routes(complete: { status: number; body: unknown } = { status: 422, body: { error: 'Respuesta de MAI.', code: 'route_unconfirmed' } }) {
  return d.stubFetch(
    (c) => (c.url.endsWith('/signup/begin') ? { body: { state: 'STATE-1', expires_at: 'x', launch: LAUNCH } } : undefined),
    (c) => (c.url.endsWith('/signup/complete') ? complete : undefined),
    (c) => (c.url.endsWith('/signup/cancel') ? { body: { ok: true } } : undefined),
  );
}

/** The complete body without the browser-measured gap (a timing), which is checked on its own. */
const completeBody = (i: number) => {
  const { log, ...rest } = d.calls[i].body as Record<string, unknown> & { log?: { event?: string; finishToCompleteMs?: unknown } };
  assert.equal(typeof log?.finishToCompleteMs, 'number');
  return { ...rest, event: log?.event };
};

async function mount(onConnected?: () => void, path?: 'new_number' | 'coexistence') {
  const host = await d.render(d.h(ConnectWhatsappButton, { clientId: CLIENT, launch: LAUNCH, onConnected, ...(path ? { path } : {}) }));
  await d.flush(3);
  return host;
}

test('the SDK is initialised with MAI\'s app, once, and no script is injected when it is already there', async () => {
  await mount();
  assert.equal(fb.inits.length, 1);
  assert.deepEqual(fb.inits[0], { appId: LAUNCH.appId, cookie: true, xfbml: false, autoLogAppEvents: false, version: 'v25.0' });
  assert.equal(document.querySelectorAll('script[data-wa-signup-sdk]').length, 0);
});

test('finish: one click opens Meta with the signup configuration; FINISH + code → complete with the session', async () => {
  routes();
  const host = await mount();
  await d.click(d.getButton('Conectar WhatsApp', host));
  assert.equal(fb.logins.length, 1, 'opened on the click itself');
  assert.deepEqual(fb.logins[0], { config_id: LAUNCH.configId, response_type: 'code', override_default_response_type: true, extras: LAUNCH.extras });
  assert.equal(notice(host), BUTTON_COPY.waiting);
  await popup('FINISH', { waba_id: WABA, phone_number_id: PHONE });
  await closeWindow('AQ-code-1');
  assert.deepEqual(paths(), ['begin', 'complete']);
  assert.deepEqual(d.calls[0].body, { path: 'new_number' });
  assert.deepEqual(completeBody(1), { state: 'STATE-1', code: 'AQ-code-1', waba_id: WABA, phone_number_id: PHONE, event: 'FINISH' });
  assert.equal(notice(host), 'Respuesta de MAI.', 'MAI\'s answer, as written by the server');
  assert.equal(d.getButton('Conectar WhatsApp', host).disabled, false, 'can try again');
});

test('the code can arrive before the account/number message', async () => {
  routes();
  const host = await mount();
  await d.click(d.getButton('Conectar WhatsApp', host));
  await closeWindow('AQ-code-2');
  assert.deepEqual(paths(), ['begin'], 'waits for the message');
  await popup('FINISH', { waba_id: WABA, phone_number_id: PHONE });
  await d.flush(5);
  assert.deepEqual(paths(), ['begin', 'complete']);
  assert.equal((d.calls[1].body as Record<string, unknown>).code, 'AQ-code-2');
});

test('a finished signup hands over to the page', async () => {
  routes({ status: 200, body: { connection: {} } });
  let connected = 0;
  const host = await mount(() => connected++);
  await d.click(d.getButton('Conectar WhatsApp', host));
  await popup('FINISH', { waba_id: WABA, phone_number_id: PHONE });
  await closeWindow('AQ-code-3');
  assert.equal(connected, 1);
  assert.equal(host.querySelector('[data-testid="wa-signup-notice"]'), null);
});

test('closing the window, CANCEL and ERROR never complete; the cancel carries Meta\'s session logging', async () => {
  const cases: Array<[string, () => Promise<void>, string, unknown]> = [
    ['closed', async () => closeWindow(), BUTTON_COPY.closed, undefined],
    ['cancel', async () => { await popup('CANCEL', { current_step: 'PHONE_NUMBER_SETUP' }); await closeWindow(); }, BUTTON_COPY.closed, { event: 'CANCEL', step: 'PHONE_NUMBER_SETUP' }],
    ['cancel+code', async () => { await popup('CANCEL', {}); await closeWindow('AQ-x'); }, BUTTON_COPY.closed, { event: 'CANCEL', step: null }],
    ['finished without a code', async () => { await popup('FINISH', { waba_id: WABA, phone_number_id: PHONE }); await closeWindow(); }, BUTTON_COPY.finishedNoCode, undefined],
    ['error', async () => { await popup('ERROR', { error_message: 'boom', error_code: '524126', session_id: 'abc123' }); await closeWindow(); }, BUTTON_COPY.metaError,
      { event: 'ERROR', errorCode: '524126', metaSessionId: 'abc123' }],
  ];
  for (const [name, act, text, log] of cases) {
    routes();
    const host = await mount();
    await d.click(d.getButton('Conectar WhatsApp', host));
    await act();
    await d.flush(5);
    assert.equal(notice(host), text, name);
    assert.ok(!paths().includes('complete'), `${name}: never completes`);
    assert.deepEqual(paths(), ['begin', 'cancel'], name);
    assert.deepEqual(d.calls[1].body, log === undefined ? { state: 'STATE-1' } : { state: 'STATE-1', log }, name);
    assert.equal(host.querySelector('[data-testid="wa-signup-notice"]')?.getAttribute('role'), 'alert');
    await d.cleanup();
  }
});

test('a message from another origin is ignored', async () => {
  routes();
  const host = await mount();
  await d.click(d.getButton('Conectar WhatsApp', host));
  await popup('FINISH', { waba_id: '999999', phone_number_id: '888888' }, 'https://evil.example');
  await closeWindow('AQ-code-5');
  assert.deepEqual(paths(), ['begin'], 'the foreign FINISH did not count: still waiting for Meta\'s');
  await popup('FINISH', { waba_id: WABA, phone_number_id: PHONE });
  await d.flush(5);
  assert.deepEqual(paths(), ['begin', 'complete']);
  assert.deepEqual(completeBody(1), { state: 'STATE-1', code: 'AQ-code-5', waba_id: WABA, phone_number_id: PHONE, event: 'FINISH' });
  void host;
});

test('coexistence path: Meta opens with the Business-app switch; a finish naming only the account still completes', async () => {
  routes();
  const host = await mount(undefined, 'coexistence');
  await d.click(d.getButton('Conectar WhatsApp', host));
  assert.deepEqual(fb.logins[0], {
    config_id: LAUNCH.configId, response_type: 'code', override_default_response_type: true,
    extras: { version: 'v4', setup: {}, sessionInfoVersion: '3', featureType: 'whatsapp_business_app_onboarding' },
  });
  await popup('FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING', { waba_id: WABA });
  await closeWindow('AQ-coex-1');
  assert.deepEqual(paths(), ['begin', 'complete']);
  assert.deepEqual(d.calls[0].body, { path: 'coexistence' });
  assert.deepEqual(completeBody(1), { state: 'STATE-1', code: 'AQ-coex-1', waba_id: WABA, phone_number_id: null, event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' });
  assert.equal(notice(host), 'Respuesta de MAI.');
});

test('MAI refusing to open a session is shown in its words; nothing completes', async () => {
  d.stubFetch(
    (c) => (c.url.endsWith('/signup/begin') ? { status: 409, body: { error: 'Este negocio ya tiene un WhatsApp conectado a MAI.', code: 'has_connection' } } : undefined),
  );
  const host = await mount();
  await d.click(d.getButton('Conectar WhatsApp', host));
  await popup('FINISH', { waba_id: WABA, phone_number_id: PHONE });
  await closeWindow('AQ-code-4');
  assert.equal(notice(host), 'Este negocio ya tiene un WhatsApp conectado a MAI.');
  assert.deepEqual(paths(), ['begin']);
});

test('the owner card: off → the inactive 2.4 button; on → the active «Conectar WhatsApp»', async () => {
  const base = { clientId: CLIENT, connections: [], support: '573001234567', inboxHref: null, timeZone: 'America/Bogota' };
  let host = await d.render(d.h(OwnerConnectionView, { ...base, signup: null }));
  let card = host.querySelector('[data-testid="wa-owner-card"]')!;
  assert.equal(card.getAttribute('data-signup'), null);
  assert.equal((host.querySelector('[data-slot="embedded-signup"] button') as HTMLButtonElement).disabled, true);
  assert.equal(fb.inits.length, 0, 'no SDK work while switched off');
  await d.cleanup();

  host = await d.render(d.h(OwnerConnectionView, { ...base, signup: LAUNCH }));
  await d.flush(3);
  card = host.querySelector('[data-testid="wa-owner-card"]')!;
  assert.equal(card.getAttribute('data-signup'), 'on');
  await d.click(host.querySelector('[data-testid="wa-signup-choice-new_number"]'));
  const button = host.querySelector('[data-slot="embedded-signup"] [data-testid="wa-signup-button"]') as HTMLButtonElement;
  assert.equal(button.disabled, false);
  assert.equal(host.querySelectorAll('[data-testid="wa-signup-needs"] li').length, 3);
  assert.ok(d.findButton('Escribir al equipo de MAI', host), 'the team can still do it');
  // saas-ES follow-up: the payment method is said BEFORE Meta's window opens, right above the button.
  const note = host.querySelector('[data-testid="wa-signup-payment-note"]')!;
  assert.match(d.textOf(note), /Cuando Meta te pida un método de pago, agrégalo ahí mismo/);
  assert.match(d.textOf(note), /recordatorios de citas/);
  assert.ok(note.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING, 'the note comes before the button');
  assert.ok(!/al terminar/.test(d.textOf(card)), 'no «puedes agregarlo al terminar» any more');
});

// ── saas-ES PR 2: after the signup ──────────────────────────────────────────────────────────────

const conn = (over: Record<string, unknown> = {}) => ({
  id: '66666666-6666-4666-8666-666666666666', phase: 'setting_up', displayPhone: '+57 300 123 4567', verifiedName: 'Barbería Piloto',
  quality: { level: 'unrated', label: 'Sin calificar', explanation: 'x' }, healthCheckedAt: null, attention: null, nextStep: 'test_send', ...over,
});
const ownerBase = { clientId: CLIENT, support: '573001234567', inboxHref: null, timeZone: 'America/Bogota' };

test('checks passed: the Dueño sends the test to their phone and answers «¿Te llegó?» → «lista para enviar»', async () => {
  d.stubFetch(
    (c) => (c.url.endsWith('/test-send') ? { body: { outcome: 'accepted', log_id: '77777777-7777-4777-8777-777777777777', reason: 'Enviamos el mensaje de prueba. Mira tu WhatsApp: ¿te llegó?', connection: conn() } } : undefined),
    (c) => (c.url.endsWith('/test-send/confirm') ? { body: { connection: conn({ nextStep: 'mai_activation' }) } } : undefined),
  );
  const host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [conn()] }));
  assert.ok(host.querySelector('[data-testid="wa-owner-test"]'));
  await d.click(d.getButton('Enviar prueba', host));
  assert.match(d.textOf(host.querySelector('[data-testid="wa-owner-test-notice"]')), /indicativo del país/, 'a phone is required first');
  assert.equal(d.calls.length, 0);
  await d.type(host.querySelector('[data-testid="wa-owner-test-to"]'), '+57 300 123 4567');
  await d.click(d.getButton('Enviar prueba', host));
  await d.flush(3);
  assert.deepEqual(d.calls[0].body, { account_id: conn().id, to: '573001234567' }, 'the Dueño picks only the phone');
  assert.ok(host.querySelector('[data-testid="wa-owner-confirm"]'));
  await d.click(d.getButton('Sí, me llegó', host));
  await d.flush(3);
  assert.deepEqual(d.calls[1].body, { account_id: conn().id, log_id: '77777777-7777-4777-8777-777777777777', received: true });
  assert.ok(host.querySelector('[data-testid="wa-owner-ready"]'), '«lista para enviar»: MAI activates next');
});

test('an unfinished signup: the card offers «Volver a conectar»; a finished or testing one does not', async () => {
  const paused = conn({ phase: 'attention', nextStep: null, attention: { title: 'La conexión de tu WhatsApp quedó en pausa', what: 'x', impact: 'y' } });
  let host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: LAUNCH, signupResume: true, connections: [paused] }));
  await d.flush(3);
  assert.ok(host.querySelector('[data-testid="wa-signup-resume"]'));
  assert.ok(d.findButton('Volver a conectar', host));
  await d.cleanup();
  host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: LAUNCH, signupResume: true, connections: [conn()] }));
  assert.equal(host.querySelector('[data-testid="wa-signup-resume"]'), null, 'checks passed: the test send is the next step, not a new signup');
  await d.cleanup();
  host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [paused] }));
  assert.equal(host.querySelector('[data-testid="wa-signup-resume"]'), null, 'nothing to resume');
});

// ── saas-ES follow-up: Meta blocks what the business starts (no payment method) ────────────────────

const PAYMENT_NOTICE = {
  kind: 'payment_method', title: 'Falta un método de pago en tu cuenta de WhatsApp', what: 'Meta no deja que tu número inicie conversaciones.',
  steps: ['Entra a business.facebook.com.', 'Abre Configuración de pagos y pulsa Agregar método de pago.', 'Vuelve aquí y pulsa «Ya lo agregué».'],
  impact: 'Mientras tanto, MAI sí puede responder a los clientes que te escriban.', selfService: true,
};

test('payment missing: the card leads with the steps; «Ya lo agregué» re-reads Meta and the notice goes when fixed', async () => {
  d.stubFetch(
    (c) => (c.url.endsWith('/send-capacity') && d.calls.length === 1 ? { body: { cleared: false, reason: 'Meta todavía no ve el método de pago. A veces tarda unos minutos en reflejarse: vuelve a revisar más tarde.', connection: conn({ sendNotice: PAYMENT_NOTICE }) } } : undefined),
    (c) => (c.url.endsWith('/send-capacity') ? { body: { cleared: true, reason: 'Listo: Meta ya deja que tu número inicie conversaciones.', connection: conn({ sendNotice: null }) } } : undefined),
  );
  const host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [conn({ sendNotice: PAYMENT_NOTICE })] }));
  const notice = host.querySelector('[data-testid="wa-owner-send-notice"]');
  assert.ok(notice);
  assert.match(d.textOf(notice), /Falta un método de pago en tu cuenta de WhatsApp/);
  assert.equal(host.querySelectorAll('[data-testid="wa-owner-send-steps"] li').length, 3);
  assert.ok(host.querySelector('[data-testid="wa-owner-test"]'), 'the test send stays below (it goes as text)');
  await d.click(d.getButton('Ya lo agregué', host));
  await d.flush(3);
  assert.deepEqual(d.calls[0].body, { account_id: conn().id });
  assert.match(d.textOf(host.querySelector('[data-testid="wa-owner-send-message"]')), /todavía no ve el método de pago/);
  assert.ok(host.querySelector('[data-testid="wa-owner-send-notice"]'), 'still blocked: the notice stays');
  await d.click(d.getButton('Ya lo agregué', host));
  await d.flush(3);
  assert.equal(host.querySelector('[data-testid="wa-owner-send-notice"]'), null, 'fixed: the notice disappears');
});

test('another block: no «Ya lo agregué», the contact button leads; «limitada» shows nothing', async () => {
  const blocked = { ...PAYMENT_NOTICE, kind: 'blocked', title: 'WhatsApp no deja que tu número inicie conversaciones', steps: ['Escríbele al equipo de MAI.'], selfService: false };
  let host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [conn({ sendNotice: blocked })] }));
  assert.ok(host.querySelector('[data-testid="wa-owner-send-notice"][data-kind="blocked"]'));
  assert.equal(d.findButton('Ya lo agregué', host), null);
  assert.ok(host.querySelector('[data-testid="wa-owner-send-notice"] [data-testid="wa-contact"]'));
  await d.cleanup();
  host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [conn({ sendNotice: null })] }));
  assert.equal(host.querySelector('[data-testid="wa-owner-send-notice"]'), null);
});

test('«¿Te llegó?» shows MAI\'s answer: Meta\'s reason when it already said the test was not delivered', async () => {
  d.stubFetch(
    (c) => (c.url.endsWith('/test-send') ? { body: { outcome: 'accepted', log_id: '88888888-8888-4888-8888-888888888888', reason: 'x', connection: conn() } } : undefined),
    (c) => (c.url.endsWith('/test-send/confirm') ? { body: { connection: conn({ sendNotice: PAYMENT_NOTICE }), reason: 'Meta no entregó la prueba porque tu cuenta de WhatsApp no tiene un método de pago. Arriba te explicamos cómo agregarlo.' } } : undefined),
  );
  const host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [conn()] }));
  await d.type(host.querySelector('[data-testid="wa-owner-test-to"]'), '573001234567');
  await d.click(d.getButton('Enviar prueba', host));
  await d.flush(3);
  await d.click(d.getButton('Sí, me llegó', host));
  await d.flush(3);
  const msg = host.querySelector('[data-testid="wa-owner-test-notice"]');
  assert.match(d.textOf(msg), /no tiene un método de pago/);
  assert.equal(msg!.getAttribute('data-tone'), 'fail', 'not delivered, whatever the answer');
  assert.ok(host.querySelector('[data-testid="wa-owner-send-notice"]'), 'the notice appears with the answer');
});

// ── saas-ES «MAI Piloto» follow-up (2026-12-16) ─────────────────────────────────────────────────

test('while Meta\'s window is open, the Dueño is told to close it when Meta says the account is connected', () => {
  assert.equal(BUTTON_COPY.waiting, 'Cuando Meta diga que tu cuenta está conectada, cierra esa ventana para terminar.');
});

test('connected: the card says who really answers — the bot, or the team from the Inbox', async () => {
  const connected = conn({ phase: 'connected', nextStep: null });
  let host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [connected], answeredBy: 'team' }));
  let card = host.querySelector('[data-testid="wa-owner-card"]')!;
  assert.equal(d.textOf(host.querySelector('[data-testid="wa-owner-answers"]')), 'Tu equipo responde desde el Inbox');
  assert.match(d.textOf(card), /tu equipo los contesta desde ahí/);
  assert.ok(!/MAI responde|MAI está atendiendo|recordatorios/.test(d.textOf(card)), 'no bot promised when there is none');
  host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [connected], answeredBy: 'bot' }));
  card = host.querySelector('[data-testid="wa-owner-card"]')!;
  assert.equal(d.textOf(host.querySelector('[data-testid="wa-owner-answers"]')), OWNER_ANSWER_COPY.bot.connectedTitle);
  assert.match(d.textOf(card), /MAI responde a tus clientes/);
});

test('setting up without a bot: no «MAI empieza a atender»', async () => {
  const host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [conn({ nextStep: null })], answeredBy: 'team' }));
  const text = d.textOf(host.querySelector('[data-testid="wa-owner-card"]'));
  assert.match(text, /llegan al Inbox de MAI/);
  assert.ok(!/MAI empieza a atender/.test(text));
});

test('no template and that phone never wrote: the Dueño is told to write «hola» first; no «¿Te llegó?»', async () => {
  const HELLO = 'Primero escríbele "hola" a tu número desde este celular, y después pulsa Enviar prueba';
  d.stubFetch((c) => (c.url.endsWith('/test-send') ? { body: { outcome: 'needs_hello', log_id: '99999999-9999-4999-8999-999999999999', reason: HELLO, connection: conn() } } : undefined));
  const host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [conn()] }));
  await d.type(host.querySelector('[data-testid="wa-owner-test-to"]'), '573001234567');
  await d.click(d.getButton('Enviar prueba', host));
  await d.flush(3);
  const msg = host.querySelector('[data-testid="wa-owner-test-notice"]');
  assert.equal(d.textOf(msg), HELLO);
  assert.equal(msg!.getAttribute('data-tone'), 'info', 'a next step, not a failure');
  assert.equal(host.querySelector('[data-testid="wa-owner-confirm"]'), null, 'nothing was sent, so nothing to confirm');
  assert.ok(host.querySelector('[data-testid="wa-owner-test-send"]'), '«Enviar prueba» stays for after the «hola»');
});

// ── saas-ES 3c: two ways to connect, the app on the phone first ───────────────────────────────────

test('signup on: the owner first chooses how — the WhatsApp Business app already in use comes first; nothing opens Meta yet', async () => {
  const host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: LAUNCH, connections: [] }));
  await d.flush(3);
  const choices = [...host.querySelectorAll('[data-testid="wa-signup-choices"] button')].map((b) => b.getAttribute('data-testid'));
  assert.deepEqual(choices, ['wa-signup-choice-coexistence', 'wa-signup-choice-new_number']);
  assert.match(d.textOf(host.querySelector('[data-testid="wa-signup-choice-coexistence"]')), new RegExp(SIGNUP_CHOICES.coexistence.title));
  assert.match(d.textOf(host.querySelector('[data-testid="wa-signup-choice-new_number"]')), new RegExp(SIGNUP_CHOICES.new_number.title));
  assert.equal(host.querySelector('[data-testid="wa-signup-button"]'), null, 'no Meta button before a choice');
  assert.ok(d.findButton('Escribir al equipo de MAI', host), 'the team can still do it');
});

test('the app path: what changes on the phone and what stays, the payment note, then Meta opens on the Business-app path', async () => {
  routes();
  const host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: LAUNCH, connections: [] }));
  await d.flush(3);
  await d.click(host.querySelector('[data-testid="wa-signup-choice-coexistence"]'));
  await d.flush(2);
  const card = host.querySelector('[data-testid="wa-owner-card"]')!;
  assert.equal(card.getAttribute('data-choice'), 'coexistence');
  assert.match(d.textOf(card), new RegExp(COEXISTENCE_CHANGES.title));
  const changes = d.textOf(host.querySelector('[data-testid="wa-coex-changes"]'));
  for (const t of ['WhatsApp Web', 'mensajes temporales', 'ver una vez', 'ubicación en tiempo real', 'difusión', '13 días']) assert.ok(changes.includes(t), t);
  assert.match(d.textOf(host.querySelector('[data-testid="wa-coex-stays"]')), /Tus chats, tus contactos y tu número/);
  const note = host.querySelector('[data-testid="wa-signup-payment-note"]')!;
  const button = host.querySelector('[data-testid="wa-signup-button"]') as HTMLButtonElement;
  assert.ok(note.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING, 'the payment note (#238) before the button, on this path too');
  await d.click(button);
  assert.equal((fb.logins[0].extras as Record<string, unknown>).featureType, 'whatsapp_business_app_onboarding');
  assert.deepEqual(d.calls[0].body, { path: 'coexistence' });
  await d.cleanup();
});

test('«Volver a las opciones» goes back to the choice', async () => {
  const host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: LAUNCH, connections: [], initialChoice: 'coexistence' }));
  await d.flush(3);
  await d.click(host.querySelector('[data-testid="wa-signup-back"]'));
  assert.equal(host.querySelector('[data-testid="wa-owner-card"]')!.getAttribute('data-choice'), 'none');
  assert.ok(host.querySelector('[data-testid="wa-signup-choices"]'));
});

test('a coexistence connection: the test «hola» comes from another phone (one line), and the earlier chats are shown in words', async () => {
  const coex = (history: string, over: Record<string, unknown> = {}) => conn({ coexistence: { history }, ...over });
  let host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [coex('importing')] }));
  assert.equal(d.textOf(host.querySelector('[data-testid="wa-owner-test-how"]')), OWNER_TEST_UI.coexistenceHow);
  assert.match(OWNER_TEST_UI.coexistenceHow, /desde otro celular, porque el tuyo ya es el WhatsApp del negocio/);
  assert.equal(host.querySelector('[data-testid="wa-owner-history"]')!.getAttribute('data-history'), 'importing');
  await d.cleanup();
  for (const h of ['done', 'declined', 'none'] as const) {
    host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [coex(h, { phase: 'connected', nextStep: null })] }));
    assert.equal(d.textOf(host.querySelector('[data-testid="wa-owner-history"] p:last-child')), OWNER_HISTORY_COPY[h].text, h);
    await d.cleanup();
  }
  // A new-number connection keeps today's words and shows no history.
  host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [conn({ coexistence: null })] }));
  assert.equal(d.textOf(host.querySelector('[data-testid="wa-owner-test-how"]')), OWNER_TEST_UI.how);
  assert.equal(host.querySelector('[data-testid="wa-owner-history"]'), null);
  await d.cleanup();
  // Disconnected: the owner's words, no history line.
  host = await d.render(d.h(OwnerConnectionView, { ...ownerBase, signup: null, connections: [coex('done', {
    phase: 'attention', nextStep: null, attention: { title: 'Abre WhatsApp Business en tu celular para volver a conectar', what: 'x', impact: 'y' } })] }));
  assert.match(d.textOf(host.querySelector('[data-testid="wa-owner-card"]')), /Abre WhatsApp Business en tu celular para volver a conectar/);
  assert.equal(host.querySelector('[data-testid="wa-owner-history"]'), null);
});

test('the owner never reads token / WABA / API / webhook in the coexistence words', () => {
  const words = [
    ...Object.values(SIGNUP_CHOICES).flatMap((c) => [c.title, c.text]),
    COEXISTENCE_CHANGES.title, ...COEXISTENCE_CHANGES.stays, ...COEXISTENCE_CHANGES.changes,
    ...COEXISTENCE_CHANGES.needs.flatMap((n) => [n.title, n.why]),
    ...Object.values(OWNER_HISTORY_COPY).map((h) => h.text), OWNER_TEST_UI.coexistenceHow,
  ];
  for (const t of words) assert.ok(!/\b(token|WABA|API|CLOUD_API|webhook|coexistencia|sincroniza\w*)\b/i.test(t), t);
});
