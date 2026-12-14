import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assemblePrompt, AssemblyError, type PublishedProfile } from '../../src/agentProfile/assemble.js';
import type { BusinessSnapshot } from '../../src/agentProfile/business.js';
import { CORE_V1_TEMPLATE } from '../../src/agentProfile/core/v1Template.js';
import { CORE_V2_TEMPLATE, CORE_V2_TEMPLATE_EDITS } from '../../src/agentProfile/core/v2Template.js';
import { CORE_V2, PRESENTATION_SILENCE_HOURS } from '../../src/agentProfile/core/v2.js';
import { CORE_V1, DEFAULT_HANDOFF_NOTICE } from '../../src/agentProfile/core/v1.js';
import { applyEdits } from '../../src/agentProfile/core/edits.js';
import { BARBERIA_V1, BARBERIA_V2, BARBERIA_V2_EDITS } from '../../src/agentProfile/packs/barberia.js';
import { CORES, CURRENT_CORE, CURRENT_PACK, PACKS } from '../../src/agentProfile/registry.js';
import { GALLERY_V1_PAYLOAD } from '../../src/agentProfile/galleryV1.js';
import { TEST_CLIENT_V2_PAYLOAD, TEST_CLIENT_VERSIONS } from '../../src/agentProfile/testClientV1.js';
import type { ProfilePayload } from '../../src/agentProfile/schema.js';

/**
 * saas-3.6 — core@2 and barberia@2 (the prompt changes from the scenario evaluation). core@1 and
 * barberia@1 must stay byte-identical (Gallery is on them); the new versions are core@1 plus a
 * reviewable list of edits.
 */

const FIX = new URL('../fixtures/agentProfile/', import.meta.url);
const input = JSON.parse(readFileSync(new URL('gallery-v1-turn.input.json', FIX), 'utf8'));
const business: BusinessSnapshot = input.business;
const now = new Date(input.now);
const V2: PublishedProfile = { versionId: null, payload: TEST_CLIENT_V2_PAYLOAD, coreVersion: 'core@2', packVersion: 'barberia@2' };

const ctx = (messages: Array<{ sender: string; minutesAgo: number }>) => ({
  version: 1, mode: 'bot', conversation_id: 'c1', through_message_id: 'cur', history_is_authorization: false, truncated: false,
  messages: [
    ...messages.map((m, i) => {
      const at = new Date(now.getTime() - m.minutesAgo * 60_000).toISOString();
      return { id: `h${i}`, sender: m.sender, text: `t${i}`, occurred_at: at, recorded_at: at, text_truncated: false };
    }),
    { id: 'cur', sender: 'user', text: 'quiero una cita', occurred_at: now.toISOString(), recorded_at: now.toISOString(), text_truncated: false },
  ],
});
const assemble = (profile: PublishedProfile, history: Array<{ sender: string; minutesAgo: number }> = []) =>
  assemblePrompt({ profile, business, turn: { context: ctx(history), currentText: 'quiero una cita', conversationId: 'c1', messageId: 'cur', now } });
const presentate = (profile: PublishedProfile, history: Array<{ sender: string; minutesAgo: number }> = []) => JSON.parse(assemble(profile, history).user).presentate;

test('registry: core@2 and barberia@2 exist; new publications still default to core@1 / barberia@1 (Gallery stays put)', () => {
  assert.ok(CORES['core@1'] && CORES['core@2']);
  assert.ok(PACKS['barberia@1'] && PACKS['barberia@2']);
  assert.equal(CURRENT_CORE, 'core@1');
  assert.equal(CURRENT_PACK.barberia, 'barberia@1');
  assert.deepEqual(TEST_CLIENT_VERSIONS, { core: 'core@2', pack: 'barberia@2' });
});

