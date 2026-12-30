import { strict as assert } from 'node:assert';
import { createHmac, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { issueToken } from '../../src/db/repositories/handoffTokens.js';
import { getNativeEntryCounters, type NativeEntrySignal } from '../../src/inboxChannels/entryLog.js';
import { cleanupTenant, closeDb, seedScenario, seedWorkflow } from './fixtures.js';

/**
 * saas-2.5 — the single native entry, end to end through the real route. Every payload below is a
 * RECORDED SHAPE of what Meta sends (Cloud API webhooks, v2x), with synthetic ids and text, signed
 * here with a fake app secret exactly as Meta signs: HMAC-SHA256 over the raw bytes.
 *
 * What this file proves: every message type is stored with its type and safe metadata (never a file
 * URL), BSUID senders with or without a phone, ad referrals and the username reach the same CRM
 * effects as the n8n route, edits/deletions land on the original, receipts reconcile sent messages,
 * nothing ever starts a bot reply, the entry's failure answers (200 + counter, 403, 413, 503), and
 * duplicates — concurrent, and native-vs-n8n in the same thread — register exactly once.
 */
const SECRET = 'fake-meta-app-secret-for-tests-only';
const env = { META_APP_ID: '10000000001', META_APP_SECRET: SECRET, META_WEBHOOK_VERIFY_TOKEN: 'fake-verify-token', META_GRAPH_VERSION: 'v25.0' };
const previous = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
Object.assign(process.env, env);
const { POST, GET } = await import('../../web/app/api/inbox-channels/meta/route.js');
const { POST: HandoffPOST } = await import('../../web/app/api/handoff/v1/messages/route.js');

const tenants: string[] = [];
after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
  for (const k of Object.keys(env)) { if (previous[k] === undefined) delete process.env[k]; else process.env[k] = previous[k]; }
});

const officialId = () => BigInt('0x' + randomUUID().replaceAll('-', '').slice(0, 15)).toString();
const nowTs = () => String(Math.floor(Date.now() / 1000) - 5);
const PHONE = '573001112233';
const BSUID = 'CO.ENT.11815799212886844830';

interface Account { id: string; phone: string; waba: string; tenantId: string; clientId: string; otherClientId: string; siteId: string }

async function setup(opts: { state?: string; token?: boolean; inbox?: boolean; crm?: boolean; namespace?: string | null; workflow?: string } = {}): Promise<Account & { handoffToken?: string }> {
  const s = await seedScenario({ enableCrm: opts.crm ?? true });
  tenants.push(s.tenantId);
  await query(`INSERT INTO attribution_settings (tenant_id, client_id, tracking_started_at) VALUES ($1,$2,now()-interval '1 day')`, [s.tenantId, s.clientId]);
  if (opts.inbox ?? true) await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  let handoffToken: string | undefined;
  if (opts.workflow) {
    const { connectionId } = await seedWorkflow(s.tenantId, s.clientId, opts.workflow);
    handoffToken = (await issueToken(s.tenantId, connectionId, ['handoff'])).rawToken;
  }
  const id = randomUUID(), phone = officialId(), waba = officialId();
  await query(
    `INSERT INTO inbox_channel_accounts(id,tenant_id,client_id,kind,transport,label,state,external_account_id,waba_id,access_token_encrypted,last_verified_at,webhook_verified_at,thread_namespace)
     VALUES($1,$2,$3,'whatsapp','meta','Prueba sintética',$4,$5,$6,$7,now()-interval '1 hour',now(),$8)`,
    [id, s.tenantId, s.clientId, opts.state ?? 'connected', phone, waba, (opts.token ?? true) ? encrypt('synthetic-token-not-live') : null, opts.namespace ?? null],
  );
  return { id, phone, waba, tenantId: s.tenantId, clientId: s.clientId, otherClientId: s.otherClientId, siteId: s.siteId, handoffToken };
}

type Msg = Record<string, unknown>;
const contactFor = (o: { phone?: string | null; bsuid?: string | null; name?: string; username?: string }) => ({
  ...(o.phone ? { wa_id: o.phone } : {}), ...(o.bsuid ? { user_id: o.bsuid } : {}),
  profile: { name: o.name ?? 'Cliente sintético', ...(o.username ? { username: o.username } : {}) },
});
function payload(a: { phone: string; waba: string }, value: Record<string, unknown>, field = 'messages') {
  return { object: 'whatsapp_business_account', entry: [{ id: a.waba, changes: [{ field, value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '573000000000', phone_number_id: a.phone }, ...value } }] }] };
}
const inbound = (a: Account, message: Msg, contact = contactFor({ phone: PHONE })) =>
  payload(a, { contacts: [contact], messages: [{ from: PHONE, timestamp: nowTs(), ...message }] });

