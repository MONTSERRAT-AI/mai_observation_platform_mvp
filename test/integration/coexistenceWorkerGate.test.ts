import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { parseMetaCoexistenceEvents } from '../../src/inboxChannels/coexistenceWebhook.js';
import { ingestMetaCoexistenceEvent } from '../../src/inboxChannels/coexistenceIngress.js';
import { runNativeAssistantOnce } from '../../src/nativeAssistant/worker.js';
import { cleanupTenant, closeDb, seedScenario } from './fixtures.js';

/**
 * saas-ES — the Worker's real cycle processes coexistence events (here: a contact-sync chunk) with
 * ONLY the base Meta variables, exactly like the staging Worker, which has no Embedded Signup
 * switch (META_CHANNELS_ENABLED / META_SIGNUP_CONFIG_ID live on Web only). Before this fix the
 * cycle waited for the signup switch and every history / contacts / echo event stayed pending.
 */
const KEYS = ['META_APP_ID', 'META_APP_SECRET', 'META_GRAPH_VERSION', 'META_WEBHOOK_VERIFY_TOKEN', 'META_CHANNELS_ENABLED', 'META_SIGNUP_CONFIG_ID', 'NATIVE_ASSISTANT_ENABLED'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const tenants: string[] = [];
after(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

function baseOnly(): void {
  process.env.META_APP_ID = '1234567890';
  process.env.META_APP_SECRET = 'test-only-secret';
  process.env.META_GRAPH_VERSION = 'v23.0';
  process.env.META_WEBHOOK_VERIFY_TOKEN = 'test-only-verify';
  delete process.env.META_CHANNELS_ENABLED;
  delete process.env.META_SIGNUP_CONFIG_ID;
  delete process.env.NATIVE_ASSISTANT_ENABLED;
}

const officialId = () => BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 15)}`).toString();
let n = 0;
const number = () => `57302${String(Date.now()).slice(-4)}${String(++n).padStart(3, '0')}`;

async function lineWithContactChunk(): Promise<{ accountId: string; tenantId: string; clientId: string; customer2: string }> {
  const s = await seedScenario({ enableCrm: true });
  tenants.push(s.tenantId);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  const phone = officialId(), waba = officialId(), business = number(), customer = number(), customer2 = number();
  const a = (await query<{ id: string }>(
    `INSERT INTO inbox_channel_accounts(tenant_id,client_id,kind,transport,label,address,state,external_account_id,waba_id,
       access_token_encrypted,last_verified_at,catalog_authorized_at,origin,connection_type)
     VALUES($1,$2,'whatsapp','meta','Coexistencia (prueba)',$3,'verification_pending',$4,$5,$6,now()-interval '1 minute',now(),'embedded_signup','coexistence') RETURNING id`,
    [s.tenantId, s.clientId, `+${business}`, phone, waba, encrypt('test-only-token')])).rows[0];
  await query(`INSERT INTO inbox_channel_coexistence(account_id,tenant_id,client_id) VALUES($1,$2,$3)`, [a.id, s.tenantId, s.clientId]);
  const values: Record<string, string> = { WABA: waba, PHONE_ID: phone, BUSINESS: business, CUSTOMER: customer, CUSTOMER2: customer2, TS: String(Math.floor(Date.now() / 1000)), ID: randomUUID() };
  const raw = readFileSync(new URL('../fixtures/meta-coexistence/contacts-add.json', import.meta.url), 'utf8');
  const payload = JSON.parse(raw.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, k: string) => values[k] ?? `{{${k}}}`));
  for (const event of parseMetaCoexistenceEvents(payload)) await ingestMetaCoexistenceEvent(event);
  return { accountId: a.id, tenantId: s.tenantId, clientId: s.clientId, customer2 };
}

const syncStates = async (accountId: string) =>
  (await query<{ state: string }>(`SELECT state FROM inbox_channel_sync_events WHERE account_id = $1 ORDER BY created_at`, [accountId])).rows.map((r) => r.state);

test('with only the base Meta variables (no signup switch), the Worker cycle processes a pending coexistence event', async () => {
  baseOnly();
  const l = await lineWithContactChunk();
  assert.deepEqual(await syncStates(l.accountId), ['pending']);
  await runNativeAssistantOnce();
  assert.deepEqual(await syncStates(l.accountId), ['done']);
  const contacts = Number((await query<{ n: string }>(`SELECT count(*) AS n FROM contacts WHERE tenant_id = $1 AND client_id = $2 AND phone_e164 = $3`, [l.tenantId, l.clientId, `+${l.customer2}`])).rows[0].n);
  assert.equal(contacts, 1, 'the synced contact exists in MAI');
});

test('without the base Meta variables the cycle leaves coexistence events alone', async () => {
  baseOnly();
  const l = await lineWithContactChunk();
  delete process.env.META_APP_SECRET;
  await runNativeAssistantOnce();
  assert.deepEqual(await syncStates(l.accountId), ['pending']);
});
