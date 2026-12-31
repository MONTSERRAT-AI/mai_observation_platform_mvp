import { isDeepStrictEqual } from 'node:util';
import { query, withTransaction } from '../db/client.js';
import { assistantEnvironment, engineTestClientIds } from '../assistant/mode.js';
import { listProfileVersions, publishDraft, saveDraft } from '../agentProfile/versions.js';
import { TEST_CLIENT_SERVICES, TEST_CLIENT_STAFF, TEST_CLIENT_V2_PAYLOAD, TEST_CLIENT_VERSIONS } from '../agentProfile/testClientV1.js';

/**
 * saas-3.4c — prepare MAI's TEST client in STAGING for the engine (operator decision, 2026-12-11):
 * its own fictional business data and its own published configuration, so stop C can run without a
 * single value of Gallery's.
 *
 * What it does (idempotent: a second run changes nothing):
 *   - the three test services (TEST_CLIENT_SERVICES), created by name when absent and offered at the
 *     client's single active site;
 *   - the two test barbers (TEST_CLIENT_STAFF) at that site, created by name when absent, doing those
 *     three services. Staff already there are left exactly as they are;
 *   - the configuration TEST_CLIENT_V2_PAYLOAD saved and published against core@2 + barberia@2
 *     (saas-3.6; src/agentProfile/versions.ts, the same validation as any publish) when the published
 *     one differs in its values or its versions.
 * It never touches the switch (client_assistant_settings), the site, the connection or anything of
 * another client.
 *
 * Refuses, changing nothing, unless ALL of these hold:
 *   - the process is staging (src/assistant/mode.ts assistantEnvironment: MAI_ENV=staging and not
 *     Railway production);
 *   - the client is listed in MAI_ENGINE_TEST_CLIENT_IDS (engineTestClientIds);
 *   - the client exists, is not a default client, and has exactly one active site (core@1);
 *   - its published configuration, if any, was published by this script (never overwrites a
 *     configuration somebody else published).
 */

export const SCRIPT_ACTOR = { userId: null, name: 'script:engine-test-client' } as const;

export class EngineTestClientRefused extends Error {}

export interface EngineTestClientPlan {
  clientName: string;
  siteId: string;
  servicesToCreate: string[];
  servicesToOffer: string[];
  staffToCreate: string[];
  staffServiceLinksToCreate: number;
  publish: 'publish' | 'unchanged';
}

type Env = Record<string, string | undefined>;

async function readState(tenantId: string, clientId: string) {
  const client = (await query<{ name: string; is_default: boolean }>(
    `SELECT name, is_default FROM clients WHERE id = $1 AND tenant_id = $2`, [clientId, tenantId])).rows[0];
  if (!client || client.is_default) throw new EngineTestClientRefused('El cliente no existe o es el cliente por defecto.');
  const sites = (await query<{ id: string }>(`SELECT id FROM sites WHERE tenant_id = $1 AND client_id = $2 AND active`, [tenantId, clientId])).rows;
  if (sites.length !== 1) throw new EngineTestClientRefused(`El cliente tiene ${sites.length} sedes activas; core@2 necesita exactamente una.`);
  const siteId = sites[0].id;
  const services = (await query<{ id: string; name: string; offered: boolean }>(
    `SELECT s.id, s.name, EXISTS (SELECT 1 FROM site_services ss WHERE ss.tenant_id = s.tenant_id AND ss.site_id = $3 AND ss.service_id = s.id) AS offered
       FROM services s WHERE s.tenant_id = $1 AND s.client_id = $2 AND s.name = ANY($4::text[])`,
    [tenantId, clientId, siteId, TEST_CLIENT_SERVICES.map((s) => s.name)])).rows;
  const staff = (await query<{ id: string; name: string }>(
    `SELECT id, name FROM staff WHERE tenant_id = $1 AND site_id = $2 AND name = ANY($3::text[])`, [tenantId, siteId, [...TEST_CLIENT_STAFF]])).rows;
  const links = staff.length && services.length
    ? Number((await query<{ n: number }>(
      `SELECT count(*)::int AS n FROM staff_services WHERE tenant_id = $1 AND staff_id = ANY($2::uuid[]) AND service_id = ANY($3::uuid[])`,
      [tenantId, staff.map((s) => s.id), services.map((s) => s.id)])).rows[0].n)
    : 0;
  const versions = await listProfileVersions(tenantId, clientId);
  const published = versions.find((v) => v.status === 'published') ?? null;
  return { client, siteId, services, staff, links, published };
}

function guard(clientId: string, env: Env): void {
  if (assistantEnvironment(env) !== 'staging') throw new EngineTestClientRefused('Solo corre en staging (MAI_ENV=staging, fuera de Railway production).');
  if (!engineTestClientIds(env).includes(clientId.toLowerCase())) {
    throw new EngineTestClientRefused('El cliente no está en MAI_ENGINE_TEST_CLIENT_IDS: solo se prepara el cliente de prueba.');
  }
}

