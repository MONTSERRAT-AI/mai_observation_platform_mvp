import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { after, mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { query } from '../../src/db/client.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { getConversationChannel } from '../../src/db/repositories/inboxChannels.js';
import { listLegacyWhatsAppLines } from '../../src/db/repositories/legacyWhatsAppLines.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';

let currentUser = '';
mock.module('../../web/lib/session.ts', { namedExports: {
  getServerSession: async () => ({ user: { id: currentUser, email: `${currentUser}@test.local` }, session: {} }),
} });
const requireWeb = createRequire(pathToFileURL(resolve('web/lib/access.ts')));
mock.module(pathToFileURL(requireWeb.resolve('next/navigation')).href, { namedExports: {
  redirect: () => { throw new Error('redirect'); }, notFound: () => { throw new Error('notFound'); },
} });
mock.module(pathToFileURL(requireWeb.resolve('next/headers')).href, { namedExports: {
  headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }),
} });
const { loadChannelSettings, saveLegacyWhatsAppLine, removeLegacyWhatsAppLine, startChannelOnboarding } =
  await import('../../web/lib/channelActions.js');
const tenants: string[] = [];
after(async () => {
  for (const tenantId of tenants) await cleanupTenant(tenantId);
  await closeDb();
});
async function setup() {
  const s = await seedScenario();
  tenants.push(s.tenantId);
  for (const clientId of [s.clientId, s.otherClientId]) {
    await setClientModuleEnabled({ tenantId: s.tenantId, clientId, moduleKey: 'inbox', enabled: true });
  }
  return { ...s, agency: await seedMember(s.tenantId, { role: 'admin' }) };
}

test('only agency can declare, correct and withdraw; a receiver never guesses a channel for past messages', async t => {
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected provider call'); });
  const s = await setup(), other = await setup();
  const owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  const reader = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  const phone = '+12025550191', corrected = '+12025550192';
  await seedWorkflow(s.tenantId, s.clientId, 'shared-test-workflow');
  const thread = (await query<{id: string}>(`
    INSERT INTO conversations (tenant_id,n8n_workflow_id,conversation_ref,mode)
    VALUES ($1,'shared-test-workflow',$2,'pending') RETURNING id`, [s.tenantId, phone])).rows[0].id;
  currentUser = s.agency;
  const initial = await loadChannelSettings(s.clientId);
  assert.ok(initial.ok);
  assert.deepEqual(initial.legacyLines, []);
  assert.equal(initial.canDeclareLegacy, true);
  assert.deepEqual(initial.accounts, []);
  for (const invalid of ['2025550191', 'CO.12025550191', '+1 202 555 0191/+1 202 555 0192', '+123']) {
    assert.equal((await saveLegacyWhatsAppLine(s.clientId, invalid)).ok, false);
  }
  assert.equal((await saveLegacyWhatsAppLine(s.defaultClientId, phone)).ok, false);
  assert.equal((await saveLegacyWhatsAppLine(other.clientId, phone)).ok, false);
  const saved = await Promise.all([
    saveLegacyWhatsAppLine(s.clientId, '+1 (202) 555-0191'), saveLegacyWhatsAppLine(s.clientId, phone),
  ]);
  assert.ok(saved.every(r => r.ok), 'a repeat confirmation on the same business is idempotent');
  assert.equal((await saveLegacyWhatsAppLine(s.otherClientId, phone)).ok, false);
  assert.equal((await removeLegacyWhatsAppLine(s.otherClientId, phone)).ok, false);
  const competing = '+12025550196';
  const owners = [s.clientId, s.otherClientId];
  const attempts = await Promise.all(owners.map(clientId => saveLegacyWhatsAppLine(clientId, competing)));
  assert.equal(attempts.filter(r => r.ok).length, 1, 'a contested receiver has exactly one owner');
  await removeLegacyWhatsAppLine(owners[attempts.findIndex(r => r.ok)], competing);
  assert.equal((await saveLegacyWhatsAppLine(s.otherClientId, competing)).ok, true);
  assert.equal((await saveLegacyWhatsAppLine(s.clientId, competing, phone)).ok, false, 'a failed correction preserves the original');
  currentUser = other.agency;
  assert.equal((await saveLegacyWhatsAppLine(other.clientId, phone)).ok, false);
  assert.equal((await loadChannelSettings(s.clientId)).ok, false);
  assert.deepEqual(await listLegacyWhatsAppLines(other.tenantId, other.clientId), []);

  for (const member of [owner, reader]) {
    currentUser = member;
    const settings = await loadChannelSettings(s.clientId);
    assert.ok(settings.ok);
    assert.equal(settings.canDeclareLegacy, false);
    assert.equal(settings.canManage, member === owner);
    assert.deepEqual(settings.legacyLines, [{receiverNumber: phone, state: 'confirmed'}]);
    assert.deepEqual(settings.accounts, []);
    assert.equal((await saveLegacyWhatsAppLine(s.clientId, corrected, phone)).ok, false);
    assert.equal((await removeLegacyWhatsAppLine(s.clientId, phone)).ok, false);
    assert.equal((await loadChannelSettings(s.otherClientId)).ok, false);
  }
  currentUser = s.agency;
  assert.equal((await saveLegacyWhatsAppLine(s.clientId, corrected, phone)).ok, true);
  assert.equal((await saveLegacyWhatsAppLine(s.clientId, '+12025550193', phone)).ok, false, 'stale edit');
  assert.equal((await removeLegacyWhatsAppLine(s.clientId, phone)).ok, false, 'stale removal');
  assert.deepEqual(await listLegacyWhatsAppLines(s.tenantId, s.clientId), [{receiverNumber: corrected, state: 'confirmed'}]);
  assert.equal((await removeLegacyWhatsAppLine(s.clientId, corrected)).ok, true);
  assert.deepEqual(await listLegacyWhatsAppLines(s.tenantId, s.clientId), []);
  assert.equal(await getConversationChannel(s.tenantId, s.clientId, thread), null);
  assert.deepEqual((await query('SELECT conversation_ref,mode FROM conversations WHERE id=$1', [thread])).rows,
    [{conversation_ref: phone, mode:'pending'}]);
  assert.equal(network.mock.callCount(), 0);
});

