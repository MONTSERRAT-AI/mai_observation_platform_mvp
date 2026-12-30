import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  errorWords, formatDuration, formatUsd, maskRef, outcomeOf, reasonWords, SLOW_TURN_MS, summarizeArguments, summarizeOutput, toolLabel, type StepLite,
} from '../../src/agentTurns/words.js';
import { buildTimeline, deliveryWords } from '../../src/agentTurns/timeline.js';
import { decodeCursor, encodeCursor, hasTurnsPage, MAX_RANGE_DAYS, resolveRange, type TurnDetail } from '../../src/agentTurns/view.js';
import { alertTurnLink } from '../../src/alerts/links.js';
import { buildAlertEmail } from '../../src/alerts/notify.js';
import { buildAiCostDashboard } from '../../src/analytics/aiCostModel.js';
import { buildSections, locate, type NavContext } from '../../web/lib/sectionNav.js';
import { AGENCY_PERMISSIONS, SYSTEM_ROLE_PERMISSIONS, systemRoleEffectivePermissions } from '../../web/lib/permissions/catalog.js';

/**
 * saas-5a — «Turnos del asistente»: the words (outcomes, errors, tools), the timeline, the range and
 * cursor, the rail by client mode, the alert links (MAI team only) and the engine's rows in
 * «Costos de IA» (n8n + engine = total). The SQL side is in test/integration/assistantTurns.test.ts.
 */

const tool = (name: string, ok = true, extra: Partial<StepLite> = {}): StepLite => ({ kind: 'tool_call', name, ok, error_code: null, ...extra });

test('outcome words: each status says what happened, live vs shadow, with the reason', () => {
  assert.deepEqual(
    { ...outcomeOf({ kind: 'live', status: 'sent', errorCode: null, steps: [] }) },
    { label: 'Respondió', tone: 'ok', reason: null, failed: false, handedOver: false, notAnswered: false },
  );
  const esc = outcomeOf({ kind: 'live', status: 'escalated', errorCode: null, steps: [tool('escalar_a_humano', true, { arguments: JSON.stringify({ reason_code: 'complaint' }) })] });
  assert.equal(esc.label, 'Pasó a una persona');
  assert.equal(esc.reason, 'Queja', 'a legacy code reads as the closed list label');
  assert.equal(esc.handedOver, true);

  const promise = outcomeOf({ kind: 'live', status: 'escalated', errorCode: null, steps: [tool('handoff_promise')] });
  assert.equal(promise.reason, 'El bot prometió una persona');

  const failed = outcomeOf({ kind: 'live', status: 'failed', errorCode: 'turn_timeout', steps: [] });
  assert.equal(failed.tone, 'fail');
  assert.equal(failed.reason, 'El asistente tardó más de 120 s y no respondió.');
  assert.ok(failed.failed && failed.handedOver, 'a failed live turn hands over (D2)');

  const shadowFailed = outcomeOf({ kind: 'shadow', status: 'failed', errorCode: 'model_rate_limited', steps: [] });
  assert.equal(shadowFailed.handedOver, false, 'in shadow nothing is handed over unless the steps say it would have been');
  assert.equal(shadowFailed.label, 'Falló (sombra)');

  const draft = outcomeOf({ kind: 'shadow', status: 'drafted', errorCode: null, steps: [] });
  assert.equal(draft.label, 'Borrador (sombra)');
  const wouldEsc = outcomeOf({ kind: 'shadow', status: 'drafted', errorCode: null, steps: [tool('escalar_a_humano', true, { simulated: true, arguments: '{"reason_code":"persona_solicitada"}' })] });
  assert.equal(wouldEsc.label, 'Borrador: habría pasado a una persona');
  assert.equal(wouldEsc.reason, 'Pidió una persona');
  assert.equal(wouldEsc.handedOver, true);
  const rule = outcomeOf({ kind: 'shadow', status: 'stale', errorCode: 'stale', steps: [tool('would_escalate', true, { reason_code: 'respuesta_tardia' })] });
  assert.equal(rule.handedOver, true);

  const skipped = outcomeOf({ kind: 'live', status: 'skipped_mode', errorCode: 'not_bot', steps: [] });
  assert.equal(skipped.label, 'No respondió');
  assert.equal(skipped.reason, 'Una persona ya atendía la conversación.');
  assert.ok(skipped.notAnswered);
  assert.equal(outcomeOf({ kind: 'live', status: 'superseded', errorCode: null, steps: [] }).reason, 'Llegó otro mensaje y se unió al turno siguiente.');

  const sendFailed = outcomeOf({ kind: 'live', status: 'escalated', errorCode: 'handoff_notice_failed', steps: [{ kind: 'send', name: 'whatsapp.send', ok: false, error_code: 'outside_window' }] });
  assert.ok(sendFailed.failed, 'a failed send or notice counts as failed');
  assert.equal(outcomeOf({ kind: 'live', status: 'capped', errorCode: 'client_daily_budget', steps: [] }).reason, 'El cliente llegó a su presupuesto diario de IA.');
  assert.equal(outcomeOf({ kind: 'live', status: 'running', errorCode: null, steps: [] }).label, 'En curso');
});

