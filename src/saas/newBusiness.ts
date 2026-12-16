import type { PoolClient } from 'pg';
import { withTransaction } from '../db/client.js';
import { CLIENT_COLUMNS, type ClientRow } from '../db/repositories/clients.js';
import type { ClientModuleKey } from '../modules/registry.js';
import { BARBERIA_V2 } from '../agentProfile/packs/barberia.js';
import type { ProfilePayload } from '../agentProfile/schema.js';
import { DEFAULT_STEPS_BARBERIA } from '../agentProfile/steps.js';
import { saveDraftIn, type ProfileActor } from '../agentProfile/versions.js';
import { ADDRESS_MAX, ADDRESS_MIN, checkBookingAddress } from '../scheduling/bookingAddress.js';
import { DEFAULT_SCHEDULING_CONFIG } from '../scheduling/types.js';
import { isClientModuleEnabled } from '../db/repositories/clientModules.js';

/**
 * saas-C1 — creating a business needs no n8n (operator, 2026-12-15). One transaction writes:
 *   - the client, in the agency's tenant (like Gallery; the Dueño is a member scoped to it);
 *   - its modules CRM, Inbox and Agenda (without «inbox» the native entry drops its messages);
 *   - ONE site, INACTIVE, named after the business, America/Bogota, no opening hours and a booking
 *     address derived from the name. Inactive = no public page and no bookings until the Dueño sets
 *     the hours and activates it;
 *   - an UNPUBLISHED draft of the assistant's configuration on núcleo@2 + barbería@2, «siempre tú»,
 *     confirmation before booking off — the standard for every new business. It is unfinished on
 *     purpose (no invented slogan, city or staff names); publishing stays an operator step.
 * The Dueño's invitation is created right after by the same screen (createInvitationAction), so it
 * keeps every rule of the invitation flow (conflicts, audit, copyable link, no email in staging).
 *
 * n8n stays optional: a client with workflows works exactly as before. Nothing here reads or writes
 * n8n, Meta or the assistant switch (a client without a switch row stays on its default).
 */

export const NEW_BUSINESS_MODULES: readonly ClientModuleKey[] = Object.freeze(['crm', 'inbox', 'scheduling']);
export const NEW_BUSINESS_VERSIONS = Object.freeze({ core: 'core@2', pack: 'barberia@2' });
export const NEW_BUSINESS_TIMEZONE = 'America/Bogota';
export const NEW_BUSINESS_ASSISTANT_NAME = 'Mai';

/** The draft every new business starts from. Only facts MAI knows (its name); the rest stays empty. */
export function newBusinessProfilePayload(businessName: string): ProfilePayload {
  return {
    schema_version: 1,
    vertical: 'barberia',
    assistant_name: NEW_BUSINESS_ASSISTANT_NAME,
    greeting: `¡Hola! Soy ${NEW_BUSINESS_ASSISTANT_NAME}, de ${businessName.trim()}. ¿En qué te puedo ayudar?`.slice(0, 300),
    address_form: 'tu',
    confirm_before_booking: false,
    emoji_policy: 'despedida_tras_reserva',
    steps: DEFAULT_STEPS_BARBERIA.map((s) => ({ ...s })),
    escalation_reasons_enabled: [...BARBERIA_V2.escalationReasons],
    about: { cancelacion: null, abono: null, parqueadero: null, llegadas_tarde: null, sin_cita: null, ninos: null, concepto: null, enlaces: [], otros: [] },
    legacy_overrides: null,
  };
}

/**
 * Booking-address candidates for a business name, in order: the name itself (accents removed,
 * lowercase, words joined by hyphens, 3–40 characters, not reserved), then the same with -2, -3…
 * A name that yields nothing usable starts from «negocio». PURE.
 */