export async function planEngineTestClient(tenantId: string, clientId: string, env: Env = process.env): Promise<EngineTestClientPlan> {
  guard(clientId, env);
  const st = await readState(tenantId, clientId);
  if (st.published && st.published.published_by_name !== SCRIPT_ACTOR.name) {
    throw new EngineTestClientRefused('El cliente ya tiene una configuración publicada por otra persona; no se reemplaza.');
  }
  const haveServices = new Set(st.services.map((s) => s.name));
  const haveStaff = new Set(st.staff.map((s) => s.name));
  return {
    clientName: st.client.name,
    siteId: st.siteId,
    servicesToCreate: TEST_CLIENT_SERVICES.map((s) => s.name).filter((n) => !haveServices.has(n)),
    servicesToOffer: TEST_CLIENT_SERVICES.map((s) => s.name).filter((n) => !st.services.find((x) => x.name === n)?.offered),
    staffToCreate: TEST_CLIENT_STAFF.filter((n) => !haveStaff.has(n)),
    staffServiceLinksToCreate: TEST_CLIENT_STAFF.length * TEST_CLIENT_SERVICES.length - st.links,
    publish: st.published && isDeepStrictEqual(st.published.payload, TEST_CLIENT_V2_PAYLOAD)
      && st.published.core_version === TEST_CLIENT_VERSIONS.core && st.published.pack_version === TEST_CLIENT_VERSIONS.pack ? 'unchanged' : 'publish',
  };
}

export async function applyEngineTestClient(tenantId: string, clientId: string, env: Env = process.env): Promise<{ before: EngineTestClientPlan; after: EngineTestClientPlan; versionNo: number | null }> {
  const before = await planEngineTestClient(tenantId, clientId, env);
  await withTransaction(async (db) => {
    const siteId = before.siteId;
    const serviceIds: string[] = [];
    for (const s of TEST_CLIENT_SERVICES) {
      const found = (await db.query<{ id: string }>(`SELECT id FROM services WHERE tenant_id = $1 AND client_id = $2 AND name = $3 ORDER BY created_at, id LIMIT 1`,
        [tenantId, clientId, s.name])).rows[0];
      const id = found?.id ?? (await db.query<{ id: string }>(
        `INSERT INTO services (tenant_id, client_id, name, duration_min, price, description) VALUES ($1, $2, $3, $4, $5, 'Servicio de prueba (staging).') RETURNING id`,
        [tenantId, clientId, s.name, s.durationMin, s.price])).rows[0].id;
      await db.query(`INSERT INTO site_services (tenant_id, site_id, service_id) SELECT $1, $2, $3
                       WHERE NOT EXISTS (SELECT 1 FROM site_services WHERE tenant_id = $1 AND site_id = $2 AND service_id = $3)`, [tenantId, siteId, id]);
      serviceIds.push(id);
    }
    for (const name of TEST_CLIENT_STAFF) {
      const found = (await db.query<{ id: string }>(`SELECT id FROM staff WHERE tenant_id = $1 AND site_id = $2 AND name = $3 ORDER BY created_at, id LIMIT 1`,
        [tenantId, siteId, name])).rows[0];
      const staffId = found?.id ?? (await db.query<{ id: string }>(
        `INSERT INTO staff (tenant_id, site_id, name, working_hours, title) VALUES ($1, $2, $3, '{}'::jsonb, 'Barbero de prueba') RETURNING id`,
        [tenantId, siteId, name])).rows[0].id;
      for (const serviceId of serviceIds) {
        await db.query(`INSERT INTO staff_services (tenant_id, staff_id, service_id) SELECT $1, $2, $3
                         WHERE NOT EXISTS (SELECT 1 FROM staff_services WHERE tenant_id = $1 AND staff_id = $2 AND service_id = $3)`, [tenantId, staffId, serviceId]);
      }
    }
  });
  let versionNo: number | null = null;
  if (before.publish === 'publish') {
    const d = await saveDraft({ tenantId, clientId, payload: TEST_CLIENT_V2_PAYLOAD, versions: TEST_CLIENT_VERSIONS, actor: SCRIPT_ACTOR, env: env as NodeJS.ProcessEnv });
    if (!d.ok) throw new EngineTestClientRefused(`La configuración no se pudo guardar: ${d.code}`);
    const p = await publishDraft({ tenantId, clientId, versions: TEST_CLIENT_VERSIONS, actor: SCRIPT_ACTOR, env: env as NodeJS.ProcessEnv });
    if (!p.ok) throw new EngineTestClientRefused(`La configuración no se pudo publicar: ${p.code}`);
    versionNo = p.version.version_no;
  }
  return { before, after: await planEngineTestClient(tenantId, clientId, env), versionNo };
}

/** The client's tenant (the script takes only the client id). */
export async function tenantOfClient(clientId: string): Promise<string | null> {
  return (await query<{ tenant_id: string }>(`SELECT tenant_id FROM clients WHERE id = $1`, [clientId])).rows[0]?.tenant_id ?? null;
}
