import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * SOURCE-LEVEL CONTRACT for the three-column unified inbox workspace (no render). The
 * DB isolation + thread behavior are proven elsewhere (clientInbox integration tests,
 * InboxThread); THESE guard the new layout's wiring: three columns, the preserved
 * ?c= deep link + workflow filter, reuse of the real chat/actions, client-scoped
 * fetches, and (C-4) a customer panel assembled from the SHARED contact components that
 * loads the linked contact from a session-authed route.
 */

const web = fileURLToPath(new URL('../../web/', import.meta.url));
const read = (rel: string): string => readFileSync(`${web}${rel}`, 'utf8');

test('workspace: three columns — conversations, conversation (chat), customer details', () => {
  const src = read('components/ClientInboxWorkspace.tsx');
  assert.ok(src.includes('aria-label="Conversations"'), 'left list column');
  assert.ok(src.includes('aria-label="Conversation"'), 'center chat column');
  assert.ok(src.includes('aria-label="Customer details"'), 'right details column/drawer');
});

test('workspace: grouped by real state + pending counter (pure mapping)', () => {
  const src = read('components/ClientInboxWorkspace.tsx');
  assert.ok(src.includes('groupConversations('), 'groups via the pure state mapping');
  // The pending counter is the «Escalado N» state button (tabCounts), shown once in the list.
  assert.ok(src.includes('tabCounts('), 'shows a pending counter');
  assert.ok(src.includes('pending'), 'pending counter is surfaced');
});

test('workspace: preserves the ?c= deep link; NO in-panel workflow filter (header owns scope)', () => {
  const src = read('components/ClientInboxWorkspace.tsx');
  assert.ok(src.includes('searchParams.get("c")'), 'selection reads the ?c= param');
  assert.ok(src.includes('p.set("c", id)'), 'selecting sets ?c= …');
  assert.ok(src.includes('searchParams.toString()'), '… while preserving the other params');
  // W-2 still holds: ONE workflow scope. The redesign's in-list selector (1g) is not a
  // second filter — it writes the SAME scope as the header switcher (setScope + the
  // ?workflow= param), the page re-seeds the already-scoped list, and it is offered only to
  // the logins that have the header switcher (canSeeWorkflowInsights).
  assert.ok(!src.includes('aria-label="Filter by workflow"'), 'there is NO client-side workflow filter');
  assert.ok(src.includes('writes the SAME scope as the header switcher'), 'the selector is the header switcher\'s twin');
  assert.ok(src.includes('setScope(clientId, id)'), 'it writes the shared scope');
  const page = read('app/clients/[clientId]/inbox/page.tsx');
  assert.ok(page.includes('canAny(scope, ["automations.view", "analytics.view"], client.id)'), 'offered to the same logins as the header switcher');
});

test('workspace: reuses the REAL chat + handoff actions (InboxThread), client-scoped fetch', () => {
  const src = read('components/ClientInboxWorkspace.tsx');
  assert.ok(src.includes('<InboxThread'), 'the center reuses InboxThread (header + actions + composer + polling)');
  // The thread fetch is client-scoped (tenant+client re-validated server-side).
  assert.ok(
    src.includes('`/api/inbox/${clientId}/conversations/${selectedId}/messages?history=1`'),
    'thread fetch is scoped to the route client',
  );
  // InboxThread still wires the existing handoff actions + composer.
  const thread = read('components/InboxThread.tsx');
  assert.ok(thread.includes('<ThreadActions'), 'Take / Dismiss / Return-to-bot actions preserved');
  assert.ok(thread.includes('<Composer'), 'the manual composer is preserved (read-only unless human)');
  for (const client of [src, thread]) assert.ok(!client.includes('@worker/db'), 'browser components use authorized routes/actions, never import the DB');
});

test('workspace: keyboard + a11y — aria-current selection, Escape closes the details drawer', () => {
  const src = read('components/ClientInboxWorkspace.tsx');
  assert.ok(src.includes('aria-current={selected ? "page" : undefined}'), 'selected row is aria-current');
  assert.ok(src.includes('e.key === "Escape"') && src.includes('setDetailsDrawer(false)'), 'Escape closes the drawer');
});

test('customer panel: assembled from SHARED contact components, loads the linked contact (C-4)', () => {
  const src = read('components/CustomerDetailsPanel.tsx');
  // C-4: the panel is the COMPACT variant of the record — the same shared components,
  // not a parallel implementation. The four SECTIONS are the substance of that claim and
  // are unchanged.
  for (const comp of ['AppointmentsSection', 'TasksSection', 'NotesSection', 'TagsSection']) {
    assert.ok(src.includes(comp), `reuses the shared ${comp}`);
  }
  // The IDENTITY block is now local, and deliberately (docs/ui-redesign-crm-inbox.md
  // §3.5.2). `ContactIdentitySummary` is a CENTRED profile card — a disc over a centred
  // name over a link — which is right for the record's left column and wrong beside a live
  // conversation, where the design puts the identity on one line and hands the vertical
  // space to the content. Expressing both shapes through one component would have meant a
  // second `centered`-style flag on top of the two it already had.
  //
  // What must NOT be re-implemented is the DISC, which is the recognition cue shared
  // across the queue, the thread and both panels — so that stays the shared component.
  // The redesign gives the inbox ONE pastel disc (InboxAvatar), keyed by the conversation
  // identifier, so a person wears the same disc in the queue, the thread and this card.
  assert.ok(src.includes('<InboxAvatar'), 'the identity disc is the inbox\'s shared one');
  assert.ok(read('components/ClientInboxWorkspace.tsx').includes('<InboxAvatar'), '… the same one the queue uses');
  assert.ok(read('components/InboxThread.tsx').includes('<InboxAvatar'), '… and the thread header');
  assert.equal(/function (ContactAvatar|Avatar|InboxAvatar)\(/.test(src), false, 'and is not redeclared here');
  // The section HEADING is shared too — this panel used to define its own SECTION_LABEL
  // string, which is how the inbox's headings and the contact panel's ended up as two
  // different sizes of the same idea.
  assert.ok(src.includes('<SectionHeading'), 'headings come from the shared primitive');
  assert.equal(src.includes('const SECTION_LABEL'), false, 'no private heading style survives');
  // Contact data loads from the session-authed, client-scoped route (re-validated
  // server-side) — the client panel imports NO worker/db module directly.
  assert.ok(src.includes('conversations/${conversationId}/contact'), 'fetches the contact payload route');
  assert.ok(!src.includes('@worker/db'), 'no worker/db import in the client panel (pure worker helpers and types are allowed)');
  // When the conversation has no linked contact, it offers to link through C-2's
  // identity chokepoint (no duplicate created).
  assert.ok(src.includes('linkConversationContactAction'), 'offers to link/create when unlinked');
});

// The "per-workflow inbox stays on the old grid + drawer (compat)" case was DELETED:
// W-2 removed that surface entirely. The ConversationGrid + InboxDrawer components no
// longer exist, and the route is now a 307-redirect to the client inbox scoped to the
// workflow (asserted by clientInboxNavContract's "legacy routes" + inboxModuleContract's
// "inbox pages are inbox-gated" cases). Nothing about a per-workflow grid remains to guard.
