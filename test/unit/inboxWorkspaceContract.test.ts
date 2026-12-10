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
  assert.ok(src.includes('<FichaDock label="Ficha del cliente"'), 'right details: the docked ficha');
});

test('workspace: grouped by real state + pending counter (pure mapping)', () => {
  const src = read('components/ClientInboxWorkspace.tsx');
  assert.ok(src.includes('groupConversations('), 'groups via the pure state mapping');
  // The pending counter is the «Escalado N» state button (tabBadgeCounts), shown once in the list.
  assert.ok(src.includes('tabBadgeCounts('), 'shows a pending counter');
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

test('workspace: keyboard + a11y — aria-current selection, Escape closes the docked ficha', () => {
  const src = read('components/ClientInboxWorkspace.tsx');
  assert.ok(src.includes('aria-current={selected ? "page" : undefined}'), 'selected row is aria-current');
  // ux-4 A: the dock owns Escape (inside the docked card; the phone sheet's trap) and calls onClose.
  assert.ok(src.includes('onClose={() => setDetailsOpen(false)} inset="surface"'), 'the dock closes the ficha');
  const dock = read('components/ficha/FichaDock.tsx');
  assert.ok(dock.includes('e.key !== "Escape"') && dock.includes('onClose();'), 'Escape closes the docked ficha');
});

test('customer panel: the shared «Desde Inbox» ficha, built on the server, loads the linked contact (ux-3)', () => {
  const src = read('components/inbox/InboxFicha.tsx');
  // ux-3 B: the panel IS the shared person ficha — no parallel implementation of a contact.
  assert.ok(src.includes('<PersonFicha'), 'renders the shared PersonFicha');
  assert.ok(src.includes('<UnlinkedPersonFicha'), 'and the shared unlinked ficha');
  assert.equal(/<(FichaSection|FichaRow|SaleProgress|ApptRow)\b/.test(src), false, 'no local section');
  // Contact data loads from the session-authed, client-scoped route, which BUILDS the view for the
  // viewer — the client panel imports NO worker/db module directly.
  assert.ok(src.includes('conversations/${conversationId}/contact'), 'fetches the contact payload route');
  assert.ok(!src.includes('@worker/db'), 'no worker/db import in the client panel');
  // Notes and tags are the real actions (the shared hook over crmActions).
  assert.ok(src.includes('usePersonFichaActions'), 'notes and tags work from the panel');
  // When the conversation has no linked contact, it offers to link through C-2's identity chokepoint.
  assert.ok(src.includes('linkConversationContactAction'), 'offers to link/create when unlinked');
  const route = read('app/api/inbox/[clientId]/conversations/[conversationId]/contact/route.ts');
  assert.ok(route.includes('loadPersonFicha(') && route.includes('fichaViewerFor(access.scope, clientId)'), 'the route builds the view for this viewer');
  assert.equal(route.includes('loadContactPanel'), false, 'and no longer ships the whole contact panel');
});

// The "per-workflow inbox stays on the old grid + drawer (compat)" case was DELETED:
// W-2 removed that surface entirely. The ConversationGrid + InboxDrawer components no
// longer exist, and the route is now a 307-redirect to the client inbox scoped to the
// workflow (asserted by clientInboxNavContract's "legacy routes" + inboxModuleContract's
// "inbox pages are inbox-gated" cases). Nothing about a per-workflow grid remains to guard.
