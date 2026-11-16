import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
// @ts-expect-error — a plain .mjs build script (no types).
import { buildBotNodes, codeOf, EDITS, MD, renderMd, SWITCH_CHANGE, SWITCH_CONFIRM } from '../../n8n/build-bot-buttons.mjs';

/**
 * rem-2 §4 — the reminder-button nodes the operator pastes into Gallery's bot
 * (n8n/bot-reminder-buttons.md). Their Code nodes and routing expressions are EXECUTED here with a
 * stubbed n8n context; the .md must be exactly what the generator writes (no drift).
 */
type Json = Record<string, any>;
const { nodes, connections } = buildBotNodes() as { nodes: Json[]; connections: Record<string, { main: { node: string }[][] }> };
const byName = new Map(nodes.map((n) => [n.name, n]));

const evalExpr = (v: string, $json: Json) => new Function('$json', `return (${v.slice(3, -2)});`)($json);
const event = (o: { type?: string; payload?: string; text?: string; waId?: string | null; userId?: string } = {}) => ({
  messaging_product: 'whatsapp',
  metadata: { display_phone_number: '573000000000', phone_number_id: '1329841990217604' },
  contacts: [{ wa_id: o.waId === null ? undefined : (o.waId ?? '573001234567'), user_id: o.userId, profile: { name: 'María' } }],
  messages: [
    o.type === 'text'
      ? { id: 'wamid.in', type: 'text', text: { body: o.text ?? 'hola' } }
      : { id: 'wamid.in', type: o.type ?? 'button', button: { payload: o.payload ?? '', text: o.text ?? '' } },
  ],
});

async function runCode(name: string, nodesOut: Record<string, Json | undefined>) {
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const $ = (n: string) => ({ first: () => ({ json: nodesOut[n] }), isExecuted: nodesOut[n] !== undefined });
  const res = await new AsyncFunction('$', codeOf(name))($);
  assert.equal(res.length, 1);
  return res[0].json as Json;
}

test('the .md carries exactly the generated edits and nodes (no drift)', () => {
  const md = readFileSync(MD, 'utf8');
  assert.equal(renderMd(md), md, 'run `node n8n/build-bot-buttons.mjs`');
  const pasted = JSON.parse(md.slice(md.indexOf('```json\n') + 8, md.lastIndexOf('\n```')));
  assert.deepEqual(pasted, buildBotNodes());
});

test('pasted nodes: wired among themselves; «normal» left for the hand edit; the bot\'s own credentials', () => {
  for (const [from, c] of Object.entries(connections)) {
    assert.ok(byName.has(from), from);
    for (const out of c.main) for (const t of out) assert.ok(byName.has(t.node), `${from} → ${t.node}`);
  }
  assert.deepEqual(connections['¿Botón del recordatorio?'].main.map((o) => o.map((t) => t.node)), [['Confirmar cita (recordatorio)'], ['Cita del recordatorio'], []]);
  assert.equal(byName.get('¿Botón del recordatorio?')!.parameters.options.fallbackOutput, 'extra');
  for (const n of ['Confirmar cita (recordatorio)', 'Cita del recordatorio', 'Inbox: toque del cliente', 'Inbox: respuesta de confirmación']) {
    assert.equal(byName.get(n)!.credentials.httpHeaderAuth.name, 'MT_AI Handoff', n);
  }
  assert.equal(byName.get('Enviar confirmación')!.credentials.whatsAppApi.name, 'WhatsApp account');
  const confirm = byName.get('Confirmar cita (recordatorio)')!;
  assert.equal(confirm.parameters.jsonBody, '{"source":"reminder"}', 'records «Confirmada por el cliente desde el recordatorio»');
  assert.deepEqual(confirm.parameters.headerParameters.parameters, [{ name: 'X-Workflow-Ref', value: '={{ $workflow.id }}' }]);
  const url = confirm.parameters.url as string;
  const id = '11111111-2222-3333-4444-555555555555';
  const rendered = url.replace(/\{\{(.*?)\}\}/, (_, e) => String(new Function('$json', `return (${e});`)(event({ payload: `confirm:${id}` }))));
  assert.equal(rendered, `=https://web-service-production-6e19.up.railway.app/api/scheduling/v1/appointments/${id}/confirm`);
});

test('routing: only a template quick-reply tap with confirm:/change: leaves the normal path', () => {
  const route = (e: Json) => (evalExpr(SWITCH_CONFIRM, e) ? 'confirmar' : evalExpr(SWITCH_CHANGE, e) ? 'cambiar' : 'normal');
  assert.equal(route(event({ payload: 'confirm:abc' })), 'confirmar');
  assert.equal(route(event({ payload: 'change:abc' })), 'cambiar');
  assert.equal(route(event({ payload: 'otra:abc' })), 'normal', 'another template button');
  assert.equal(route(event({ type: 'text', text: 'confirm:abc' })), 'normal', 'typed text is never a tap');
  assert.equal(route(event({ type: 'interactive', payload: 'confirm:abc' })), 'normal');
  assert.equal(route({ messaging_product: 'whatsapp' }), 'normal', 'an update without messages');
});

