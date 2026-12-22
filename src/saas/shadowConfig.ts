import { isDeepStrictEqual } from 'node:util';
import { query } from '../db/client.js';
import { GALLERY_V1_PAYLOAD } from '../agentProfile/galleryV1.js';
import type { ProfilePayload } from '../agentProfile/schema.js';
import { getPublishedProfile, publishDraft, saveDraft } from '../agentProfile/versions.js';
import { engineShadowClientIds } from '../assistant/mode.js';

/**
 * saas-S — Gallery's configuration for the shadow week (operator, 2026-12-14): Gallery v1's content
 * (name, greeting, «Sobre el negocio», steps) on núcleo@2 + barbería@2, «Siempre tú», confirmation
 * before booking OFF, late arrival grace 10 minutes. Published as a NEW version of the client's configuration; n8n never reads it.
 *
 * Only for a client on MAI_ENGINE_SHADOW_CLIENT_IDS (any environment): the script refuses any other.
 * Dry-run by default; idempotent (an identical published version is left alone).
 */
export const SHADOW_VERSIONS = Object.freeze({ core: 'core@2', pack: 'barberia@2' });
export const GALLERY_SHADOW_PAYLOAD: ProfilePayload = Object.freeze({
  ...GALLERY_V1_PAYLOAD, address_form: 'tu', confirm_before_booking: false, late_grace_minutes: 10,
}) as ProfilePayload;
export const SHADOW_CONFIG_ACTOR = { userId: null, name: 'script:shadow-config' } as const;

export class ShadowConfigRefused extends Error {}
type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;

export interface ShadowConfigPlan {
  clientName: string;
  current: { core: string; pack: string } | null;
  action: 'publish' | 'unchanged';
}

export async function planShadowConfig(clientId: string, env: Env = process.env): Promise<ShadowConfigPlan & { tenantId: string }> {
  if (!engineShadowClientIds(env).includes(clientId.toLowerCase())) {
    throw new ShadowConfigRefused('El cliente no está en MAI_ENGINE_SHADOW_CLIENT_IDS: la configuración de sombra solo se publica para un cliente en sombra.');
  }
  const c = (await query<{ tenant_id: string; name: string }>(`SELECT tenant_id, name FROM clients WHERE id = $1 AND NOT is_default`, [clientId])).rows[0];
  if (!c) throw new ShadowConfigRefused('El cliente no existe.');
  const published = await getPublishedProfile(c.tenant_id, clientId);
  const same = published && published.coreVersion === SHADOW_VERSIONS.core && published.packVersion === SHADOW_VERSIONS.pack
    && isDeepStrictEqual(published.payload, GALLERY_SHADOW_PAYLOAD);
  return { tenantId: c.tenant_id, clientName: c.name, current: published ? { core: published.coreVersion, pack: published.packVersion } : null, action: same ? 'unchanged' : 'publish' };
}

export async function applyShadowConfig(clientId: string, env: Env = process.env): Promise<{ plan: ShadowConfigPlan; versionNo: number | null }> {
  const plan = await planShadowConfig(clientId, env);
  if (plan.action === 'unchanged') return { plan, versionNo: null };
  const d = await saveDraft({ tenantId: plan.tenantId, clientId, payload: GALLERY_SHADOW_PAYLOAD, versions: SHADOW_VERSIONS, actor: SHADOW_CONFIG_ACTOR, env: env as NodeJS.ProcessEnv });
  if (!d.ok) throw new ShadowConfigRefused(`La configuración no se pudo guardar: ${d.code}`);
  const p = await publishDraft({ tenantId: plan.tenantId, clientId, versions: SHADOW_VERSIONS, actor: SHADOW_CONFIG_ACTOR, env: env as NodeJS.ProcessEnv });
  if (!p.ok) throw new ShadowConfigRefused(`La configuración no se pudo publicar: ${p.code}`);
  return { plan, versionNo: p.version.version_no };
}
