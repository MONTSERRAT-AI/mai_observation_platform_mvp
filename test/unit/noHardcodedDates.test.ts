import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * GUARD — no new hard-coded current/future-year dates in tests.
 *
 * A test that hard-codes a calendar date in the current or a future year is a latent bug when that
 * date is compared against the REAL wall clock: as time passes a "future" date silently becomes
 * "past" and flips the test, which can turn CI red overnight and block every deploy (this already
 * happened once — timeOffPermissions hard-coded 2026-11-10, which the past-block guard later
 * rejected). The fix for such a date is to make it relative to today (e.g. `new Date(Date.now() +
 * n*DAY)`, SQL `now() + interval`, the test/integration/clock.ts helpers) or to inject a fixed clock
 * (a `now`/`NOW` the code-under-test is given explicitly).
 *
 * This guard scans every file under test/ for current/future-year date literals (comments stripped)
 * and fails on any that is not covered by the allow-list below. The year cut-off is the current year
 * and moves forward on its own, so a date firmly in the past ages out automatically and this guard
 * never fails merely because the clock advanced — it only fails when NEW such a literal appears.
 *
 * To add a legitimately-fixed date (one that is NOT compared against real now — an injected fixed
 * clock, a parse/validation/format input, a value compared only to other fixed values, a date-like
 * token inside a model id, etc.), add or bump the file's entry here WITH a reason. Everything listed
 * below was audited on 2026-11-11 and confirmed deterministic regardless of run date.
 */

const TEST_ROOT = fileURLToPath(new URL('../', import.meta.url)); // -> test/
const SELF = 'unit/noHardcodedDates.test.ts';

// Year cut-off = current year (dynamic). Past-year literals are permanently in the past → ignored.
const CUT_YEAR = new Date().getUTCFullYear();
const YEARS = Array.from({ length: 2099 - CUT_YEAR + 1 }, (_, i) => String(CUT_YEAR + i)).join('|');
const ISO = new RegExp(`(?:${YEARS})-\\d{2}-\\d{2}`); // '2026-11-10', "2026-11-10T..."
const NUMERIC = new RegExp(`\\b(?:${YEARS})\\s*,\\s*\\d{1,2}\\s*,`); // new Date(2026, 10, 9), Date.UTC(2026,9,..), at(2026,10,..)

/** Strip // and /* *\/ comments WITHOUT touching string contents (so a date inside a quoted string
 *  survives and a date inside a comment is dropped). */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  let str: string | null = null;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (str) {
      out += c;
      if (c === '\\') { out += d ?? ''; i += 2; continue; }
      if (c === str) str = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { str = c; out += c; i++; continue; }
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
    out += c; i++;
  }
  return out;
}

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) files.push(...walk(p));
    else if (p.endsWith('.ts')) files.push(p);
  }
  return files;
}

/** Count current/future-year date literals in code (comments stripped). */
function countLiterals(src: string): number {
  const stripped = stripComments(src);
  let n = 0;
  for (const ln of stripped.split('\n')) if (ISO.test(ln) || NUMERIC.test(ln)) n++;
  return n;
}

