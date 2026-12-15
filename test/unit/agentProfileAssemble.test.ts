import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assemblePrompt, AssemblyError, type PublishedProfile } from '../../src/agentProfile/assemble.js';
import type { BusinessSnapshot } from '../../src/agentProfile/business.js';
import { CORE_V1_TEMPLATE } from '../../src/agentProfile/core/v1Template.js';
import { GALLERY_V1_DECISION_DIFFS, revertDecisionDiffs } from '../../src/agentProfile/decisionDiffs.js';
import { calendarLines, hoursBlock, nowLabel } from '../../src/agentProfile/dynamic.js';
import { GALLERY_V1_PAYLOAD } from '../../src/agentProfile/galleryV1.js';
import { BARBERIA_V1 } from '../../src/agentProfile/packs/barberia.js';
import type { ProfilePayload } from '../../src/agentProfile/schema.js';

/**
 * saas-3.3 — the prompt assembly and THE GOLDEN TEST's CI half (the production half is
 * src/scripts/agentProfileGolden.ts: 1.800 of 1.800 real turns identical).
 *
 *  1. Golden fixture: Gallery v1 + FAKE business data and a FAKE turn → the committed system prompt
 *     and user message, character by character. Any drift in the assembly fails here.
 *  2. Template fidelity: after undoing the decided differences, the assembled prompt equals the n8n
 *     template Gallery's bot uses today (committed verbatim, verified equal to production) at every
 *     fixed character; the three expressions are filled with the clock and hours renderings.
 */

const FIX = new URL('../fixtures/agentProfile/', import.meta.url);
const read = (f: string) => readFileSync(new URL(f, FIX), 'utf8');
const input = JSON.parse(read('gallery-v1-turn.input.json'));
const GALLERY: PublishedProfile = { versionId: null, payload: GALLERY_V1_PAYLOAD, coreVersion: 'core@1', packVersion: 'barberia@1' };
const business: BusinessSnapshot = input.business;
const turn = () => ({ ...input.turn, now: new Date(input.now) });
const assemble = (over: { profile?: Partial<PublishedProfile>; business?: Partial<BusinessSnapshot> } = {}) =>
  assemblePrompt({ profile: { ...GALLERY, ...over.profile }, business: { ...business, ...over.business }, turn: turn() });
const withPayload = (p: Partial<ProfilePayload>) => ({ profile: { payload: { ...GALLERY_V1_PAYLOAD, ...p } } });

test('golden fixture: Gallery v1 with fake data assembles exactly the committed prompt and user message', () => {
  const out = assemble();
  assert.equal(out.system, read('gallery-v1-turn.system.txt'));
  assert.equal(out.user, read('gallery-v1-turn.user.json'));
  assert.equal(out.coreVersion, 'core@1');
  assert.equal(out.packVersion, 'barberia@1');
  assert.match(out.promptHash, /^[0-9a-f]{64}$/);
  assert.equal(assemble().promptHash, out.promptHash, 'same input, same prompt');
});

test("template fidelity: undoing the decided differences gives n8n's template at every fixed character", () => {
  const out = assemble();
  const { text, applied } = revertDecisionDiffs(out.system);
  assert.deepEqual(applied, [...GALLERY_V1_DECISION_DIFFS.map((d) => d.key), 'sobre_el_negocio']);
  const template = read('n8n-system-template.txt');
  const parts = template.split(/\{\{[\s\S]*?\}\}/);
  assert.equal(parts.length, 4, 'today’s template has three expressions: now, calendar, hours');
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^${parts.map(escape).join('([\\s\\S]*?)')}$`).exec(text);
  assert.ok(m, 'the assembled prompt keeps every fixed character of today’s template');
  const now = new Date(input.now);
  assert.equal(m[1], nowLabel(now, 'America/Bogota'));
  assert.equal(m[2], calendarLines(now, 'America/Bogota'));
  assert.equal(m[3], hoursBlock(business.sites, business.siteId));
});

test('the decided differences are exactly the knowledge-base phrases and the «Sobre el negocio» section', () => {
  const template = read('n8n-system-template.txt');
  for (const d of GALLERY_V1_DECISION_DIFFS) {
    assert.equal(template.split(d.today).length, 2, `today's template says «${d.today}» once`);
    assert.equal(CORE_V1_TEMPLATE.split(d.v1).length, 2, `core@1 says «${d.v1}» once`);
  }
  assert.ok(!CORE_V1_TEMPLATE.includes('base de conocimiento'));
  const out = assemble();
  assert.match(out.system, /\n## Sobre el negocio\n- Concepto: [^\n]+\n- Instagram: https:\/\/www\.instagram\.com\/thisisgallery_\/\n- Sedes: [^\n]+\n- Servicio a domicilio: [^\n]+\n\n## Calendario para nuevas reservas\n/);
  // With nothing to say, the section is not printed at all.
  const empty = assemble(withPayload({ about: { ...GALLERY_V1_PAYLOAD.about, concepto: null, enlaces: [], otros: [] } }));
  assert.ok(!empty.system.includes('## Sobre el negocio'));
});

