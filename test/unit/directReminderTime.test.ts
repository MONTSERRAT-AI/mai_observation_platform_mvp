import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { classifyReminderResponse, humanizeMessageTimes, readableTime } from '../../src/outbound/direct.js';

/**
 * saas-4A-4 — the reminder's time text sent by MAI is n8n's, character for character.
 *
 * `n8nHoraLegible` below is a verbatim copy of the function in node «Dedupe» of the live n8n reminder
 * workflow (YDiSB1UqC5h8OSnJ, export of Nov 27; code only — no ids, no credentials). It is the
 * reference: MAI's readableTime must give the same text for every minute of the day, in every shape
 * n8n accepts (offset or Z, with or without seconds/fraction), in the site's timezone (Bogotá here).
 */
const ISO = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
function n8nHoraLegible(value: unknown) {
  const m = typeof value === 'string' ? value.match(ISO) : null;
  if (!m) return value;
  let h = Number(m[1]);
  const min = m[2];
  if (m[3] === 'Z') h = (h - 5 + 24) % 24; // UTC → Bogotá (sin horario de verano)
  const sufijo = h < 12 ? 'a.m.' : 'p.m.';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${min} ${sufijo}`;
}

const pad = (n: number) => String(n).padStart(2, '0');

test('every minute of the day, every ISO shape: MAI\'s text === n8n\'s (Bogotá)', () => {
  let compared = 0;
  for (let m = 0; m < 1440; m += 1) {
    const hh = pad(Math.floor(m / 60));
    const mm = pad(m % 60);
    const shapes = [
      `2024-12-16T${hh}:${mm}:00-05:00`, // what MAI sends (site-local with offset)
      `2024-12-16T${hh}:${mm}-05:00`,
      `2024-12-16T${hh}:${mm}:07.123-05:00`,
      `2024-12-16T${hh}:${mm}:00Z`,
      `2024-12-16T${hh}:${mm}:00.5Z`,
      `2024-12-16T${hh}:${mm}:00+01:00`, // n8n reads any offset's wall time as is
    ];
    for (const v of shapes) {
      assert.equal(readableTime(v, 'America/Bogota'), n8nHoraLegible(v), v);
      compared += 1;
    }
  }
  assert.equal(compared, 1440 * 6);
});

test('anything that is not n8n\'s ISO shape is left untouched (names, fallbacks, dates, numbers)', () => {
  for (const v of ['Juan Pérez', '_', 'indefinido', '2024-12-16', '15:30', '2024-12-16 15:30:00-05:00', '2024-12-16T15:30:00', '', 42, null]) {
    assert.equal(readableTime(v, 'America/Bogota'), n8nHoraLegible(v));
    assert.equal(readableTime(v, 'America/Bogota'), v);
  }
  assert.equal(readableTime('2024-12-16T00:05:00-05:00', 'America/Bogota'), '12:05 a.m.');
  assert.equal(readableTime('2024-12-16T12:00:00-05:00', 'America/Bogota'), '12:00 p.m.');
  assert.equal(readableTime('2024-12-16T15:30:00-05:00', 'America/Bogota'), '3:30 p.m.');
});

test('a UTC value is read in the SITE\'s timezone (n8n hard-codes −5: identical only in Bogotá)', () => {
  assert.equal(readableTime('2024-07-01T20:30:00Z', 'America/Mexico_City'), '2:30 p.m.');
  assert.equal(readableTime('2024-07-01T20:30:00Z', 'Europe/Madrid'), '10:30 p.m.');
  assert.equal(readableTime('2024-07-01T20:30:00Z', 'America/Bogota'), '3:30 p.m.');
});

test('every text parameter of every component is made readable; buttons and the rest of the message are untouched', () => {
  const message = {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: '573001234567', type: 'template',
    template: {
      name: 'recordatorio_cita_final', language: { code: 'es' },
      components: [
        { type: 'header', parameters: [{ type: 'text', text: '2024-12-16T09:00:00-05:00' }] },
        { type: 'body', parameters: [{ type: 'text', text: 'Juan' }, { type: 'text', text: 'Corte' }, { type: 'text', text: '2024-12-16T15:30:00-05:00' }, { type: 'text', text: 'Ana' }] },
        { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'confirm:2024-12-16T15:30:00-05:00' }] },
      ],
    },
  };
  const before = JSON.stringify(message);
  const out = humanizeMessageTimes(message, 'America/Bogota');
  assert.equal(JSON.stringify(message), before, 'the input is not mutated');
  assert.equal(out.template.components[0].parameters[0].text, '9:00 a.m.');
  assert.deepEqual(out.template.components[1].parameters.map((p) => p.text), ['Juan', 'Corte', '3:30 p.m.', 'Ana']);
  assert.equal((out.template.components[2].parameters[0] as { payload: string }).payload, 'confirm:2024-12-16T15:30:00-05:00');
  assert.equal(JSON.stringify(humanizeMessageTimes(out, 'America/Bogota')), JSON.stringify(out), 'idempotent');
});

test('what a Graph answer means for a reminder (n8n\'s «Map result», except: no answer / no id is never retried)', () => {
  const k = (status: number, body: unknown) => classifyReminderResponse(status, typeof body === 'string' ? body : JSON.stringify(body)).kind;
  assert.equal(k(200, { messages: [{ id: 'wamid.X' }] }), 'sent');
  assert.equal(k(200, { messaging_product: 'whatsapp' }), 'unconfirmed');
  assert.equal(k(200, 'not json'), 'unconfirmed');
  for (const s of [500, 502, 503, 504, 429]) assert.equal(k(s, ''), 'retry', String(s));
  for (const code of [130429, 131000, 131016, 131048]) assert.equal(k(400, { error: { code } }), 'retry', String(code));
  for (const code of [131026, 132000, 132001, 131047, 100, 190]) assert.equal(k(400, { error: { code } }), 'failed', String(code));
  assert.equal(k(404, 'Not Found'), 'failed');
  const failed = classifyReminderResponse(400, JSON.stringify({ error: { code: 132001, message: 'Template name does not exist in the translation' } }));
  assert.equal(failed.kind === 'failed' && failed.error, 'Meta rechazó el recordatorio (HTTP 400 · código 132001).');
});