test('core@2 is core@1 plus exactly its listed edits, each matching once; core@1 is untouched', () => {
  assert.equal(CORE_V2_TEMPLATE, applyEdits(CORE_V1_TEMPLATE, CORE_V2_TEMPLATE_EDITS));
  for (const e of CORE_V2_TEMPLATE_EDITS) {
    assert.equal(CORE_V1_TEMPLATE.split(e.old).length, 2, `«${e.name}» matches core@1 once`);
    assert.ok(CORE_V2_TEMPLATE.includes(e.new), e.name);
    assert.ok(e.why.length > 10, 'every edit says why');
  }
  assert.equal(CORE_V1.template, CORE_V1_TEMPLATE);
  assert.throws(() => applyEdits('abc', [{ name: 'x', why: 'y', old: 'zz', new: 'q' }]), /exactly once/);
  assert.equal(BARBERIA_V2.sections.eleccion_profesional, applyEdits(BARBERIA_V1.sections.eleccion_profesional, BARBERIA_V2_EDITS));
  for (const k of ['artista_es_persona', 'asesoria_estilo', 'equipo'] as const) assert.equal(BARBERIA_V2.sections[k], BARBERIA_V1.sections[k]);
});

test('core@2 prompt: the five behaviors are in the text the model reads', () => {
  const sys = assemble(V2).system;
  assert.match(sys, /contéstalas TODAS en tu mensaje, no solo la última/);
  assert.match(sys, /Si pide descuento o regatea, mantén con amabilidad el precio de ver_servicios/);
  assert.match(sys, /Pedido imposible primero/);
  assert.match(sys, /Excepción: si pidió un día cerrado/);
  assert.match(sys, /Si la entrada trae presentate, es tu primer mensaje de esta conversación nueva/);
  assert.match(sys, /Si la entrada trae saluda_de_nuevo.*"¡Hola de nuevo, Kevin!"\), sin volver a presentarte/);
  assert.match(sys, /Si trae saluda_de_nuevo, ¿saludé breve sin volver a presentarme\?/);
  assert.match(sys, /Trata siempre al cliente de tú\./, 'operator: the test client stays on «siempre tú»');
  assert.doesNotMatch(sys, /con tuteo natural/);
  assert.doesNotMatch(sys, /⟦/);
});

test('core@2 address form: espejo mirrors, tu and usted force one', () => {
  const identity = (address_form: ProfilePayload['address_form']) =>
    CORE_V2.personality.identidad({ payload: { ...TEST_CLIENT_V2_PAYLOAD, address_form }, pack: BARBERIA_V2, business });
  assert.match(identity('espejo'), /por defecto, de tú\. Si el cliente te trata de usted/);
  assert.match(identity('tu'), /Trata siempre al cliente de tú\.$/);
  assert.match(identity('usted'), /Trata siempre al cliente de usted, también en la despedida\.$/);
  // core@1 still only renders «tú».
  assert.equal(CORE_V1.support({ ...GALLERY_V1_PAYLOAD, address_form: 'espejo' }, { activeSites: 1, pack: BARBERIA_V1 })[0]?.code, 'core1_address_form');
  assert.deepEqual(CORE_V2.support(TEST_CLIENT_V2_PAYLOAD, { activeSites: 1, pack: BARBERIA_V2 }), []);
});

test('core@2 greeting: presentate only on a new conversation; after 12 hours of silence a short «hola de nuevo» without introduction; core@1 never', () => {
  assert.equal(PRESENTATION_SILENCE_HOURS, 12);
  assert.deepEqual(presentate(V2), { motivo: 'conversacion_nueva' });
  assert.deepEqual(presentate(V2, [{ sender: 'user', minutesAgo: 3 }]), { motivo: 'conversacion_nueva' }, 'only the customer wrote so far');
  assert.equal(presentate(V2, [{ sender: 'user', minutesAgo: 5 }, { sender: 'bot', minutesAgo: 4 }]), undefined);
  const back = (history: Array<{ sender: string; minutesAgo: number }>) => JSON.parse(assemble(V2, history).user);
  const longSilence = back([{ sender: 'user', minutesAgo: 13 * 60 }, { sender: 'bot', minutesAgo: 12 * 60 }]);
  assert.equal(longSilence.presentate, undefined, 'operator: no new introduction in the same conversation');
  assert.deepEqual(longSilence.saluda_de_nuevo, { horas_sin_hablar: 12 });
  const recent = back([{ sender: 'user', minutesAgo: 12 * 60 }, { sender: 'bot', minutesAgo: 11 * 60 + 59 }]);
  assert.equal(recent.presentate, undefined);
  assert.equal(recent.saluda_de_nuevo, undefined);
  assert.equal(back([]).saluda_de_nuevo, undefined, 'a new conversation is presentate, never saluda_de_nuevo');
  const gallery: PublishedProfile = { versionId: null, payload: GALLERY_V1_PAYLOAD, coreVersion: 'core@1', packVersion: 'barberia@1' };
  assert.equal(presentate(gallery), undefined, 'core@1 keeps today\'s user message');
  assert.equal(JSON.parse(assemble(gallery, [{ sender: 'user', minutesAgo: 13 * 60 }, { sender: 'bot', minutesAgo: 12 * 60 }]).user).saluda_de_nuevo, undefined);
  // The block sits right after the current message.
  assert.deepEqual(Object.keys(JSON.parse(assemble(V2).user)).slice(0, 2), ['mensaje_actual', 'presentate']);
});