test('error words never echo the raw code; unknown codes fall back to a plain sentence', () => {
  assert.equal(errorWords('recipient_unsupported'), 'WhatsApp no permite escribirle a este cliente desde aquí.');
  assert.equal(errorWords('model_quota'), 'La cuenta de OpenAI se quedó sin saldo o llegó a su límite.');
  assert.equal(errorWords('model_something_new'), 'La llamada a OpenAI falló.');
  assert.equal(errorWords('xyz_unknown'), 'Algo falló. El detalle técnico está abajo.');
  assert.equal(errorWords(null), null);
  assert.equal(reasonWords('tope_de_uso'), 'Tope de uso');
});

test('tools in plain words, and one-line summaries of what they asked and got back', () => {
  assert.equal(toolLabel('ver_disponibilidad'), 'Consultó la disponibilidad');
  assert.equal(toolLabel('agendar_cita'), 'Agendó una cita');
  assert.equal(toolLabel('herramienta_nueva'), 'herramienta nueva');
  assert.equal(summarizeArguments('{"servicio":"Corte","fecha_desde":"2020-03-04","barbero":""}'), 'servicio: Corte · desde: 2020-03-04');
  assert.equal(summarizeArguments('{"reason_code":"complaint","detail":"x"}'), 'motivo: Queja · detalle: x');
  assert.equal(summarizeArguments('no es json'), 'no es json');
  assert.equal(summarizeOutput('{"slots":[1,2,3],"site":"Centro"}'), '3 horarios', 'a key without words of its own never reaches the page');
  assert.equal(summarizeOutput('{"start_windows_truncated":false,"site":{"id":"s"}}'), 'Devolvió datos (el detalle está abajo).');
  const avail = { has_availability: { '2020-03-05': true }, slots: [1, 2], start_windows_truncated: false,
    start_windows: [{ date_label: 'jueves, 5 de marzo', staff_name: null, from_label: '9:00 a. m.', until_label: '5:00 p. m.' }] };
  assert.equal(summarizeOutput(JSON.stringify(avail)), 'Hay cupo el jueves, 5 de marzo, de 9:00 a. m. a 5:00 p. m. · 2 horarios');
  assert.equal(summarizeOutput(JSON.stringify({ has_availability: { '2020-03-05': false }, start_windows: [], slots: [] })), 'Sin cupo en esas fechas · 0 horarios');
  assert.equal(summarizeOutput('{"slots":[1]}'), '1 horario');
  assert.equal(summarizeOutput('{"appointment":{"id":"a"}}'), 'devolvió la cita');
  assert.equal(summarizeOutput('{"error":{"code":"not_found","message":"No existe"}}'), 'Error: No existe');
  assert.equal(summarizeOutput('{"x":1}', true), 'Simulado: en borrador no se escribe nada.');
  assert.ok((summarizeArguments(JSON.stringify({ detail: 'a'.repeat(500) })) ?? '').length <= 220);
});

test('formats: durations, dollars, and the customer number with its middle hidden', () => {
  assert.equal(formatDuration(850), '850 ms');
  assert.equal(formatDuration(6100), '6,1 s');
  assert.equal(formatDuration(125_000), '2 min 05 s');
  assert.equal(formatDuration(null), '—');
  assert.equal(formatUsd(0.00312), '0,0031 USD');
  assert.equal(formatUsd(12.5), '12,50 USD');
  assert.equal(maskRef('573001234411'), '+57 300 *** 4411');
  assert.equal(maskRef('3001234411'), '300 *** 4411');
  assert.equal(maskRef('CO.abc123xyz'), 'Cliente sin número (usuario de WhatsApp)');
  assert.ok(!maskRef('573001234411').includes('123'), 'the middle digits never show');
  assert.equal(SLOW_TURN_MS, 40_000, 'slow = 40 s, the same number as the slow alert (operator, stop A)');
});

