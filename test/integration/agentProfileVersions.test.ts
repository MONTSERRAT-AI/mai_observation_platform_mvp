import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import type { PoolClient } from 'pg';
import { pool, query } from '../../src/db/client.js';
import { down, up } from '../../migrations/1851800000000_agent-profile-versions.js';
import { assemblePrompt } from '../../src/agentProfile/assemble.js';
import { loadBusinessSnapshot } from '../../src/agentProfile/businessData.js';
import { GALLERY_V1_PAYLOAD } from '../../src/agentProfile/galleryV1.js';
import {
  discardDraft, getPublishedProfile, listProfileVersions, publishDraft, rollbackTo, saveDraft, type ProfileActor,
} from '../../src/agentProfile/versions.js';
import { cleanupTenant, closeDb, seedScenario } from './fixtures.js';

/**
 * saas-3.3 — versioned configuration per client (migration 1851800000000): drafts, atomic audited
 * publication, one published version per client, frozen history, rollback in one action, tenant
 * isolation, and the assembly fed by the live business data.
 */

after(closeDb);

const ACTOR: ProfileActor = { userId: null, name: 'script:test' };
const ENV = { MAI_ENV: '', RAILWAY_ENVIRONMENT_NAME: '' };
const withGreeting = (greeting: string) => ({ ...GALLERY_V1_PAYLOAD, greeting });
const audits = async (clientId: string) =>
  (await query<{ action: string; version_no: number | null; previous_published_version_no: number | null; environment: string; detail: Record<string, unknown> }>(
    `SELECT action, version_no, previous_published_version_no, environment, detail FROM agent_profile_audit WHERE client_id = $1 ORDER BY created_at, id`, [clientId])).rows;