async function post(body: unknown, opts: { secret?: string; raw?: string } = {}): Promise<Response> {
  const raw = opts.raw ?? JSON.stringify(body);
  const signature = 'sha256=' + createHmac('sha256', opts.secret ?? SECRET).update(raw).digest('hex');
  return POST(new Request('https://mai.example.test/api/inbox-channels/meta', { method: 'POST', body: raw, headers: { 'x-hub-signature-256': signature } }));
}
const n = async (sql: string, params: unknown[]): Promise<number> => Number((await query<{ n: string }>(sql, params)).rows[0].n);
const delta = async (signal: NativeEntrySignal, fn: () => Promise<unknown>): Promise<number> => {
  const before = getNativeEntryCounters()[signal];
  await fn();
  return getNativeEntryCounters()[signal] - before;
};
async function messageRow(tenantId: string, wamid: string) {
  return (await query<{ id: string; conversation_id: string; sender: string; content_type: string; text: string; metadata: Record<string, any> }>(
    `SELECT id, conversation_id, sender, content_type, text, metadata FROM handoff_messages WHERE tenant_id=$1 AND external_message_id=$2`, [tenantId, wamid])).rows;
}
/** Nothing in this piece may ever start a reply: no prototype jobs, no outbound rows of any kind. */
async function assertNoReply(tenantId: string): Promise<void> {
  assert.equal(await n(`SELECT count(*) n FROM native_assistant_jobs WHERE tenant_id=$1`, [tenantId]), 0, 'no bot job');
  assert.equal(await n(`SELECT count(*) n FROM handoff_messages WHERE tenant_id=$1 AND sender <> 'user'`, [tenantId]), 0, 'no outbound message');
}

// ── Types ───────────────────────────────────────────────────────────────────────────────────────

test('text from phone+BSUID with a username: thread, identities, name, username, origin and sale — like the n8n route', async () => {
  const a = await setup();
  const wamid = 'wamid.text-' + randomUUID();
  const r = await post(inbound(a, { id: wamid, from_user_id: BSUID, type: 'text', text: { body: 'Hola, ¿tienen cita hoy?' } },
    contactFor({ phone: PHONE, bsuid: BSUID, name: 'Laura Sintética', username: 'laura.prueba' })));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { received: true });
  const [m] = await messageRow(a.tenantId, wamid);
  assert.equal(m.sender, 'user'); assert.equal(m.content_type, 'text'); assert.equal(m.text, 'Hola, ¿tienen cita hoy?');
  assert.equal(m.metadata.provider, 'meta'); assert.equal(m.metadata.channel_account_id, a.id); assert.equal(m.metadata.whatsapp.type, 'text');
  const conv = (await query<any>(`SELECT * FROM conversations WHERE id=$1`, [m.conversation_id])).rows[0];
  assert.equal(conv.n8n_workflow_id, `inbox-channel:${a.id}`, 'its own namespace: never collides with an n8n thread');
  assert.equal(conv.conversation_ref, PHONE);
  assert.equal(conv.client_id, a.clientId); assert.equal(conv.channel_account_id, a.id);
  assert.equal(conv.mode, 'bot', 'parity with n8n: a new conversation starts in bot mode (nothing replies in this piece)');
  assert.ok(conv.last_user_message_at, 'opens the 24-hour window');
  const contact = (await query<any>(`SELECT * FROM contacts WHERE id=$1`, [conv.contact_id])).rows[0];
  assert.equal(contact.name, 'Laura Sintética'); assert.equal(contact.whatsapp_username, 'laura.prueba');
  assert.equal(contact.origin_kind, 'organic_whatsapp');
  const ids = (await query<{ kind: string; value: string; label: string | null }>(`SELECT kind, value, label FROM contact_identities WHERE contact_id=$1 ORDER BY kind`, [contact.id])).rows;
  assert.ok(ids.some((i) => i.kind === 'external' && i.value === BSUID && i.label === 'whatsapp_bsuid'));
  assert.ok(ids.some((i) => i.kind === 'phone' && i.value.endsWith(PHONE)));
  assert.equal(await n(`SELECT count(*) n FROM opportunities WHERE tenant_id=$1 AND contact_id=$2`, [a.tenantId, contact.id]), 1);
  assert.equal(await n(`SELECT count(*) n FROM inbox_channel_conversations WHERE account_id=$1 AND conversation_id=$2 AND recipient_address=$3`, [a.id, conv.id, PHONE]), 1);
  assert.equal(await n(`SELECT count(*) n FROM inbox_channel_events WHERE account_id=$1 AND provider_event_id=$2`, [a.id, `message:${wamid}`]), 1);
  await assertNoReply(a.tenantId);
});

test('BSUID-only sender (no phone, the 38 % case): registered under the BSUID, only an external identity', async () => {
  const a = await setup();
  const wamid = 'wamid.bsuid-' + randomUUID();
  const body = payload(a, { contacts: [contactFor({ bsuid: BSUID, username: 'sinnumero' })], messages: [{ from_user_id: BSUID, id: wamid, timestamp: nowTs(), type: 'text', text: { body: 'Sin teléfono' } }] });
  assert.equal((await post(body)).status, 200);
  const [m] = await messageRow(a.tenantId, wamid);
  const conv = (await query<any>(`SELECT conversation_ref, contact_id FROM conversations WHERE id=$1`, [m.conversation_id])).rows[0];
  assert.equal(conv.conversation_ref, BSUID);
  const ids = (await query<{ kind: string; value: string }>(`SELECT kind, value FROM contact_identities WHERE contact_id=$1`, [conv.contact_id])).rows;
  assert.deepEqual(ids.map((i) => i.kind), ['external']);
  assert.equal((await query<any>(`SELECT whatsapp_username FROM contacts WHERE id=$1`, [conv.contact_id])).rows[0].whatsapp_username, 'sinnumero');
  assert.equal(await n(`SELECT count(*) n FROM inbox_channel_conversations WHERE account_id=$1 AND recipient_address=$2`, [a.id, BSUID]), 1, 'replies would go to the BSUID');
});

