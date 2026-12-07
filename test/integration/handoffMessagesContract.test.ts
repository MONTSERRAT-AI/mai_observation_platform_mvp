import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { issueToken, revokeToken } from '../../src/db/repositories/handoffTokens.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';
import { captureTenant, diffTenant, normalizeDiff, EffectSnapshots, type NormalizedDiff } from './tenantEffects.js';

/**
 * saas-2.3 — CONTRACT (characterization) tests for POST /api/handoff/v1/messages.
 *
 * Written BEFORE the registration effects were moved out of the route, and committed passing on
 * the old code. They pin what n8n sees (status + exact JSON body) and EVERY database effect of each
 * call: all rows of every tenant-scoped table are captured before and after the call and the
 * normalized difference is compared with the committed snapshot
 * (handoffMessagesContract.snapshot.json). The readable asserts in each test state the key facts;
 * the snapshot guarantees nothing else changed. They must keep passing UNCHANGED after the
 * extraction — editing one to make it pass defeats their purpose.
 *
 * saas-2.5 changed two behaviors ON PURPOSE (true idempotency; independent effects). The tests that
 * pinned the old behavior were edited explicitly and say so in their title: B11, B12 (+ the new
 * B12b), D2, D3, D4. Every other test is unchanged.
 *
 * Failure cases use a temporary DB trigger that raises for this test's tenant only, so the real
 * code path fails exactly where it would in production (no module mocks).
 */

const { POST } = await import('../../web/app/api/handoff/v1/messages/route.js');
const snaps = new EffectSnapshots(new URL('./handoffMessagesContract.snapshot.json', import.meta.url).pathname);
after(async () => { snaps.save(); await closeDb(); });

const OCC = '2025-03-10T15:00:00.000Z';
const PHONE_REF = '573001234567';
const PHONE_E164 = '+573001234567';
const BSUID_REF = 'CO.1234567890123456';

interface Ctx {
  s: Scenario;
  wfRef: string;
  connectionId: string;
  token: string;
  tokenId: string;
  labels: Record<string, string>;
  calls: number;
}

async function setup(opts: { crm?: boolean } = {}): Promise<Ctx> {
  const s = await seedScenario({ enableCrm: opts.crm ?? true });
  const wfRef = 'wf-main'; // one tenant per test, so a fixed ref keeps snapshots stable
  const { connectionId } = await seedWorkflow(s.tenantId, s.clientId, wfRef);
  const issued = await issueToken(s.tenantId, connectionId, ['handoff']);
  const wfRow = await query<{ id: string }>(`SELECT id FROM workflows WHERE tenant_id=$1 AND n8n_workflow_id=$2`, [s.tenantId, wfRef]);
  return {
    s, wfRef, connectionId, token: issued.rawToken, tokenId: issued.row.id, calls: 0,
    labels: {
      [s.tenantId]: 'tenant', [s.clientId]: 'client', [s.otherClientId]: 'otherClient', [s.defaultClientId]: 'defaultClient',
      [s.siteId]: 'site', [s.staffA]: 'staffA', [s.staffB]: 'staffB', [connectionId]: 'connection',
      [issued.row.id]: 'token', [wfRow.rows[0].id]: 'workflow',
    },
  };
}

const base = (c: Ctx, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  workflow_ref: c.wfRef, conversation_ref: PHONE_REF, sender: 'user', text: 'hola', external_message_id: 'wamid.1', occurred_at: OCC, ...over,
});

interface Result { status: number; json: any; effects: NormalizedDiff }

async function call(c: Ctx, body: unknown, opts: { auth?: string | null; raw?: string } = {}): Promise<Result> {
  const since = new Date(Date.now() - 1000);
  const before = await captureTenant(c.s.tenantId);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const auth = opts.auth === undefined ? `Bearer ${c.token}` : opts.auth;
  if (auth !== null) headers.Authorization = auth;
  const res = await POST(new Request('http://t/api/handoff/v1/messages', {
    method: 'POST', headers, body: opts.raw ?? JSON.stringify(body),
  }));
  const json = await res.json();
  const n = ++c.calls;
  const effects = normalizeDiff(diffTenant(before, await captureTenant(c.s.tenantId)), {
    labels: c.labels, since,
    // rows this call created keep a stable name in the LATER calls of the same test
    onNewId: (id, label) => { c.labels[id] = `${label}@call${n}`; },
  });
  return { status: res.status, json, effects };
}

const one = async <T = any>(sql: string, params: unknown[]): Promise<T> => (await query(sql, params)).rows[0] as T;
const count = async (sql: string, params: unknown[]): Promise<number> => (await query<{ n: number }>(sql, params)).rows[0].n;

/** A conversation already linked to a contact, through the real route (first message). */
async function seedLinked(c: Ctx, over: Record<string, unknown> = {}): Promise<{ conversationId: string; contactId: string }> {
  const r = await call(c, base(c, { external_message_id: 'wamid.seed', occurred_at: '2025-03-09T15:00:00.000Z', ...over }));
  assert.equal(r.status, 201);
  const conv = await one<{ id: string; contact_id: string }>(`SELECT id, contact_id FROM conversations WHERE id=$1`, [r.json.conversation.id]);
  assert.ok(conv.contact_id);
  c.labels[conv.id] = 'seededConversation';
  c.labels[conv.contact_id] = 'seededContact';
  c.labels[r.json.message_id] = 'seededMessage';
  return { conversationId: conv.id, contactId: conv.contact_id };
}