test('handoff notice: one default for both cores, with no tú/usted; the configuration wins', () => {
  assert.equal(CORE_V2.handoffNotice(TEST_CLIENT_V2_PAYLOAD), DEFAULT_HANDOFF_NOTICE);
  assert.equal(CORE_V1.handoffNotice(GALLERY_V1_PAYLOAD), DEFAULT_HANDOFF_NOTICE);
  assert.doesNotMatch(DEFAULT_HANDOFF_NOTICE, /\b(tu|te|usted|le)\b/i);
  assert.equal(CORE_V2.handoffNotice({ ...TEST_CLIENT_V2_PAYLOAD, handoff_message: 'Ya te escribe alguien del equipo.' }), 'Ya te escribe alguien del equipo.');
});

test('core@2 refuses what it cannot render', () => {
  assert.throws(() => assemble({ ...V2, payload: { ...TEST_CLIENT_V2_PAYLOAD, legacy_overrides: null } }),
    (e: unknown) => e instanceof AssemblyError && JSON.stringify(e.details).includes('core2_legacy_texts'));
});

test('confirmation option (operator): off by default books with all data; on asks for a summary and «sí»; a different proposal always waits; cancel always asks', async () => {
  const { CONFIRMACION_APAGADA, CONFIRMACION_ENCENDIDA, MOVER_APAGADA, MOVER_ENCENDIDA } = await import('../../src/agentProfile/core/v2.js');
  const off = assemble(V2).system;
  assert.equal(TEST_CLIENT_V2_PAYLOAD.confirm_before_booking, false);
  assert.ok(off.includes(`3. ${CONFIRMACION_APAGADA}`));
  assert.ok(off.includes(MOVER_APAGADA));
  assert.match(off, /no pidas un sí redundante/);
  const on = assemble({ ...V2, payload: { ...TEST_CLIENT_V2_PAYLOAD, confirm_before_booking: true } }).system;
  assert.ok(on.includes(`3. ${CONFIRMACION_ENCENDIDA}`));
  assert.ok(on.includes(MOVER_ENCENDIDA));
  assert.doesNotMatch(on, /no pidas un sí redundante/);
  for (const sys of [off, on]) {
    assert.match(sys, /si lo que vas a reservar es distinto a lo que pidió el cliente .* espera a que lo acepte antes de escribir/);
    assert.match(sys, /Cancelar: confirma la cita concreta y espera autorización explícita/, 'cancelling always asks');
    assert.doesNotMatch(sys, /Confirma qué cita se mueve y a qué nuevo horario\./);
    assert.doesNotMatch(sys, /⟦/);
  }
  // core@1 keeps today's text and refuses the option.
  assert.equal(CORE_V1.personality.confirmacion({ payload: GALLERY_V1_PAYLOAD, pack: BARBERIA_V1, business }), '');
  assert.equal(CORE_V1.support({ ...GALLERY_V1_PAYLOAD, confirm_before_booking: true }, { activeSites: 1, pack: BARBERIA_V1 })[0]?.code, 'core1_confirm_option');
});