test('ad referral: the flat referral keys reach attribution — meta_ad origin, a touch, a sale', async () => {
  const a = await setup();
  const wamid = 'wamid.ad-' + randomUUID();
  const referral = { source_url: 'https://fb.me/synthetic', source_id: '120200000000000001', source_type: 'ad', headline: 'Corte + barba', body: 'Reserva hoy', media_type: 'image', image_url: 'https://scontent.example.test/x.jpg', ctwa_clid: 'synthetic-clid' };
  assert.equal((await post(inbound(a, { id: wamid, type: 'text', text: { body: 'Vi el anuncio' }, referral }))).status, 200);
  const [m] = await messageRow(a.tenantId, wamid);
  assert.equal(m.metadata.referral_source_id, '120200000000000001'); assert.equal(m.metadata.referral_source_type, 'ad'); assert.equal(m.metadata.referral_ctwa_clid, 'synthetic-clid');
  const contactId = (await query<any>(`SELECT contact_id FROM conversations WHERE id=$1`, [m.conversation_id])).rows[0].contact_id;
  assert.equal((await query<any>(`SELECT origin_kind FROM contacts WHERE id=$1`, [contactId])).rows[0].origin_kind, 'meta_ad');
  assert.equal(await n(`SELECT count(*) n FROM attribution_touches WHERE tenant_id=$1`, [a.tenantId]), 1);
  assert.equal(await n(`SELECT count(*) n FROM opportunities WHERE tenant_id=$1`, [a.tenantId]), 1);
});

const TYPED: Array<{ type: string; body: Msg; label: string; check: (w: Record<string, any>) => void }> = [
  { type: 'image', body: { image: { id: '9000001', mime_type: 'image/jpeg', sha256: 'abc=', caption: 'Así lo quiero', url: 'https://lookaside.example.test/secret' } }, label: 'Así lo quiero',
    check: (w) => { assert.equal(w.media.media_id, '9000001'); assert.equal(w.media.mime_type, 'image/jpeg'); } },
  { type: 'audio', body: { audio: { id: '9000002', mime_type: 'audio/ogg; codecs=opus', voice: true, url: 'https://lookaside.example.test/secret' } }, label: '[Audio]',
    check: (w) => { assert.equal(w.media.media_id, '9000002'); assert.equal(w.media.voice, true); } },
  { type: 'video', body: { video: { id: '9000003', mime_type: 'video/mp4', sha256: 'def=' } }, label: '[Video]', check: (w) => assert.equal(w.media.media_id, '9000003') },
  { type: 'document', body: { document: { id: '9000004', mime_type: 'application/pdf', filename: 'cotizacion.pdf' } }, label: '[Documento]', check: (w) => assert.equal(w.media.filename, 'cotizacion.pdf') },
  { type: 'sticker', body: { sticker: { id: '9000005', mime_type: 'image/webp', animated: false } }, label: '[Sticker]', check: (w) => assert.equal(w.media.animated, false) },
  { type: 'button', body: { button: { payload: 'CONFIRMAR', text: 'Confirmar' }, context: { from: '573000000000', id: 'wamid.reminder-sent' } }, label: 'Confirmar',
    check: (w) => { assert.equal(w.context_message_id, 'wamid.reminder-sent'); assert.equal(w.button.payload, 'CONFIRMAR'); } },
  { type: 'interactive', body: { interactive: { type: 'button_reply', button_reply: { id: 'opt-1', title: 'Sí, reservar' } } }, label: 'Sí, reservar', check: () => {} },
  { type: 'interactive', body: { interactive: { type: 'list_reply', list_reply: { id: 'row-2', title: 'Corte', description: 'Clásico' } } }, label: 'Corte', check: () => {} },
  { type: 'interactive', body: { interactive: { type: 'nfm_reply', nfm_reply: { name: 'flow', response_json: '{"documento":"secreto"}', body: 'Sent' } } }, label: '[Respuesta interactiva]',
    check: (w) => assert.ok(!JSON.stringify(w).includes('secreto'), 'a Flow answer is never stored') },
  { type: 'reaction', body: { reaction: { message_id: 'wamid.bot-sent', emoji: '👍' } }, label: '👍', check: (w) => assert.deepEqual(w.reaction, { message_id: 'wamid.bot-sent', emoji: '👍' }) },
  { type: 'location', body: { location: { latitude: 4.65, longitude: -74.05, name: 'Sede norte', address: 'Calle 1' } }, label: 'Sede norte', check: (w) => assert.equal(w.location.latitude, 4.65) },
  { type: 'contacts', body: { contacts: [{ name: { formatted_name: 'Amigo Sintético' }, phones: [{ phone: '+57 300 000 0009', wa_id: '573000000009' }] }] }, label: 'Amigo Sintético', check: (w) => assert.deepEqual(w.contacts, { count: 1, shared: [{ name: 'Amigo Sintético', phones: ['+57 300 000 0009'] }] }) },
  { type: 'unsupported', body: { errors: [{ code: 131051, title: 'Message type unknown', message: 'free provider text', error_data: { details: 'x' } }], unsupported: { type: 'poll' } }, label: '[Mensaje no compatible]',
    check: (w) => { assert.ok(JSON.stringify(w).includes('131051')); assert.ok(!JSON.stringify(w).includes('free provider text')); } },
];

