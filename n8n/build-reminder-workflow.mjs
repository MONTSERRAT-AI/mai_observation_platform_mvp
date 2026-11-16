#!/usr/bin/env node
/**
 * rem-2 — builds n8n/gallery-reminder.workflow.json (the file the operator imports with «Import
 * from file») from the Code-node sources in n8n/src/*.js, so the tested JavaScript and the shipped
 * workflow cannot drift (test/unit/n8nReminderWorkflow.test.ts regenerates and compares).
 *
 *   node n8n/build-reminder-workflow.mjs          # rewrite the JSON
 *   node n8n/build-reminder-workflow.mjs --check  # exit 1 if the committed JSON is stale
 *
 * Node versions are deliberately conservative (Webhook 2, Code 2, HTTP Request 4.2, If 2.2, Switch 3.2,
 * Respond to Webhook 1.1): Gallery's bot export already runs newer versions of each (If 2.3, Switch 3.4,
 * HTTP Request 4.5), so its n8n accepts all of these.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const OUTPUT = join(HERE, 'gallery-reminder.workflow.json');

// From the bot export audit (n8n/exports/, never committed): «Send message GALLERY» posts to
// graph.facebook.com/v23.0/<phone_number_id>/messages with the «WhatsApp account» credential; the
// last 14 days of bot traffic all arrived on this phone-number id.
export const GRAPH_VERSION = 'v23.0';
export const PHONE_NUMBER_ID = '1329841990217604';
export const WHATSAPP_CREDENTIAL = { id: 'FxdAzVzJOibUd0pT', name: 'WhatsApp account' };
export const WEBHOOK_PATH = 'mai-reminder';
/** MAI waits 10 s for the webhook; Meta gets 8 of them so a slow Graph still answers in time. */
export const GRAPH_TIMEOUT_MS = 8000;

const src = (f) => readFileSync(join(HERE, 'src', f), 'utf8').trimEnd();
/** The exact jsCode of each Code node (the shared store helpers are prepended where used). */
export function nodeCode(name) {
  switch (name) {
    case 'Verify signature':
      return src('verifySignature.js') + '\n';
    case 'Dedupe':
      return `${src('sentStore.js')}\n\n${src('dedupe.js')}\n`;
    case 'Map result':
      return src('mapResult.js') + '\n';
    case 'Registrar envío':
      return `${src('sentStore.js')}\n\n${src('recordSent.js')}\n`;
    default:
      throw new Error(`no code node ${name}`);
  }
}

