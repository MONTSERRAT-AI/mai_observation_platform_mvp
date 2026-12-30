import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Source-level guarantees for the Gallery incident fixes (behaviour is covered by
 *  test/integration/galleryIncidents.test.ts against an isolated database). */
const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

test('the bot lists only bookable services; the agenda/settings list is unchanged', () => {
  // saas-3.1: the route is a thin adapter over the ver_servicios tool (src/tools).
  assert.match(read('web/app/api/scheduling/v1/services/route.ts'), /servicesTool\(/);
  const route = read('src/tools/scheduling/services.ts');
  assert.match(route, /listBookableServicesForSite\(scope\.tenantId, owned\.site\.id\)/);
  assert.doesNotMatch(route, /listServicesForSite\(/);
  for (const rel of ['web/app/clients/[clientId]/scheduling/agenda/page.tsx', 'web/lib/schedulingSettingsData.ts']) {
    assert.match(read(rel), /listServicesForSite\(/, `${rel} keeps the full list`);
  }
});

test('takes_bookings is enforced where every surface books: the engine and the bot staff list', () => {
  assert.match(read('src/db/repositories/scheduling/availabilityData.ts'), /s\.active = true AND s\.takes_bookings = true/);
  assert.match(read('src/db/repositories/scheduling/staff.ts'), /AND s\.takes_bookings = true/);
  assert.match(read('src/db/repositories/scheduling/publicCatalog.ts'), /AND st\.takes_bookings = true/);
});

test('reschedule passes the snapshot timing to the availability check', () => {
  assert.match(read('src/scheduling/booking.ts'), /timingOverride: \{\s*durationMin: current\.duration_min_snapshot,/);
});

test('admin actions stay inside the URL client', () => {
  const actions = read('web/lib/schedulingAdminActions.ts');
  assert.match(actions, /deleteStaffCertification\(auth\.tenantId, staffId, id\)/);
  // MF-1 item 7: the staff-belongs-to-site guard for time-off blocks moved to the single
  // writer (writeTimeOff); schedulingAdminActions.createException now delegates to it.
  assert.match(read('web/lib/timeOffActions.ts'), /if \(!st \|\| st\.site_id !== input\.siteId\) return \{ ok: false, error: FOREIGN \};/);
  assert.match(read('src/db/repositories/scheduling/staffCertifications.ts'), /WHERE id = \$1 AND tenant_id = \$2 AND staff_id = \$3/);
});

test('retry uses an atomic failed-only claim after each transport guard', () => {
  const s = read('web/lib/sendActions.ts');
  const body = s.slice(s.indexOf('export async function retrySendAction'), s.indexOf('async function deliverNativeMessage'));
  // saas-4A-2: the reply route (src/inboxChannels/replyRoute.ts) picks the transport; each branch checks
  // the channel policy before it can claim the failed row.
  const nativeStart = body.indexOf('if (route.route === "direct") {');
  const legacyStart = body.indexOf('const guard = await resolveEnabledWebhook(');
  assert.ok(body.indexOf('ensureReplyRoute(') >= 0 && body.indexOf('ensureReplyRoute(') < nativeStart, 'the route is resolved before either transport');
  assert.ok(nativeStart >= 0 && legacyStart > nativeStart, 'both transport branches are covered');
  const native = body.slice(nativeStart, legacyStart);
  assert.ok(native.indexOf('if (!policy.allowed) return') >= 0 && native.indexOf('if (!policy.allowed) return') < native.indexOf('claimFailedMessageForRetry('), 'channel policy is checked before the direct transport can claim');
  const workflowGuard = body.slice(body.indexOf('if (channel && channel.transport !== "meta")'), legacyStart);
  assert.ok(body.indexOf('if (channel && channel.transport !== "meta")') > nativeStart && workflowGuard.includes('if (!policy.allowed) return'), 'a non-Meta channel policy is checked before the webhook can claim');
  assert.ok(native.indexOf('claimFailedMessageForRetry(') < native.indexOf('deliverNativeMessage('), 'native sends claim the original failed row first');
  assert.ok(native.includes('if(!msg) return {ok:false'), 'a native duplicate/uncertain/non-failed row cannot be sent');
  const legacy = body.slice(legacyStart);
  assert.ok(legacy.indexOf('resolveEnabledWebhook(') < legacy.indexOf('claimFailedMessageForRetry('), 'legacy webhook guard first, then claim');
  assert.ok(legacy.indexOf('if (!guard.ok) return guard.result;') < legacy.indexOf('claimFailedMessageForRetry('), 'disabled webhook cannot strand the row in sending');
  assert.doesNotMatch(body, /getHandoffMessage\(/, 'neither branch bypasses the atomic retry claim with a read');
  assert.match(read('src/db/repositories/handoff.ts'), /AND sender = 'human_agent' AND status = 'failed'/);
});

test('the persisted Inbox workflow filter is visible in the list and clears like the header switcher', () => {
  const w = read('web/components/ClientInboxWorkspace.tsx');
  // ux-1 B: shown as a removable chip (lib/inboxFilters.ts), not a sentence.
  assert.match(w, /\{filters\.length > 0 \? <ActiveFilters /);
  assert.match(read('web/lib/inboxFilters.ts'), /if \(scope !== "all" && !singleFlow\)/);
  assert.match(w, /setScope\(clientId, "all"\);\s*const p = new URLSearchParams\(searchParams\.toString\(\)\);\s*p\.delete\("workflow"\);/);
});