test('every non-text type is stored with its type and safe metadata — no file URL, no download, no reply', async () => {
  const a = await setup();
  for (const t of TYPED) {
    const wamid = `wamid.${t.type}-${randomUUID()}`;
    assert.equal((await post(inbound(a, { id: wamid, type: t.type, ...t.body }))).status, 200, t.type);
    const rows = await messageRow(a.tenantId, wamid);
    assert.equal(rows.length, 1, t.type);
    const [m] = rows;
    assert.equal(m.content_type, t.type, t.type);
    assert.equal(m.text, t.label, t.type);
    assert.equal(m.metadata.whatsapp.type, t.type);
    assert.ok(!JSON.stringify(m.metadata).includes('lookaside'), `${t.type}: never a media URL`);
    t.check(m.metadata.whatsapp);
  }
  assert.equal(await n(`SELECT count(*) n FROM conversations WHERE tenant_id=$1`, [a.tenantId]), 1, 'one customer, one thread');
  await assertNoReply(a.tenantId);
});

test('edit and deletion are recorded on the original (its text kept); a repeat changes nothing; an orphan is counted', async () => {
  const a = await setup();
  const original = 'wamid.orig-' + randomUUID();
  await post(inbound(a, { id: original, type: 'text', text: { body: 'Quiero el martes' } }));
  const edit = inbound(a, { id: 'wamid.edit-' + randomUUID(), type: 'edit', edit: { original_message_id: original, message: { type: 'text', text: { body: 'Quiero el miércoles' } } } });
  assert.equal((await post(edit)).status, 200);
  assert.equal((await post(edit)).status, 200, 'a redelivered edit');
  assert.equal((await post(inbound(a, { id: 'wamid.revoke-' + randomUUID(), type: 'revoke', revoke: { original_message_id: original } }))).status, 200);
  const rows = await messageRow(a.tenantId, original);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, 'Quiero el martes');
  const u = rows[0].metadata.whatsapp_update;
  assert.equal(u.edits.length, 1, 'the redelivery did not add a second edit');
  assert.equal(u.edits[0].text, 'Quiero el miércoles');
  assert.ok(u.revoked_at);
  assert.equal(await n(`SELECT count(*) n FROM handoff_messages WHERE tenant_id=$1`, [a.tenantId]), 1, 'updates never create messages');
  const orphan = inbound(a, { id: 'wamid.edit-' + randomUUID(), type: 'edit', edit: { original_message_id: 'wamid.never-seen', message: { type: 'text', text: { body: 'x' } } } });
  assert.equal(await delta('update_original_not_found', async () => assert.equal((await post(orphan)).status, 200)), 1);
  assert.equal(await n(`SELECT count(*) n FROM handoff_messages WHERE tenant_id=$1`, [a.tenantId]), 1);
});

// ── Statuses ────────────────────────────────────────────────────────────────────────────────────