test('layers: each part is attributed to one layer and the total is the whole prompt', () => {
  const out = assemble();
  const total = Object.values(out.layerChars).reduce((a, b) => a + b, 0);
  assert.equal(total, out.system.length);
  assert.ok(out.layerChars.vertical > 2000 && out.layerChars.personalidad > 1000 && out.layerChars.negocio > 500);
  for (const text of Object.values(BARBERIA_V1.sections)) {
    const filled = text.replaceAll('⟦ejemplo_1⟧', 'Falla').replaceAll('⟦ejemplo_2⟧', 'Fede');
    assert.ok(out.system.includes(filled), 'every barbershop section is in the prompt');
  }
});

test('business data is live: name, site, hours and closures come from the snapshot', () => {
  const out = assemble({
    business: {
      clientName: 'Galería X',
      sites: { sites: [{ id: business.siteId, hours: [{ days: 'Lunes a domingo', hours: '08:00–22:00' }], upcoming_closures: [] }], closures_window_days: 7 },
    },
  });
  assert.ok(out.system.startsWith('# System Prompt — Nick, recepcionista virtual de Galería X — QA v1\n'));
  assert.ok(out.system.includes('Galería X tiene una sola sede, en Calle 77a #13-19, El Espartillal, Chapinero, Bogotá.'));
  assert.ok(out.system.includes('Horario semanal:\nLunes a domingo: 08:00–22:00\nCierres de los próximos 7 días: ninguno registrado.'));
  // Without the legacy address the site's own address is used.
  const own = assemble({ profile: { payload: { ...GALLERY_V1_PAYLOAD, legacy_overrides: { ...GALLERY_V1_PAYLOAD.legacy_overrides!, direccion_sede: null } } } });
  assert.ok(own.system.includes('Gallery tiene una sola sede, en Calle Falsa 123, Bogotá.'));
});

test('configuration values are inserted as written, never read as slots', () => {
  const out = assemble(withPayload({ greeting: 'Hola ⟦negocio⟧ ⟦>vertical:equipo⟧' }));
  assert.ok(out.system.includes('responde: "Hola ⟦negocio⟧ ⟦>vertical:equipo⟧"'));
});

test('only validated configurations are assembled: core@1 refuses what it cannot render', () => {
  const refused = (over: Parameters<typeof assemble>[0], code: string) =>
    assert.throws(() => assemble(over), (e: unknown) => e instanceof AssemblyError && JSON.stringify(e.details).includes(code));
  refused(withPayload({ address_form: 'usted' }), 'core1_address_form');
  refused(withPayload({ emoji_policy: 'ninguno' }), 'core1_emoji_policy');
  refused(withPayload({ steps: GALLERY_V1_PAYLOAD.steps.map((s) => (s.key === 'confirmacion' ? { ...s, enabled: true } : s)) }), 'core1_fixed_steps');
  refused(withPayload({ legacy_overrides: null }), 'core1_legacy_texts');
  refused({ business: { activeSites: 2 } }, 'core1_single_site');
  refused(withPayload({ steps: [...GALLERY_V1_PAYLOAD.steps].reverse() }), 'order');
  refused({ profile: { payload: { ...GALLERY_V1_PAYLOAD, extra: 1 } } }, 'extra');
  assert.throws(() => assemble({ profile: { coreVersion: 'core@9' } }), /unknown core version/);
});
