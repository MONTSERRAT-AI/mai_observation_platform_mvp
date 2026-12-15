import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildShadowSummaryEmail } from '../../src/shadow/dailySummary.js';
import { dayBounds, engineSide, shadowFlags, summarize, type ShadowTurn } from '../../src/shadow/review.js';

const base = { status: 'drafted', errorCode: null, conversationRef: '573001234567', engineActions: [], engineConversationMode: 'bot', n8nWrites: [], transitions: [], humanMessages: 0 };

test('saas-S flags: writes and escalations compared both ways, only on turns with a result', () => {
  assert.deepEqual(shadowFlags(base), []);
  assert.deepEqual(shadowFlags({ ...base, engineActions: [{ kind: 'book', detail: '' }] }), ['engine_writes_n8n_not']);
  assert.deepEqual(shadowFlags({ ...base, n8nWrites: ['cancel'] }), ['n8n_writes_engine_not']);
  assert.deepEqual(shadowFlags({ ...base, engineActions: [{ kind: 'book', detail: '' }], n8nWrites: ['book'] }), []);
  assert.deepEqual(shadowFlags({ ...base, engineActions: [{ kind: 'escalate', detail: '' }] }), ['engine_escalates_n8n_not']);
  assert.deepEqual(shadowFlags({ ...base, transitions: [{ to: 'pending', source: 'workflow' }] }), ['n8n_escalates_engine_not']);
  // A person returning the conversation to the bot is not n8n escalating.
  assert.deepEqual(shadowFlags({ ...base, transitions: [{ to: 'bot', source: 'agent' }] }), []);
  // Superseded / skipped turns did their job by not drafting.
  assert.deepEqual(shadowFlags({ ...base, status: 'superseded', n8nWrites: ['book'] }), []);
  assert.deepEqual(shadowFlags({ ...base, status: 'skipped_mode', errorCode: 'not_bot', n8nWrites: ['book'] }), []);
});

test('saas-S flags: failed drafts, a person handling, BSUID counted apart', () => {
  for (const status of ['failed', 'stale', 'capped', 'unknown']) assert.ok(shadowFlags({ ...base, status }).includes('draft_failed'), status);
  assert.deepEqual(shadowFlags({ ...base, status: 'skipped_mode', errorCode: 'unreadable' }), ['draft_failed']);
  assert.deepEqual(shadowFlags({ ...base, humanMessages: 1 }), ['person_handling']);
  assert.deepEqual(shadowFlags({ ...base, engineConversationMode: 'human' }), ['person_handling']);
  assert.deepEqual(shadowFlags({ ...base, transitions: [{ to: 'human', source: 'agent' }] }), ['person_handling']);
  assert.deepEqual(shadowFlags({ ...base, conversationRef: 'CO.1234567890123456' }), ['bsuid']);
});

test('saas-S engine side: simulated writes and escalations become actions; the reply and the notice are read from the drafts', () => {
  const side = engineSide([
    { name: 'ver_servicios', kind: 'tool_call', ok: true, error_code: null, payload: { simulated: false } },
    { name: 'agendar_cita', kind: 'tool_call', ok: true, error_code: null, payload: { simulated: true, arguments: '{"hora":"10:00"}' } },
    { name: 'cancelar_cita', kind: 'tool_call', ok: false, error_code: 'confirmation_required', payload: { simulated: false } },
    { name: 'would_escalate', kind: 'tool_call', ok: true, error_code: null, payload: { simulated: true, reason_code: 'respuesta_tardia' } },
    { name: 'draft', kind: 'send', ok: true, error_code: null, payload: { text: 'Aviso', handoff_notice: true } },
    { name: 'draft', kind: 'send', ok: true, error_code: null, payload: { text: 'Respuesta', conversation_mode: 'pending' } },
  ]);
  assert.deepEqual(side.actions.map((a) => a.kind), ['book', 'escalate']);
  assert.equal(side.reply, 'Respuesta');
  assert.equal(side.notice, 'Aviso');
  assert.equal(side.conversationMode, 'pending');
});

test('saas-S summary: BSUID alone does not make a turn «flagged»; the email carries counts and the link, never customer text', () => {
  const turn = (flags: ShadowTurn['flags'], cost: number): ShadowTurn => ({
    id: 'x', conversationId: 'c', at: '', status: 'drafted', errorCode: null, customerText: 'SECRETO DEL CLIENTE', engineReply: 'r', engineNotice: null,
    engineActions: [], n8nReply: 'n', n8nActions: [], engineMs: 1, n8nMs: 1, costUsd: cost, flags,
  });
  const s = summarize([turn([], 0.001), turn(['bsuid'], 0.002), turn(['engine_writes_n8n_not', 'bsuid'], 0.003)]);
  assert.equal(s.turns, 3);
  assert.equal(s.flagged, 1);
  assert.equal(s.byFlag.bsuid, 2);
  assert.equal(s.costUsd, 0.006);
  const email = buildShadowSummaryEmail('2020-03-04', [{ clientId: 'c1', tenantId: 't1', name: 'Barbería <prueba>', day: '2020-03-04', summary: s, link: 'https://example.test/sombra?cliente=c1&dia=2020-03-04' }], 'staging');
  assert.match(email.subject, /^\[MAI staging\] Sombra del 2020-03-04: 3 turnos, 1 marcados$/);
  assert.ok(email.html.includes('Barbería &lt;prueba&gt;'));
  assert.ok(email.text.includes('https://example.test/sombra?cliente=c1&dia=2020-03-04'));
  assert.ok(!email.text.includes('SECRETO') && !email.html.includes('SECRETO'));
});

test('saas-S day bounds follow the client time zone', () => {
  const { from, to } = dayBounds('2020-03-04', 'America/Bogota');
  assert.equal(from.toISOString(), '2020-03-04T05:00:00.000Z');
  assert.equal(to.toISOString(), '2020-03-05T05:00:00.000Z');
});

test('saas-S /sombra is MAI staff only: no session or no full access → the 404 of a page that does not exist, before any read', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../../web/app/sombra/page.tsx', import.meta.url), 'utf8');
  const guard = src.indexOf('if (!scope || !hasFullAccess(scope)) notFound();');
  assert.ok(guard > 0, 'the staff guard is there');
  assert.ok(guard < src.indexOf('shadowClients('), 'it runs before the first read');
  assert.ok(guard < src.indexOf('listShadowTurns('), 'and before the turns are read');
});