test('delivery and read receipts reconcile sent messages by wamid or callback id, never move backwards, keep the error code', async () => {
  const a = await setup();
  await post(inbound(a, { id: 'wamid.in-' + randomUUID(), type: 'text', text: { body: 'Hola' } }));
  const conv = (await query<{ id: string; last_user_message_at: Date }>(`SELECT id, last_user_message_at FROM conversations WHERE tenant_id=$1`, [a.tenantId])).rows[0];
  const sent = 'wamid.out-' + randomUUID();
  const out = (await query<{ id: string }>(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,external_message_id,occurred_at) VALUES($1,$2,'bot','Respuesta','sent',$3,now()) RETURNING id`, [a.tenantId, conv.id, sent])).rows[0];
  const pending = (await query<{ id: string }>(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,occurred_at) VALUES($1,$2,'human_agent','Sin respuesta de Meta','sending',now()) RETURNING id`, [a.tenantId, conv.id])).rows[0];
  const ts = (offset: number) => String(Math.floor(Date.now() / 1000) - 30 + offset);
  const status = (id: string, s: string, offset: number, extra: Msg = {}) => payload(a, { statuses: [{ id, status: s, timestamp: ts(offset), recipient_id: PHONE, ...extra }] });
  const meta = async (id: string) => (await query<{ status: string; metadata: any; external_message_id: string | null; failure_code: string | null }>(`SELECT status, metadata, external_message_id, failure_code FROM handoff_messages WHERE id=$1`, [id])).rows[0];
  await post(status(sent, 'read', 2));
  await post(status(sent, 'delivered', 1)); // arrives late
  assert.equal((await meta(out.id)).metadata.meta_delivery_status, 'read', 'never backwards');
  await post(status('wamid.late-' + randomUUID(), 'sent', 0, { biz_opaque_callback_data: pending.id }));
  const p = await meta(pending.id);
  assert.equal(p.status, 'sent'); assert.ok(p.external_message_id, 'the opaque callback correlated the unknown send');
  const failed = (await query<{ id: string }>(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,external_message_id,occurred_at) VALUES($1,$2,'human_agent','Falló','sent',$3,now()) RETURNING id`, [a.tenantId, conv.id, 'wamid.fail-' + randomUUID()])).rows[0];
  const failedWamid = (await query<{ e: string }>(`SELECT external_message_id e FROM handoff_messages WHERE id=$1`, [failed.id])).rows[0].e;
  await post(status(failedWamid, 'failed', 3, { errors: [{ code: 131047, title: 'Re-engagement message', message: 'free text never stored' }] }));
  const f = await meta(failed.id);
  assert.equal(f.status, 'failed'); assert.equal(f.metadata.meta_delivery_error_code, 131047); assert.ok(!JSON.stringify(f.metadata).includes('free text'));
  const after = (await query<{ last_user_message_at: Date }>(`SELECT last_user_message_at FROM conversations WHERE id=$1`, [conv.id])).rows[0];
  assert.equal(after.last_user_message_at.getTime(), conv.last_user_message_at.getTime(), 'a receipt never moves the window');
  assert.equal(await n(`SELECT count(*) n FROM handoff_messages WHERE tenant_id=$1`, [a.tenantId]), 4, 'a receipt never creates a message');
});

test('receipts also reconcile the n8n bot messages when the connection shares the workflow thread', async () => {
  const a = await setup({ namespace: 'wf-gallery', workflow: 'wf-gallery' });
  const conv = (await query<{ id: string }>(`INSERT INTO conversations(tenant_id,n8n_workflow_id,conversation_ref,mode,client_id) VALUES($1,'wf-gallery',$2,'bot',$3) RETURNING id`, [a.tenantId, PHONE, a.clientId])).rows[0];
  const sent = 'wamid.n8n-out-' + randomUUID();
  const out = (await query<{ id: string }>(`INSERT INTO handoff_messages(tenant_id,conversation_id,sender,text,status,external_message_id,occurred_at) VALUES($1,$2,'bot','Hola desde n8n','sent',$3,now()) RETURNING id`, [a.tenantId, conv.id, sent])).rows[0];
  await post(payload(a, { statuses: [{ id: sent, status: 'delivered', timestamp: nowTs(), recipient_id: PHONE }] }));
  assert.equal((await query<any>(`SELECT metadata FROM handoff_messages WHERE id=$1`, [out.id])).rows[0].metadata.meta_delivery_status, 'delivered');
});

// ── Failure answers ─────────────────────────────────────────────────────────────────────────────

test('unknown number → 200 and counted, nothing stored', async () => {
  const a = { phone: officialId(), waba: officialId() } as Account;
  const before = await n(`SELECT count(*) n FROM handoff_messages`, []);
  const d = await delta('unknown_account', async () => assert.equal((await post(inbound(a, { id: 'wamid.x-' + randomUUID(), type: 'text', text: { body: 'x' } }))).status, 200));
  assert.equal(d, 1);
  assert.equal(await delta('unknown_account', async () => post(payload(a, { statuses: [{ id: 'wamid.s', status: 'sent', timestamp: nowTs() }] }))), 1);
  assert.equal(await n(`SELECT count(*) n FROM handoff_messages`, []), before);
});

test('known number but wrong WABA, an unready connection, or Inbox off → 200, counted, nothing stored', async () => {
  const known = await setup();
  assert.equal(await delta('unknown_account', () => post(inbound({ ...known, waba: officialId() }, { id: 'wamid.w-' + randomUUID(), type: 'text', text: { body: 'x' } }))), 1, 'phone + WABA must both match');
  for (const [opts, signal] of [[{ token: false, state: 'verification_pending' }, 'account_not_ready'], [{ state: 'disconnected' }, 'account_not_ready'], [{ state: 'configuring' }, 'account_not_ready'], [{ inbox: false }, 'inbox_disabled']] as const) {
    const a = await setup(opts);
    const r = await (async () => { let res!: Response; const d = await delta(signal, async () => { res = await post(inbound(a, { id: 'wamid.u-' + randomUUID(), type: 'text', text: { body: 'x' } })); }); return { d, res }; })();
    assert.equal(r.res.status, 200, JSON.stringify(opts)); assert.equal(r.d, 1, JSON.stringify(opts));
    assert.equal(await n(`SELECT count(*) n FROM handoff_messages WHERE tenant_id=$1`, [a.tenantId]), 0);
  }
});

test('a thread namespace the client does not own → 503 (a config error is retried, never written elsewhere)', async () => {
  const other = await setup({ workflow: 'wf-other' });
  // the workflow belongs to the OTHER client of the same tenant
  await query(`UPDATE workflows SET client_id=$1 WHERE tenant_id=$2 AND n8n_workflow_id='wf-other'`, [other.otherClientId, other.tenantId]);
  await query(`UPDATE inbox_channel_accounts SET thread_namespace='wf-other' WHERE id=$1`, [other.id]);
  let res!: Response;
  assert.equal(await delta('namespace_not_owned', async () => { res = await post(inbound(other, { id: 'wamid.ns-' + randomUUID(), type: 'text', text: { body: 'x' } })); }), 1);
  assert.equal(res.status, 503);
  const foreign = await setup();
  await query(`UPDATE inbox_channel_accounts SET thread_namespace=$1 WHERE id=$2`, [`inbox-channel:${randomUUID()}`, foreign.id]);
  assert.equal((await post(inbound(foreign, { id: 'wamid.ns-' + randomUUID(), type: 'text', text: { body: 'x' } }))).status, 503, "another connection's native namespace");
  assert.equal(await n(`SELECT count(*) n FROM handoff_messages WHERE tenant_id IN ($1,$2)`, [other.tenantId, foreign.tenantId]), 0);
});

test('signature over the raw bytes, size bound, bad JSON, verify challenge', async () => {
  const a = await setup();
  const body = inbound(a, { id: 'wamid.sig-' + randomUUID(), type: 'text', text: { body: 'x' } });
  assert.equal(await delta('invalid_signature', async () => assert.equal((await post(body, { secret: 'wrong-secret' })).status, 403)), 1);
  const raw = JSON.stringify(body);
  const sig = 'sha256=' + createHmac('sha256', SECRET).update(raw).digest('hex');
  const reformatted = JSON.stringify(body, null, 2); // same JSON, different bytes
  assert.equal((await POST(new Request('https://mai.example.test/api/inbox-channels/meta', { method: 'POST', body: reformatted, headers: { 'x-hub-signature-256': sig } }))).status, 403, 'bytes, not parsed JSON');
  assert.equal((await POST(new Request('https://mai.example.test/api/inbox-channels/meta', { method: 'POST', body: raw }))).status, 403, 'no signature');
  assert.equal((await POST(new Request('https://mai.example.test/api/inbox-channels/meta', { method: 'POST', body: raw, headers: { 'content-length': String(17 * 1_048_576), 'x-hub-signature-256': sig } }))).status, 413);
  const big = 'x'.repeat(16 * 1_048_576 + 10);
  assert.equal((await post(null, { raw: big })).status, 413, 'streamed bodies are bounded too');
  assert.equal((await post(null, { raw: '{not json' })).status, 400);
  assert.equal(await n(`SELECT count(*) n FROM handoff_messages WHERE tenant_id=$1`, [a.tenantId]), 0);
  const challenge = await GET(new Request('https://mai.example.test/api/inbox-channels/meta?hub.mode=subscribe&hub.verify_token=fake-verify-token&hub.challenge=12345'));
  assert.equal(challenge.status, 200); assert.equal(await challenge.text(), '12345');
  assert.equal((await GET(new Request('https://mai.example.test/api/inbox-channels/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1'))).status, 403);
});

test('rejected items and unhandled fields are counted, the rest of the payload still registers', async () => {
  const a = await setup();
  const good = 'wamid.good-' + randomUUID();
  const body = payload(a, { contacts: [contactFor({ phone: PHONE })], messages: [
    { from: PHONE, id: 'wamid.future-' + randomUUID(), timestamp: String(Math.floor(Date.now() / 1000) + 3600), type: 'text', text: { body: 'futuro' } },
    { id: 'wamid.nosender-' + randomUUID(), timestamp: nowTs(), type: 'text', text: { body: 'sin remitente' } },
    { from: PHONE, id: good, timestamp: nowTs(), type: 'text', text: { body: 'válido' } },
  ] });
  // A message with no from and a contact that has an id would derive from the contact, so drop contacts for the 2nd item.
  (body.entry[0].changes[0].value as any).contacts = [];
  assert.equal(await delta('rejected_item', async () => assert.equal((await post(body)).status, 200)), 2);
  assert.equal((await messageRow(a.tenantId, good)).length, 1);
  assert.equal(await delta('unhandled_field', () => post(payload(a, { message_template_id: 1 }, 'message_template_status_update'))), 1);
});

test('an internal failure answers 503 so Meta retries; the retry registers exactly once', async () => {
  const a = await setup();
  const wamid = 'wamid.retry-' + randomUUID();
  const body = inbound(a, { id: wamid, type: 'text', text: { body: 'reintento' } });
  const name = `saas25_fail_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await query(`CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.tenant_id = '${a.tenantId}' THEN RAISE EXCEPTION 'forced failure (saas-2.5 test)'; END IF; RETURN NEW; END $$`);
  await query(`CREATE TRIGGER ${name} BEFORE INSERT ON handoff_messages FOR EACH ROW EXECUTE FUNCTION public.${name}()`);
  try {
    let res!: Response;
    assert.equal(await delta('processing_failed', async () => { res = await post(body); }), 1);
    assert.equal(res.status, 503);
  } finally {
    await query(`DROP TRIGGER IF EXISTS ${name} ON handoff_messages`);
    await query(`DROP FUNCTION IF EXISTS public.${name}()`);
  }
  assert.equal((await post(body)).status, 200);
  assert.equal((await post(body)).status, 200);
  assert.equal((await messageRow(a.tenantId, wamid)).length, 1);
  assert.equal(await n(`SELECT count(*) n FROM opportunities WHERE tenant_id=$1`, [a.tenantId]), 1);
});

