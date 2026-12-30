import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { NEW_BUSINESS_MODULES, NEW_BUSINESS_VERSIONS, newBusinessProfilePayload, siteAddressCandidates } from '../../src/saas/newBusiness.js';
import { checkBookingAddress } from '../../src/scheduling/bookingAddress.js';
import { parseProfilePayload } from '../../src/agentProfile/schema.js';
import { validateProfile } from '../../src/agentProfile/validate.js';
import { NO_N8N_MODE_LABEL, NO_N8N_MODE_SUMMARY, noN8nModeConsequence } from '../../src/assistant/types.js';
import { buildSections, type NavContext } from '../../web/lib/sectionNav.js';
import { AGENCY_PERMISSIONS } from '../../web/lib/permissions/catalog.js';
import { N8N_OPTIONAL_LINE, WHATSAPP_LINE } from '../../web/components/home/homeCopy.js';

/**
 * saas-C1 — a business without n8n, the pure parts:
 *  - its booking address comes from its name, follows the address rules and has fallbacks;
 *  - its assistant draft is núcleo@2 + barbería@2, «siempre tú», no confirmation, nothing invented;
 *  - the rail hides «Actividad de automatizaciones» for a business without workflows only;
 *  - the words shown for it never ask for n8n; the home page no longer gates on n8n.
 */

test('booking address: from the name, accents removed, valid, unique, with fallbacks', () => {
  assert.equal(siteAddressCandidates('Barbería Ñandú')[0], 'barberia-nandu');
  assert.equal(siteAddressCandidates('  El   Corte  Fino!! ')[0], 'el-corte-fino');
  assert.equal(siteAddressCandidates('Demo')[0], 'demo-2', 'a reserved word is never offered as is');
  assert.equal(siteAddressCandidates('A')[0], 'negocio-a');
  assert.equal(siteAddressCandidates('¡¡¡')[0], 'negocio', 'a name with no usable letters starts from «negocio»');
  const long = siteAddressCandidates('Barbería de los Hermanos Rodríguez y Asociados del Norte de Bogotá');
  for (const c of long) {
    assert.ok(checkBookingAddress(c).ok, c);
    assert.ok(c.length <= 40, c);
  }
  assert.equal(new Set(long).size, long.length);
  assert.ok(long.length >= 10);
});

test('assistant draft: núcleo@2 + barbería@2, «siempre tú», no confirmation, nothing invented', () => {
  assert.deepEqual({ ...NEW_BUSINESS_VERSIONS }, { core: 'core@2', pack: 'barberia@2' });
  assert.deepEqual([...NEW_BUSINESS_MODULES], ['crm', 'inbox', 'scheduling']);
  const p = newBusinessProfilePayload('Barbería Norte');
  assert.ok(parseProfilePayload(p).ok, 'the draft matches the schema');
  assert.equal(p.address_form, 'tu');
  assert.equal(p.confirm_before_booking, false);
  assert.equal(p.legacy_overrides, null, 'no invented slogan, city or staff names');
  assert.ok(Object.entries(p.about).every(([k, v]) => (k === 'enlaces' || k === 'otros' ? Array.isArray(v) && v.length === 0 : v === null)));
  assert.match(p.greeting, /Barbería Norte/);
  // Unfinished on purpose: it is a draft, and publishing would be refused until the business is set up.
  const v = validateProfile(p, { coreVersion: 'core@2', packVersion: 'barberia@2', activeSites: 0 });
  assert.deepEqual(v.report.schema, []);
  assert.equal(v.report.ok, false);
  assert.ok(v.report.core.some((i) => i.code === 'core2_legacy_texts'));
  assert.ok(v.report.core.every((i) => ['core2_legacy_texts', 'core2_single_site'].includes(i.code)), JSON.stringify(v.report.core));
  // With its one site active and the texts filled in, the same draft publishes.
  const filled = { ...p, legacy_overrides: { slogan: 'cortes clásicos', ciudad: 'Bogotá', direccion_sede: null, ejemplos_profesionales: ['Ana', 'Luis'] } };
  const ready = validateProfile(filled, { coreVersion: 'core@2', packVersion: 'barberia@2', activeSites: 1 });
  assert.equal(ready.report.ok, true, JSON.stringify(ready.report));
});

test('rail: «Actividad de automatizaciones» is hidden only for a business without workflows', () => {
  const ctx = (over: Partial<NavContext> = {}): NavContext => ({
    clientId: 'aaaaaaaa-0000-4000-8000-000000000001', modules: ['inbox', 'crm', 'scheduling'], isAgency: true,
    permissions: [...AGENCY_PERMISSIONS], staffBound: false, memberClientId: null, defaultClientId: 'dddddddd-0000-4000-8000-000000000003', ...over,
  });
  const ids = (c: NavContext) => buildSections(c).flatMap((s) => s.pages.map((p) => p.id));
  assert.ok(ids(ctx()).includes('workflows'), 'unknown = today');
  assert.ok(ids(ctx({ hasWorkflows: true })).includes('workflows'));
  assert.ok(!ids(ctx({ hasWorkflows: false })).includes('workflows'));
  // Nothing else changes.
  assert.deepEqual(ids(ctx({ hasWorkflows: false })), ids(ctx()).filter((x) => x !== 'workflows'));
});

test('the words for a business without n8n never ask for n8n', () => {
  for (const line of Object.values(WHATSAPP_LINE)) assert.doesNotMatch(line, /n8n|flujo/i);
  assert.match(N8N_OPTIONAL_LINE, /^Opcional/);
  assert.doesNotMatch(NO_N8N_MODE_LABEL, /n8n/);
  assert.match(NO_N8N_MODE_SUMMARY, /no usa n8n/);
  for (const l of noN8nModeConsequence('Barbería Norte')) assert.doesNotMatch(l, /bot de n8n|vuelve a contestar/);
});

test('the agency home no longer gates on n8n; the empty states do not mention flows', () => {
  const page = readFileSync(new URL('../../web/app/page.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /countActiveConnectionsForTenant|Conecta tu n8n/);
  const inbox = readFileSync(new URL('../../web/components/ClientInboxWorkspace.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(inbox, /cuando un flujo publica mensajes/);
  const contacts = readFileSync(new URL('../../web/components/contacts/ContactsEmptyState.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(contacts, /un flujo/);
  const value = readFileSync(new URL('../../web/components/value/ValueDashboard.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(value, /revisa que tus workflows/);
  assert.match(value, /data\.health\.usesN8n === false \? null : <HealthCard/);
});