test('range: default today in the client zone, swapped when reversed, at most 31 days', () => {
  const now = new Date('2020-03-10T03:00:00Z'); // 9 March, 22:00 in Bogotá
  const today = resolveRange({}, 'America/Bogota', now);
  assert.equal(today.desde, '2020-03-09');
  assert.equal(today.hasta, '2020-03-09');
  assert.equal(today.from.toISOString(), '2020-03-09T05:00:00.000Z');
  assert.equal(today.to.toISOString(), '2020-03-10T05:00:00.000Z');
  const swapped = resolveRange({ desde: '2020-03-05', hasta: '2020-03-01' }, 'America/Bogota', now);
  assert.deepEqual([swapped.desde, swapped.hasta], ['2020-03-01', '2020-03-05']);
  const long = resolveRange({ desde: '2020-01-01', hasta: '2020-03-09' }, 'America/Bogota', now);
  assert.equal(long.hasta, '2020-03-09');
  assert.equal(long.desde, '2020-02-08', `${MAX_RANGE_DAYS} days ending at hasta`);
  assert.equal(resolveRange({ desde: '2020-03-02' }, 'America/Bogota', now).hasta, '2020-03-09', 'only desde → up to today');
  assert.equal(resolveRange({ desde: 'mal', hasta: '2020-13-99x' }, 'America/Bogota', now).desde, '2020-03-09');
});

test('cursor keeps Postgres microseconds and refuses junk', () => {
  const c = encodeCursor('2020-03-09 15:04:05.123456+00', '11111111-2222-4333-8444-555555555555');
  assert.deepEqual(decodeCursor(c), { ts: '2020-03-09 15:04:05.123456+00', id: '11111111-2222-4333-8444-555555555555' });
  assert.equal(decodeCursor('bm9wZQ'), null);
  assert.equal(decodeCursor(null), null);
});

// ── Timeline ─────────────────────────────────────────────────────────────────────────

function detail(over: Partial<TurnDetail>): TurnDetail {
  const base: TurnDetail = {
    id: 't1', kind: 'live', status: 'sent', createdAt: '2020-03-09T15:00:00.000Z', conversationId: 'c1',
    contact: { name: 'Ana', whatsappUsername: null, ref: '573001234411' }, customerText: 'hola', replyText: 'Hola', durationMs: 6100, costUsd: 0.003,
    model: 'gpt-5.6-luna', coreVersion: 'core@2', packVersion: 'barberia@2', configVersionNo: 4, errorCode: null,
    outcome: outcomeOf({ kind: 'live', status: 'sent', errorCode: null, steps: [] }), slow: false,
    channelAccountId: null, outputMode: 'send', dueAt: '2020-03-09T15:00:07.000Z', firstInboundAt: '2020-03-09T15:00:00.000Z', lastInboundAt: '2020-03-09T15:00:00.000Z',
    startedAt: '2020-03-09T15:00:07.000Z', finishedAt: '2020-03-09T15:00:13.000Z', attemptNo: 1, promptHash: null, errorDetail: null,
    timings: { wait_ms: 7000, from_last_inbound_ms: 6100 }, tokens: { in: 1000, cached: 0, out: 50, reasoning: 0 },
    inbound: [{ id: 'm1', sender: 'user', text: 'hola', contentType: 'text', at: '2020-03-09T15:00:00.000Z' }], context: [],
    reply: { id: 'r1', text: 'Hola', status: 'sent', delivery: 'read', failureCode: null }, steps: [], noticeText: null,
  };
  return { ...base, ...over };
}
const step = (seq: number, kind: string, name: string, payload: Record<string, unknown> | null, over: Partial<TurnDetail['steps'][number]> = {}) => ({
  seq, kind, name, startedAt: '2020-03-09T15:00:08.000Z', durationMs: 300, ok: true, errorCode: null, payload, purged: false, model: null,
  tokensIn: null, tokensCached: null, tokensOut: null, tokensReasoning: null, costUsd: null, requestId: null, ...over,
});