// ── Duplicates ──────────────────────────────────────────────────────────────────────────────────

test('8 concurrent deliveries of the same payload → one message and every effect exactly once', async () => {
  const a = await setup();
  const wamid = 'wamid.dup-' + randomUUID();
  const body = inbound(a, { id: wamid, type: 'text', text: { body: 'Hola' }, referral: { source_id: '120200000000000002', source_type: 'ad', source_url: 'https://fb.me/s', ctwa_clid: 'c' } },
    contactFor({ phone: PHONE, bsuid: BSUID, username: 'dup.user' }));
  const results = await Promise.all(Array.from({ length: 8 }, () => post(body)));
  assert.deepEqual(results.map((r) => r.status), Array(8).fill(200));
  const c = (sql: string) => n(sql, [a.tenantId]);
  assert.equal(await c(`SELECT count(*) n FROM handoff_messages WHERE tenant_id=$1`), 1);
  assert.equal(await c(`SELECT count(*) n FROM conversations WHERE tenant_id=$1`), 1);
  assert.equal(await c(`SELECT count(*) n FROM contacts WHERE tenant_id=$1`), 1);
  assert.equal(await c(`SELECT count(*) n FROM attribution_touches WHERE tenant_id=$1`), 1);
  assert.equal(await c(`SELECT count(*) n FROM opportunities WHERE tenant_id=$1`), 1);
  assert.equal(await c(`SELECT count(*) n FROM opportunity_stage_events WHERE tenant_id=$1`), 1);
  assert.equal(await c(`SELECT count(*) n FROM crm_activity_events WHERE tenant_id=$1 AND event_type='attribution_touch'`), 1);
  assert.equal(await c(`SELECT count(*) n FROM inbox_channel_conversations WHERE tenant_id=$1`), 1);
  assert.equal(await c(`SELECT count(*) n FROM inbox_channel_events WHERE tenant_id=$1`), 1);
});