/** A stable uuid per node name (regenerating never changes ids). */
const uuid = (seed) => {
  const h = createHash('sha256').update(`mai-rem2:${seed}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const cond = (id, leftValue, operator, rightValue = '') => ({
  id: uuid(`cond:${id}`),
  leftValue,
  rightValue,
  operator,
});
const filter = (conditions) => ({
  options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
  conditions,
  combinator: 'and',
});
const switchOn = (name, field, keys) => ({
  rules: {
    values: keys.map((k) => ({
      conditions: filter([cond(`${name}:${k}`, `={{ $json.${field} }}`, { type: 'string', operation: 'equals' }, k)]),
      renameOutput: true,
      outputKey: k,
    })),
  },
  options: {},
});
const respond = (name, code, body, position) => ({
  parameters: { respondWith: 'json', responseBody: body, options: { responseCode: code } },
  id: uuid(name),
  name,
  type: 'n8n-nodes-base.respondToWebhook',
  typeVersion: 1.1,
  position,
});
const code = (name, position) => ({
  parameters: { jsCode: nodeCode(name) },
  id: uuid(name),
  name,
  type: 'n8n-nodes-base.code',
  typeVersion: 2,
  position,
});
const metaError = '={{ JSON.stringify({ error: { code: $json.error_code, message: $json.error_message } }) }}';

export function buildReminderWorkflow() {
  const nodes = [
    {
      parameters: { httpMethod: 'POST', path: WEBHOOK_PATH, responseMode: 'responseNode', options: { rawBody: true } },
      id: uuid('Webhook'),
      name: 'Webhook',
      type: 'n8n-nodes-base.webhook',
      typeVersion: 2,
      position: [0, 300],
      webhookId: uuid('webhookId'),
    },
    code('Verify signature', [220, 300]),
    {
      parameters: { conditions: filter([cond('valid', '={{ $json.valid }}', { type: 'boolean', operation: 'true', singleValue: true })]), options: {} },
      id: uuid('¿Firma válida?'),
      name: '¿Firma válida?',
      type: 'n8n-nodes-base.if',
      typeVersion: 2.2,
      position: [440, 300],
    },
    respond('Responder 401', 401, '{"error":"invalid_signature"}', [660, 520]),
    code('Dedupe', [660, 200]),
    {
      parameters: switchOn('accion', 'action', ['send', 'duplicate', 'invalid']),
      id: uuid('¿Enviar?'),
      name: '¿Enviar?',
      type: 'n8n-nodes-base.switch',
      typeVersion: 3.2,
      position: [880, 200],
    },
    respond('Responder duplicado', 200, '={{ JSON.stringify($json.external_id ? { status: "duplicate", external_id: $json.external_id } : { status: "duplicate" }) }}', [1100, 360]),
    {
      parameters: {
        method: 'POST',
        url: `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`,
        authentication: 'predefinedCredentialType',
        nodeCredentialType: 'whatsAppApi',
        sendBody: true,
        specifyBody: 'json',
        jsonBody: '={{ JSON.stringify($json.message) }}',
        options: { response: { response: { fullResponse: true, neverError: true } }, timeout: GRAPH_TIMEOUT_MS },
      },
      id: uuid('Send WhatsApp'),
      name: 'Send WhatsApp',
      type: 'n8n-nodes-base.httpRequest',
      typeVersion: 4.2,
      position: [1100, 100],
      credentials: { whatsAppApi: { ...WHATSAPP_CREDENTIAL } },
      onError: 'continueRegularOutput',
    },
    code('Map result', [1320, 100]),
    {
      parameters: switchOn('resultado', 'outcome', ['success', 'transient', 'permanent']),
      id: uuid('Resultado'),
      name: 'Resultado',
      type: 'n8n-nodes-base.switch',
      typeVersion: 3.2,
      position: [1540, 100],
    },
    code('Registrar envío', [1760, -20]),
    respond('Responder 200', 200, '={{ JSON.stringify({ external_id: $json.external_id }) }}', [1980, -20]),
    respond('Responder 503', 503, metaError, [1760, 140]),
    respond('Responder 422', 422, metaError, [1760, 300]),
  ];
  const to = (...names) => names.map((n) => (n === null ? [] : [{ node: n, type: 'main', index: 0 }]));
  const connections = {
    Webhook: { main: to('Verify signature') },
    'Verify signature': { main: to('¿Firma válida?') },
    '¿Firma válida?': { main: to('Dedupe', 'Responder 401') },
    Dedupe: { main: to('¿Enviar?') },
    '¿Enviar?': { main: to('Send WhatsApp', 'Responder duplicado', 'Responder 422') },
    'Send WhatsApp': { main: to('Map result') },
    'Map result': { main: to('Resultado') },
    Resultado: { main: to('Registrar envío', 'Responder 503', 'Responder 422') },
    'Registrar envío': { main: to('Responder 200') },
  };
  return {
    name: 'MAI · Recordatorio de cita (Gallery)',
    nodes,
    pinData: {},
    connections,
    active: false,
    settings: { executionOrder: 'v1' },
    tags: [],
  };
}

export const render = () => JSON.stringify(buildReminderWorkflow(), null, 2) + '\n';

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes('--check')) {
    const current = (() => {
      try {
        return readFileSync(OUTPUT, 'utf8');
      } catch {
        return '';
      }
    })();
    if (current !== render()) {
      console.error('n8n/gallery-reminder.workflow.json is stale: run `node n8n/build-reminder-workflow.mjs`.');
      process.exit(1);
    }
  } else {
    writeFileSync(OUTPUT, render());
    console.log(`wrote ${OUTPUT}`);
  }
}