test('timeline of a normal turn: customer, wait, the model rounds, the tool, the reply with its delivery state', () => {
  const items = buildTimeline(detail({
    steps: [
      step(0, 'send', 'whatsapp.read_typing', null), step(1, 'send', 'whatsapp.read_typing', null),
      step(2, 'model_call', 'model.gpt-5.6-luna', { round: 1, text: null, tool_calls: [{ name: 'ver_disponibilidad', arguments: '{"servicio":"Corte"}' }], instructions: 'SYS', user: 'U' }, { tokensIn: 900, tokensOut: 20, costUsd: 0.0002 }),
      step(3, 'tool_call', 'ver_disponibilidad', { arguments: '{"servicio":"Corte"}', output: '{"slots":[1,2]}', simulated: false }),
      step(4, 'model_call', 'model.gpt-5.6-luna', { round: 2, text: 'Hola', tool_calls: [] }),
      step(5, 'send', 'whatsapp.send', { mode: 'send', text: 'Hola' }),
    ],
  }));
  assert.deepEqual(items.map((i) => i.title), [
    'El cliente escribió', 'Esperó por si el cliente seguía escribiendo', 'Mostró «visto» y «escribiendo…» al cliente',
    'El asistente pensó (ronda 1)', 'Consultó la disponibilidad', 'El asistente pensó (ronda 2)', 'Respondió',
  ]);
  const toolItem = items[4];
  assert.equal(toolItem.body?.kind, 'tool');
  if (toolItem.body?.kind === 'tool') { assert.equal(toolItem.body.asked, 'servicio: Corte'); assert.equal(toolItem.body.got, '2 horarios'); }
  const m1 = items[3];
  if (m1.body?.kind === 'model') { assert.equal(m1.body.decision, 'Decidió: consultó la disponibilidad.'); assert.deepEqual(m1.body.prompt, { instructions: 'SYS', user: 'U' }); }
  const reply = items[6];
  if (reply.body?.kind === 'bubble') assert.equal(reply.body.state, 'Enviado · entregado · leído');
  assert.equal(items.at(-1)?.mark, 'ok');
});

test('timeline of a failed turn ends with the error in plain words plus the technical detail', () => {
  const items = buildTimeline(detail({
    status: 'failed', errorCode: 'model_rate_limited', errorDetail: 'OpenAI answered 429', reply: null,
    outcome: outcomeOf({ kind: 'live', status: 'failed', errorCode: 'model_rate_limited', steps: [] }),
    steps: [step(0, 'error', 'model.gpt-5.6-luna', { round: 1, status: 429, message: 'OpenAI answered 429' }, { ok: false, errorCode: 'rate_limited' })],
  }));
  const err = items.find((i) => i.title === 'La llamada a OpenAI falló');
  assert.equal(err?.mark, 'fail');
  if (err?.body?.kind === 'error') assert.equal(err.body.plain, 'OpenAI estaba saturado y no atendió a tiempo.');
  const end = items.at(-1)!;
  assert.equal(end.title, 'Falló · pasó a una persona');
  if (end.body?.kind === 'error') {
    assert.equal(end.body.plain, 'OpenAI estaba saturado y no atendió a tiempo. La conversación quedó con una persona.');
    assert.equal(end.body.code, 'model_rate_limited');
    assert.equal(end.body.detail, 'OpenAI answered 429');
  } else assert.fail('the end of a failed turn is an error block');
});

test('timeline of a handed-over turn: the tool, the notice the customer read, and the reason', () => {
  const steps = [
    step(0, 'model_call', 'model.gpt-5.6-luna', { round: 1, tool_calls: [{ name: 'escalar_a_humano', arguments: '{"reason_code":"queja"}' }] }),
    step(1, 'tool_call', 'escalar_a_humano', { arguments: '{"reason_code":"queja","detail":"molesto"}', output: '{"conversation":{"mode":"pending"}}' }),
    step(2, 'send', 'whatsapp.send', { mode: 'send', text: 'Te paso con una persona.', handoff_notice: true }),
  ];
  const items = buildTimeline(detail({ status: 'escalated', reply: null, noticeText: 'Te paso con una persona.',
    outcome: outcomeOf({ kind: 'live', status: 'escalated', errorCode: null, steps: [tool('escalar_a_humano', true, { arguments: '{"reason_code":"queja"}' })] }), steps }));
  assert.ok(items.some((i) => i.title === 'Pasó la conversación a una persona' && i.mark === 'warn'));
  assert.ok(items.some((i) => i.title === 'Envió el aviso de que sigue una persona'));
  const end = items.at(-1)!;
  assert.equal(end.title, 'Pasó a una persona');
  if (end.body?.kind === 'text') assert.equal(end.body.text, 'Queja');
});

