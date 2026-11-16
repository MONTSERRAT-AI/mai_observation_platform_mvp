#!/usr/bin/env node
/**
 * rem-2 §4 — builds the pasteable n8n nodes for the reminder buttons in Gallery's bot and writes them
 * into n8n/bot-reminder-buttons.md (between the `nodes:start` / `nodes:end` markers), from the Code
 * sources in n8n/src/bot*.js. test/unit/n8nBotButtons.test.ts executes them and fails on drift.
 *
 *   node n8n/build-bot-buttons.mjs          # rewrite the block in the .md
 *   node n8n/build-bot-buttons.mjs --check  # exit 1 if the .md block is stale
 *
 * Every name, URL and credential below is copied from the bot export (n8n/exports/, never committed):
 * the MAI machine credential «MT_AI Handoff», the WhatsApp credential «WhatsApp account», Graph v23.0
 * with the phone-number id of the incoming message (like «Send message GALLERY»).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const MD = join(HERE, 'bot-reminder-buttons.md');
export const MAI_BASE = 'https://web-service-production-6e19.up.railway.app';
export const MAI_CREDENTIAL = { httpHeaderAuth: { id: '9LrgkCyrTRD4uX1t', name: 'MT_AI Handoff' } };
export const WHATSAPP_CREDENTIAL = { whatsAppApi: { id: 'FxdAzVzJOibUd0pT', name: 'WhatsApp account' } };

const src = (f) => readFileSync(join(HERE, 'src', f), 'utf8').trimEnd() + '\n';
export const codeOf = (name) =>
  name === 'Contexto del botón' ? src('botButtonContext.js') : name === 'Texto de confirmación' ? src('botConfirmReply.js') : (() => { throw new Error(name); })();

const uuid = (seed) => {
  const h = createHash('sha256').update(`mai-rem2-bot:${seed}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const TRIGGER = "$('WhatsApp Trigger').first().json";
const CONV_REF = `(${TRIGGER}.contacts[0].wa_id || ${TRIGGER}.contacts[0].user_id)`;
/** The exact `to` / `recipient` choice of the bot's «Send message GALLERY». */
const ADDRESS = `(/^\\d+$/.test(String(${TRIGGER}.contacts[0].wa_id || '')) ? { to: ${TRIGGER}.contacts[0].wa_id } : { recipient: (${TRIGGER}.contacts[0].user_id || ${TRIGGER}.contacts[0].wa_id) })`;
export const SWITCH_CONFIRM = "={{ (($json.messages || [])[0] || {}).type === 'button' && String(((($json.messages || [])[0] || {}).button || {}).payload || '').startsWith('confirm:') }}";
export const SWITCH_CHANGE = "={{ (($json.messages || [])[0] || {}).type === 'button' && String(((($json.messages || [])[0] || {}).button || {}).payload || '').startsWith('change:') }}";

