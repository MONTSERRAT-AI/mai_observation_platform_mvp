import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { decideReplyRoute } from '../../src/inboxChannels/replyRoute.js';
import { ASSISTANT_MODES, DEFAULT_ASSISTANT_MODE } from '../../src/assistant/mode.js';

/** saas-4A-2 — the one rule for a human reply's way out, as a table. */

test('own threads always go direct; «mai» goes direct when linked or linkable; everything else keeps the n8n webhook', () => {
  for (const mode of ASSISTANT_MODES) {
    for (const linkable of [true, false]) {
      assert.deepEqual(decideReplyRoute({ mode, thread: 'own', linkable }), { route: 'direct', reason: 'own_thread', link: false }, `${mode} own`);
    }
  }
  assert.deepEqual(decideReplyRoute({ mode: 'mai', thread: 'workflow', linkable: false }), { route: 'direct', reason: 'mai_linked', link: false });
  assert.deepEqual(decideReplyRoute({ mode: 'mai', thread: 'other', linkable: false }), { route: 'direct', reason: 'mai_linked', link: false });
  assert.deepEqual(decideReplyRoute({ mode: 'mai', thread: null, linkable: true }), { route: 'direct', reason: 'mai_link_on_send', link: true });
  assert.deepEqual(decideReplyRoute({ mode: 'mai', thread: null, linkable: false }), { route: 'workflow', reason: 'mai_without_connection', link: false });
  for (const mode of ASSISTANT_MODES.filter((m) => m !== 'mai')) {
    for (const thread of ['workflow', 'other', null] as const) {
      for (const linkable of [true, false]) {
        assert.deepEqual(decideReplyRoute({ mode, thread, linkable }), { route: 'workflow', reason: 'n8n_answers', link: false }, `${mode} ${thread} ${linkable}`);
      }
    }
  }
});

test('the default switch value keeps every non-own thread on the n8n webhook', () => {
  assert.equal(decideReplyRoute({ mode: DEFAULT_ASSISTANT_MODE, thread: 'workflow', linkable: true }).route, 'workflow');
});