test('timeline of a shadow draft says nothing was sent; purged payloads say so', () => {
  const items = buildTimeline(detail({ kind: 'shadow', status: 'drafted', reply: null, outcome: outcomeOf({ kind: 'shadow', status: 'drafted', errorCode: null, steps: [] }),
    steps: [step(0, 'tool_call', 'agendar_cita', null, { purged: true }), step(1, 'send', 'draft', { mode: 'draft', text: 'Listo' })] }));
  assert.ok(items.some((i) => i.title === 'Redactó la respuesta (borrador, no se envió)'));
  const purged = items.find((i) => i.title === 'Agendó una cita');
  if (purged?.body?.kind === 'text') assert.match(purged.body.text ?? '', /ya no se guarda/);
  assert.equal(deliveryWords({ id: 'x', text: null, status: 'failed', delivery: null, failureCode: 'x' }), 'No se envió');
});

// ── Navigation by client mode ───────────────────────────────────────────────────────

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const DEF = 'dddddddd-0000-4000-8000-000000000003';
const agency = (over: Partial<NavContext> = {}): NavContext => ({
  clientId: A, modules: ['inbox', 'crm', 'scheduling'], isAgency: true, permissions: [...AGENCY_PERMISSIONS], staffBound: false, memberClientId: null, defaultClientId: DEF, ...over,
});
const pages = (ctx: NavContext) => buildSections(ctx).flatMap((s) => s.pages.map((p) => ({ id: p.id, label: p.label, href: p.href })));

test('rail: n8n clients unchanged; «sombra» and «mai» get «Turnos del asistente»; on «mai» the executions are history; it stays after going back to n8n', () => {
  const n8n = pages(agency({ assistantMode: 'n8n' }));
  assert.ok(!n8n.some((p) => p.id === 'assistant-turns'));
  assert.equal(n8n.find((p) => p.id === 'workflows')?.label, 'Actividad de automatizaciones');
  assert.deepEqual(pages(agency()), n8n, 'absent mode = n8n, exactly as before');

  const shadow = pages(agency({ assistantMode: 'shadow' }));
  assert.deepEqual(shadow.find((p) => p.id === 'assistant-turns'), { id: 'assistant-turns', label: 'Turnos del asistente', href: `/clients/${A}/asistente/turnos` });
  assert.equal(shadow.find((p) => p.id === 'workflows')?.label, 'Actividad de automatizaciones');

  const mai = pages(agency({ assistantMode: 'mai' }));
  assert.ok(mai.some((p) => p.id === 'assistant-turns'));
  assert.equal(mai.find((p) => p.id === 'workflows')?.label, 'Actividad de automatizaciones', 'one name for the workflows module, also as history');
  assert.ok(!pages(agency({ assistantMode: 'mai', hasWorkflows: false })).some((p) => p.id === 'workflows'));

  assert.ok(pages(agency({ assistantMode: 'n8n', hasAssistantTurns: true })).some((p) => p.id === 'assistant-turns'), 'history stays reachable');
  assert.deepEqual(locate(A, `/clients/${A}/asistente/turnos/xyz`), { section: 'tools', page: 'assistant-turns' });
  assert.equal(hasTurnsPage({ mode: 'n8n', hasTurns: false }), false);
  assert.equal(hasTurnsPage({ mode: 'shadow', hasTurns: false }), true);
});

test('rail: owners, setters and staff never see «Turnos del asistente», whatever the mode', () => {
  for (const role of ['owner', 'setter', 'staff'] as const) {
    const ctx: NavContext = { clientId: A, modules: ['inbox', 'crm', 'scheduling'], isAgency: false,
      permissions: [...systemRoleEffectivePermissions(role, SYSTEM_ROLE_PERMISSIONS[role])], staffBound: role === 'staff', memberClientId: A, defaultClientId: null,
      assistantMode: 'mai', hasAssistantTurns: true };
    assert.ok(!pages(ctx).some((p) => p.id === 'assistant-turns'), role);
  }
  assert.ok(!pages(agency({ clientId: DEF, assistantMode: 'mai' })).some((p) => p.id === 'assistant-turns'), 'never on the default client');
});

