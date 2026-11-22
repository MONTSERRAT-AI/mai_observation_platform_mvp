import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  AGENCY_PERMISSIONS,
  BUSINESS_GRANTABLE_KEYS,
  OWNER_ONLY_KEYS,
  SYSTEM_ROLE_PERMISSIONS,
  permissionDef,
  sanitizeBusinessPermissions,
  systemRoleEffectivePermissions,
} from '../../web/lib/permissions/catalog.js';
import { validateRolePermissions } from '../../web/lib/permissions/delegation.js';

/**
 * HOOKS-1 §6 — `automations.outbound.manage`: the agency and the Dueño only. Recepción, Profesional
 * and ANY custom role get nothing — the key cannot be put in a role, survives no sanitization, and
 * an agency override of the setter/staff role cannot carry it.
 */

const KEY = 'automations.outbound.manage' as const;

test('the key exists, is owner-only, sensitive, module-free, in the automations area', () => {
  const d = permissionDef(KEY);
  assert.equal(d.area, 'automations');
  assert.equal(d.module, null);
  assert.equal(d.sensitive, true);
  assert.deepEqual(new Set(OWNER_ONLY_KEYS), new Set([KEY, 'inbox.channels.manage', 'booking_page.address']));
});

test('agency holds it; the Dueño holds it by tier (with or without an override); nobody else does', () => {
  assert.ok(AGENCY_PERMISSIONS.has(KEY));
  assert.ok(systemRoleEffectivePermissions('owner', SYSTEM_ROLE_PERMISSIONS.owner).has(KEY));
  // An agency override of the Dueño role (a narrower set) does not drop it.
  assert.ok(systemRoleEffectivePermissions('owner', new Set(['agenda.view'])).has(KEY));
  for (const r of ['setter', 'staff'] as const) {
    assert.ok(!SYSTEM_ROLE_PERMISSIONS[r].has(KEY), `${r} default`);
    assert.ok(!systemRoleEffectivePermissions(r, SYSTEM_ROLE_PERMISSIONS[r]).has(KEY), `${r} effective`);
  }
  // The Dueño's EDITABLE set is unchanged, so editing / resetting the Dueño role keeps working.
  assert.ok(!SYSTEM_ROLE_PERMISSIONS.owner.has(KEY));
});

test('it can never be put in a business role: not grantable, refused on save, dropped when read from the DB', () => {
  assert.ok(!BUSINESS_GRANTABLE_KEYS.includes(KEY));
  assert.equal(validateRolePermissions([KEY]).ok, false);
  assert.equal(validateRolePermissions(['automations.view', KEY]).ok, false);
  // A row that somehow stored it (custom role, or a setter/staff override) grants nothing.
  assert.ok(!sanitizeBusinessPermissions([KEY, 'agenda.view']).has(KEY));
  // Even a custom role holding EVERY grantable key lacks it.
  assert.ok(!sanitizeBusinessPermissions(BUSINESS_GRANTABLE_KEYS).has(KEY));
});

test('access.ts binds the owner tier through systemRoleEffectivePermissions (source contract)', () => {
  const src = readFileSync(new URL('../../web/lib/access.ts', import.meta.url), 'utf8');
  assert.match(src, /systemRoleEffectivePermissions\(\s*clientRole,/);
  // Custom roles go through sanitize only — never the owner-tier binding.
  assert.match(src, /permissions = closeOverRequirements\(sanitizeBusinessPermissions\(membership\.role_permissions\)\)/);
});

test('every outbound route goes through the one gate', async () => {
  const { readdirSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = new URL('../../web/app/api/outbound/', import.meta.url).pathname;
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (f === 'route.ts') files.push(p);
    }
  };
  walk(root);
  assert.ok(files.length >= 12, `found ${files.length} routes`);
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    const handlers = src.match(/export async function (GET|POST|PUT|PATCH|DELETE)/g) ?? [];
    const gated = src.match(/withOutboundAccess\(req, clientId, \{ mutation: (true|false) \}/g) ?? [];
    assert.equal(gated.length, handlers.length, `${f}: every handler is gated`);
    for (const m of src.matchAll(/export async function (POST|PUT|PATCH|DELETE)[\s\S]*?withOutboundAccess\(req, clientId, \{ mutation: (true|false) \}/g)) {
      assert.equal(m[2], 'true', `${f}: ${m[1]} is a same-origin mutation`);
    }
  }
});