export function siteAddressCandidates(businessName: string, count = 20): string[] {
  const base0 = businessName
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, ADDRESS_MAX).replace(/-+$/g, '');
  const base = base0.length >= ADDRESS_MIN ? base0 : base0 ? `negocio-${base0}` : 'negocio';
  const out: string[] = [];
  if (checkBookingAddress(base).ok) out.push(base);
  for (let n = 2; out.length < count && n < count + 2; n++) {
    const suffix = `-${n}`;
    const cand = `${base.slice(0, ADDRESS_MAX - suffix.length).replace(/-+$/g, '')}${suffix}`;
    if (checkBookingAddress(cand).ok) out.push(cand);
  }
  return out;
}

export interface NewBusiness {
  client: ClientRow;
  site: { id: string; slug: string };
  draftVersionNo: number;
}

export class NewBusinessError extends Error {
  constructor(readonly code: 'no_site_address' | 'draft_refused', message: string) { super(message); }
}

async function insertSite(db: PoolClient, tenantId: string, clientId: string, name: string): Promise<{ id: string; slug: string }> {
  for (const slug of siteAddressCandidates(name)) {
    const taken = await db.query(
      `SELECT 1 FROM sites WHERE slug = $1 UNION ALL SELECT 1 FROM site_slug_history WHERE slug = $1 LIMIT 1`, [slug]);
    if (taken.rowCount) continue;
    await db.query('SAVEPOINT new_business_site');
    try {
      const r = await db.query<{ id: string; slug: string }>(
        `INSERT INTO sites (tenant_id, client_id, slug, name, address, timezone, opening_hours, scheduling_config, active)
         VALUES ($1, $2, $3, $4, NULL, $5, '{}'::jsonb, $6, false)
         RETURNING id, slug`,
        [tenantId, clientId, slug, name.slice(0, 120), NEW_BUSINESS_TIMEZONE, JSON.stringify(DEFAULT_SCHEDULING_CONFIG)]);
      await db.query('RELEASE SAVEPOINT new_business_site');
      return r.rows[0];
    } catch (err) {
      await db.query('ROLLBACK TO SAVEPOINT new_business_site');
      if ((err as { code?: string }).code !== '23505') throw err; // taken in the meantime → next candidate
    }
  }
  throw new NewBusinessError('no_site_address', 'No encontramos una dirección libre para la página de la sede.');
}

/**
 * Where a business WITHOUT workflows lands when something opens its workflow list (the header's
 * business switcher, «Abrir espacio del negocio»): its Inbox, or its dashboard without that module.
 */
export async function landingWithoutWorkflows(tenantId: string, clientId: string): Promise<string> {
  return (await isClientModuleEnabled(tenantId, clientId, 'inbox')) ? `/clients/${clientId}/inbox` : `/clients/${clientId}/analytics`;
}

/** Create a business with everything it needs to work in MAI without n8n (see the header). */
export async function createNewBusiness(params: { tenantId: string; name: string; actor: ProfileActor; env?: NodeJS.ProcessEnv }): Promise<NewBusiness> {
  const name = params.name.trim();
  return withTransaction(async (db) => {
    const client = (await db.query<ClientRow>(
      `INSERT INTO clients (tenant_id, name) VALUES ($1, $2) RETURNING ${CLIENT_COLUMNS}`, [params.tenantId, name])).rows[0];
    for (const moduleKey of NEW_BUSINESS_MODULES) {
      await db.query(
        `INSERT INTO client_modules (tenant_id, client_id, module_key, enabled, settings) VALUES ($1, $2, $3, true, '{}'::jsonb)`,
        [params.tenantId, client.id, moduleKey]);
    }
    const site = await insertSite(db, params.tenantId, client.id, name);
    const draft = await saveDraftIn(db, {
      tenantId: params.tenantId, clientId: client.id, payload: newBusinessProfilePayload(name),
      versions: { ...NEW_BUSINESS_VERSIONS }, actor: params.actor, env: params.env,
    });
    if (!draft.ok) throw new NewBusinessError('draft_refused', `La configuración inicial no se pudo guardar: ${draft.code}`);
    return { client, site, draftVersionNo: draft.version.version_no };
  });
}
