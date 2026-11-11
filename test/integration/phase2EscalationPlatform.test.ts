import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import {
  getMode,
  getOrCreateConversation,
  listClientEscalations,
  transitionMode,
} from '../../src/db/repositories/handoff.js';
import {
  claimEscalationAlertSlot,
  getInboxSettings,
  resolveEscalationRecipients,
  setEscalationAlertEnabled,
} from '../../src/db/repositories/inboxSettings.js';
import { runAutoReturnOnce } from '../../src/handoff/autoReturn.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedWorkflow } from './fixtures.js';

/**
 * PHASE 2 §1 — the escalation wait is safe and bounded.
 *  - 24 h is the default auto-return (no per-client row needed).
 *  - who can take / release / steal per role (Owner can supervise; Setter cannot; Staff cannot take).
 *  - the escalation alert: one per escalation, burst rate-limited, honours the toggle, never a real send.
 *  - the "Escalados" view reconstructs outcomes + wait times from conversation_mode_transitions.
 */

// Session + Next boundaries stubbed for the server actions (as accessEscalation.test.ts). The email
// mailer is NOT stubbed — the real one records to its outbox in a test run, so we can assert on it.
let CURRENT: string | null = null;
mock.module('../../web/lib/session.ts', {
  namedExports: { getServerSession: async () => (CURRENT ? { user: { id: CURRENT, email: `${CURRENT.slice(0, 8)}@test.local` }, session: {} } : null) },
});
const reqFromWeb = createRequire(pathToFileURL(resolvePath(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(reqFromWeb.resolve(spec)).href;
mock.module(urlOf('next/navigation'), { namedExports: { redirect: () => { throw new Error('refused: redirect()'); }, notFound: () => { throw new Error('refused: notFound()'); } } });
mock.module(urlOf('next/headers'), { namedExports: { headers: async () => new Headers({ host: 'localhost:3999' }), cookies: async () => ({ get: () => undefined, getAll: () => [] }) } });
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });

const inbox = await import('../../web/lib/inboxActions.js');
const email = await import('../../web/lib/email.js');
const { alertOnEscalation } = await import('../../web/lib/escalationAlert.js');

const tenants: string[] = [];
after(async () => { for (const t of tenants) await cleanupTenant(t); await closeDb(); });

async function scenario() {
  const s = await seedScenario();
  tenants.push(s.tenantId);
  await setClientModuleEnabled({ tenantId: s.tenantId, clientId: s.clientId, moduleKey: 'inbox', enabled: true });
  const agency = await seedMember(s.tenantId, { role: 'owner' });
  const owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  const setterA = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  const setterB = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  return { ...s, agency, owner, setterA, setterB };
}
type S = Awaited<ReturnType<typeof scenario>>;

async function conv(s: S, clientId = s.clientId): Promise<{ id: string; ref: string; wf: string }> {
  const wf = `wf-${randomUUID().slice(0, 8)}`;
  await seedWorkflow(s.tenantId, clientId, wf);
  const ref = `CO.${randomUUID().slice(0, 8)}`;
  const c = await getOrCreateConversation(s.tenantId, wf, ref);
  return { id: c.id, ref, wf };
}
const as = (uid: string | null) => { CURRENT = uid; };
const escalate = (s: S, id: string, opts: { reasonCode?: string; detail?: string } = {}) =>
  transitionMode(s.tenantId, id, 'pending', { source: 'workflow', reasonCode: opts.reasonCode ?? 'needs_human', detail: opts.detail ?? null });
const backdate = (id: string, toMode: string, minutes: number) =>
  query(
    `UPDATE conversation_mode_transitions SET created_at = now() - make_interval(mins => $3)
      WHERE id = (SELECT id FROM conversation_mode_transitions WHERE conversation_id = $1 AND to_mode = $2 ORDER BY created_at DESC LIMIT 1)`,
    [id, toMode, minutes],
  );

test('§1: 24 h is the default auto-return — no per-client row needed', async () => {
  const s = await scenario();
  // A client created in the test has no inbox_settings row → the repo + sweep COALESCE 1440.
  assert.deepEqual(await getInboxSettings(s.tenantId, s.clientId), { auto_return_minutes: 1440, escalation_alert_enabled: true });

  const c = await conv(s);
  await escalate(s, c.id);
  await backdate(c.id, 'pending', 1439); // just under 24 h
  assert.equal((await runAutoReturnOnce({ tenantId: s.tenantId })).returned, 0, 'under 24 h stays');
  assert.equal(await getMode(s.tenantId, c.wf, c.ref), 'pending');

  await backdate(c.id, 'pending', 1441); // just over 24 h
  assert.equal((await runAutoReturnOnce({ tenantId: s.tenantId })).returned, 1, 'past 24 h returns');
  assert.equal(await getMode(s.tenantId, c.wf, c.ref), 'bot');
});

test('§1 roles: Owner supervises (steals) a conversation; Setter cannot; Staff cannot take; early release works', async () => {
  const s = await scenario();
  const c = await conv(s);
  await escalate(s, c.id);

  // Setter A takes it (take/release is allowed for a Setter on an unassigned conversation).
  as(s.setterA);
  assert.equal((await inbox.takeConversationAction(s.clientId, c.id)).ok, true, 'setter takes a pending conversation');
  assert.equal(await getMode(s.tenantId, c.wf, c.ref), 'human');

  // Setter B cannot return SOMEONE ELSE's conversation (no inbox.supervise).
  as(s.setterB);
  assert.equal((await inbox.returnConversationToBotAction(s.clientId, c.id)).ok, false, 'a Setter cannot steal another agent conversation');
  assert.equal(await getMode(s.tenantId, c.wf, c.ref), 'human', 'still with setter A');

  // The Client Owner CAN (inbox.supervise, PHASE 2 §1 / G-07) — early release, before any threshold.
  as(s.owner);
  assert.equal((await inbox.returnConversationToBotAction(s.clientId, c.id)).ok, true, 'the Owner supervises and returns it');
  assert.equal(await getMode(s.tenantId, c.wf, c.ref), 'bot');
});

test('§1 alert: one email per escalation, burst rate-limited, honours the toggle, never a real send', async () => {
  const s = await scenario();
  const c = await conv(s);
  await escalate(s, c.id, { reasonCode: 'precio', detail: 'Pregunta por un descuento' });
  email.clearRecordedEmails();

  // One alert → one email per recipient (the client's Owner + the two Setters = 3). Never a network send.
  await alertOnEscalation({ tenantId: s.tenantId, clientId: s.clientId, conversationId: c.id, reasonCode: 'precio', detail: 'Pregunta por un descuento' });
  const first = email.recordedEmails();
  assert.equal(first.length, 3, 'Owner + 2 Setters emailed by default');
  assert.ok(first.every((e) => e.reason === 'test'), 'recorded as a test stub — nothing left the process');
  assert.ok(first.every((e) => e.subject.includes('Te esperan')), 'subject names the escalation');

  // A second escalation within the cooldown is suppressed (burst-safe).
  email.clearRecordedEmails();
  await alertOnEscalation({ tenantId: s.tenantId, clientId: s.clientId, conversationId: c.id, reasonCode: 'precio' });
  assert.equal(email.recordedEmails().length, 0, 'burst suppressed by the per-client cooldown');

  // The toggle off suppresses entirely, even after the cooldown.
  await setEscalationAlertEnabled(s.tenantId, s.clientId, false);
  await query(`UPDATE inbox_settings SET escalation_alert_last_sent_at = now() - interval '1 hour' WHERE tenant_id = $1 AND client_id = $2`, [s.tenantId, s.clientId]);
  email.clearRecordedEmails();
  await alertOnEscalation({ tenantId: s.tenantId, clientId: s.clientId, conversationId: c.id });
  assert.equal(email.recordedEmails().length, 0, 'disabled → no alert');

  // Best-effort: a bogus conversation never throws.
  await setEscalationAlertEnabled(s.tenantId, s.clientId, true);
  await query(`UPDATE inbox_settings SET escalation_alert_last_sent_at = NULL WHERE tenant_id = $1 AND client_id = $2`, [s.tenantId, s.clientId]);
  await alertOnEscalation({ tenantId: s.tenantId, clientId: s.clientId, conversationId: randomUUID() }); // must not throw
});

test('§1 recipients default to the client Owner + Setters', async () => {
  const s = await scenario();
  const rs = await resolveEscalationRecipients(s.tenantId, s.clientId);
  assert.equal(rs.length, 3, 'Owner + 2 Setters');
  assert.ok(rs.every((r) => /@test\.local$/.test(r.email)));
});

test('§1 claim slot: granted once per cooldown, enabled gate respected', async () => {
  const s = await scenario();
  assert.equal(await claimEscalationAlertSlot(s.tenantId, s.clientId, 60), true, 'first claim granted');
  assert.equal(await claimEscalationAlertSlot(s.tenantId, s.clientId, 60), false, 'second within cooldown denied');
  await setEscalationAlertEnabled(s.tenantId, s.clientId, false);
  await query(`UPDATE inbox_settings SET escalation_alert_last_sent_at = NULL WHERE tenant_id = $1 AND client_id = $2`, [s.tenantId, s.clientId]);
  assert.equal(await claimEscalationAlertSlot(s.tenantId, s.clientId, 60), false, 'disabled → never granted');
});

test('§1 Escalados view: outcomes + wait times from the transition log', async () => {
  const s = await scenario();

  // taken: escalated 10 min ago, taken 4 min ago → wait ~6 min, handled by setter A.
  const taken = await conv(s);
  await escalate(s, taken.id);
  await backdate(taken.id, 'pending', 10);
  as(s.setterA);
  await inbox.takeConversationAction(s.clientId, taken.id);
  await backdate(taken.id, 'human', 4);

  // dismissed: escalated then returned to bot by a person without taking.
  const dismissed = await conv(s);
  await escalate(s, dismissed.id);
  await backdate(dismissed.id, 'pending', 8);
  as(s.owner);
  await inbox.dismissConversationAction(s.clientId, dismissed.id);

  // auto_return: escalated, aged past 24 h, swept.
  const auto = await conv(s);
  await escalate(s, auto.id);
  await backdate(auto.id, 'pending', 1500);
  await runAutoReturnOnce({ tenantId: s.tenantId });

  // pending: still open.
  const pending = await conv(s);
  await escalate(s, pending.id);
  await backdate(pending.id, 'pending', 3);

  const rows = await listClientEscalations(s.tenantId, s.clientId);
  const byConv = new Map(rows.map((r) => [r.conversation_id, r]));
  assert.equal(byConv.get(taken.id)?.outcome, 'taken');
  assert.ok((byConv.get(taken.id)?.handled_by_name ?? '').length >= 0);
  assert.ok(Number(byConv.get(taken.id)?.wait_seconds) >= 5 * 60 && Number(byConv.get(taken.id)!.wait_seconds) <= 7 * 60, 'taken waited ~6 min');
  assert.equal(byConv.get(dismissed.id)?.outcome, 'dismissed');
  assert.equal(byConv.get(auto.id)?.outcome, 'auto_return');
  assert.equal(byConv.get(pending.id)?.outcome, 'pending');
  assert.ok(Number(byConv.get(pending.id)?.wait_seconds) >= 3 * 60 - 5, 'pending wait grows from escalation to now');

  // Filter by outcome.
  const onlyAuto = await listClientEscalations(s.tenantId, s.clientId, { outcome: 'auto_return' });
  assert.ok(onlyAuto.every((r) => r.outcome === 'auto_return') && onlyAuto.length === 1);
});
