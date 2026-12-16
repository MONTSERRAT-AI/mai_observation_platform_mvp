import type { PoolClient } from 'pg';
import { pool, withTransaction } from '../db/client.js';
import { assistantEnvironment } from '../assistant/mode.js';
import type { PublishedProfile } from './assemble.js';
import { CORES, CURRENT_CORE, CURRENT_PACK, PACKS } from './registry.js';
import { parseProfilePayload } from './schema.js';
import { validateProfile, type ValidationReport } from './validate.js';

/**
 * saas-3.3 — THE way to change a client's configuration (agent_profile_versions, migration
 * 1851800000000). One draft and one published version per client; publishing is atomic and audited;
 * every older version is kept, so going back is one action (rollbackTo).
 *
 * Every function takes the tenant AND the client and filters by both: a caller can never read or
 * change another tenant's versions. The client row is locked (FOR UPDATE) for the length of each
 * change, so two publications of the same client are serialized; the partial unique indexes are the
 * second barrier. No UI and no route uses this yet (version 2 brings the settings screen).
 */

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;
type Runner = Pick<PoolClient, 'query'>;

export interface ProfileActor {
  userId: string | null;
  /** Kept in the audit as it was. For scripts: «script:<name>». */
  name: string | null;
}

export type ProfileStatus = 'draft' | 'published' | 'superseded';

export interface ProfileVersion {
  id: string;
  tenant_id: string;
  client_id: string;
  version_no: number;
  status: ProfileStatus;
  payload: unknown;
  core_version: string;
  pack_version: string;
  validation_report: ValidationReport | Record<string, never>;
  restored_from_version_no: number | null;
  created_by_name: string | null;
  created_at: Date;
  updated_at: Date;
  published_by_name: string | null;
  published_at: Date | null;
  superseded_at: Date | null;
}

export type ProfileActionResult =
  | { ok: true; version: ProfileVersion }
  | { ok: false; code: 'client_not_found' | 'invalid_payload' | 'no_draft' | 'invalid' | 'version_not_found' | 'already_published'; report?: ValidationReport; issues?: Array<{ path: string; message: string }> };

const COLUMNS = `id, tenant_id, client_id, version_no, status, payload, core_version, pack_version, validation_report,
  restored_from_version_no, created_by_name, created_at, updated_at, published_by_name, published_at, superseded_at`;

async function lockClient(db: Runner, tenantId: string, clientId: string): Promise<boolean> {
  const r = await db.query(`SELECT 1 FROM clients WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [clientId, tenantId]);
  return (r.rowCount ?? 0) > 0;
}

async function activeSites(db: Runner, tenantId: string, clientId: string): Promise<number> {
  const r = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM sites WHERE tenant_id = $1 AND client_id = $2 AND active`, [tenantId, clientId]);
  return r.rows[0].n;
}

async function current(db: Runner, tenantId: string, clientId: string, status: 'draft' | 'published'): Promise<ProfileVersion | null> {
  const r = await db.query<ProfileVersion>(
    `SELECT ${COLUMNS} FROM agent_profile_versions WHERE tenant_id = $1 AND client_id = $2 AND status = $3`,
    [tenantId, clientId, status]);
  return r.rows[0] ?? null;
}

async function nextVersionNo(db: Runner, clientId: string): Promise<number> {
  const r = await db.query<{ n: number }>(
    `SELECT COALESCE(max(version_no), 0) + 1 AS n FROM agent_profile_versions WHERE client_id = $1`, [clientId]);
  return r.rows[0].n;
}

