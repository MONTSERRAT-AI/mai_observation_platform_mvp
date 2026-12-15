import { strict as assert } from 'node:assert';
import { createDecipheriv, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { query, withTransaction } from '../../src/db/client.js';
import { encrypt } from '../../src/crypto.js';
import { localWallClockToUtc } from '../../src/scheduling/timezone.js';
import { createAppointment } from '../../src/scheduling/booking.js';
import { sanitizeStagingCopy, tableCounts } from '../../src/staging/sanitize.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow, type Scenario } from './fixtures.js';
import { WED, upcomingWeekday } from './clock.js';

/**
 * ops-1 §3 — the staging sanitizer against a real database seeded with production-shaped data. It
 * runs in a transaction that is ROLLED BACK at the end (it rewrites every row in the DB, and the
 * test DB is shared), and every assertion runs on that same connection before the rollback.
 */

const STAGING_KEY = 'ab'.repeat(32);
const ROLLBACK = new Error('rollback (expected)');
let s: Scenario;
let userId: string;
const ids: Record<string, string> = {};

after(async () => {
  if (s) await cleanupTenant(s.tenantId);
  if (userId) await query(`DELETE FROM "user" WHERE id = $1`, [userId]);
  await closeDb();
});

before(async () => {
  s = await seedScenario({ enableScheduling: true, enableCrm: true });
  userId = await seedMember(s.tenantId);
  const { connectionId } = await seedWorkflow(s.tenantId, s.clientId, `wf-${randomUUID().slice(0, 6)}`);
  ids.connection = connectionId;
  const c1 = await query<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name, phone_e164, email)
     VALUES ($1, $2, 'whatsapp', '573001234567', 'Ana Real', '+573001234567', 'Ana.Real@Example.com') RETURNING id`,
    [s.tenantId, s.clientId],
  );
  ids.ana = c1.rows[0].id;
  // Same last 2 digits and country code as Ana → must still get a DIFFERENT masked number.
  const c2 = await query<{ id: string }>(
    `INSERT INTO contacts (tenant_id, client_id, channel, channel_user_id, name, phone_e164)
     VALUES ($1, $2, 'whatsapp', 'CO.AbCdEf1234567890', 'Beto Real', '+573109999967') RETURNING id`,
    [s.tenantId, s.clientId],
  );
  ids.beto = c2.rows[0].id;
  await query(
    `INSERT INTO contact_identities (tenant_id, client_id, contact_id, kind, value) VALUES
       ($1, $2, $3, 'phone', '+573001234567'), ($1, $2, $3, 'email', 'ana.real@example.com'),
       ($1, $2, $4, 'external', 'CO.AbCdEf1234567890'), ($1, $2, $4, 'phone', '+573109999967')`,
    [s.tenantId, s.clientId, ids.ana, ids.beto],
  );
  const appt = await createAppointment({
    tenantId: s.tenantId, siteId: s.siteId, serviceId: s.serviceBeard, staffId: s.staffA,
    startAt: localWallClockToUtc(`${upcomingWeekday(WED, 7)}T10:00`, 'America/Bogota'),
    origin: 'internal', createdByType: 'agent', scopeClientId: s.clientId, now: new Date(Date.now() - 60_000),
    customerName: 'Ana Real', customerPhone: '+573001234567', channel: 'whatsapp',
  });
  assert.ok(appt.ok);
  ids.appt = appt.ok ? appt.value.id : '';
  await query(`UPDATE appointments SET guest_phone = '+573001234567', guest_email = 'ANA.real@example.com ' WHERE id = $1`, [ids.appt]);
  await query(`UPDATE staff SET phone = '+573155550011', email = 'barbero@gallery.example' WHERE id = $1`, [s.staffA]);
  await query(`INSERT INTO user_profiles (user_id, phone_e164, phone_country) VALUES ($1, '+573207770022', 'CO')`, [userId]);
  const dst = await query<{ id: string }>(
    `INSERT INTO outbound_destinations (tenant_id, client_id, name, url, secret_encrypted, previous_secret_encrypted, previous_secret_expires_at, status)
     VALUES ($1, $2, 'n8n prod', 'https://n8n.gallery.example/webhook/x', $3, $3, now() + interval '1 day', 'active') RETURNING id`,
    [s.tenantId, s.clientId, encrypt('whsec_prod')],
  );
  ids.dst = dst.rows[0].id;
  await query(
    `INSERT INTO outbound_triggers (tenant_id, client_id, name, enabled, kind, event_type, filters, fields, destination_id)
     VALUES ($1, $2, 'T', true, 'event', 'appointment.created', '{}', '{appointment.id}', $3)`,
    [s.tenantId, s.clientId, ids.dst],
  );
  await query(
    `INSERT INTO handoff_webhooks (tenant_id, n8n_workflow_id, url, secret_encrypted, enabled) VALUES ($1, 'wf', 'https://n8n.gallery.example/webhook/reply', $2, true)`,
    [s.tenantId, encrypt('handoff_prod')],
  );
  await query(
    `INSERT INTO handoff_tokens (tenant_id, n8n_connection_id, token_hash, token_prefix, capabilities) VALUES ($1, $2, 'prodhash', 'mai_', '{}')`,
    [s.tenantId, ids.connection],
  );
  await query(
    `INSERT INTO session (id, "expiresAt", token, "updatedAt", "userId") VALUES ($1, now() + interval '1 day', $1, now(), $2)`,
    [randomUUID(), userId],
  );
  await query(`INSERT INTO verification (id, identifier, value, "expiresAt") VALUES ($1, 'x', 'y', now() + interval '1 day')`, [randomUUID()]);
  // saas-3.4a: an engine turn copied from production.
  const conv = await query<{ id: string }>(`INSERT INTO conversations (tenant_id, n8n_workflow_id, conversation_ref, client_id) VALUES ($1, 'wf-x', '573001234567', $2) RETURNING id`, [s.tenantId, s.clientId]);
  await query(`INSERT INTO agent_turns (tenant_id, client_id, conversation_id, due_at, first_inbound_at, last_inbound_at) VALUES ($1, $2, $3, now(), now(), now())`, [s.tenantId, s.clientId, conv.rows[0].id]);
  await query(
    `INSERT INTO account (id, "accountId", "providerId", "userId", "accessToken", "refreshToken", password, "createdAt", "updatedAt")
     VALUES ($1, $1, 'google', $2, 'ya29.prod', '1//prod', NULL, now(), now()), ($3, $3, 'credential', $2, NULL, NULL, 'scrypt-hash', now(), now())`,
    [randomUUID(), userId, randomUUID()],
  );
});

function decryptWith(keyHex: string, payload: string): string {
  const [iv, tag, data] = payload.split(':').map((p) => Buffer.from(p, 'base64'));
  const d = createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

test('sanitize: every step verified OK, and nothing in the copy can reach a real person or system', async () => {
  await assert.rejects(
    withTransaction(async (c) => {
      const before = await tableCounts(c);
      const steps = await sanitizeStagingCopy(c, { stagingEncryptionKey: STAGING_KEY });
      assert.ok(steps.length >= 15 && steps.every((x) => x.ok), 'every step reports OK');

      // Row counts are identical — screens look like production.
      assert.deepEqual(await tableCounts(c), before);

      const one = async <R>(sql: string, p: unknown[] = []) => (await c.query<R>(sql, p)).rows[0];

      // Outbound: paused, invalid URL, secret replaced with a STAGING-key ciphertext; trigger off.
      const d = await one<{ status: string; url: string; secret_encrypted: string; previous_secret_encrypted: string | null }>(
        `SELECT status, url, secret_encrypted, previous_secret_encrypted FROM outbound_destinations WHERE id = $1`, [ids.dst]);
      assert.equal(d.status, 'paused');
      assert.equal(d.url, `https://staging.invalid/outbound/${ids.dst}`);
      assert.equal(d.previous_secret_encrypted, null);
      assert.match(decryptWith(STAGING_KEY, d.secret_encrypted), /^staging-unusable-/);
      assert.equal((await one<{ n: number }>(`SELECT count(*)::int n FROM outbound_triggers WHERE tenant_id = $1 AND enabled`, [s.tenantId])).n, 0);

      // Handoff + n8n.
      const hw = await one<{ url: string; secret_encrypted: string }>(`SELECT url, secret_encrypted FROM handoff_webhooks WHERE tenant_id = $1`, [s.tenantId]);
      assert.match(hw.url, /^https:\/\/staging\.invalid\/handoff\//);
      assert.match(decryptWith(STAGING_KEY, hw.secret_encrypted), /^staging-unusable-/);
      const n8n = await one<{ is_active: boolean; n8n_base_url: string }>(`SELECT is_active, n8n_base_url FROM n8n_connections WHERE id = $1`, [ids.connection]);
      assert.equal(n8n.is_active, false);
      assert.match(n8n.n8n_base_url, /^https:\/\/staging\.invalid\/n8n\//);

      // Machine keys revoked (the production bot cannot authenticate), sessions/verification gone,
      // Google tokens gone, password kept.
      const tok = await one<{ revoked_at: Date | null; token_hash: string }>(`SELECT revoked_at, token_hash FROM handoff_tokens WHERE tenant_id = $1`, [s.tenantId]);
      assert.ok(tok.revoked_at);
      assert.notEqual(tok.token_hash, 'prodhash');
      assert.equal((await one<{ n: number }>(`SELECT count(*)::int n FROM session`)).n, 0);
      assert.equal((await one<{ n: number }>(`SELECT count(*)::int n FROM verification`)).n, 0);
      const accts = (await c.query<{ providerId: string; accessToken: string | null; refreshToken: string | null; password: string | null }>(
        `SELECT "providerId", "accessToken", "refreshToken", password FROM account WHERE "userId" = $1 ORDER BY "providerId"`, [userId])).rows;
      assert.deepEqual(accts.map((a) => [a.providerId, a.accessToken, a.refreshToken, a.password]), [
        ['credential', null, null, 'scrypt-hash'],
        ['google', null, null, null],
      ]);
      // App user keeps the login email.
      assert.match((await one<{ email: string }>(`SELECT email FROM "user" WHERE id = $1`, [userId])).email, /@test\.local$/);

      // Phones: country code + last 2 kept, middle «00…», consistent across tables, unique.
      const ana = await one<{ phone_e164: string; channel_user_id: string; email: string; name: string }>(
        `SELECT phone_e164, channel_user_id, email, name FROM contacts WHERE id = $1`, [ids.ana]);
      const beto = await one<{ phone_e164: string; channel_user_id: string; name: string }>(
        `SELECT phone_e164, channel_user_id, name FROM contacts WHERE id = $1`, [ids.beto]);
      assert.equal(ana.name, 'Ana Real', 'names stay identical');
      assert.match(ana.phone_e164, /^\+5700\d{6}67$/);
      assert.match(beto.phone_e164, /^\+5700\d{6}67$/);
      assert.notEqual(ana.phone_e164, beto.phone_e164, 'same cc + last2 still distinct');
      assert.equal(ana.channel_user_id, ana.phone_e164.slice(1), 'wa_id masked through the same map');
      assert.match(beto.channel_user_id, /^CO\.STG[0-9A-F]{20}$/, 'BSUID (an address) hashed');
      assert.equal(ana.email, `c-${(await one<{ h: string }>(`SELECT left(md5('ana.real@example.com'), 16) h`)).h}@staging.invalid`);
      const idents = (await c.query<{ contact_id: string; kind: string; value: string }>(
        `SELECT contact_id, kind, value FROM contact_identities WHERE tenant_id = $1 ORDER BY kind, value`, [s.tenantId])).rows;
      assert.ok(idents.some((i) => i.contact_id === ids.ana && i.kind === 'phone' && i.value === ana.phone_e164));
      assert.ok(idents.some((i) => i.contact_id === ids.ana && i.kind === 'email' && i.value === ana.email));
      assert.ok(idents.some((i) => i.contact_id === ids.beto && i.kind === 'external' && i.value === beto.channel_user_id));
      const ap = await one<{ guest_phone: string; guest_email: string }>(`SELECT guest_phone, guest_email FROM appointments WHERE id = $1`, [ids.appt]);
      assert.equal(ap.guest_phone, ana.phone_e164);
      assert.equal(ap.guest_email, ana.email, 'case/whitespace-insensitive, same hash as the contact');

      // Staff contact data.
      const st = await one<{ phone: string; email: string }>(`SELECT phone, email FROM staff WHERE id = $1`, [s.staffA]);
      assert.match(st.phone, /^\+5700\d{6}11$/);
      assert.match(st.email, /^s-[0-9a-f]{16}@staging\.invalid$/);
      assert.match((await one<{ phone_e164: string }>(`SELECT phone_e164 FROM user_profiles WHERE user_id = $1`, [userId])).phone_e164, /^\+5700\d{6}22$/);

      // saas-3.4a: production's engine turns (customer texts) are gone.
      assert.equal((await one<{ n: number }>(`SELECT count(*)::int n FROM agent_turns`)).n, 0);

      // No original number survives anywhere it was stored.
      for (const n of ['573001234567', '573109999967', '573155550011', '573207770022']) {
        const hit = await one<{ n: number }>(
          `SELECT (SELECT count(*) FROM contacts WHERE phone_e164 LIKE '%'||$1 OR channel_user_id = $1)
                + (SELECT count(*) FROM contact_identities WHERE value LIKE '%'||$1)
                + (SELECT count(*) FROM appointments WHERE guest_phone LIKE '%'||$1)
                + (SELECT count(*) FROM staff WHERE phone LIKE '%'||$1)
                + (SELECT count(*) FROM user_profiles WHERE phone_e164 LIKE '%'||$1) AS n`, [n]);
        assert.equal(Number(hit.n), 0, n);
      }
      throw ROLLBACK;
    }),
    (e: unknown) => e === ROLLBACK,
  );
  // Rolled back: the shared test DB is untouched.
  const still = await query<{ phone_e164: string }>(`SELECT phone_e164 FROM contacts WHERE id = $1`, [ids.ana]);
  assert.equal(still.rows[0].phone_e164, '+573001234567');
});

test('sanitize is idempotent (a second pass on an already-sanitized copy still verifies)', async () => {
  await assert.rejects(
    withTransaction(async (c) => {
      await sanitizeStagingCopy(c, { stagingEncryptionKey: STAGING_KEY });
      const steps = await sanitizeStagingCopy(c, { stagingEncryptionKey: STAGING_KEY });
      assert.ok(steps.every((x) => x.ok));
      throw ROLLBACK;
    }),
    (e: unknown) => e === ROLLBACK,
  );
});

test('sanitize fails closed on an unknown secret column (schema drift)', async () => {
  await assert.rejects(
    withTransaction(async (c) => {
      await c.query(`ALTER TABLE tenants ADD COLUMN stripe_secret text`);
      await sanitizeStagingCopy(c, { stagingEncryptionKey: STAGING_KEY });
    }),
    /unknown secret column\(s\) tenants\.stripe_secret/,
  );
});