// ── Alert links ──────────────────────────────────────────────────────────────────────

const CLIENT = '22222222-3333-4444-8555-666666666666';
const TURN = '33333333-4444-4555-8666-777777777777';

test('alert links: failed / stale turn and failed send → the turn; slow → the list of slow turns; others → none', () => {
  for (const kind of ['turn_failed', 'turn_stale', 'bot_send_failed']) {
    assert.deepEqual(alertTurnLink({ kind, client_id: CLIENT, detail: { turn: TURN } }), { path: `/clients/${CLIENT}/asistente/turnos/${TURN}`, label: 'Ver el turno' });
  }
  assert.deepEqual(alertTurnLink({ kind: 'turn_failed', client_id: CLIENT, detail: { code: 'enqueue_x' }, last_at: new Date('2020-03-10T03:00:00Z') }),
    { path: `/clients/${CLIENT}/asistente/turnos?resultado=fallidos&desde=2020-03-09`, label: 'Ver los turnos fallidos' });
  assert.deepEqual(alertTurnLink({ kind: 'slow_response', client_id: CLIENT, detail: { p95_ms: 50000 }, last_at: new Date('2020-03-09T15:00:00Z') }),
    { path: `/clients/${CLIENT}/asistente/turnos?resultado=lentos&desde=2020-03-09`, label: 'Ver los turnos lentos' });
  assert.equal(alertTurnLink({ kind: 'entry_changed', client_id: CLIENT, detail: { turn: TURN } }), null);
  assert.equal(alertTurnLink({ kind: 'turn_failed', client_id: null, detail: { turn: TURN } }), null);
  assert.equal(alertTurnLink({ kind: 'turn_failed', client_id: CLIENT, detail: { turn: 'x"><script>' } })?.label, 'Ver los turnos fallidos', 'a non-uuid never becomes a path');
});

test('alert email: the MAI-team email links to the turn, the client email does not, and neither carries customer data', () => {
  const a = { id: '11111111-2222-3333-4444-555555555555', kind: 'turn_failed', severity: 'critical' as const, client_name: 'Gallery', first_at: new Date('2020-03-09T15:04:00Z'), count: 1, environment: 'production' };
  const team = buildAlertEmail(a, 'https://mai.test', alertTurnLink({ kind: 'turn_failed', client_id: CLIENT, detail: { turn: TURN } }));
  assert.ok(team.html.includes(`https://mai.test/clients/${CLIENT}/asistente/turnos/${TURN}`));
  assert.ok(team.text.includes(`Ver el turno: https://mai.test/clients/${CLIENT}/asistente/turnos/${TURN}`));
  assert.ok(team.html.includes('Ver la alerta en MAI'));
  const client = buildAlertEmail(a, 'https://mai.test');
  assert.ok(!client.html.includes('/asistente/turnos'));
  assert.ok(!client.text.includes('/asistente/turnos'));
  const src = readFileSync(new URL('../../src/alerts/notify.ts', import.meta.url), 'utf8');
  assert.match(src, /mai_team: buildAlertEmail\(a, base, alertTurnLink\(a\)\), client: buildAlertEmail\(a, base\)/, 'only the MAI-team email gets the turn link');
});

// ── Costs ────────────────────────────────────────────────────────────────────────────