test('native entry and n8n racing on the same wamid in the shared workflow thread → registered once', async () => {
  const a = await setup({ namespace: 'wf-gallery', workflow: 'wf-gallery' });
  const wamid = 'wamid.race-' + randomUUID();
  const occurred = new Date(Date.now() - 5000);
  const meta = payload(a, { contacts: [contactFor({ phone: PHONE, bsuid: BSUID })], messages: [{ from: PHONE, from_user_id: BSUID, id: wamid, timestamp: String(Math.floor(occurred.getTime() / 1000)), type: 'text', text: { body: 'Hola' } }] });
  const n8n = () => HandoffPOST(new Request('http://t/api/handoff/v1/messages', {
    method: 'POST', headers: { Authorization: `Bearer ${a.handoffToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ workflow_ref: 'wf-gallery', conversation_ref: PHONE, sender: 'user', text: 'Hola', external_message_id: wamid, occurred_at: occurred.toISOString(),
      identities: [{ kind: 'phone', value: PHONE }, { kind: 'external', value: BSUID, label: 'whatsapp_bsuid' }] }),
  }));
  const results = await Promise.all([post(meta), n8n(), post(meta), n8n()]);
  for (const r of results) assert.ok([200, 201].includes(r.status), String(r.status));
  assert.equal(await n(`SELECT count(*) n FROM conversations WHERE tenant_id=$1`, [a.tenantId]), 1, 'one thread: the workflow namespace');
  assert.equal(await n(`SELECT count(*) n FROM conversations WHERE tenant_id=$1 AND n8n_workflow_id='wf-gallery'`, [a.tenantId]), 1);
  assert.equal(await n(`SELECT count(*) n FROM handoff_messages WHERE tenant_id=$1`, [a.tenantId]), 1);
  assert.equal(await n(`SELECT count(*) n FROM contacts WHERE tenant_id=$1`, [a.tenantId]), 1);
  assert.equal(await n(`SELECT count(*) n FROM opportunities WHERE tenant_id=$1`, [a.tenantId]), 1);
  // saas-B: the workflow thread IS linked to the connection (that is how the senders find it), but
  // ownership stays with the workflow (the resolver's native branch needs `inbox-channel:<id>`).
  assert.equal(await n(`SELECT count(*) n FROM inbox_channel_conversations WHERE tenant_id=$1 AND account_id=$2 AND recipient_address=$3`, [a.tenantId, a.id, PHONE]), 1);
  const owner = (await query<{ client_id: string; channel_account_id: string | null }>(`SELECT client_id, channel_account_id FROM conversations WHERE tenant_id=$1`, [a.tenantId])).rows[0];
  assert.equal(owner.client_id, a.clientId);
  assert.equal(owner.channel_account_id, null, 'not stamped as a native thread');
  await assertNoReply(a.tenantId);
});

test('without a shared namespace the native entry writes its OWN thread (why Gallery needs thread_namespace before any override)', async () => {
  const a = await setup({ workflow: 'wf-gallery' });
  const wamid = 'wamid.split-' + randomUUID();
  await post(inbound(a, { id: wamid, type: 'text', text: { body: 'Hola' } }));
  const conv = (await query<{ n8n_workflow_id: string }>(`SELECT n8n_workflow_id FROM conversations WHERE tenant_id=$1`, [a.tenantId])).rows;
  assert.deepEqual(conv.map((c) => c.n8n_workflow_id), [`inbox-channel:${a.id}`]);
});

// ── saas-B: the same person later with a phone, or with a new BSUID ────────────────────────────

const BSUID_NEW = 'CO.ENT.22926800323997955941';
const contactsOf = (tenantId: string) => n(`SELECT count(*) n FROM contacts WHERE tenant_id=$1`, [tenantId]);
const bsuidOnly = (a: Account, wamid: string, bsuid = BSUID) =>
  payload(a, { contacts: [contactFor({ bsuid })], messages: [{ from_user_id: bsuid, id: wamid, timestamp: nowTs(), type: 'text', text: { body: 'Hola' } }] });
const systemChange = (a: Account, sys: Record<string, unknown>, wamid = 'wamid.sys-' + randomUUID()) =>
  payload(a, { messages: [{ id: wamid, timestamp: nowTs(), type: 'system', system: { body: 'User changed', ...sys } }] });

test('saas-B: a BSUID-only customer who later writes with a phone stays ONE contact (n8n keys the new thread by the phone)', async () => {
  const a = await setup({ namespace: 'wf-gallery', workflow: 'wf-gallery' });
  await post(bsuidOnly(a, 'wamid.first-' + randomUUID()));
  await post(payload(a, { contacts: [contactFor({ phone: PHONE, bsuid: BSUID })], messages: [{ from: PHONE, from_user_id: BSUID, id: 'wamid.later-' + randomUUID(), timestamp: nowTs(), type: 'text', text: { body: 'Ahora con número' } }] }));
  assert.equal(await contactsOf(a.tenantId), 1, 'one person, one contact');
  const convs = (await query<{ conversation_ref: string; contact_id: string }>(`SELECT conversation_ref, contact_id FROM conversations WHERE tenant_id=$1 ORDER BY created_at`, [a.tenantId])).rows;
  assert.deepEqual(convs.map((c) => c.conversation_ref), [BSUID, PHONE]);
  assert.equal(convs[0].contact_id, convs[1].contact_id);
  const links = (await query<{ recipient_address: string }>(`SELECT recipient_address FROM inbox_channel_conversations WHERE account_id=$1 ORDER BY created_at`, [a.id])).rows;
  assert.deepEqual(links.map((l) => l.recipient_address), [BSUID, PHONE], 'each thread answers to its own address');
  const kinds = (await query<{ kind: string }>(`SELECT kind FROM contact_identities WHERE contact_id=$1 ORDER BY kind`, [convs[0].contact_id])).rows.map((r) => r.kind);
  assert.deepEqual(kinds, ['external', 'phone']);
});

test("saas-B: Meta's «user_changed_user_id» joins the new BSUID to the same contact; the next message is not a stranger", async () => {
  const a = await setup({ namespace: 'wf-gallery', workflow: 'wf-gallery' });
  await post(bsuidOnly(a, 'wamid.before-' + randomUUID()));
  const sysId = 'wamid.sys-' + randomUUID();
  const change = systemChange(a, { type: 'user_changed_user_id', user_id: BSUID_NEW, previous_user_id: BSUID }, sysId);
  assert.equal(await delta('identity_changed', async () => assert.equal((await post(change)).status, 200)), 1);
  assert.equal(await delta('identity_changed', () => post(change)), 1, 'a redelivery is harmless');
  assert.equal(await n(`SELECT count(*) n FROM handoff_messages WHERE tenant_id=$1`, [a.tenantId]), 1, 'the system message is not a customer message');
  await post(bsuidOnly(a, 'wamid.after-' + randomUUID(), BSUID_NEW));
  assert.equal(await contactsOf(a.tenantId), 1, 'the new BSUID resolves to the same contact');
  const ids = (await query<{ value: string }>(`SELECT value FROM contact_identities WHERE tenant_id=$1 AND kind='external' ORDER BY value`, [a.tenantId])).rows.map((r) => r.value);
  assert.deepEqual(ids, [BSUID, BSUID_NEW].sort());
  assert.equal(await n(`SELECT count(*) n FROM inbox_channel_conversations WHERE account_id=$1 AND recipient_address=$2`, [a.id, BSUID_NEW]), 1, 'replies in the new thread go to the new BSUID');
  await assertNoReply(a.tenantId);
});

test('saas-B: «user_changed_number» with the new phone attaches it too; an unknown previous id or a malformed change attaches nothing', async () => {
  const a = await setup({ namespace: 'wf-gallery', workflow: 'wf-gallery' });
  await post(bsuidOnly(a, 'wamid.b-' + randomUUID()));
  await post(systemChange(a, { type: 'user_changed_number', wa_id: PHONE, user_id: BSUID_NEW, previous_user_id: BSUID }));
  const contactId = (await query<{ contact_id: string }>(`SELECT contact_id FROM conversations WHERE tenant_id=$1`, [a.tenantId])).rows[0].contact_id;
  const ids = (await query<{ kind: string; value: string }>(`SELECT kind, value FROM contact_identities WHERE contact_id=$1 ORDER BY kind, value`, [contactId])).rows;
  assert.ok(ids.some((i) => i.kind === 'phone' && i.value.endsWith(PHONE)));
  assert.ok(ids.some((i) => i.kind === 'external' && i.value === BSUID_NEW));
  assert.equal(await delta('identity_change_unmatched', () => post(systemChange(a, { type: 'user_changed_user_id', user_id: 'CO.ENT.3', previous_user_id: 'CO.ENT.4' }))), 1);
  assert.equal(await delta('rejected_item', () => post(systemChange(a, { type: 'user_changed_user_id', user_id: BSUID_NEW }))), 1);
  assert.equal(await contactsOf(a.tenantId), 1);
});