async function audit(db: Runner, row: {
  tenantId: string; clientId: string; action: string; versionNo: number | null; previous: number | null;
  coreVersion: string | null; packVersion: string | null; actor: ProfileActor; detail?: unknown; env: Env;
}): Promise<void> {
  await db.query(
    `INSERT INTO agent_profile_audit (tenant_id, client_id, action, version_no, previous_published_version_no,
       core_version, pack_version, actor_user_id, actor_name, environment, detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [row.tenantId, row.clientId, row.action, row.versionNo, row.previous, row.coreVersion, row.packVersion,
      row.actor.userId, row.actor.name?.slice(0, 200) ?? null, assistantEnvironment(row.env), JSON.stringify(row.detail ?? {})]);
}

/**
 * Creates or replaces the client's draft. The payload must match the schema (otherwise nothing is
 * saved); the step order and what the core can render are checked and stored in the report — a draft
 * may be unfinished, only publishing requires it to be valid.
 */
export interface SaveDraftParams {
  tenantId: string; clientId: string; payload: unknown; actor: ProfileActor; env?: Env;
  /** saas-3.6: build against these versions instead of the defaults (they must exist in the registry). */
  versions?: { core: string; pack: string };
}

export async function saveDraft(params: SaveDraftParams): Promise<ProfileActionResult> {
  const parsed = parseProfilePayload(params.payload);
  if (!parsed.ok) return { ok: false, code: 'invalid_payload', issues: parsed.issues };
  return withTransaction((db) => saveDraftIn(db, params));
}

/**
 * saas-C1 — saveDraft inside the CALLER's transaction (creating a business writes the client, its
 * modules, its site and this draft atomically). Same checks, same audit; the caller owns BEGIN/COMMIT.
 */
export async function saveDraftIn(db: Runner, params: SaveDraftParams): Promise<ProfileActionResult> {
  const env = params.env ?? process.env;
  const parsed = parseProfilePayload(params.payload);
  if (!parsed.ok) return { ok: false, code: 'invalid_payload', issues: parsed.issues };
  if (!(await lockClient(db, params.tenantId, params.clientId))) return { ok: false, code: 'client_not_found' };
  const coreVersion = params.versions?.core ?? CURRENT_CORE;
  const packVersion = params.versions?.pack ?? CURRENT_PACK[parsed.payload.vertical];
  if (!(coreVersion in CORES) || !(packVersion in PACKS)) return { ok: false, code: 'version_not_found' };
  const { report } = validateProfile(parsed.payload, { coreVersion, packVersion, activeSites: await activeSites(db, params.tenantId, params.clientId) });
  const existing = await current(db, params.tenantId, params.clientId, 'draft');
  let version: ProfileVersion;
  if (existing) {
    version = (await db.query<ProfileVersion>(
      `UPDATE agent_profile_versions SET payload = $3, core_version = $4, pack_version = $5, validation_report = $6,
              created_by = $7, created_by_name = $8, updated_at = now()
        WHERE id = $1 AND tenant_id = $2 RETURNING ${COLUMNS}`,
      [existing.id, params.tenantId, JSON.stringify(parsed.payload), coreVersion, packVersion, JSON.stringify(report),
        params.actor.userId, params.actor.name?.slice(0, 200) ?? null])).rows[0];
  } else {
    version = (await db.query<ProfileVersion>(
      `INSERT INTO agent_profile_versions (tenant_id, client_id, version_no, status, payload, core_version, pack_version,
         validation_report, created_by, created_by_name)
       VALUES ($1,$2,$3,'draft',$4,$5,$6,$7,$8,$9) RETURNING ${COLUMNS}`,
      [params.tenantId, params.clientId, await nextVersionNo(db, params.clientId), JSON.stringify(parsed.payload), coreVersion,
        packVersion, JSON.stringify(report), params.actor.userId, params.actor.name?.slice(0, 200) ?? null])).rows[0];
  }
  await audit(db, { tenantId: params.tenantId, clientId: params.clientId, action: 'draft_saved', versionNo: version.version_no,
    previous: null, coreVersion, packVersion, actor: params.actor, detail: { valid: report.ok }, env });
  return { ok: true, version };
}

export async function discardDraft(params: { tenantId: string; clientId: string; actor: ProfileActor; env?: Env }): Promise<ProfileActionResult> {
  const env = params.env ?? process.env;
  return withTransaction(async (db) => {
    if (!(await lockClient(db, params.tenantId, params.clientId))) return { ok: false, code: 'client_not_found' };
    const draft = await current(db, params.tenantId, params.clientId, 'draft');
    if (!draft) return { ok: false, code: 'no_draft' };
    await db.query(`DELETE FROM agent_profile_versions WHERE id = $1 AND tenant_id = $2`, [draft.id, params.tenantId]);
    await audit(db, { tenantId: params.tenantId, clientId: params.clientId, action: 'draft_discarded', versionNo: draft.version_no,
      previous: null, coreVersion: draft.core_version, packVersion: draft.pack_version, actor: params.actor, env });
    return { ok: true, version: draft };
  });
}

/** Moves the published version (if any) to superseded, in the caller’s transaction; returns it. */
async function swapPublished(db: Runner, tenantId: string, clientId: string): Promise<ProfileVersion | null> {
  const prev = await current(db, tenantId, clientId, 'published');
  if (prev) {
    await db.query(
      `UPDATE agent_profile_versions SET status = 'superseded', superseded_at = now(), updated_at = now()
        WHERE id = $1 AND tenant_id = $2`, [prev.id, tenantId]);
  }
  return prev;
}

/**
 * Publishes the client's draft: validates it again (schema, step order, what the core renders) against
 * the CURRENT core and pack (or the explicit `versions`, saas-3.6), and in one transaction supersedes the published version and publishes the
 * draft. A refusal changes nothing and is audited with the validator's issues.
 */
export async function publishDraft(params: {
  tenantId: string; clientId: string; actor: ProfileActor; env?: Env;
  /** saas-3.6: publish against these versions instead of the defaults (they must exist in the registry). */
  versions?: { core: string; pack: string };
}): Promise<ProfileActionResult> {
  const env = params.env ?? process.env;
  return withTransaction(async (db) => {
    if (!(await lockClient(db, params.tenantId, params.clientId))) return { ok: false, code: 'client_not_found' };
    const draft = await current(db, params.tenantId, params.clientId, 'draft');
    if (!draft) return { ok: false, code: 'no_draft' };
    const parsed = parseProfilePayload(draft.payload);
    const coreVersion = params.versions?.core ?? CURRENT_CORE;
    const packVersion = params.versions?.pack ?? (parsed.ok ? CURRENT_PACK[parsed.payload.vertical] : draft.pack_version);
    if (!(coreVersion in CORES) || !(packVersion in PACKS)) return { ok: false, code: 'version_not_found' };
    const checked = validateProfile(draft.payload, { coreVersion, packVersion, activeSites: await activeSites(db, params.tenantId, params.clientId) });
    const prevPublished = await current(db, params.tenantId, params.clientId, 'published');
    if (!checked.ok) {
      await audit(db, { tenantId: params.tenantId, clientId: params.clientId, action: 'publish_refused', versionNo: draft.version_no,
        previous: prevPublished?.version_no ?? null, coreVersion, packVersion, actor: params.actor,
        detail: { schema: checked.report.schema, steps: checked.report.steps, core: checked.report.core }, env });
      return { ok: false, code: 'invalid', report: checked.report };
    }
    const prev = await swapPublished(db, params.tenantId, params.clientId);
    const version = (await db.query<ProfileVersion>(
      `UPDATE agent_profile_versions SET status = 'published', payload = $3, core_version = $4, pack_version = $5,
              validation_report = $6, published_by = $7, published_by_name = $8, published_at = now(), updated_at = now()
        WHERE id = $1 AND tenant_id = $2 RETURNING ${COLUMNS}`,
      [draft.id, params.tenantId, JSON.stringify(checked.payload), coreVersion, packVersion, JSON.stringify(checked.report),
        params.actor.userId, params.actor.name?.slice(0, 200) ?? null])).rows[0];
    await audit(db, { tenantId: params.tenantId, clientId: params.clientId, action: 'published', versionNo: version.version_no,
      previous: prev?.version_no ?? null, coreVersion, packVersion, actor: params.actor, env });
    return { ok: true, version };
  });
}

/**
 * Going back, in one action: publishes a copy of an older version as a NEW version (the history only
 * grows), with the core and pack versions that version was published with, validated again against
 * them. The draft, if any, is left alone.
 */
export async function rollbackTo(params: {
  tenantId: string; clientId: string; versionNo: number; actor: ProfileActor; env?: Env;
}): Promise<ProfileActionResult> {
  const env = params.env ?? process.env;
  return withTransaction(async (db) => {
    if (!(await lockClient(db, params.tenantId, params.clientId))) return { ok: false, code: 'client_not_found' };
    const target = (await db.query<ProfileVersion>(
      `SELECT ${COLUMNS} FROM agent_profile_versions
        WHERE tenant_id = $1 AND client_id = $2 AND version_no = $3 AND status IN ('published','superseded')`,
      [params.tenantId, params.clientId, params.versionNo])).rows[0];
    if (!target) return { ok: false, code: 'version_not_found' };
    if (target.status === 'published') return { ok: false, code: 'already_published' };
    const checked = validateProfile(target.payload, {
      coreVersion: target.core_version, packVersion: target.pack_version, activeSites: await activeSites(db, params.tenantId, params.clientId),
    });
    const prevPublished = await current(db, params.tenantId, params.clientId, 'published');
    if (!checked.ok) {
      await audit(db, { tenantId: params.tenantId, clientId: params.clientId, action: 'publish_refused', versionNo: target.version_no,
        previous: prevPublished?.version_no ?? null, coreVersion: target.core_version, packVersion: target.pack_version,
        actor: params.actor, detail: { rollback: true, schema: checked.report.schema, steps: checked.report.steps, core: checked.report.core }, env });
      return { ok: false, code: 'invalid', report: checked.report };
    }
    const prev = await swapPublished(db, params.tenantId, params.clientId);
    const version = (await db.query<ProfileVersion>(
      `INSERT INTO agent_profile_versions (tenant_id, client_id, version_no, status, payload, core_version, pack_version,
         validation_report, restored_from_version_no, created_by, created_by_name, published_by, published_by_name, published_at)
       VALUES ($1,$2,$3,'published',$4,$5,$6,$7,$8,$9,$10,$9,$10,now()) RETURNING ${COLUMNS}`,
      [params.tenantId, params.clientId, await nextVersionNo(db, params.clientId), JSON.stringify(target.payload),
        target.core_version, target.pack_version, JSON.stringify(checked.report), target.version_no,
        params.actor.userId, params.actor.name?.slice(0, 200) ?? null])).rows[0];
    await audit(db, { tenantId: params.tenantId, clientId: params.clientId, action: 'rolled_back', versionNo: version.version_no,
      previous: prev?.version_no ?? null, coreVersion: target.core_version, packVersion: target.pack_version, actor: params.actor,
      detail: { restored_from_version_no: target.version_no }, env });
    return { ok: true, version };
  });
}

/** The client's published configuration, ready for assemblePrompt; null when it has none. */
export async function getPublishedProfile(tenantId: string, clientId: string, db: Runner = pool): Promise<PublishedProfile | null> {
  const v = await current(db, tenantId, clientId, 'published');
  return v ? { versionId: v.id, payload: v.payload, coreVersion: v.core_version, packVersion: v.pack_version } : null;
}

export async function listProfileVersions(tenantId: string, clientId: string, db: Runner = pool): Promise<ProfileVersion[]> {
  return (await db.query<ProfileVersion>(
    `SELECT ${COLUMNS} FROM agent_profile_versions WHERE tenant_id = $1 AND client_id = $2 ORDER BY version_no DESC`,
    [tenantId, clientId])).rows;
}