test('costs: the engine rows sit next to n8n per business and per day, priced at their snapshot; n8n + engine = total', () => {
  const n8n = { client_id: 'c1', client_name: 'Gallery', chart_color: null, n8n_workflow_id: 'wf1', workflow_name: 'Bot', model: 'gpt-5.6-luna', usage_source: 'provider' as const,
    day: '2020-03-09', executions: 10, calls: 20, input_tokens: 1_000_000, output_tokens: 0 };
  const engine = { client_id: 'c1', client_name: 'Gallery', chart_color: null, n8n_workflow_id: 'mai-engine:c1', workflow_name: 'Asistente de MAI', model: 'gpt-5.6-luna',
    usage_source: 'provider' as const, day: '2020-03-09', executions: 4, calls: 8, input_tokens: 5000, output_tokens: 300, cost_snapshot: true, snapshot_cost_usd: 0.25 };
  const shadow = { ...engine, n8n_workflow_id: 'mai-engine-shadow:c1', workflow_name: 'Asistente de MAI · sombra', snapshot_cost_usd: 0.05, executions: 2 };
  const only = buildAiCostDashboard({ days: ['2020-03-09'], usage: [n8n], coverage: [], activity: [], meetings: [] });
  const all = buildAiCostDashboard({ days: ['2020-03-09'], usage: [n8n, engine, shadow], coverage: [], activity: [], meetings: [] });
  const n8nUsd = only.totals.cost.usd!;
  assert.ok(n8nUsd > 0);
  assert.equal(Math.round(all.totals.cost.usd! * 1e6), Math.round((n8nUsd + 0.25 + 0.05) * 1e6), 'n8n + engine (live + shadow) = total');
  assert.equal(Math.round(all.byClient[0].cost.usd! * 1e6), Math.round((n8nUsd + 0.30) * 1e6), 'per business');
  assert.equal(Math.round(all.daily[0].usd! * 1e6), Math.round((n8nUsd + 0.30) * 1e6), 'per day');
  assert.equal(Math.round(all.daily[0].byClient.c1 * 1e6), Math.round((n8nUsd + 0.30) * 1e6));
  const rows = Object.fromEntries(all.byWorkflow.map((w) => [w.workflowName, w]));
  assert.equal(rows['Asistente de MAI'].cost.usd, 0.25);
  assert.equal(rows['Asistente de MAI'].executions, 4, 'turns count as its executions');
  assert.equal(rows['Asistente de MAI · sombra'].cost.usd, 0.05);
  assert.equal(all.daily[0].tokensByClient.c1, only.daily[0].tokensByClient.c1, 'snapshot rows stay out of the invoice token split');
});

// ── Access (source contracts: web/lib/access.ts is server-only and cannot be imported here) ──

const web = (p: string) => readFileSync(new URL(`../../web/${p}`, import.meta.url), 'utf8');

test('access: both pages are MAI staff only — no session → login, anyone else → the 404 of a page that does not exist, before any read', () => {
  const gate = web('lib/assistantTurnsAccess.ts');
  assert.match(gate, /if \(!scope\) return \{ ok: false, status: 401 \};/);
  assert.match(gate, /if \(!hasFullAccess\(scope\) \|\| !isUuid\(clientId\)\) return \{ ok: false, status: 404 \};/);
  assert.match(gate, /if \(!client \|\| client\.is_default\) return \{ ok: false, status: 404 \};/, 'a business of another tenant or the default client → 404');
  for (const page of ['app/clients/[clientId]/asistente/turnos/page.tsx', 'app/clients/[clientId]/asistente/turnos/[turnId]/page.tsx']) {
    const src = web(page);
    const gateAt = src.indexOf('await resolveTurnsAccess(clientId)');
    assert.ok(gateAt > 0, page);
    assert.match(src, /if \(access\.status === 401\) redirect\("\/login"\);\s*notFound\(\);/, page);
    for (const read of ['listTurns(', 'summarizeTurns(', 'getTurnDetail(', 'conversationLabel(']) {
      const at = src.indexOf(read, src.indexOf('export default'));
      if (at >= 0) assert.ok(at > gateAt, `${page}: ${read} runs after the gate`);
    }
  }
  assert.match(web('app/clients/[clientId]/asistente/turnos/[turnId]/page.tsx'), /if \(!turn\) notFound\(\);/, 'a turn of another client → 404');
});

test('access: the Inbox link is built only for agency viewers; the owner\'s costs never include shadow drafts', () => {
  const route = web('app/api/inbox/[clientId]/conversations/[conversationId]/contact/route.ts');
  assert.match(route, /const turns = viewer\.isAgency \? await countConversationTurns\(/);
  const costs = web('lib/aiCosts.ts');
  assert.match(costs, /const includeShadow = hasFullAccess\(access\.scope\);/);
  const alerts = web('lib/alertsView.ts');
  assert.match(alerts, /if \(!hasFullAccess\(scope\)\) return null;/, 'the alerts panel (with its turn links) stays MAI staff only');
});
