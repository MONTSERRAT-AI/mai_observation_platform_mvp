import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve as resolvePath } from 'node:path';
import { whatsappChange, type InboxMessageView } from '../../web/lib/inboxView.js';

/**
 * saas-ES coexistence follow-up (operator, 2026-12-20): the Inbox shows an edit made on WhatsApp as the
 * latest text with «Editado», and a deletion as «Mensaje eliminado» — for the team's messages (edited
 * from the WhatsApp Business app) and the customers' alike. The old text of a deleted message never
 * reaches the page.
 */

const web = fileURLToPath(new URL('../../web/', import.meta.url));
const req = createRequire(pathToFileURL(resolvePath(web, 'package.json')));
const React = req('react') as typeof import('react');
const { renderToStaticMarkup } = req('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = React;
const { MessageTranscript } = await import('../../web/components/MessageTranscript.js');

const edit = (text: string | null, at = '2024-01-01T10:00:00.000Z') => ({ at, text, type: 'text' });

test('whatsappChange: unchanged, edited (latest text), deleted (no old text), legacy rows, malformed', () => {
  assert.deepEqual(whatsappChange('hola', 'text', null), { text: 'hola', change: null });
  assert.deepEqual(whatsappChange('hola', 'text', { provider: 'meta' }), { text: 'hola', change: null });
  assert.deepEqual(
    whatsappChange('a las 10', 'text', { whatsapp_update: { edits: [edit('a las 11'), edit('a las 12', '2024-01-01T10:05:00.000Z')], update_ids: ['u1', 'u2'] } }),
    { text: 'a las 12', change: { edited: true, deleted: false } });
  // An edit without text (a media edit with no caption) keeps the original text, still «Editado».
  assert.deepEqual(whatsappChange('foto', 'image', { whatsapp_update: { edits: [edit(null)] } }), { text: 'foto', change: { edited: true, deleted: false } });
  assert.deepEqual(
    whatsappChange('secreto', 'text', { whatsapp_update: { edits: [edit('otro')], revoked_at: '2024-01-01T11:00:00.000Z' } }),
    { text: null, change: { edited: true, deleted: true } });
  // Legacy coexistence `message_update` rows.
  assert.deepEqual(whatsappChange('[Mensaje eliminado en WhatsApp]', 'revoked', { meta_revoked: true }), { text: null, change: { edited: false, deleted: true } });
  assert.deepEqual(whatsappChange('corregido', 'text', { meta_update_at: '2024-01-01T10:00:00.000Z', meta_revoked: false }), { text: 'corregido', change: { edited: true, deleted: false } });
  // Malformed metadata never breaks a thread.
  for (const bad of [[], 'x', 7, { whatsapp_update: 'x' }, { whatsapp_update: { edits: 'x' } }, { whatsapp_update: { edits: [null, 3] } }]) {
    assert.deepEqual(whatsappChange('hola', 'text', bad), { text: 'hola', change: null });
  }
});

const view = (id: string, sender: InboxMessageView['sender'], text: string | null, change: InboxMessageView['whatsappChange']): InboxMessageView => ({
  id, sender, text, whatsappChange: change, agentName: null, contentType: 'text', status: sender === 'user' ? 'received' : 'sent',
  failureCode: null, failureDetail: null, occurredAt: '2024-01-01T15:00:00.000Z', payload: null,
});

test('the bubble: «Editado» beside the time, «Mensaje eliminado» instead of the text — team and customer', () => {
  const html = renderToStaticMarkup(React.createElement(MessageTranscript, {
    now: new Date('2024-01-01T16:00:00.000Z'),
    messages: [
      view('m1', 'user', 'cliente corregido', { edited: true, deleted: false }),
      view('m2', 'user', null, { edited: false, deleted: true }),
      view('m3', 'human_agent', 'equipo corregido', { edited: true, deleted: false }),
      view('m4', 'human_agent', null, { edited: true, deleted: true }),
      view('m5', 'user', 'sin cambios', null),
    ],
  }));
  assert.equal((html.match(/data-wa-edited=""/g) ?? []).length, 2, 'only the edited (not deleted) bubbles say «Editado»');
  assert.equal((html.match(/data-wa-deleted=""/g) ?? []).length, 2);
  assert.equal((html.match(/Mensaje eliminado/g) ?? []).length, 2);
  assert.match(html, /cliente corregido/);
  assert.match(html, /equipo corregido/);
  assert.match(html, /sin cambios/);
  assert.doesNotMatch(html, /\[text\]/, 'a deleted message is never drawn as a content-type placeholder');
});