/** Make one write path fail for this tenant only (BEFORE trigger that raises), then clean up. */
async function withFailure<T>(tenantId: string, table: string, event: string, when: string | null, fn: () => Promise<T>): Promise<T> {
  const name = `saas23_fail_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await query(`CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.tenant_id = '${tenantId}' THEN RAISE EXCEPTION 'forced failure (saas-2.3 contract test)'; END IF; RETURN NEW; END $$`);
  await query(`CREATE TRIGGER ${name} BEFORE ${event} ON ${table} FOR EACH ROW ${when ? `WHEN (${when})` : ''} EXECUTE FUNCTION public.${name}()`);
  try { return await fn(); } finally {
    await query(`DROP TRIGGER IF EXISTS ${name} ON ${table}`);
    await query(`DROP FUNCTION IF EXISTS public.${name}()`);
  }
}

const UNAUTHORIZED = { error: { code: 'unauthorized', message: 'Invalid or missing credentials.' } };
const NOT_FOUND = { error: { code: 'not_found', message: 'Workflow not found.' } };
const invalidBody = (message: string) => ({ error: { code: 'invalid_body', message } });

async function rejected(c: Ctx, body: unknown, status: number, expected: unknown, opts: { auth?: string | null; raw?: string } = {}): Promise<void> {
  const r = await call(c, body, opts);
  assert.equal(r.status, status);
  assert.deepStrictEqual(r.json, expected);
  assert.deepStrictEqual(r.effects, {}, 'a refused request writes nothing');
}

// ── A. Authentication, validation and scope: refused before any write ─────────────────────────

test('A1 no Authorization header → 401, nothing written', async () => {
  const c = await setup();
  try { await rejected(c, base(c), 401, UNAUTHORIZED, { auth: null }); } finally { await cleanupTenant(c.s.tenantId); }
});

test('A2 unknown bearer token → 401, nothing written', async () => {
  const c = await setup();
  try { await rejected(c, base(c), 401, UNAUTHORIZED, { auth: 'Bearer hk_not-a-real-token' }); } finally { await cleanupTenant(c.s.tenantId); }
});

test('A3 malformed Authorization (no Bearer) → 401', async () => {
  const c = await setup();
  try { await rejected(c, base(c), 401, UNAUTHORIZED, { auth: c.token }); } finally { await cleanupTenant(c.s.tenantId); }
});

test('A4 token without the handoff capability → the same 401', async () => {
  const c = await setup();
  try {
    const t = await issueToken(c.s.tenantId, c.connectionId, ['crm.write', 'scheduling.read']);
    c.labels[t.row.id] = 'crmToken';
    await rejected(c, base(c), 401, UNAUTHORIZED, { auth: `Bearer ${t.rawToken}` });
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('A5 revoked token → the same 401', async () => {
  const c = await setup();
  try {
    await revokeToken(c.s.tenantId, c.tokenId);
    await rejected(c, base(c), 401, UNAUTHORIZED);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('A6 body is not JSON → 422 invalid_body', async () => {
  const c = await setup();
  try { await rejected(c, null, 422, invalidBody('Request body must be valid JSON.'), { raw: '{not json' }); } finally { await cleanupTenant(c.s.tenantId); }
});

test('A7 missing workflow_ref → 422 with the first schema issue', async () => {
  const c = await setup();
  try {
    const b = base(c); delete b.workflow_ref;
    await rejected(c, b, 422, invalidBody('Invalid input: expected string, received undefined'));
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('A8 sender human_agent is not accepted → 422', async () => {
  const c = await setup();
  try { await rejected(c, base(c, { sender: 'human_agent' }), 422, invalidBody('Invalid option: expected one of "user"|"bot"')); } finally { await cleanupTenant(c.s.tenantId); }
});

test('A9 text missing for content_type text (explicit or default) → 422', async () => {
  const c = await setup();
  try {
    const b = base(c); delete b.text;
    await rejected(c, b, 422, invalidBody("text is required when content_type is 'text'"));
    await rejected(c, base(c, { text: '' }), 422, invalidBody("text is required when content_type is 'text'"));
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('A10 text over 64 KiB → 422', async () => {
  const c = await setup();
  try { await rejected(c, base(c, { text: 'x'.repeat(64 * 1024 + 1) }), 422, invalidBody('Too big: expected string to have <=65536 characters')); } finally { await cleanupTenant(c.s.tenantId); }
});

test('A11 conversation_ref over 256 chars → 422', async () => {
  const c = await setup();
  try { await rejected(c, base(c, { conversation_ref: '5'.repeat(257) }), 422, invalidBody('Too big: expected string to have <=256 characters')); } finally { await cleanupTenant(c.s.tenantId); }
});

test('A12 metadata that is not an object → 422', async () => {
  const c = await setup();
  try { await rejected(c, base(c, { metadata: ['a'] }), 422, invalidBody('Invalid input: expected record, received array')); } finally { await cleanupTenant(c.s.tenantId); }
});

test('A13 an identity with an unknown kind → 422 (the whole push, not skipped)', async () => {
  const c = await setup();
  try {
    await rejected(c, base(c, { identities: [{ kind: 'fax', value: '123' }] }), 422,
      invalidBody('Invalid option: expected one of "phone"|"email"|"external"'));
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('A14 placeholder conversation_ref ("undefined", unrendered expression) → 422 invalid_conversation_ref', async () => {
  const c = await setup();
  const msg = { error: { code: 'invalid_conversation_ref', message: 'conversation_ref is empty or a placeholder (e.g. "undefined"). Send the customer\'s wa_id, or their user_id when there is no phone.' } };
  try {
    await rejected(c, base(c, { conversation_ref: 'undefined' }), 422, msg);
    await rejected(c, base(c, { conversation_ref: '{{ $json.wa_id }}' }), 422, msg);
    await rejected(c, base(c, { conversation_ref: '   ' }), 422, msg);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('A15 quarantined conversation_ref → 422 invalid_conversation_ref', async () => {
  const c = await setup();
  try {
    const r = await call(c, base(c, { conversation_ref: 'quarantined:abc' }));
    assert.equal(r.status, 422);
    assert.equal(r.json.error.code, 'invalid_conversation_ref');
    assert.deepStrictEqual(r.effects, {});
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('A16 placeholder identity value → 422 invalid_identity', async () => {
  const c = await setup();
  try {
    await rejected(c, base(c, { identities: [{ kind: 'phone', value: PHONE_E164 }, { kind: 'external', value: 'null' }] }), 422,
      { error: { code: 'invalid_identity', message: 'identities: a value is empty or a placeholder, not a real identifier.' } });
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('A17 occurred_at that is not a date → 422', async () => {
  const c = await setup();
  try { await rejected(c, base(c, { occurred_at: 'yesterday-ish' }), 422, invalidBody('occurred_at must be an ISO-8601 datetime.')); } finally { await cleanupTenant(c.s.tenantId); }
});

test('A18 unknown workflow_ref → 404', async () => {
  const c = await setup();
  try { await rejected(c, base(c, { workflow_ref: 'wf-unknown' }), 404, NOT_FOUND); } finally { await cleanupTenant(c.s.tenantId); }
});

test('A19 a workflow under ANOTHER connection of the same tenant → the same 404', async () => {
  const c = await setup();
  try {
    const { connectionId: other } = await seedWorkflow(c.s.tenantId, c.s.clientId, 'wf-other-conn');
    c.labels[other] = 'otherConnection';
    const wf2 = await one<{ id: string }>(`SELECT id FROM workflows WHERE tenant_id=$1 AND n8n_workflow_id='wf-other-conn'`, [c.s.tenantId]);
    c.labels[wf2.id] = 'otherWorkflow';
    await rejected(c, base(c, { workflow_ref: 'wf-other-conn' }), 404, NOT_FOUND);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('A20 order of checks: placeholder ref beats bad date; bad date beats unknown workflow; auth beats everything', async () => {
  const c = await setup();
  try {
    const r1 = await call(c, base(c, { conversation_ref: 'undefined', occurred_at: 'nope', workflow_ref: 'wf-unknown' }));
    assert.equal(r1.status, 422); assert.equal(r1.json.error.code, 'invalid_conversation_ref');
    const r2 = await call(c, base(c, { occurred_at: 'nope', workflow_ref: 'wf-unknown' }));
    assert.equal(r2.status, 422); assert.deepStrictEqual(r2.json, invalidBody('occurred_at must be an ISO-8601 datetime.'));
    const r3 = await call(c, base(c, { conversation_ref: 'undefined', identities: [{ kind: 'phone', value: 'undefined' }] }));
    assert.equal(r3.json.error.code, 'invalid_conversation_ref');
    const r4 = await call(c, { nonsense: true }, { auth: null });
    assert.equal(r4.status, 401);
    for (const r of [r1, r2, r3, r4]) assert.deepStrictEqual(r.effects, {});
  } finally { await cleanupTenant(c.s.tenantId); }
});

// ── B. Registration: the message and its effects ──────────────────────────────────────────────

test('B1 first customer message, CRM on → 201; conversation, message, contact, identity, link, origin, sale', async () => {
  const c = await setup();
  try {
    const r = await call(c, base(c));
    assert.equal(r.status, 201);
    const conv = await one(`SELECT * FROM conversations WHERE tenant_id=$1`, [c.s.tenantId]);
    const msg = await one(`SELECT * FROM handoff_messages WHERE tenant_id=$1`, [c.s.tenantId]);
    assert.deepStrictEqual(r.json, { message_id: msg.id, conversation: { id: conv.id, mode: 'bot', assigned_agent: null } });
    assert.equal(conv.client_id, c.s.clientId, 'owner columns stamped (saas-2.2)');
    assert.equal(conv.last_message_at.toISOString(), OCC);
    assert.equal(conv.last_user_message_at.toISOString(), OCC);
    assert.ok(conv.contact_id, 'conversation linked to the new contact');
    assert.equal(msg.status, 'received'); assert.equal(msg.sender, 'user'); assert.equal(msg.external_message_id, 'wamid.1');
    const contact = await one(`SELECT * FROM contacts WHERE id=$1`, [conv.contact_id]);
    assert.equal(contact.channel, 'conversation'); assert.equal(contact.channel_user_id, PHONE_REF); assert.equal(contact.client_id, c.s.clientId);
    const idents = (await query(`SELECT kind, value, label FROM contact_identities WHERE contact_id=$1`, [contact.id])).rows;
    assert.deepStrictEqual(idents, [{ kind: 'phone', value: PHONE_E164, label: 'conversation' }]);
    assert.equal(contact.origin_kind, 'unknown', 'no tracking start → unknown origin');
    const opp = await one(`SELECT * FROM opportunities WHERE contact_id=$1`, [contact.id]);
    assert.equal(opp.status, 'open'); assert.equal(opp.stage, 'lead'); assert.equal(opp.conversation_id, conv.id);
    snaps.match('B1', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B2 first customer message, CRM off → 201; only the conversation and the message', async () => {
  const c = await setup({ crm: false });
  try {
    const r = await call(c, base(c, { identities: [{ kind: 'phone', value: PHONE_E164 }], whatsapp_username: 'ana', metadata: { referral_source_type: 'ad', referral_source_id: '111' } }));
    assert.equal(r.status, 201);
    assert.deepStrictEqual(Object.keys(r.effects), ['conversations', 'handoff_messages']);
    assert.equal(await count(`SELECT count(*)::int n FROM contacts WHERE tenant_id=$1`, [c.s.tenantId]), 0);
    snaps.match('B2', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B3 first message from the BOT → 201; no contact, customer time untouched', async () => {
  const c = await setup();
  try {
    const r = await call(c, base(c, { sender: 'bot', text: '¡Hola! ¿En qué te ayudo?', external_message_id: 'wamid.bot1' }));
    assert.equal(r.status, 201);
    const conv = await one(`SELECT * FROM conversations WHERE tenant_id=$1`, [c.s.tenantId]);
    assert.equal(conv.contact_id, null);
    assert.equal(conv.last_message_at.toISOString(), OCC);
    assert.equal(conv.last_user_message_at, null);
    assert.deepStrictEqual(Object.keys(r.effects), ['conversations', 'handoff_messages']);
    snaps.match('B3', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B4 bot message carrying ad keys, identities and username on an unlinked conversation → no CRM work', async () => {
  const c = await setup();
  try {
    const r = await call(c, base(c, { sender: 'bot', identities: [{ kind: 'phone', value: PHONE_E164 }], whatsapp_username: 'ana', metadata: { referral_source_type: 'ad', referral_source_id: '111' } }));
    assert.equal(r.status, 201);
    assert.deepStrictEqual(Object.keys(r.effects), ['conversations', 'handoff_messages']);
    snaps.match('B4', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B5 later plain message on a LINKED conversation (no identities, no ad) → only the message; username is NOT stored', async () => {
  const c = await setup();
  try {
    const { conversationId, contactId } = await seedLinked(c);
    const r = await call(c, base(c, { external_message_id: 'wamid.2', whatsapp_username: 'ana.barber' }));
    assert.equal(r.status, 201);
    assert.equal(r.json.conversation.id, conversationId);
    assert.deepStrictEqual(Object.keys(r.effects), ['conversations', 'handoff_messages']);
    assert.equal((await one(`SELECT whatsapp_username FROM contacts WHERE id=$1`, [contactId])).whatsapp_username, null);
    snaps.match('B5', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B6 later message on a linked conversation WITH identities → identity attached, username stored, origin + sale evaluated', async () => {
  const c = await setup();
  try {
    const { contactId } = await seedLinked(c);
    const r = await call(c, base(c, {
      external_message_id: 'wamid.2', identity_label: 'whatsapp', whatsapp_username: '@ana.barber',
      identities: [{ kind: 'phone', value: PHONE_E164 }, { kind: 'external', value: BSUID_REF, label: 'whatsapp_bsuid' }],
    }));
    assert.equal(r.status, 201);
    const idents = (await query(`SELECT kind, value FROM contact_identities WHERE contact_id=$1 ORDER BY kind`, [contactId])).rows;
    assert.deepStrictEqual(idents, [{ kind: 'external', value: BSUID_REF }, { kind: 'phone', value: PHONE_E164 }]);
    assert.equal((await one(`SELECT whatsapp_username FROM contacts WHERE id=$1`, [contactId])).whatsapp_username, 'ana.barber');
    assert.equal(await count(`SELECT count(*)::int n FROM opportunities WHERE contact_id=$1`, [contactId]), 1, 'open sale exists → no second one');
    snaps.match('B6', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B7 a username CHANGE writes a timeline event; the same username only bumps seen_at', async () => {
  const c = await setup();
  try {
    const ids = [{ kind: 'phone', value: PHONE_E164 }];
    const { contactId } = await seedLinked(c, { identities: ids, whatsapp_username: 'ana' });
    const same = await call(c, base(c, { external_message_id: 'wamid.2', identities: ids, whatsapp_username: 'ana' }));
    snaps.match('B7 same username', same.effects);
    const changed = await call(c, base(c, { external_message_id: 'wamid.3', identities: ids, whatsapp_username: 'ana_new' }));
    assert.equal((await one(`SELECT whatsapp_username FROM contacts WHERE id=$1`, [contactId])).whatsapp_username, 'ana_new');
    const ev = await one(`SELECT detail FROM crm_activity_events WHERE contact_id=$1 AND event_type='whatsapp_username_changed'`, [contactId]);
    assert.deepStrictEqual(ev.detail, { from: 'ana', to: 'ana_new' });
    snaps.match('B7 changed username', changed.effects);
    const junk = await call(c, base(c, { external_message_id: 'wamid.4', identities: ids, whatsapp_username: '@@ ' }));
    snaps.match('B7 junk username', junk.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

const AD_META = {
  referral_source_type: 'ad', referral_source_id: '120211234567890', referral_source_url: 'https://fb.me/x',
  referral_ctwa_clid: 'clid-1', referral_headline: 'Corte + barba', referral_body: 'Reserva hoy', referral_media_type: 'image',
  referral_image_url: 'https://scontent.fbcdn.net/img.jpg', referral_thumbnail_url: 'https://scontent.fbcdn.net/thumb.jpg',
};

test('B8 first message from an AD → ad, touch, timeline event, latest touch, origin meta_ad, sale from the ad', async () => {
  const c = await setup();
  try {
    const r = await call(c, base(c, { metadata: AD_META }));
    assert.equal(r.status, 201);
    const contact = await one(`SELECT * FROM contacts WHERE tenant_id=$1`, [c.s.tenantId]);
    const ad = await one(`SELECT * FROM ads WHERE tenant_id=$1`, [c.s.tenantId]);
    const touch = await one(`SELECT * FROM attribution_touches WHERE tenant_id=$1`, [c.s.tenantId]);
    assert.equal(ad.external_id, AD_META.referral_source_id);
    assert.equal(ad.cover_fetch_url, AD_META.referral_image_url, 'cover queued from the full image');
    assert.equal(touch.message_id, r.json.message_id); assert.equal(touch.ctwa_clid, 'clid-1');
    assert.equal(contact.origin_kind, 'meta_ad'); assert.equal(contact.first_touch_id, touch.id); assert.equal(contact.latest_touch_id, touch.id);
    const opp = await one(`SELECT * FROM opportunities WHERE contact_id=$1`, [contact.id]);
    assert.equal(opp.origin_touch_id, touch.id);
    snaps.match('B8', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B9 an ad message on an already-linked conversation (no identities) still runs the CRM block', async () => {
  const c = await setup();
  try {
    const { contactId } = await seedLinked(c);
    const r = await call(c, base(c, { external_message_id: 'wamid.ad2', metadata: AD_META, whatsapp_username: 'ana' }));
    assert.equal(r.status, 201);
    assert.equal(await count(`SELECT count(*)::int n FROM attribution_touches WHERE contact_id=$1`, [contactId]), 1);
    const contact = await one(`SELECT origin_kind, latest_touch_id, whatsapp_username FROM contacts WHERE id=$1`, [contactId]);
    assert.equal(contact.origin_kind, 'unknown', 'origin follows the FIRST message (organic), not this ad');
    assert.ok(contact.latest_touch_id);
    assert.equal(contact.whatsapp_username, 'ana');
    snaps.match('B9', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B10 an invalid ad referral → message and contact stored, no ad, no touch', async () => {
  const c = await setup();
  try {
    const r = await call(c, base(c, { metadata: { referral_source_type: 'banana', referral_source_id: '1' } }));
    assert.equal(r.status, 201);
    assert.equal(await count(`SELECT count(*)::int n FROM ads WHERE tenant_id=$1`, [c.s.tenantId]), 0);
    assert.equal(await count(`SELECT count(*)::int n FROM contacts WHERE tenant_id=$1`, [c.s.tenantId]), 1);
    snaps.match('B10', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B11 DUPLICATE message id → 200 with the SAME message_id; nothing at all is written (saas-2.5: no CRM effect runs again)', async () => {
  const c = await setup();
  try {
    const ids = [{ kind: 'phone', value: PHONE_E164 }];
    const first = await call(c, base(c, { identities: ids, whatsapp_username: 'ana' }));
    assert.equal(first.status, 201);
    const dup = await call(c, base(c, { identities: ids, whatsapp_username: 'ana_renamed', text: 'otro texto', occurred_at: '2025-03-11T15:00:00.000Z' }));
    assert.equal(dup.status, 200);
    assert.deepStrictEqual(dup.json, first.json);
    assert.equal(await count(`SELECT count(*)::int n FROM handoff_messages WHERE tenant_id=$1`, [c.s.tenantId]), 1);
    const m = await one(`SELECT text, occurred_at FROM handoff_messages WHERE tenant_id=$1`, [c.s.tenantId]);
    assert.equal(m.text, 'hola'); assert.equal(m.occurred_at.toISOString(), OCC);
    assert.equal((await one(`SELECT last_message_at FROM conversations WHERE tenant_id=$1`, [c.s.tenantId])).last_message_at.toISOString(), OCC);
    // saas-2.5 (changed on purpose): a repeat no longer re-runs the CRM block, so the username sent
    // with the repeat is ignored and no row of any table changes.
    assert.equal((await one(`SELECT whatsapp_username FROM contacts WHERE tenant_id=$1`, [c.s.tenantId])).whatsapp_username, 'ana', 'a duplicate changes nothing');
    assert.deepStrictEqual(dup.effects, {}, 'a duplicate writes nothing');
    snaps.match('B11 duplicate', dup.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B12 duplicate of an AD message → 200, no second touch, nothing written', async () => {
  const c = await setup();
  try {
    await call(c, base(c, { metadata: AD_META }));
    const dup = await call(c, base(c, { metadata: AD_META }));
    assert.equal(dup.status, 200);
    assert.equal(await count(`SELECT count(*)::int n FROM attribution_touches WHERE tenant_id=$1`, [c.s.tenantId]), 1);
    assert.deepStrictEqual(dup.effects, {}, 'saas-2.5: a duplicate writes nothing');
    snaps.match('B12', dup.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B12b CONCURRENT duplicates (Meta retry racing the first delivery) → one 201, the rest 200, every effect exactly once', async () => {
  const c = await setup();
  try {
    const ids = [{ kind: 'phone', value: PHONE_E164 }];
    const body = base(c, { identities: ids, whatsapp_username: 'ana', metadata: AD_META });
    const results = await Promise.all(Array.from({ length: 8 }, () => POST(new Request('http://t/api/handoff/v1/messages', {
      method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))));
    const statuses = results.map((r) => r.status).sort();
    assert.deepStrictEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 201]);
    const bodies = await Promise.all(results.map((r) => r.json()));
    assert.equal(new Set(bodies.map((b) => b.message_id)).size, 1, 'every response names the same message');
    const n = (sql: string) => count(sql, [c.s.tenantId]);
    assert.equal(await n(`SELECT count(*)::int n FROM handoff_messages WHERE tenant_id=$1`), 1);
    assert.equal(await n(`SELECT count(*)::int n FROM contacts WHERE tenant_id=$1`), 1);
    assert.equal(await n(`SELECT count(*)::int n FROM attribution_touches WHERE tenant_id=$1`), 1);
    assert.equal(await n(`SELECT count(*)::int n FROM opportunities WHERE tenant_id=$1`), 1);
    assert.equal(await n(`SELECT count(*)::int n FROM opportunity_stage_events WHERE tenant_id=$1`), 1, 'one sale event');
    assert.equal(await n(`SELECT count(*)::int n FROM crm_activity_events WHERE tenant_id=$1 AND event_type='attribution_touch'`), 1, 'one timeline event');
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B13 the same message id in ANOTHER conversation is a new message (dedup is per conversation)', async () => {
  const c = await setup();
  try {
    await call(c, base(c));
    const r = await call(c, base(c, { conversation_ref: '573009999999' }));
    assert.equal(r.status, 201);
    assert.equal(await count(`SELECT count(*)::int n FROM handoff_messages WHERE tenant_id=$1`, [c.s.tenantId]), 2);
    snaps.match('B13', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B14 messages without external_message_id never dedup (two pushes → two rows, both 201)', async () => {
  const c = await setup();
  try {
    const b = base(c, { sender: 'bot' }); delete b.external_message_id;
    const r1 = await call(c, b);
    const r2 = await call(c, b);
    assert.equal(r1.status, 201); assert.equal(r2.status, 201);
    assert.notEqual(r1.json.message_id, r2.json.message_id);
    snaps.match('B14 second', r2.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B15 occurred_at omitted → now; an OLDER out-of-order message never moves the times back', async () => {
  const c = await setup();
  try {
    const b = base(c); delete b.occurred_at;
    const r1 = await call(c, b);
    assert.equal(r1.status, 201);
    snaps.match('B15 now', r1.effects);
    const r2 = await call(c, base(c, { external_message_id: 'wamid.old', occurred_at: '2025-01-01T00:00:00.000Z' }));
    assert.equal(r2.status, 201);
    const conv = await one(`SELECT last_message_at, last_user_message_at FROM conversations WHERE tenant_id=$1`, [c.s.tenantId]);
    assert.ok(conv.last_message_at.getTime() > Date.parse('2025-06-01'));
    assert.ok(conv.last_user_message_at.getTime() > Date.parse('2025-06-01'));
    snaps.match('B15 older', r2.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B16 non-text content without text; content_detail and metadata stored as sent', async () => {
  const c = await setup();
  try {
    const b = base(c, { content_type: 'image', content_detail: 'image/jpeg', metadata: { caption: null, media_id: 'm-1', nested: { a: 1 } } });
    delete b.text;
    const r = await call(c, b);
    assert.equal(r.status, 201);
    const m = await one(`SELECT text, content_type, content_detail, metadata FROM handoff_messages WHERE tenant_id=$1`, [c.s.tenantId]);
    assert.deepStrictEqual(m, { text: null, content_type: 'image', content_detail: 'image/jpeg', metadata: { caption: null, media_id: 'm-1', nested: { a: 1 } } });
    snaps.match('B16', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B17 identity_label becomes the contact channel and the identity label', async () => {
  const c = await setup();
  try {
    const r = await call(c, base(c, { identity_label: 'whatsapp' }));
    const ct = await one(`SELECT channel FROM contacts WHERE tenant_id=$1`, [c.s.tenantId]);
    assert.equal(ct.channel, 'whatsapp');
    snaps.match('B17', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B18 BSUID conversation_ref → an external identity, never read as a phone', async () => {
  const c = await setup();
  try {
    const r = await call(c, base(c, { conversation_ref: BSUID_REF, identity_label: 'whatsapp' }));
    assert.equal(r.status, 201);
    const idents = (await query(`SELECT kind, value FROM contact_identities WHERE tenant_id=$1`, [c.s.tenantId])).rows;
    assert.deepStrictEqual(idents, [{ kind: 'external', value: BSUID_REF }]);
    snaps.match('B18', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B19 identities that point at TWO existing contacts → oldest wins, duplicate candidate recorded, nothing merged', async () => {
  const c = await setup();
  try {
    const a = await one<{ id: string }>(`INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name, created_at) VALUES ($1,$2,'test','a','Ana', now() - interval '2 days') RETURNING id`, [c.s.tenantId, c.s.clientId]);
    const b = await one<{ id: string }>(`INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name, created_at) VALUES ($1,$2,'test','b','Beto', now() - interval '1 day') RETURNING id`, [c.s.tenantId, c.s.clientId]);
    await query(`INSERT INTO contact_identities (tenant_id, client_id, contact_id, kind, value) VALUES ($1,$2,$3,'phone',$4)`, [c.s.tenantId, c.s.clientId, a.id, PHONE_E164]);
    await query(`INSERT INTO contact_identities (tenant_id, client_id, contact_id, kind, value) VALUES ($1,$2,$3,'external',$4)`, [c.s.tenantId, c.s.clientId, b.id, BSUID_REF]);
    c.labels[a.id] = 'contactAna'; c.labels[b.id] = 'contactBeto';
    const r = await call(c, base(c, { identities: [{ kind: 'phone', value: PHONE_E164 }, { kind: 'external', value: BSUID_REF }] }));
    assert.equal(r.status, 201);
    assert.equal((await one(`SELECT contact_id FROM conversations WHERE tenant_id=$1`, [c.s.tenantId])).contact_id, a.id);
    snaps.match('B19', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B20 contact already created by the CRM upsert (same phone), conversation unlinked → linked to it, origin set, sale opened', async () => {
  const c = await setup();
  try {
    const pre = await one<{ id: string }>(`INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name) VALUES ($1,$2,'whatsapp',$3,'Ana') RETURNING id`, [c.s.tenantId, c.s.clientId, PHONE_REF]);
    await query(`INSERT INTO contact_identities (tenant_id, client_id, contact_id, kind, value) VALUES ($1,$2,$3,'phone',$4)`, [c.s.tenantId, c.s.clientId, pre.id, PHONE_E164]);
    c.labels[pre.id] = 'preContact';
    const r = await call(c, base(c));
    assert.equal((await one(`SELECT contact_id FROM conversations WHERE tenant_id=$1`, [c.s.tenantId])).contact_id, pre.id);
    snaps.match('B20', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B21 other unlinked conversations of the same phone (same client) get linked too (E-5)', async () => {
  const c = await setup();
  try {
    await seedWorkflow(c.s.tenantId, c.s.clientId, 'wf-second', c.connectionId);
    const wf2 = await one<{ id: string }>(`SELECT id FROM workflows WHERE tenant_id=$1 AND n8n_workflow_id='wf-second'`, [c.s.tenantId]);
    c.labels[wf2.id] = 'secondWorkflow';
    const bot = await call(c, base(c, { workflow_ref: 'wf-second', sender: 'bot', external_message_id: 'wamid.b' }));
    c.labels[bot.json.conversation.id] = 'secondConversation';
    c.labels[bot.json.message_id] = 'secondMessage';
    const r = await call(c, base(c));
    assert.equal(await count(`SELECT count(*)::int n FROM conversations WHERE tenant_id=$1 AND contact_id IS NOT NULL`, [c.s.tenantId]), 2);
    snaps.match('B21', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B22 a recently LOST sale is reopened by a new customer message', async () => {
  const c = await setup();
  try {
    const { contactId, conversationId } = await seedLinked(c);
    await query(`UPDATE opportunities SET status='lost', lost_reason='no_respondio', closed_at = now() - interval '3 days' WHERE contact_id=$1`, [contactId]);
    const opp = await one<{ id: string; closed_at: Date }>(`SELECT id, closed_at FROM opportunities WHERE contact_id=$1`, [contactId]);
    c.labels[opp.id] = 'lostSale';
    c.labels[opp.closed_at.toISOString()] = 'lostAt';
    const r = await call(c, base(c, { external_message_id: 'wamid.back', identities: [{ kind: 'phone', value: PHONE_E164 }] }));
    const after = await one(`SELECT status, closed_at, lost_reason, conversation_id FROM opportunities WHERE id=$1`, [opp.id]);
    assert.equal(after.status, 'open'); assert.equal(after.closed_at, null); assert.equal(after.conversation_id, conversationId);
    snaps.match('B22', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B23 a returning customer with an appointment and no sale → no new sale', async () => {
  const c = await setup();
  try {
    const { contactId } = await seedLinked(c);
    await query(`DELETE FROM opportunities WHERE contact_id=$1`, [contactId]);
    await query(
      `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id, contact_id, start_at, service_end_at, blocked_from, blocked_until,
                                service_name_snapshot, duration_min_snapshot, status, origin, created_by_type, completed_at)
       VALUES ($1,$2,$3,$4,$5,$6, now() - interval '10 days', now() - interval '10 days' + interval '1 hour',
               now() - interval '10 days', now() - interval '10 days' + interval '1 hour', 'Haircut', 60, 'completed', 'internal', 'system',
               now() - interval '10 days' + interval '1 hour')`,
      [c.s.tenantId, c.s.clientId, c.s.siteId, c.s.staffA, c.s.serviceHaircut, contactId]);
    const r = await call(c, base(c, { external_message_id: 'wamid.ret', identities: [{ kind: 'phone', value: PHONE_E164 }] }));
    assert.equal(await count(`SELECT count(*)::int n FROM opportunities WHERE contact_id=$1`, [contactId]), 0);
    snaps.match('B23', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B24 a workflow owned by the OTHER client → the contact and the owner stamp follow the workflow client', async () => {
  const c = await setup();
  try {
    await seedWorkflow(c.s.tenantId, c.s.otherClientId, 'wf-b', c.connectionId);
    const wf2 = await one<{ id: string }>(`SELECT id FROM workflows WHERE tenant_id=$1 AND n8n_workflow_id='wf-b'`, [c.s.tenantId]);
    c.labels[wf2.id] = 'workflowB';
    const r = await call(c, base(c, { workflow_ref: 'wf-b' }));
    assert.equal(r.status, 201);
    const conv = await one(`SELECT client_id, contact_id FROM conversations WHERE tenant_id=$1`, [c.s.tenantId]);
    assert.equal(conv.client_id, c.s.otherClientId);
    assert.equal((await one(`SELECT client_id FROM contacts WHERE id=$1`, [conv.contact_id])).client_id, c.s.otherClientId);
    snaps.match('B24', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B25 CRM turned off AFTER linking → a later message with identities does no CRM work', async () => {
  const c = await setup();
  try {
    await seedLinked(c);
    await setClientModuleEnabled({ tenantId: c.s.tenantId, clientId: c.s.clientId, moduleKey: 'crm', enabled: false });
    const r = await call(c, base(c, { external_message_id: 'wamid.2', identities: [{ kind: 'external', value: BSUID_REF }], whatsapp_username: 'ana' }));
    assert.equal(r.status, 201);
    assert.deepStrictEqual(Object.keys(r.effects), ['conversations', 'handoff_messages']);
    snaps.match('B25', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('B26 a settled positive origin is never overwritten', async () => {
  const c = await setup();
  try {
    const first = await call(c, base(c, { metadata: AD_META }));
    assert.equal(first.status, 201);
    const r = await call(c, base(c, { external_message_id: 'wamid.2', identities: [{ kind: 'phone', value: PHONE_E164 }] }));
    assert.equal((await one(`SELECT origin_kind FROM contacts WHERE tenant_id=$1`, [c.s.tenantId])).origin_kind, 'meta_ad');
    snaps.match('B26', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

// ── C. The conversation mode in the response (the bot's gate) ────────────────────────────────

test('C1 pending conversation → mode pending, no agent; the effects still run', async () => {
  const c = await setup();
  try {
    const { conversationId } = await seedLinked(c);
    await query(`UPDATE conversations SET mode='pending' WHERE id=$1`, [conversationId]);
    const r = await call(c, base(c, { external_message_id: 'wamid.p', identities: [{ kind: 'phone', value: PHONE_E164 }] }));
    assert.equal(r.status, 201);
    assert.deepStrictEqual(r.json.conversation, { id: conversationId, mode: 'pending', assigned_agent: null });
    snaps.match('C1', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('C2 human conversation with an assigned agent → assigned_agent {id, name}', async () => {
  const c = await setup();
  try {
    const { conversationId } = await seedLinked(c);
    const agent = await seedMember(c.s.tenantId, { role: 'admin' });
    c.labels[agent] = 'agent';
    const name = (await one<{ name: string }>(`SELECT name FROM "user" WHERE id=$1`, [agent])).name;
    await query(`UPDATE conversations SET mode='human', assigned_agent_user_id=$2 WHERE id=$1`, [conversationId, agent]);
    const r = await call(c, base(c, { external_message_id: 'wamid.h' }));
    assert.equal(r.status, 201);
    assert.deepStrictEqual(r.json, { message_id: r.json.message_id, conversation: { id: conversationId, mode: 'human', assigned_agent: { id: agent, name } } });
    snaps.match('C2', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('C3 assigned agent without a name → assigned_agent {id, name: null}', async () => {
  const c = await setup();
  try {
    const { conversationId } = await seedLinked(c);
    const agent = await seedMember(c.s.tenantId, { role: 'admin' });
    c.labels[agent] = 'agent';
    await query(`UPDATE "user" SET name = NULL WHERE id=$1`, [agent]).catch(async () => { await query(`UPDATE "user" SET name = '' WHERE id=$1`, [agent]); });
    const name = (await one<{ name: string | null }>(`SELECT name FROM "user" WHERE id=$1`, [agent])).name;
    await query(`UPDATE conversations SET mode='human', assigned_agent_user_id=$2 WHERE id=$1`, [conversationId, agent]);
    const r = await call(c, base(c, { sender: 'bot', external_message_id: 'wamid.h2' }));
    assert.deepStrictEqual(r.json.conversation.assigned_agent, { id: agent, name });
    snaps.match('C3', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('C4 the response shows the mode as read when the conversation was fetched (a bot message never changes it)', async () => {
  const c = await setup();
  try {
    const { conversationId } = await seedLinked(c);
    await query(`UPDATE conversations SET mode='pending' WHERE id=$1`, [conversationId]);
    const r = await call(c, base(c, { sender: 'bot', external_message_id: 'wamid.pb' }));
    assert.equal(r.json.conversation.mode, 'pending');
    assert.equal((await one(`SELECT mode FROM conversations WHERE id=$1`, [conversationId])).mode, 'pending');
    snaps.match('C4', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

// ── D. One effect failing: what still happens ────────────────────────────────────────────────

test('D1 contact creation fails → still 201 with the same body; message stored; nothing after the contact runs', async () => {
  const c = await setup();
  try {
    const r = await withFailure(c.s.tenantId, 'contacts', 'INSERT', null, () => call(c, base(c, { metadata: AD_META, whatsapp_username: 'ana' })));
    assert.equal(r.status, 201);
    assert.deepStrictEqual(Object.keys(r.json), ['message_id', 'conversation']);
    assert.deepStrictEqual(Object.keys(r.effects), ['conversations', 'handoff_messages']);
    snaps.match('D1', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('D2 the ad write fails → 201; contact created and linked; username, origin and sale STILL run (saas-2.5: independent effects)', async () => {
  const c = await setup();
  try {
    const r = await withFailure(c.s.tenantId, 'ads', 'INSERT', null, () => call(c, base(c, { metadata: AD_META, whatsapp_username: 'ana' })));
    assert.equal(r.status, 201);
    const ct = await one(`SELECT origin_kind, whatsapp_username, first_touch_id FROM contacts WHERE tenant_id=$1`, [c.s.tenantId]);
    // The origin still comes from the message's own referral; there is no touch to point at.
    assert.deepStrictEqual(ct, { origin_kind: 'meta_ad', whatsapp_username: 'ana', first_touch_id: null });
    assert.equal(await count(`SELECT count(*)::int n FROM attribution_touches WHERE tenant_id=$1`, [c.s.tenantId]), 0);
    assert.equal(await count(`SELECT count(*)::int n FROM opportunities WHERE tenant_id=$1`, [c.s.tenantId]), 1, 'the sale opens without the ad');
    snaps.match('D2', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('D3 the username write fails → 201; origin and sale STILL run (saas-2.5: independent effects)', async () => {
  const c = await setup();
  try {
    const r = await withFailure(c.s.tenantId, 'contacts', 'UPDATE OF whatsapp_username', 'OLD.whatsapp_username IS DISTINCT FROM NEW.whatsapp_username',
      () => call(c, base(c, { whatsapp_username: 'ana' })));
    assert.equal(r.status, 201);
    assert.deepStrictEqual(await one(`SELECT origin_kind, whatsapp_username FROM contacts WHERE tenant_id=$1`, [c.s.tenantId]), { origin_kind: 'unknown', whatsapp_username: null });
    assert.equal(await count(`SELECT count(*)::int n FROM opportunities WHERE tenant_id=$1`, [c.s.tenantId]), 1);
    snaps.match('D3', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('D4 the origin write fails → 201; username kept, the sale STILL opens (saas-2.5: independent effects)', async () => {
  const c = await setup();
  try {
    const r = await withFailure(c.s.tenantId, 'contacts', 'UPDATE OF origin_kind', 'OLD.origin_kind IS DISTINCT FROM NEW.origin_kind',
      () => call(c, base(c, { whatsapp_username: 'ana' })));
    assert.equal(r.status, 201);
    assert.deepStrictEqual(await one(`SELECT origin_kind, whatsapp_username FROM contacts WHERE tenant_id=$1`, [c.s.tenantId]), { origin_kind: null, whatsapp_username: 'ana' });
    assert.equal(await count(`SELECT count(*)::int n FROM opportunities WHERE tenant_id=$1`, [c.s.tenantId]), 1);
    snaps.match('D4', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('D5 the sale write fails → 201; everything before it kept (the pipeline hook swallows its own error)', async () => {
  const c = await setup();
  try {
    const r = await withFailure(c.s.tenantId, 'opportunities', 'INSERT', null, () => call(c, base(c, { metadata: AD_META, whatsapp_username: 'ana' })));
    assert.equal(r.status, 201);
    const ct = await one(`SELECT origin_kind, whatsapp_username FROM contacts WHERE tenant_id=$1`, [c.s.tenantId]);
    assert.deepStrictEqual(ct, { origin_kind: 'meta_ad', whatsapp_username: 'ana' });
    snaps.match('D5', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('D6 the MESSAGE insert fails → the request throws (no 2xx); the conversation row was already created', async () => {
  const c = await setup();
  try {
    const before = await captureTenant(c.s.tenantId);
    const since = new Date(Date.now() - 1000);
    await withFailure(c.s.tenantId, 'handoff_messages', 'INSERT', null, async () => {
      await assert.rejects(POST(new Request('http://t/api/handoff/v1/messages', {
        method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'content-type': 'application/json' }, body: JSON.stringify(base(c)),
      })), /forced failure/);
    });
    const effects = normalizeDiff(diffTenant(before, await captureTenant(c.s.tenantId)), { labels: c.labels, since });
    assert.deepStrictEqual(Object.keys(effects), ['conversations']);
    snaps.match('D6', effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('D7 the conversation insert fails → the request throws; nothing written', async () => {
  const c = await setup();
  try {
    const before = await captureTenant(c.s.tenantId);
    await withFailure(c.s.tenantId, 'conversations', 'INSERT', null, async () => {
      await assert.rejects(POST(new Request('http://t/api/handoff/v1/messages', {
        method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'content-type': 'application/json' }, body: JSON.stringify(base(c)),
      })), /forced failure/);
    });
    assert.deepStrictEqual(normalizeDiff(diffTenant(before, await captureTenant(c.s.tenantId)), { labels: c.labels, since: new Date() }), {});
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('D8 the conversation-link update fails → 201; contact created but unlinked, nothing after it runs', async () => {
  const c = await setup();
  try {
    const r = await withFailure(c.s.tenantId, 'conversations', 'UPDATE OF contact_id', 'OLD.contact_id IS DISTINCT FROM NEW.contact_id',
      () => call(c, base(c, { whatsapp_username: 'ana' })));
    assert.equal(r.status, 201);
    assert.equal((await one(`SELECT contact_id FROM conversations WHERE tenant_id=$1`, [c.s.tenantId])).contact_id, null);
    snaps.match('D8', r.effects);
  } finally { await cleanupTenant(c.s.tenantId); }
});

test('E1 a successful call stamps the token last_used_at (fire-and-forget)', async () => {
  const c = await setup();
  try {
    const r = await call(c, base(c, { sender: 'bot' }));
    assert.equal(r.status, 201);
    let used: Date | null = null;
    for (let i = 0; i < 50 && !used; i++) {
      used = (await one<{ last_used_at: Date | null }>(`SELECT last_used_at FROM handoff_tokens WHERE id=$1`, [c.tokenId])).last_used_at;
      if (!used) await new Promise((res) => setTimeout(res, 20));
    }
    assert.ok(used, 'last_used_at stamped');
  } finally { await cleanupTenant(c.s.tenantId); }
});