// Each entry: a test file whose current/future-year date literals are NOT time-bombs, with why.
// `max` is the number of such literals allowed (the audited baseline). A new literal pushes a file
// over its max (or appears in a file not listed here, allowed = 0) and fails this guard.
const ALLOWLIST: Record<string, { max: number; why: string }> = {
  'unit/agentProfileParts.test.ts': { max: 16, why: 'saas-3.3 prompt clock/calendar/user-message tests pass the turn time explicitly to pure functions (n8n rendering parity); nothing is compared to the real clock' },
  'integration/agentProfileOutsideWeb.test.ts': { max: 1, why: 'saas-3.3: the same explicit turn time is given to both assemblies being compared; no real-clock gate' },
  'integration/nativeAssistantCostAccess.test.ts': { max: 1, why: 'tariff validity is an explicit fixed input; tests verify scope/immutability, never eligibility relative to the real clock' },
  'integration/nativeAssistantUsage.test.ts': { max: 5, why: 'usage timestamps, tariff windows and period filters are fixed-vs-fixed accounting evidence; reservations are inserted with explicit claimed_at, no real-clock booking gate' },
  'unit/nativeAssistantCosts.test.ts': { max: 6, why: 'pure tariff snapshot and report tests compare explicit occurredAt to the fixed catalog checkedAt; no real-now dependency' },
  'integration/pipelineCompact.test.ts': { max: 7, why: 'fixed initiated-date fixtures compared only to explicit [from,to) boundaries; no age or future-appointment gate uses these dates' },
  'unit/pipelineCompactUi.test.ts': { max: 3, why: 'period is fixture text; appointment action dates are compared to an explicitly injected fixed now' },
  'integration/aiCosts.test.ts': { max: 5, why: 'period from/to + started_at are explicit args to listAiUsage*, bucketed fixed-vs-fixed; no real-now' },
  'integration/appointmentListFilters.test.ts': { max: 2, why: 'every createAppointment is given now:NOW; slots gated by the injected NOW' },
  'integration/appointmentsActiveFilter.test.ts': { max: 2, why: 'book() injects now; listAppointments compares service_end_at to an explicit activeAt param' },
  'integration/attribution.test.ts': { max: 13, why: 'booking injects now; backfill dates are past and compared to the fixed tracking_started_at; attribution backfill has no clock' },
  'integration/availabilityExplain.test.ts': { max: 1, why: 'window dates come from relative clock.ts helpers; the one literal is an invalid-date 400 case' },
  'integration/availabilityStaff.test.ts': { max: 3, why: 'avail() passes now:NOW into loadAvailability; the engine gates against the injected NOW' },
  'integration/bookByContact.test.ts': { max: 2, why: 'createAppointment/reschedule pass now:NOW; slots are future relative to the injected NOW' },
  'integration/booking.test.ts': { max: 2, why: 'all booking calls pass now:NOW; transitions are status-machine only' },
  'integration/campaigns.test.ts': { max: 6, why: 'touch/occurred_at set ordering and are counted; no now-window (June dates past, asserted present)' },
  'integration/conversationAutoLink.test.ts': { max: 2, why: 'createAppointment passes now:NOW; conversation rows use relative now()-interval' },
  'integration/crmOperational.test.ts': { max: 11, why: 'timeline orders by occurred_at + keyset cursor with no now() filter; overdue uses a today-relative yesterday' },
  'integration/crossClientReads.test.ts': { max: 1, why: 'at() rows raw-inserted for client-scope tests, never sent through availability; the Date.now() compare is relative on both sides' },
  'integration/deactivationLifecycle.test.ts': { max: 4, why: 'booking passes now:NOW; countUpcomingAppointmentsForResource compares start_at to the injected now param' },
  'integration/editAppointment.test.ts': { max: 1, why: 'changeAppointmentService/correctAppointmentTime apply no now-based availability gate; overlap is by the appointment own window' },
  'integration/externalReviews.test.ts': { max: 6, why: 'CSV review dates stored/displayed/parsed only; past; no real-now compare' },
  'integration/galleryIncidents.test.ts': { max: 3, why: 'book()/reschedule pass now:NOW; exceptions on fixed days consumed by the injected-NOW engine; analytics window relative' },
  'integration/handoffContext.test.ts': { max: 3, why: 'context route orders by created_at and bounds by the anchor message id; "future" means after the anchor, not real now' },
  'integration/identityHardening.test.ts': { max: 1, why: 'sentinel-identity returns 422 before createAppointment; the past date never reaches a slot check' },
  'integration/ingestionResilience.test.ts': { max: 2, why: 'freshness uses SQL now() on both sides with relative intervals; literals are stored started_at only' },
  'integration/meetingsRoutes.test.ts': { max: 1, why: 'ISO-without-offset parse-rejection case; never compared to now' },
  'integration/meetingsStagingReprocess.test.ts': { max: 3, why: 'dates live inside the warnings jsonb and are asserted by code/run_number; reprocess keys on state, not literal-vs-now' },
  'integration/minNoticeSetting.test.ts': { max: 5, why: 'NOW injected into loadAvailability; the min-notice shift is computed against the injected clock' },
  'integration/n8nExecutionsUsage.test.ts': { max: 10, why: 'windows are explicit from/to/since args; exec rows are past; deepEqual on fixed day strings' },
  'integration/navigationGates.test.ts': { max: 1, why: 'gate outcomes depend on role/module seeding; the only date is in a route-path string, not now-compared' },
  'integration/occupancyReads.test.ts': { max: 2, why: 'seed days firmly past; occupancy aggregation is clock-free; asserts fixed minute totals' },
  'integration/occupancyRollup.test.ts': { max: 1, why: 'anOpenDay() feeds clock-free compute.ts/rollup.ts; occupancy math is deterministic per day' },
  'integration/openaiBilling.test.ts': { max: 13, why: 'NOW injected into sync/staleness; last_attempt/synced written with SQL now(); cooldown compares real-now to real-now (relative)' },
  'integration/phase1Journeys.test.ts': { max: 3, why: 'appointments/messages use now()-relative SQL; the one lead_at literal is compared to explicit cohort window args' },
  'integration/pipelinePaidBackfill.test.ts': { max: 1, why: 'START past + now() stamps; backfillPaid.ts has no clock/window logic' },
  'integration/pipelinePaidStage.test.ts': { max: 1, why: 'START is past and stays past; checked only for stage/status transitions, not now-timing' },
  'integration/publicBookingGate.test.ts': { max: 2, why: 'createAppointment/loadAvailability pass now:NOW; gate tests are module/relation logic' },
  'integration/publicReviews.test.ts': { max: 1, why: 'stored completed-appointment start; review expiry uses SQL now()+interval; submit gate expires_at>now() is relative' },
  'integration/schedulingAdminScope.test.ts': { max: 2, why: 'exception fetched by id and checked for scoping only; never compared to now' },
  'integration/schedulingModuleGate.test.ts': { max: 2, why: 'every booking passes now:NOW; slots gated by the injected NOW' },
  'integration/semanticResolve.test.ts': { max: 2, why: 'createAppointment passes now:NOW; resolveActiveAppointmentByLocalTime has no now filter, matching on local day/time strings' },
  'integration/servicesMigrationBackfill.test.ts': { max: 1, why: 'appointment start is stored then re-pointed by the migration SQL; asserted on service_id' },
  'integration/staffEdit.test.ts': { max: 2, why: 'createAppointment is given an explicit now:localWallClockToUtc(...)' },
  'integration/staffFields.test.ts': { max: 1, why: 'certification expiresOn compared only for ordering and a CHECK vs the other literal, never real now' },
  'integration/thirdPartyBooking.test.ts': { max: 2, why: 'book() passes now:NOW0; identity/phone assertions are clock-independent' },
  'integration/timeOff.test.ts': { max: 14, why: 'loadAvailability/createAppointment are given an injected now; the availability engine has no bare new Date(); exceptions do no now-gating' },
  'integration/valueDashboard.test.ts': { max: 38, why: 'NOW injected into buildValueDashboard/resolvePeriod and Q2 params; all literals bucketed vs the injected-NOW period' },

  'unit/outboundScheduled.test.ts': { max: 32, why: 'pure schedule/quiet-hours/template rules; every decision is given an explicit now, never real now' },
  'unit/accessInputs.test.ts': { max: 4, why: 'now is injected into the session/auth helpers' },
  'unit/accessSessionValidation.test.ts': { max: 1, why: 'judged via an injected clock now:()=>now; validators never read real now' },
  'unit/accessSessionWatcher.test.ts': { max: 2, why: 'a fully controlled fake clock injected as now:()=>world.t; the literal is only the starting instant' },
  'unit/adsGallery.test.ts': { max: 2, why: 'last_lead_at values are only sort keys compared to each other' },
  'unit/agendaBlocks.test.ts': { max: 5, why: 'dates passed with an explicit DAY + TZ into dayBlocks/hourState; no real-now compare' },
  'unit/aiCostsExtras.test.ts': { max: 2, why: 'parse input echoed verbatim into validFrom/validTo output; pure parse' },
  'unit/appointmentActionPlan.test.ts': { max: 1, why: 'START always paired with an injected now; compared to that injected now' },
  'unit/appointmentEdit.test.ts': { max: 1, why: 'instants compared among themselves and against an explicitly-passed now' },
  'unit/attributionParse.test.ts': { max: 3, why: 'trackingStartedAt/firstMsgAt injected and compared to each other' },
  'unit/availability.test.ts': { max: 1, why: 'computeAvailability receives an injected now in the request' },
  'unit/slotGrid.test.ts': { max: 2, why: 'pure engine (computeAvailability / nearestSlots) with an injected now in the request' },
  'unit/closingMargin.test.ts': { max: 1, why: 'pure engine + reviewReasons/checkPastInterval with an injected now' },
  'unit/availabilityDiagnosis.test.ts': { max: 7, why: 'date/today is an explicit argument to diagnoseDay/nextDateOf' },
  'unit/availabilityExplain.test.ts': { max: 10, why: 'at()/NOW injected via request.now; every min_notice/horizon/past case passes an explicit now' },
  'unit/billingSplit.test.ts': { max: 9, why: 'day labels matched between the billed[] and tokens[] arrays; compared to each other' },
  'unit/blockSpanLabel.test.ts': { max: 3, why: 'inputs to blockSpanLabel; output is pure timezone/label math' },
  'unit/campaignsValidation.test.ts': { max: 12, why: 'only parsed/validated/formatted, or compared to each other' },
  'unit/configMobileLogic.test.ts': { max: 11, why: 'today is injected into blockWhen/blockDraft/ruleExample' },
  'unit/contactForm.test.ts': { max: 5, why: 'relativeAge takes an injected now; the others only format' },
  'unit/crmValidation.test.ts': { max: 2, why: 'ISO-shape validation cases only; never compared to now' },
  'unit/executionsModel.test.ts': { max: 16, why: 'planCycle/planUsageOf take the clock as an explicit argument; day arrays compared among themselves' },
  'unit/externalReviewImport.test.ts': { max: 15, why: 'NOW injected into planExternalImport/parseReviewDate; even the future-reject is judged vs the injected NOW' },
  'unit/freshaReconcilePlan.test.ts': { max: 6, why: 'reconciliation diff between two explicit snapshots over an explicit day set; localDay only formats' },
  'unit/handoffAutoReturnContract.test.ts': { max: 2, why: 'auto_returned_at is passed through the projection; the rest are source-regex asserts' },
  'unit/handoffContext.test.ts': { max: 2, why: 'occurred_at/recorded_at feed dedup/ordering/truncation; never compared to now' },
  'unit/handoffContextWorkflow.test.ts': { max: 1, why: 'occurred_at carried as JSON payload data; no now compare' },
  'unit/immediateWalkIn.test.ts': { max: 1, why: 'NOW passed explicitly as the 2nd arg to isImmediateStart' },
  'unit/inboxGroups.test.ts': { max: 6, why: 'view() stamps sorted among themselves; serviceWindow injects NOW' },
  'unit/inboxPresent.test.ts': { max: 14, why: 'NOW passed explicitly into every clock-dependent presentation helper' },
  'unit/inviteDelivery.test.ts': { max: 1, why: 'now injected into inviteState; expires_at derived from it' },
  'unit/llmUsage.test.ts': { max: 41, why: 'dashboard day arrays/period objects as data; model-id tokens validated as strings; calendar math on explicit inputs' },
  'unit/localDaysInWindow.test.ts': { max: 11, why: 'instants passed as both bounds of localDaysInWindow; a pure fn of its inputs' },
  'unit/localLabels.test.ts': { max: 16, why: 'inputs to timezone/free-block helpers; expected values derived from the same fixed inputs' },
  'unit/localTime.test.ts': { max: 14, why: 'pure timezone/offset formatting against fixed instants' },
  'unit/meetingsAnalysisPricing.test.ts': { max: 1, why: 'date-like substring inside a model identifier (pricing-key lookup), not a date' },
  'unit/meetingsReportsContract.test.ts': { max: 1, why: 'dateIso passed through unchanged (deepEqual on the header); never compared to now' },
  'unit/meetingsStorage.test.ts': { max: 4, why: 'injected clock for the url-expiry case; LastModified only type-checked; expiry compares now+120s (relative)' },
  'unit/meetingsUiMap.test.ts': { max: 8, why: 'display/status inputs; relativeLabel injects the reference now as its 2nd arg' },
  'unit/meetingsValidation.test.ts': { max: 4, why: 'startedAt validated for ISO-8601-with-offset shape only' },
  'unit/mobileAgenda.test.ts': { max: 10, why: 'now injected as buildDay last arg; now-line/next computed against it' },
  'unit/occupancyCompute.test.ts': { max: 4, why: 'explicitly no DB/clock; a fixed day feeds pure span math' },
  'unit/outboundDeliveries.test.ts': { max: 6, why: 'api_version string + matchesDeliveryFilters fed an explicit created_at and day (pure tz day-boundary math, no real now)' },
  'unit/outboundDestinations.test.ts': { max: 1, why: 'the registry api_version string ("2026-11-01"), not a date compared to now' },
  'unit/outboundNav.test.ts': { max: 2, why: 'a ?dia= URL param parsed and echoed back; pure parse, never compared to now' },
  'unit/outboundStepper.test.ts': { max: 5, why: 'api_version string + created_at/updated_at fixture fields never compared to now' },
  'unit/outboundStepperState.test.ts': { max: 2, why: 'created_at/updated_at fixture fields of a trigger, never compared to now' },
  'unit/outboundUiLib.test.ts': { max: 10, why: 'relativeTime gets an explicit now; exactTime/dayStartIso/nextDay are pure tz formatting of fixed inputs' },
  'unit/openaiBilling.test.ts': { max: 8, why: 'DAY1/DAY2 are explicit window-boundary args; parseRetryAfter injects now; backoff is policy-driven' },
  'unit/pastAttendance.test.ts': { max: 22, why: 'checkPastInterval receives an injected now; compares created_at to service_end_at, both fixed' },
  'unit/pipelineBoard.test.ts': { max: 8, why: 'now injected into toBoardCard/cardUrgency/reminderText; the rest are source-text/inter-literal' },
  'unit/pipelineFilters.test.ts': { max: 1, why: 'filter-state values for a state<->params round-trip; no now compare' },
  'unit/pipelinePeriod.test.ts': { max: 21, why: 'NOW injected into resolvePeriod; windows/badges computed vs the injected NOW' },
  'unit/metricsPeriod.test.ts': { max: 21, why: 'NOW injected into resolveMetricsPeriod; windows/labels computed vs the injected NOW' },
  'unit/platformUiConsistency.test.ts': { max: 6, why: 'formatting literals; formatDayLabelEs passes new Date() as both value and reference (always Hoy/Ayer)' },
  'unit/promotions.test.ts': { max: 3, why: 'checkEligibility/isOnOffer take now explicitly; appointmentReasons classifies the appointment own date vs the rule with explicit TZ' },
  'unit/publicAvailability.test.ts': { max: 33, why: 'ctx.today + explicit date args drive pure functions; no real now' },
  'unit/publicBookingFlow.test.ts': { max: 16, why: 'dayStatusOf/lastBookableDay take an injected today; past/open decided vs that injected today' },
  'unit/publicBookingPolicy.test.ts': { max: 15, why: 'a fixed "today" arg + pure window math/formatting; Date.now() only in a relative elapsed check' },
  'unit/publicReviewOrder.test.ts': { max: 1, why: 'submitted_at values sorted/compared only relative to each other' },
  'unit/publicReviews.test.ts': { max: 8, why: 'reviewLinkState/relativeWhen take an injected now; expires_at compared to that injected now' },
  'unit/rescheduleFlow.test.ts': { max: 23, why: 'dayStatus takes an injected today; past/closed/available relative to it; slots fixed' },
  'unit/scheduleSeries.test.ts': { max: 69, why: 'NOW injected into planEdit/planDelete/planRoutine/computeAvailability' },
  'unit/semanticParams.test.ts': { max: 5, why: 'parseClockTime/combineLocalDayTime tz conversion + invalid-date reject; no now compare' },
  'unit/siteClosures.test.ts': { max: 11, why: 'NOW injected into projectSiteClosures; past/running rules vs the injected NOW' },
  'unit/staffPresenceParity.test.ts': { max: 2, why: 'DAY + now(hm) injected into presenceFor/rosterStatus/worksToday' },
  'unit/startWindows.test.ts': { max: 2, why: 'computeStartWindows only collapses/labels the given instants; no wall-clock compare' },
  'unit/suggestTimes.test.ts': { max: 1, why: 'spreadNearest works on offsets from a fixed BASE; one source-text assert of the production wiring' },
  'unit/teamPresence.test.ts': { max: 2, why: 'now passed explicitly into presenceFor/rosterStatus; states derive from the injected now' },
  'unit/timelineCopy.test.ts': { max: 1, why: 'agendaDateKey is pure ISO->day formatting' },
  'unit/timeOffValidation.test.ts': { max: 18, why: 'normalizeTimeOff is pure shape normalization; it does not read now' },
  'unit/timezone.test.ts': { max: 7, why: 'pure wall-clock->UTC conversion against fixed inputs' },
  'unit/uiAuditPhase1Contract.test.ts': { max: 1, why: 'dates appear in route-path strings; buildDocumentTitle/pageForTitle are pure' },
  'unit/valueDashboardView.test.ts': { max: 39, why: 'resolvePeriod / resolveValuePeriod (data-2) take an injected now; computeEstimate compares effectiveFrom to a fixed unit-day array' },

  // Phase 2 §2/§4 (PR #76) — audited 2026-11-11, all deterministic.
  'integration/phase2BookingData.test.ts': { max: 2, why: 'NOW = zonedPartsToUtc(2026,8,1) injected into createAppointment(now:NOW); the fixed wed() slots are relative to it' },
  'unit/contactReachability.test.ts': { max: 2, why: 'dataAuthorizationLabel over fixed ISO inputs; pure label formatting, no real-now compare' },
  // Phase 4 metrics (PR #77) — audited 2026-11-11, all deterministic.
  'unit/metricsWeeks.test.ts': { max: 28, why: 'pure Monday–Sunday calendar/label math on fixed date-string inputs with fixed expected outputs; no clock' },
  'integration/campaignMetrics.test.ts': { max: 40, why: 'NOW + explicit OCT window injected into the metrics queries; the real-clock uses are relative offsets / void markers, never compared to a hardcoded date' },
  'integration/salesByService.test.ts': { max: 1, why: 'NOW injected into loadSalesView(clientId, OCT, NOW); explicit period 2026-10, no real-now compare' },
  'integration/metricsInvariants.test.ts': { max: 1, why: 'NOW injected into appointmentOutcomes (the sin cerrar / próximas cut); fixed months 2026-10/11, no real-now compare' },
};