test('both connection types remain independent; the same verified native receiver triggers review', async () => {
  const s = await setup();
  currentUser = s.agency;
  const nativePhone = '+12025550194', legacyPhone = '+12025550195';
  const native = (await query<{id: string}>(`
    INSERT INTO inbox_channel_accounts (tenant_id,client_id,kind,label,address,state,last_verified_at,disconnected_at)
    VALUES ($1,$2,'whatsapp','Cuenta de prueba',$3,'disconnected',now(),now()) RETURNING id`, [s.tenantId, s.clientId, '+1 (202) 555-0194'])).rows[0].id;
  const nativeOnly = await loadChannelSettings(s.clientId);
  assert.ok(nativeOnly.ok);
  assert.deepEqual(nativeOnly.legacyLines, []);
  assert.equal((await saveLegacyWhatsAppLine(s.clientId, nativePhone)).ok, false);
  assert.equal((await saveLegacyWhatsAppLine(s.clientId, legacyPhone)).ok, true);
  assert.equal((await saveLegacyWhatsAppLine(s.clientId, nativePhone, legacyPhone)).ok, false);
  const both = await loadChannelSettings(s.clientId);
  assert.ok(both.ok);
  assert.deepEqual(both.accounts, nativeOnly.accounts);
  assert.deepEqual(both.legacyLines, [{receiverNumber: legacyPhone, state: 'confirmed'}]);
  const newNumber = await startChannelOnboarding(s.clientId, {kind: 'whatsapp'});
  assert.ok(newNumber.ok);
  assert.notEqual(newNumber.account.id, native, 'adding a number does not hijack the disconnected account');
  assert.equal(newNumber.account.address, null);
  const resume = await startChannelOnboarding(s.clientId, {kind: 'whatsapp', accountId: native});
  assert.ok(resume.ok);
  assert.equal(resume.account.id, native);

  // A subsequent native onboarding in a different business is independent of the
  // declaration. The read detects the new ambiguity without leaking its identity.
  await query(`
    INSERT INTO inbox_channel_accounts (tenant_id,client_id,kind,label,address,state,last_verified_at)
    VALUES ($1,$2,'whatsapp','Cuenta de otro negocio',$3,'verification_pending',now())`,
    [s.tenantId, s.otherClientId, legacyPhone]);
  const ambiguous = await loadChannelSettings(s.clientId);
  assert.ok(ambiguous.ok);
  assert.deepEqual(ambiguous.legacyLines, [{receiverNumber: legacyPhone, state: 'review'}]);
  assert.ok(!JSON.stringify(ambiguous).includes('Cuenta de otro negocio'));
});