test('handoff notice (operator): the first reply greets with the configured presentation, a complaint gets an apology; core@1 unchanged', async () => {
  const { presentationLine, DISCULPA_QUEJA, DEFAULT_HANDOFF_NOTICE_AFTER_PREFIX } = await import('../../src/agentProfile/core/v2.js');
  const hello = presentationLine(TEST_CLIENT_V2_PAYLOAD.greeting);
  assert.doesNotMatch(hello, /\?/);
  assert.equal(presentationLine('Hola. Soy Ana. En qué te ayudo?'), 'Hola. Soy Ana.');
  assert.equal(CORE_V2.handoffNotice(TEST_CLIENT_V2_PAYLOAD, { newConversation: false, reasonCode: 'persona_solicitada' }), DEFAULT_HANDOFF_NOTICE);
  assert.equal(CORE_V2.handoffNotice(TEST_CLIENT_V2_PAYLOAD, { newConversation: true, reasonCode: 'persona_solicitada' }), `${hello} ${DEFAULT_HANDOFF_NOTICE_AFTER_PREFIX}`);
  assert.equal(CORE_V2.handoffNotice(TEST_CLIENT_V2_PAYLOAD, { newConversation: true, reasonCode: 'complaint' }), `${hello} ${DISCULPA_QUEJA} ${DEFAULT_HANDOFF_NOTICE_AFTER_PREFIX}`);
  assert.equal(CORE_V2.handoffNotice(TEST_CLIENT_V2_PAYLOAD, { newConversation: false, reasonCode: 'queja' }), `${DISCULPA_QUEJA} ${DEFAULT_HANDOFF_NOTICE_AFTER_PREFIX}`);
  const custom = { ...TEST_CLIENT_V2_PAYLOAD, handoff_message: 'Ya te escribe alguien del equipo.' };
  assert.equal(CORE_V2.handoffNotice(custom, { newConversation: false, reasonCode: 'queja' }), `${DISCULPA_QUEJA} Ya te escribe alguien del equipo.`);
  assert.equal(CORE_V1.handoffNotice(GALLERY_V1_PAYLOAD, { newConversation: true, reasonCode: 'complaint' }), DEFAULT_HANDOFF_NOTICE);
});

test('last round (operator): unknown data is never stated, no «¿la reservo?» with the option off, «me da igual», «pasado mañana», no question asked back', async () => {
  const { SIN_CONFIRMACION_FINAL, REVISION_APAGADA, REVISION_ENCENDIDA } = await import('../../src/agentProfile/core/v2.js');
  const off = assemble(V2).system;
  const on = assemble({ ...V2, payload: { ...TEST_CLIENT_V2_PAYLOAD, confirm_before_booking: true } }).system;
  // Unknown data (E12:P7, E06:P3): the team confirms it; a booking that depends on it waits.
  for (const sys of [off, on]) {
    assert.match(sys, /no lo afirmes, no lo niegues y no lo deduzcas de otros datos/);
    assert.match(sys, /si atienden niños/);
    assert.match(sys, /llama a escalar_a_humano para que el equipo se lo confirme, y no ofrezcas horarios ni agendes antes de que responda/);
    assert.match(sys, /eso ES aceptar el disponible: no le vuelvas a preguntar por barbero/);
    assert.match(sys, /dos o tres horas concretas de cualquier barbero dentro de la franja que pidió/);
    assert.match(sys, /Con «hoy», «mañana» o «pasado mañana» no le preguntes qué día es/);
    assert.match(sys, /Pregunta el día solo si hay duda real/);
    assert.match(sys, /no le devuelvas la misma pregunta para que la confirme/);
    assert.doesNotMatch(sys, /⟦/);
  }
  // The confirmation option decides the «¿la reservo?» rule and the final check.
  assert.ok(off.includes(SIN_CONFIRMACION_FINAL));
  assert.ok(off.includes(REVISION_APAGADA));
  assert.ok(!on.includes(SIN_CONFIRMACION_FINAL));
  assert.ok(on.includes(REVISION_ENCENDIDA));
  // core@1 (Gallery) reads none of it.
  for (const t of ['no lo afirmes, no lo niegues', 'eso ES aceptar el disponible', 'no le devuelvas la misma pregunta', 'NO pide una confirmación final']) {
    assert.ok(!CORE_V1_TEMPLATE.includes(t), t);
  }
  assert.equal(CORE_V1.personality.confirmacion_revision({ payload: GALLERY_V1_PAYLOAD, pack: BARBERIA_V1, business }), '');
});