test('draft → publish → new draft → publish: one published version, the old one superseded, everything audited', async () => {
  const s = await seedScenario();
  try {
    const p = { tenantId: s.tenantId, clientId: s.clientId, actor: ACTOR, env: ENV };
    assert.equal(await getPublishedProfile(s.tenantId, s.clientId), null, 'no configuration until one is published');
    assert.deepEqual(await publishDraft(p), { ok: false, code: 'no_draft' });

    const d1 = await saveDraft({ ...p, payload: GALLERY_V1_PAYLOAD });
    assert.ok(d1.ok && d1.version.status === 'draft' && d1.version.version_no === 1);
    const d1b = await saveDraft({ ...p, payload: withGreeting('¡Hola! Soy Nick.') });
    assert.ok(d1b.ok && d1b.version.id === d1.version.id, 'saving again replaces the same draft');
    const d1c = await saveDraft({ ...p, payload: GALLERY_V1_PAYLOAD });
    assert.ok(d1c.ok);

    const p1 = await publishDraft(p);
    assert.ok(p1.ok && p1.version.status === 'published' && p1.version.core_version === 'core@1' && p1.version.pack_version === 'barberia@1');
    assert.ok(p1.ok && p1.version.published_at && (p1.version.validation_report as { ok: boolean }).ok === true);
    const pub = await getPublishedProfile(s.tenantId, s.clientId);
    assert.deepEqual(pub && { core: pub.coreVersion, pack: pub.packVersion, payload: pub.payload },
      { core: 'core@1', pack: 'barberia@1', payload: JSON.parse(JSON.stringify(GALLERY_V1_PAYLOAD)) });

    const d2 = await saveDraft({ ...p, payload: withGreeting('¡Hola! Soy Nick, de Gallery.') });
    assert.ok(d2.ok && d2.version.version_no === 2);
    assert.equal((await getPublishedProfile(s.tenantId, s.clientId))?.versionId, p1.ok ? p1.version.id : null, 'a draft changes nothing published');
    const p2 = await publishDraft(p);
    assert.ok(p2.ok && p2.version.version_no === 2);

    const versions = await listProfileVersions(s.tenantId, s.clientId);
    assert.deepEqual(versions.map((v) => [v.version_no, v.status]), [[2, 'published'], [1, 'superseded']]);
    assert.ok(versions[1].superseded_at);
    assert.deepEqual((await audits(s.clientId)).map((a) => [a.action, a.version_no, a.previous_published_version_no, a.environment]), [
      ['draft_saved', 1, null, 'production'], ['draft_saved', 1, null, 'production'], ['draft_saved', 1, null, 'production'],
      ['published', 1, null, 'production'], ['draft_saved', 2, null, 'production'], ['published', 2, 1, 'production'],
    ]);
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

test('the validator refuses to publish an invalid step order or what core@1 cannot render; nothing changes, the refusal is audited', async () => {
  const s = await seedScenario();
  try {
    const p = { tenantId: s.tenantId, clientId: s.clientId, actor: ACTOR, env: ENV };
    await saveDraft({ ...p, payload: GALLERY_V1_PAYLOAD });
    const first = await publishDraft(p);
    assert.ok(first.ok);
    const swapped = GALLERY_V1_PAYLOAD.steps.map((x) => ({ ...x }));
    const i = swapped.findIndex((x) => x.key === 'profesional');
    const j = swapped.findIndex((x) => x.key === 'fecha_hora');
    [swapped[i], swapped[j]] = [swapped[j], swapped[i]];
    const draft = await saveDraft({ ...p, payload: { ...GALLERY_V1_PAYLOAD, steps: swapped } });
    assert.ok(draft.ok && (draft.version.validation_report as { ok: boolean }).ok === false, 'a draft may be unfinished; its report says so');
    const refused = await publishDraft(p);
    assert.ok(!refused.ok && refused.code === 'invalid');
    assert.ok(!refused.ok && refused.report?.steps.some((x) => x.code === 'order' && x.before === 'profesional' && x.after === 'fecha_hora'));
    assert.equal((await getPublishedProfile(s.tenantId, s.clientId))?.versionId, first.version.id, 'the published version is untouched');
    assert.deepEqual((await listProfileVersions(s.tenantId, s.clientId)).map((v) => v.status), ['draft', 'published']);
    const last = (await audits(s.clientId)).at(-1)!;
    assert.equal(last.action, 'publish_refused');
    assert.ok(JSON.stringify(last.detail).includes('"order"'));

    // A schema-invalid payload is not even saved as a draft.
    const bad = await saveDraft({ ...p, payload: { ...GALLERY_V1_PAYLOAD, prompt: 'free text' } });
    assert.ok(!bad.ok && bad.code === 'invalid_payload');
    // core@1 refuses «usted».
    await saveDraft({ ...p, payload: { ...GALLERY_V1_PAYLOAD, address_form: 'usted' } });
    const usted = await publishDraft(p);
    assert.ok(!usted.ok && usted.report?.core.some((x) => x.code === 'core1_address_form'));
    // A discarded draft disappears; its trace stays in the audit.
    assert.ok((await discardDraft(p)).ok);
    assert.deepEqual((await listProfileVersions(s.tenantId, s.clientId)).map((v) => v.status), ['published']);
    assert.equal((await audits(s.clientId)).at(-1)!.action, 'draft_discarded');
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

test('rollback is one action: an older version is published again as a new version; the history only grows', async () => {
  const s = await seedScenario();
  try {
    const p = { tenantId: s.tenantId, clientId: s.clientId, actor: ACTOR, env: ENV };
    await saveDraft({ ...p, payload: GALLERY_V1_PAYLOAD });
    await publishDraft(p);
    await saveDraft({ ...p, payload: withGreeting('Hola, soy Nick.') });
    await publishDraft(p);
    await saveDraft({ ...p, payload: withGreeting('Un borrador en curso.') });

    const rb = await rollbackTo({ ...p, versionNo: 1 });
    assert.ok(rb.ok && rb.version.version_no === 4 && rb.version.status === 'published' && rb.version.restored_from_version_no === 1);
    assert.deepEqual(rb.ok && rb.version.payload, JSON.parse(JSON.stringify(GALLERY_V1_PAYLOAD)));
    assert.deepEqual((await listProfileVersions(s.tenantId, s.clientId)).map((v) => [v.version_no, v.status]),
      [[4, 'published'], [3, 'draft'], [2, 'superseded'], [1, 'superseded']], 'the draft is left alone');
    const a = (await audits(s.clientId)).at(-1)!;
    assert.deepEqual([a.action, a.version_no, a.previous_published_version_no, a.detail], ['rolled_back', 4, 2, { restored_from_version_no: 1 }]);

    assert.deepEqual(await rollbackTo({ ...p, versionNo: 4 }), { ok: false, code: 'already_published' });
    assert.deepEqual(await rollbackTo({ ...p, versionNo: 3 }), { ok: false, code: 'version_not_found' }, 'a draft is not a rollback target');
    assert.deepEqual(await rollbackTo({ ...p, versionNo: 99 }), { ok: false, code: 'version_not_found' });
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

test('the database itself keeps the rules: one draft and one published per client, frozen history, insert-only audit', async () => {
  const s = await seedScenario();
  try {
    const p = { tenantId: s.tenantId, clientId: s.clientId, actor: ACTOR, env: ENV };
    await saveDraft({ ...p, payload: GALLERY_V1_PAYLOAD });
    const pub = await publishDraft(p);
    assert.ok(pub.ok);
    const code = async (sql: string, params: unknown[]) => {
      try { await query(sql, params); return null; } catch (e) { return (e as { code?: string }).code; }
    };
    const insert = (status: string, no: number) => code(
      `INSERT INTO agent_profile_versions (tenant_id, client_id, version_no, status, payload, core_version, pack_version, published_at)
       VALUES ($1,$2,$3,$4,'{}'::jsonb,'core@1','barberia@1', CASE WHEN $4 = 'draft' THEN NULL ELSE now() END)`,
      [s.tenantId, s.clientId, no, status]);
    assert.equal(await insert('published', 50), '23505', 'a second published version is refused');
    assert.equal(await insert('draft', 51), null);
    assert.equal(await insert('draft', 52), '23505', 'a second draft is refused');
    assert.equal(await code(`UPDATE agent_profile_versions SET payload = '{}'::jsonb WHERE id = $1`, [pub.version.id]), '42501', 'a published payload is frozen');
    assert.equal(await code(`UPDATE agent_profile_versions SET status = 'draft' WHERE id = $1`, [pub.version.id]), '42501', 'published → draft is not allowed');
    assert.equal(await code(`DELETE FROM agent_profile_versions WHERE id = $1`, [pub.version.id]), '42501', 'a published version is never deleted');
    assert.equal(await code(`UPDATE agent_profile_audit SET action = 'published' WHERE client_id = $1`, [s.clientId]), '42501');
    assert.equal(await code(`DELETE FROM agent_profile_audit WHERE client_id = $1`, [s.clientId]), '42501');
    assert.equal(await code(
      `INSERT INTO agent_profile_versions (tenant_id, client_id, version_no, status, payload, core_version, pack_version)
       VALUES ($1,$2,60,'draft','{}'::jsonb,'core@1','barberia@1')`, [randomUUID(), s.otherClientId]), '23503', 'client and tenant must match');
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

test('two publications at once: exactly one wins, one published version remains', async () => {
  const s = await seedScenario();
  try {
    const p = { tenantId: s.tenantId, clientId: s.clientId, actor: ACTOR, env: ENV };
    await saveDraft({ ...p, payload: GALLERY_V1_PAYLOAD });
    const [a, b] = await Promise.all([publishDraft(p), publishDraft(p)]);
    assert.deepEqual([a.ok, b.ok].sort(), [false, true]);
    const loser = a.ok ? b : a;
    assert.deepEqual(loser, { ok: false, code: 'no_draft' }, 'the second one finds no draft left to publish');
    const statuses = (await listProfileVersions(s.tenantId, s.clientId)).map((v) => v.status);
    assert.deepEqual(statuses, ['published']);
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

test('tenant and client isolation: nobody reads or changes another tenant’s or client’s versions', async () => {
  const a = await seedScenario();
  const b = await seedScenario();
  try {
    await saveDraft({ tenantId: a.tenantId, clientId: a.clientId, payload: GALLERY_V1_PAYLOAD, actor: ACTOR, env: ENV });
    await publishDraft({ tenantId: a.tenantId, clientId: a.clientId, actor: ACTOR, env: ENV });
    // Tenant B naming tenant A's client.
    assert.deepEqual(await saveDraft({ tenantId: b.tenantId, clientId: a.clientId, payload: GALLERY_V1_PAYLOAD, actor: ACTOR, env: ENV }), { ok: false, code: 'client_not_found' });
    assert.deepEqual(await publishDraft({ tenantId: b.tenantId, clientId: a.clientId, actor: ACTOR, env: ENV }), { ok: false, code: 'client_not_found' });
    assert.deepEqual(await rollbackTo({ tenantId: b.tenantId, clientId: a.clientId, versionNo: 1, actor: ACTOR, env: ENV }), { ok: false, code: 'client_not_found' });
    assert.deepEqual(await discardDraft({ tenantId: b.tenantId, clientId: a.clientId, actor: ACTOR, env: ENV }), { ok: false, code: 'client_not_found' });
    assert.equal(await getPublishedProfile(b.tenantId, a.clientId), null);
    assert.deepEqual(await listProfileVersions(b.tenantId, a.clientId), []);
    // Another client of the same tenant has nothing.
    assert.equal(await getPublishedProfile(a.tenantId, a.otherClientId), null);
    assert.equal(await loadBusinessSnapshot({ tenantId: b.tenantId, clientId: a.clientId, now: new Date() }), null);
    assert.equal((await getPublishedProfile(a.tenantId, a.clientId))?.coreVersion, 'core@1');
  } finally {
    await cleanupTenant(a.tenantId);
    await cleanupTenant(b.tenantId);
  }
});

test('assembly from the database: the published configuration + live hours and closures of the client’s site', async () => {
  const s = await seedScenario({ openingHours: { tue: [{ start: '10:00', end: '20:00' }], wed: [{ start: '10:00', end: '20:00' }] } });
  try {
    await saveDraft({ tenantId: s.tenantId, clientId: s.clientId, payload: GALLERY_V1_PAYLOAD, actor: ACTOR, env: ENV });
    await publishDraft({ tenantId: s.tenantId, clientId: s.clientId, actor: ACTOR, env: ENV });
    const now = new Date();
    const from = new Date(now.getTime() + 3 * 86_400_000);
    await query(`INSERT INTO schedule_exceptions (tenant_id, site_id, staff_id, starts_at, ends_at, public_reason, reason)
                 VALUES ($1,$2,NULL,$3,$4,'site_closed','texto interno que nunca sale')`,
      [s.tenantId, s.siteId, from, new Date(from.getTime() + 3_600_000)]);
    const business = await loadBusinessSnapshot({ tenantId: s.tenantId, clientId: s.clientId, now });
    assert.ok(business);
    assert.deepEqual([business.clientName, business.siteId, business.activeSites, business.timeZone], ['Business A', s.siteId, 1, 'America/Bogota']);
    const profile = await getPublishedProfile(s.tenantId, s.clientId);
    assert.ok(profile);
    const out = assemblePrompt({
      profile, business,
      turn: { context: { version: 1, mode: 'bot', conversation_id: 'c', through_message_id: 'm', history_is_authorization: false, messages: [], truncated: false }, currentText: 'hola', conversationId: 'c', messageId: 'm', now },
    });
    assert.ok(out.system.includes('Horario semanal:\nLunes: Cerrado\nMartes y miércoles: 10:00–20:00\nJueves a domingo: Cerrado\nCierres de los próximos 14 días:\n- La sede está cerrada'));
    assert.ok(!out.system.includes('texto interno'));
    assert.ok(out.system.startsWith('# System Prompt — Nick, recepcionista virtual de Business A — QA v1'));
    assert.equal(out.configVersionId, profile.versionId);
    // A second active site: core@1 cannot render it, so the assembly refuses.
    await query(`INSERT INTO sites (tenant_id, client_id, slug, name, timezone, opening_hours) VALUES ($1,$2,$3,'Sede 2','America/Bogota','{}'::jsonb)`,
      [s.tenantId, s.clientId, `s2-${s.tenantId.slice(0, 8)}`]);
    const two = await loadBusinessSnapshot({ tenantId: s.tenantId, clientId: s.clientId, now });
    assert.equal(two?.activeSites, 2);
    assert.equal(two?.siteId, null);
    assert.throws(() => assemblePrompt({ profile, business: two!, turn: { context: {}, currentText: 'x', conversationId: 'c', messageId: 'm', now } }), /not valid/);
  } finally {
    await cleanupTenant(s.tenantId);
  }
});

/** Run the migration MODULE's own statements on one client (same technique as setterMigration). */
async function runMigration(client: PoolClient, fn: (pgm: { sql: (s: string) => void }) => Promise<void>) {
  const sqls: string[] = [];
  await fn({ sql: (sql: string) => sqls.push(sql) });
  for (const sql of sqls) await client.query(sql);
}

test('1851800000000: down drops both tables and their functions, up recreates them (inside a rolled-back transaction)', async () => {
  const client = await pool.connect();
  const tables = async () => (await client.query<{ t: string }>(
    `SELECT tablename AS t FROM pg_tables WHERE tablename IN ('agent_profile_versions','agent_profile_audit') ORDER BY 1`)).rows.map((r) => r.t);
  try {
    await client.query('BEGIN');
    assert.deepEqual(await tables(), ['agent_profile_audit', 'agent_profile_versions']);
    await runMigration(client, down);
    assert.deepEqual(await tables(), []);
    await runMigration(client, up);
    assert.deepEqual(await tables(), ['agent_profile_audit', 'agent_profile_versions']);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