test('tests carry no new hard-coded current/future-year dates (time-bomb guard)', () => {
  const violations: string[] = [];
  for (const abs of walk(TEST_ROOT)) {
    const rel = relative(TEST_ROOT, abs).split(sep).join('/');
    if (rel === SELF) continue; // the guard builds its own year patterns dynamically
    const n = countLiterals(readFileSync(abs, 'utf8'));
    if (n === 0) continue;
    const allowed = ALLOWLIST[rel]?.max ?? 0;
    if (n > allowed) violations.push(`  ${rel}: found ${n} current/future-year date literal(s), allowed ${allowed}`);
  }
  assert.equal(
    violations.length,
    0,
    `Hard-coded current/future-year date(s) in test files that are not covered by the allow-list:\n${violations.join('\n')}\n\n` +
      `A date compared against the real clock becomes a time-bomb (future -> past as the clock advances), which can block deploys.\n` +
      `Fix: make it relative to today (new Date(Date.now()+n*DAY), SQL now()+interval, test/integration/clock.ts helpers) or inject a\n` +
      `fixed clock the code is given explicitly. If the date is genuinely NOT compared to real now, add/bump its entry in ALLOWLIST\n` +
      `(in ${SELF}) with a reason.`,
  );
});

test('the hard-coded-date allow-list is well-formed (every entry has a reason)', () => {
  for (const [file, entry] of Object.entries(ALLOWLIST)) {
    assert.ok(entry.max >= 1, `${file}: allow-list max must be >= 1 (drop the entry instead of setting 0)`);
    assert.ok(entry.why.trim().length >= 10, `${file}: allow-list entry needs a real reason`);
  }
});