const APPT = { id: 'a-1', status: 'scheduled', day: '2026-11-17', time: '15:00', date_label: 'martes, 17 de noviembre', start_label: '3:00 p. m.' };

test('«Necesito cambiarla» → the agent gets the appointment\'s date and time (for reprogramar_cita); the Inbox shows the tap', async () => {
  const out = await runCode('Contexto del botón', {
    'WhatsApp Trigger': event({ payload: 'change:a-1', text: 'Necesito cambiarla' }),
    'Cita del recordatorio': { appointments: [{ ...APPT, id: 'other' }, APPT] },
  });
  assert.equal(out.texto_inbox, 'Necesito cambiarla');
  assert.equal(out.texto_agente, 'El cliente tocó "Necesito cambiarla" en el recordatorio de su cita a-1 del martes, 17 de noviembre a las 3:00 p. m. (dia_actual 2026-11-17, hora_actual 15:00). Ayúdalo a reprogramarla.');
  assert.equal(out.contacts[0].wa_id, '573001234567', 'the trigger item passes through for «Switch: número entrante»');

  const gone = await runCode('Contexto del botón', { 'WhatsApp Trigger': event({ payload: 'change:a-1' }), 'Cita del recordatorio': { appointments: [] } });
  assert.equal(gone.texto_inbox, 'Necesito cambiarla', 'button text missing → the default label');
  assert.match(gone.texto_agente, /ya no aparece entre sus citas activas\. Revisa ver_mis_citas/);
  const err = await runCode('Contexto del botón', { 'WhatsApp Trigger': event({ payload: 'change:a-1' }), 'Cita del recordatorio': { error: { message: 'timeout' } } });
  assert.match(err.texto_agente, /ya no aparece/);
});

test('«Confirmo» refused → an honest reason for the agent, per MAI code; unknown/5xx → a technical problem', async () => {
  const cases: [Json, RegExp][] = [
    [{ statusCode: 409, body: { error: { code: 'appointment_cancelled' } } }, /no se pudo confirmar: la cita ya estaba cancelada\./],
    [{ statusCode: 409, body: { error: { code: 'appointment_completed' } } }, /ya figura como realizada/],
    [{ statusCode: 409, body: { error: { code: 'appointment_no_show' } } }, /ya no está activa/],
    [{ statusCode: 409, body: { error: { code: 'appointment_in_past' } } }, /la hora de la cita ya pasó/],
    [{ statusCode: 404, body: { error: { code: 'appointment_not_found' } } }, /no encontramos esa cita/],
    [{ statusCode: 500, body: 'oops' }, /hubo un problema técnico/],
    [{ error: { message: 'ECONNRESET' } }, /hubo un problema técnico/],
  ];
  for (const [res, re] of cases) {
    const out = await runCode('Contexto del botón', { 'WhatsApp Trigger': event({ payload: 'confirm:a-1', text: 'Confirmo' }), 'Confirmar cita (recordatorio)': res });
    assert.equal(out.texto_inbox, 'Confirmo');
    assert.match(out.texto_agente, re);
    assert.match(out.texto_agente, /Díselo en una frase, con honestidad/);
  }
});

test('«Confirmo» confirmed → «¡Gracias, {nombre}! Te esperamos a las {hora}.»', async () => {
  const reply = (appointment: Json) => runCode('Texto de confirmación', { 'Confirmar cita (recordatorio)': { statusCode: 200, body: { appointment, already_confirmed: false } } });
  assert.equal((await reply({ ...APPT, contact: { name: 'María José López' } })).respuesta, '¡Gracias, María! Te esperamos a las 3:00 p. m.');
  assert.equal((await reply({ ...APPT, contact: null })).respuesta, '¡Gracias! Te esperamos a las 3:00 p. m.');
  assert.equal((await reply({ contact: { name: 'Ana' } })).respuesta, '¡Gracias, Ana! Te esperamos.');
  assert.equal((await reply({ start_label: '15:00', contact: { name: 'Ana' } })).respuesta, '¡Gracias, Ana! Te esperamos a las 15:00.', 'a label without a final dot gets one');
});

test('the three expression edits keep today\'s value when no button ran, and read «Contexto del botón» when it did', () => {
  assert.equal(EDITS.length, 3);
  for (const e of EDITS) {
    const read = e.find.replace(/^text: /, '').replace(/, \$\('① Push message \+ gate'\)$/, '').replace(/,$/, '');
    assert.ok(e.replace.includes(`: ${read})`), `${e.node}: the original read is kept as the fallback`);
    assert.ok(e.replace.includes("$('Contexto del botón').isExecuted ?"), e.node);
  }
  const buffer = EDITS.find((e: Json) => e.node === 'Buffer insert')!;
  const evalWith = (executed: boolean) =>
    new Function('$', `return (${buffer.replace});`)((n: string) =>
      n === 'Contexto del botón'
        ? { isExecuted: executed, first: () => ({ json: { texto_inbox: 'Necesito cambiarla' } }) }
        : { item: { json: event({ type: 'text', text: 'hola' }) } },
    );
  assert.equal(evalWith(false), 'hola');
  assert.equal(evalWith(true), 'Necesito cambiarla');
});
