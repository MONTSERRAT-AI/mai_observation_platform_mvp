import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { normalizeMetaTemplate } from '../../src/whatsappMeta/catalog.js';
import { parseWhatsappTemplate } from '../../src/outbound/whatsapp.js';
import { DIRECT_REMINDER, canAdvance, initialState, stepperReducer, toCreateInput, toUpdateInput, type StepperAction, type StepperState } from '../../web/lib/outbound/stepper.js';

/**
 * WA-1 — the stepper state for «Mensaje de WhatsApp» with templates read from Meta: picking one fills
 * everything; the owner maps variables and picks actions; what is sent to the API is the linked
 * shape the server accepts; a saved linked trigger reloads into the same state; «Configurar a mano»
 * keeps the hooks-3 form (and marks it explicit, so it is never linked automatically).
 */

const run = (s: StepperState, ...actions: StepperAction[]) => actions.reduce(stepperReducer, s);
const VIEW = normalizeMetaTemplate({
  id: '7001',
  name: 'recordatorio_cita_final',
  language: 'es',
  status: 'APPROVED',
  category: 'UTILITY',
  parameter_format: 'POSITIONAL',
  components: [
    { type: 'HEADER', format: 'TEXT', text: 'Recordatorio de tu cita' },
    { type: 'BODY', text: 'Hola {{1}}, tu cita de {{2}}.', example: { body_text: [['Juan', 'Corte']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmo' }, { type: 'URL', text: 'Mapa', url: 'https://maps.example/g' }, { type: 'QUICK_REPLY', text: 'Gracias' }] },
  ],
})!;

function base(): StepperState {
  return run(
    initialState(),
    { type: 'selectEvent', event: { type: 'appointment.created', default_fields: ['appointment.id'], filter_keys: [] } },
    { type: 'selectDestination', id: 'd1', name: 'n8n' },
    { type: 'enableWhatsapp', mode: 'meta', language: 'es_CO' },
  );
}

test('meta mode: pick → map → actions → the linked shape the server accepts', () => {
  let s = base();
  assert.equal((canAdvance(6, s) as { reason: string }).reason, 'Elige una plantilla de la lista.');
  s = run(s, { type: 'waPickTemplate', view: VIEW });
  assert.equal(s.whatsapp?.meta?.name, 'recordatorio_cita_final');
  assert.match((canAdvance(6, s) as { reason: string }).reason, /Elige un dato para \{\{1\}\}/);
  s = run(s, { type: 'setWaParam', index: 1, patch: { field: 'contact.first_name', fallback: 'cliente' } }, { type: 'setWaParam', index: 2, patch: { field: 'service.name' } });
  assert.equal((canAdvance(6, s) as { reason: string }).reason, 'Elige qué hace el botón «Confirmo».');
  s = run(s, { type: 'setWaButtonAction', index: 0, action: 'confirm' }, { type: 'setWaButtonAction', index: 1, action: 'none' });
  assert.ok(canAdvance(6, s).ok);
  const t = toCreateInput({ ...s, name: 'R' }).whatsapp_template!;
  assert.equal(t.source, 'meta');
  assert.equal(t.template_id, '7001');
  assert.equal(t.structure_hash, VIEW.structure_hash);
  assert.deepEqual(t.body_params, [
    { index: 1, field: 'contact.first_name', fallback: 'cliente' },
    { index: 2, field: 'service.name', fallback: null },
  ]);
  assert.deepEqual(t.buttons, [
    { index: 0, type: 'QUICK_REPLY', text: 'Confirmo', action: 'confirm' },
    { index: 1, type: 'URL', text: 'Mapa' },
    { index: 2, type: 'QUICK_REPLY', text: 'Gracias', action: 'none' },
  ]);
  assert.ok(parseWhatsappTemplate(t, 'appointment.created').ok, 'the server parse accepts it');
});

test('a ready-made preset seeds the actions from its payloads when a template is picked', () => {
  let s = base();
  s = run(s, { type: 'disableWhatsapp' }, { type: 'enableWhatsapp', mode: 'meta', language: 'es', quickReplies: ['confirm:{appointment.id}', 'change:{appointment.id}'] });
  s = run(s, { type: 'waPickTemplate', view: VIEW });
  assert.deepEqual(s.whatsapp?.buttonActions, ['confirm', 'change']);
});

test('a saved linked trigger reloads into meta mode; the catalog refresh only updates a same-structure pick', () => {
  let s = run(base(), { type: 'waPickTemplate', view: VIEW }, { type: 'setWaParam', index: 1, patch: { field: 'contact.first_name' } }, { type: 'setWaParam', index: 2, patch: { field: 'service.name' } });
  s = run(s, { type: 'setWaButtonAction', index: 0, action: 'confirm' }, { type: 'setWaButtonAction', index: 1, action: 'change' });
  const saved = toCreateInput({ ...s, name: 'R' }).whatsapp_template!;
  const trigger = {
    id: 't1', name: 'R', enabled: true, kind: 'event' as const, event_type: 'appointment.created', filters: {}, fields: ['appointment.id'], destination_id: 'd1',
    template_key: null, schedule: null, payload_type: 'appointment.created', whatsapp_template: saved, enabled_at: null, review_reason: null, review_flagged_at: null,
    created_at: '', updated_at: '',
  };
  const loaded = initialState('edit', trigger, 'n8n');
  assert.equal(loaded.whatsapp?.mode, 'meta');
  assert.equal(loaded.whatsapp?.meta?.id, '7001');
  assert.deepEqual(loaded.whatsapp?.buttonActions, ['confirm', 'change']);
  assert.equal(loaded.whatsapp?.meta?.body_vars[0].example, '', 'no examples until the catalog loads');
  assert.ok(canAdvance(6, loaded).ok);
  assert.deepEqual(toUpdateInput(loaded).whatsapp_template, saved, 'an untouched reload re-saves the same config');
  const refreshed = run(loaded, { type: 'waRefreshPick', view: VIEW });
  assert.equal(refreshed.whatsapp?.meta?.body_vars[0].example, 'Juan');
});

test('«Configurar a mano» keeps the hooks-3 form, marked explicit (never linked automatically)', () => {
  let s = run(base(), { type: 'waPickTemplate', view: VIEW }, { type: 'waUseManual' });
  assert.equal(s.whatsapp?.mode, 'manual');
  assert.equal(s.whatsapp?.name, 'recordatorio_cita_final', 'seeded from the chosen template');
  assert.equal(s.whatsapp?.body, 'Hola {{1}}, tu cita de {{2}}.');
  s = run(s, { type: 'setWaParam', index: 1, patch: { field: 'contact.first_name' } }, { type: 'setWaParam', index: 2, patch: { field: 'service.name' } });
  const t = toCreateInput({ ...s, name: 'R' }).whatsapp_template!;
  assert.equal(t.source, 'manual');
  assert.equal(t.template_id, undefined);
  const p = parseWhatsappTemplate(t, 'appointment.created');
  assert.ok(p.ok);
  assert.equal(p.value.source, 'manual');
});

test('a direct reminder requires a scheduled appointment and a template, and never serializes a fake URL or id', () => {
  const event = run(base(), { type: 'selectDestination', id: DIRECT_REMINDER, name: 'WhatsApp de MAI' });
  assert.equal(canAdvance(3, event).ok, false);
  const state: StepperState = { ...event, kind: 'scheduled' };
  assert.ok(canAdvance(3, state).ok);
  assert.equal(canAdvance(6, { ...state, whatsapp: null }).ok, false);
  assert.equal(toCreateInput(state).destination_id, null);
  assert.equal(toUpdateInput(state).destination_id, null);
});