const isTrue = (id, leftValue) => ({
  options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
  conditions: [{ id: uuid(`cond:${id}`), leftValue, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
  combinator: 'and',
});
const mai = (name, position, parameters, extra = {}) => ({
  parameters: { authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth', ...parameters },
  id: uuid(name),
  name,
  type: 'n8n-nodes-base.httpRequest',
  typeVersion: 4.2,
  position,
  credentials: { ...MAI_CREDENTIAL },
  ...extra,
});
const workflowRefHeader = { sendHeaders: true, headerParameters: { parameters: [{ name: 'X-Workflow-Ref', value: '={{ $workflow.id }}' }] } };

export function buildBotNodes() {
  const nodes = [
    {
      parameters: {
        rules: {
          values: [
            { conditions: isTrue('confirmar', SWITCH_CONFIRM), renameOutput: true, outputKey: 'confirmar' },
            { conditions: isTrue('cambiar', SWITCH_CHANGE), renameOutput: true, outputKey: 'cambiar' },
          ],
        },
        options: { fallbackOutput: 'extra', renameFallbackOutput: 'normal' },
      },
      id: uuid('¿Botón del recordatorio?'),
      name: '¿Botón del recordatorio?',
      type: 'n8n-nodes-base.switch',
      typeVersion: 3.2,
      position: [7776, 2400],
    },
    mai('Confirmar cita (recordatorio)', [8000, 2240], {
      method: 'POST',
      url: `=${MAI_BASE}/api/scheduling/v1/appointments/{{ encodeURIComponent(String($json.messages[0].button.payload).slice('confirm:'.length).trim()) }}/confirm`,
      ...workflowRefHeader,
      sendBody: true,
      specifyBody: 'json',
      jsonBody: '{"source":"reminder"}',
      options: { response: { response: { fullResponse: true, neverError: true } }, timeout: 10000 },
    }, { onError: 'continueRegularOutput' }),
    {
      parameters: { conditions: isTrue('confirmada', '={{ $json.statusCode === 200 }}'), options: {} },
      id: uuid('¿Cita confirmada?'),
      name: '¿Cita confirmada?',
      type: 'n8n-nodes-base.if',
      typeVersion: 2.2,
      position: [8220, 2240],
    },
    {
      parameters: { jsCode: codeOf('Texto de confirmación') },
      id: uuid('Texto de confirmación'),
      name: 'Texto de confirmación',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: [8440, 2140],
    },
    mai('Inbox: toque del cliente', [8660, 2140], {
      method: 'POST',
      url: `${MAI_BASE}/api/handoff/v1/messages`,
      sendBody: true,
      specifyBody: 'json',
      jsonBody: `={{ JSON.stringify({ workflow_ref: $workflow.id, conversation_ref: ${CONV_REF}, sender: 'user', text: (String(${TRIGGER}.messages[0].button.text || '').trim() || 'Confirmo'), content_type: 'text', external_message_id: ${TRIGGER}.messages[0].id, identity_label: 'whatsapp' }) }}`,
      options: { timeout: 3000 },
    }, { onError: 'continueRegularOutput' }),
    {
      parameters: {
        method: 'POST',
        url: `=https://graph.facebook.com/v23.0/{{ ${TRIGGER}.metadata.phone_number_id }}/messages`,
        authentication: 'predefinedCredentialType',
        nodeCredentialType: 'whatsAppApi',
        sendBody: true,
        specifyBody: 'json',
        jsonBody: `={{ JSON.stringify(Object.assign({ messaging_product: 'whatsapp', recipient_type: 'individual', type: 'text', text: { preview_url: false, body: $('Texto de confirmación').first().json.respuesta } }, ${ADDRESS})) }}`,
        options: { timeout: 15000 },
      },
      id: uuid('Enviar confirmación'),
      name: 'Enviar confirmación',
      type: 'n8n-nodes-base.httpRequest',
      typeVersion: 4.2,
      position: [8880, 2140],
      credentials: { ...WHATSAPP_CREDENTIAL },
    },
    mai('Inbox: respuesta de confirmación', [9100, 2140], {
      method: 'POST',
      url: `${MAI_BASE}/api/handoff/v1/messages`,
      sendBody: true,
      specifyBody: 'json',
      jsonBody: `={{ JSON.stringify({ workflow_ref: $workflow.id, conversation_ref: ${CONV_REF}, sender: 'bot', text: $('Texto de confirmación').first().json.respuesta, external_message_id: $json.messages && $json.messages[0] ? $json.messages[0].id : undefined }) }}`,
      options: { timeout: 3000 },
    }, { onError: 'continueRegularOutput' }),
    mai('Cita del recordatorio', [8000, 2560], {
      url: `${MAI_BASE}/api/scheduling/v1/appointments`,
      sendQuery: true,
      specifyQuery: 'json',
      jsonQuery: `={{ JSON.stringify(Object.assign({ active: 'true', compact: 'true' }, ${TRIGGER}.contacts[0].wa_id ? { phone: ${TRIGGER}.contacts[0].wa_id } : { external_id: ${TRIGGER}.contacts[0].user_id })) }}`,
      ...workflowRefHeader,
      options: { response: { response: { neverError: true } }, timeout: 10000 },
    }, { onError: 'continueRegularOutput' }),
    {
      parameters: { jsCode: codeOf('Contexto del botón') },
      id: uuid('Contexto del botón'),
      name: 'Contexto del botón',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: [8440, 2560],
    },
  ];
  const to = (...names) => names.map((n) => [{ node: n, type: 'main', index: 0 }]);
  const connections = {
    // output 2 («normal») is connected to «Filter messages types» by hand (edit 2 in the .md).
    '¿Botón del recordatorio?': { main: [...to('Confirmar cita (recordatorio)', 'Cita del recordatorio'), []] },
    'Confirmar cita (recordatorio)': { main: to('¿Cita confirmada?') },
    '¿Cita confirmada?': { main: to('Texto de confirmación', 'Contexto del botón') },
    'Texto de confirmación': { main: to('Inbox: toque del cliente') },
    'Inbox: toque del cliente': { main: to('Enviar confirmación') },
    'Enviar confirmación': { main: to('Inbox: respuesta de confirmación') },
    'Cita del recordatorio': { main: to('Contexto del botón') },
  };
  return { nodes, connections };
}

/** The three expression edits, exact find → replace, against the bot as exported (rem-2 audit). */
const CTX = "$('Contexto del botón')";
export const EDITS = [
  {
    node: '① Push message + gate',
    field: 'JSON (cuerpo)',
    find: 'text: event.messages[0].text.body,',
    replace: `text: (${CTX}.isExecuted ? ${CTX}.first().json.texto_inbox : event.messages[0].text.body),`,
  },
  {
    node: 'Buffer insert',
    field: 'Options → Query Parameters',
    find: "$('WhatsApp Trigger').item.json.messages[0].text.body",
    replace: `(${CTX}.isExecuted ? ${CTX}.first().json.texto_inbox : $('WhatsApp Trigger').item.json.messages[0].text.body)`,
  },
  {
    node: 'AI Agent',
    field: 'Prompt (User Message) — la última línea',
    find: "$('WhatsApp Trigger').first().json.messages[0].text.body, $('① Push message + gate')",
    replace: `(${CTX}.isExecuted ? ${CTX}.first().json.texto_agente : $('WhatsApp Trigger').first().json.messages[0].text.body), $('① Push message + gate')`,
  },
];

export const block = () => '```json\n' + JSON.stringify(buildBotNodes(), null, 2) + '\n```';
const fence = (t) => '```\n' + t + '\n```';
export const editsBlock = () =>
  EDITS.map((e, i) => `**3.${i + 1} · «${e.node}»** → campo *${e.field}*\n\nBusca:\n\n${fence(e.find)}\n\nPon:\n\n${fence(e.replace)}`).join('\n\n');

function replaceBetween(md, start, end, content) {
  const a = md.indexOf(start);
  const b = md.indexOf(end);
  if (a < 0 || b < a) throw new Error(`markers ${start} missing in bot-reminder-buttons.md`);
  return md.slice(0, a + start.length) + '\n' + content + '\n' + md.slice(b);
}
export function renderMd(md) {
  const withEdits = replaceBetween(md, '<!-- edits:start -->', '<!-- edits:end -->', editsBlock());
  return replaceBetween(withEdits, '<!-- nodes:start (generado por n8n/build-bot-buttons.mjs — no editar a mano) -->', '<!-- nodes:end -->', block());
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const md = readFileSync(MD, 'utf8');
  const next = renderMd(md);
  if (process.argv.includes('--check')) {
    if (md !== next) {
      console.error('n8n/bot-reminder-buttons.md is stale: run `node n8n/build-bot-buttons.mjs`.');
      process.exit(1);
    }
  } else {
    writeFileSync(MD, next);
    console.log(`wrote ${MD}`);
  }
}
