import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  BOARD_STAGES,
  STALE_LEAD_MINUTES,
  STALE_QUALIFIED_HOURS,
  apptLineOf,
  apptWhenLine,
  saleTagOf,
  cardUrgency,
  cohortFunnelSteps,
  cohortTopLoss,
  contactAvatar,
  funnelSteps,
  groupByStage,
  lossReasonCounts,
  originLineOf,
  originTitleOf,
  qualificationLineOf,
  reminderText,
  sortBoardColumn,
  sortByActivityDesc,
  spokeLastDisplay,
  stageTotals,
  toBoardCard,
  whoSpokeLast,
  type BoardCard,
} from '../../web/lib/pipelineBoard.js';
import { siteLocalToUtc, todayAtSite } from '../../web/lib/siteCalendar.js';
import type { BoardOpportunityRow } from '../../src/db/repositories/pipeline.js';
import { SYSTEM_ROLE_PERMISSIONS } from '../../web/lib/permissions/catalog.js';

const POPOVER = readFileSync(new URL('../../web/components/ui/Popover.tsx', import.meta.url), 'utf8');
const MENU = readFileSync(new URL('../../web/components/scheduling/ui/Menu.tsx', import.meta.url), 'utf8');
const PAGE = readFileSync(new URL('../../web/app/clients/[clientId]/pipeline/page.tsx', import.meta.url), 'utf8');
const DRAWER = readFileSync(new URL('../../web/components/pipeline/PipelineFicha.tsx', import.meta.url), 'utf8');
const ACTIONS = readFileSync(new URL('../../web/lib/pipelineActions.ts', import.meta.url), 'utf8');

const mkCard = (over: Partial<BoardCard> = {}): BoardCard => ({
  id: 'o', contactId: 'c', conversationId: null, stage: 'lead', status: 'open', name: 'n',
  originChip: { label: 'Desconocido', tone: 'bg-chip text-muted' }, originDetail: null, adName: null,
  isTestAd: false, stageSince: null, lastMessageAt: null, spokeLast: null, lostReason: null, lostNote: null,
  paidAmount: null, paidMethod: null,
  lastMessageText: null, qualService: null, qualTimeframe: null, qualifiedBy: null,
  apptStartAt: null, apptStatus: null, apptTz: null, apptListAmount: null, stale: null,
  avatar: "·", nameMuted: false, apptId: null, apptService: null, apptStaffName: null, hasPayment: false,
  paymentTracked: true, // default: a tracking-era visit (the pre-tracking case is tested explicitly)
  ...over,
});

/** A full BoardOpportunityRow with null defaults (JP-7 added many optional fields). */
const mkRow = (over: Partial<BoardOpportunityRow> & { id: string; contact_id: string; status: BoardOpportunityRow["status"]; stage: BoardOpportunityRow["stage"] }): BoardOpportunityRow => ({
  conversation_id: null, created_at: new Date(), stage_since: new Date(), lost_reason: null, lost_note: null, closed_at: null,
  contact_name: null, contact_channel_user_id: null, contact_phone_e164: null, origin_kind: null,
  ad_name: null, ad_headline: null, ad_is_test: null, campaign_name: null, last_sender: null, last_message_at: null,
  paid_total: null, paid_method: null, last_message_text: null, qualification_service: null, qualification_timeframe: null,
  qualified_by: null, qualified_by_name: null, appt_start_at: null, appt_status: null, appt_tz: null, appt_list_price: null,
  appt_id: null, appt_service: null, appt_staff_name: null,
  appt_payment_tracked: true,
  ...over,
});

test('JP-6 BOARD_STAGES: five real columns, none disabled (Pagó is live now that payments ship)', () => {
  assert.deepEqual(BOARD_STAGES.map((s) => s.key), ['lead', 'qualified', 'booked', 'attended', 'paid']);
  assert.ok(BOARD_STAGES.every((s) => !s.disabled), 'every funnel column, including Pagó, is a real column');
});

test('whoSpokeLast', () => {
  assert.equal(whoSpokeLast('user'), 'customer');
  assert.equal(whoSpokeLast('bot'), 'business');
  assert.equal(whoSpokeLast('human_agent'), 'business');
  assert.equal(whoSpokeLast(null), null);
});

test('toBoardCard maps origin (reuses the origin vocabulary), ad name, stage_since, who spoke last', () => {
  const row: BoardOpportunityRow = {
    id: 'o1', contact_id: 'c1', conversation_id: 'cv1', status: 'open', stage: 'lead',
    created_at: new Date('2026-06-01'), stage_since: new Date('2026-06-01'), lost_reason: null, lost_note: null, closed_at: null,
    contact_name: 'Ana', contact_channel_user_id: 'wa:x', contact_phone_e164: null, origin_kind: 'meta_ad',
    ad_name: 'Factos', ad_headline: 'H', ad_is_test: false, campaign_name: 'Camp',
    last_sender: 'user', last_message_at: new Date('2026-06-02'), paid_total: null, paid_method: null,
    last_message_text: 'Quiero una cita', qualification_service: null, qualification_timeframe: null,
    qualified_by: null, qualified_by_name: null, appt_start_at: null, appt_status: null, appt_tz: null,
    appt_list_price: null,
  };
  const c = toBoardCard(row);
  assert.equal(c.name, 'Ana');
  assert.equal(c.originChip.label, 'Anuncio');
  assert.equal(c.originDetail, 'Factos · Camp');
  assert.equal(c.adName, 'Factos');
  assert.equal(c.spokeLast, 'customer');
  assert.equal(c.isTestAd, false);
  assert.ok(c.stageSince && c.lastMessageAt);
});

test('toBoardCard falls back to a masked phone when the stored name is junk', () => {
  const base = {
    id: 'o', contact_id: 'c', conversation_id: null, status: 'open', stage: 'lead',
    created_at: new Date(), stage_since: null, lost_reason: null, lost_note: null, closed_at: null,
    origin_kind: null, ad_name: null, ad_headline: null, ad_is_test: null, campaign_name: null,
    last_sender: null, last_message_at: null, paid_total: null, paid_method: null,
    last_message_text: null, qualification_service: null, qualification_timeframe: null, qualified_by: null,
    qualified_by_name: null, appt_start_at: null, appt_status: null, appt_tz: null, appt_list_price: null,
  };
  const junk = toBoardCard({ ...base, contact_name: '.', contact_channel_user_id: 'wa:x', contact_phone_e164: '+573120000220' } as BoardOpportunityRow);
  assert.equal(junk.name, '+57 312 ••• 0220', 'junk name "." → masked phone');
  // ux-3 C: the board passes the WhatsApp username through — «@usuario» before any phone, and a
  // BSUID is never masked into a fake number.
  const handle = toBoardCard({ ...base, contact_name: null, contact_whatsapp_username: 'laura.g', contact_channel_user_id: 'CO.STGC1A2B3C4D9876543', contact_phone_e164: null } as BoardOpportunityRow);
  assert.equal(handle.name, '@laura.g');
  assert.equal(handle.avatar, 'L');
  const bsuid = toBoardCard({ ...base, contact_name: null, contact_whatsapp_username: null, contact_channel_user_id: 'CO.STGC1A2B3C4D9876543', contact_phone_e164: null } as BoardOpportunityRow);
  assert.equal(bsuid.name, 'Sin nombre', 'a BSUID is never a masked phone');
});

test('toBoardCard flags a test-ad origin', () => {
  const row = { contact_name: 'T', contact_channel_user_id: null, contact_phone_e164: null, origin_kind: 'meta_ad', ad_name: null, ad_headline: 'x', ad_is_test: true, campaign_name: null, id: 'o', contact_id: 'c', conversation_id: null, status: 'open', stage: 'lead', created_at: new Date(), stage_since: null, lost_reason: null, lost_note: null, closed_at: null, last_sender: null, last_message_at: null, paid_total: null, paid_method: null } as BoardOpportunityRow;
  const c = toBoardCard(row);
  assert.equal(c.isTestAd, true);
  assert.equal(c.originDetail, 'Anuncio de prueba');
  assert.equal(c.adName, 'Anuncio de prueba');
});

test('originLineOf / originTitleOf: ads show "Anuncio · <ad>" on the card, campaign in the tooltip', () => {
  const ad = mkCard({ originChip: { label: 'Anuncio', tone: 't' }, adName: 'Factos', originDetail: 'Factos · Presentación' });
  assert.equal(originLineOf(ad), 'Anuncio · Factos');
  assert.equal(originTitleOf(ad), 'Anuncio · Factos · Presentación');

  const organic = mkCard({ originChip: { label: 'Orgánico', tone: 't' }, adName: null, originDetail: 'WhatsApp' });
  assert.equal(originLineOf(organic), 'Orgánico', 'no ad → just the label (one line)');
  assert.equal(originTitleOf(organic), 'Orgánico · WhatsApp');

  const booking = mkCard({ originChip: { label: 'Página de reservas', tone: 't' }, adName: null, originDetail: null });
  assert.equal(originLineOf(booking), 'Página de reservas');
  assert.equal(originTitleOf(booking), 'Página de reservas');
});

test('spokeLastDisplay: the customer\'s turn is emphasised (needs a reply), the business\'s is not', () => {
  assert.deepEqual(spokeLastDisplay('customer'), { label: 'Cliente', emphasize: true });
  assert.deepEqual(spokeLastDisplay('business'), { label: 'Negocio', emphasize: false });
  assert.equal(spokeLastDisplay(null), null);
});

test('sortByActivityDesc: most recent activity first, stable by id, non-mutating', () => {
  const a = mkCard({ id: 'a', lastMessageAt: '2026-06-01T00:00:00.000Z' });
  const b = mkCard({ id: 'b', lastMessageAt: '2026-06-03T00:00:00.000Z' });
  const c = mkCard({ id: 'c', lastMessageAt: null, stageSince: '2026-06-02T00:00:00.000Z' });
  const d = mkCard({ id: 'd', lastMessageAt: null, stageSince: null }); // no activity → last
  const input = [a, c, d, b];
  const sorted = sortByActivityDesc(input);
  assert.deepEqual(sorted.map((x) => x.id), ['b', 'c', 'a', 'd']);
  assert.deepEqual(input.map((x) => x.id), ['a', 'c', 'd', 'b'], 'input not mutated');
});

test('groupByStage buckets by stage with every column key present', () => {
  const g = groupByStage([mkCard({ id: 'a', stage: 'lead' }), mkCard({ id: 'b', stage: 'booked' }), mkCard({ id: 'c', stage: 'lead' })]);
  assert.equal(g.lead.length, 2);
  assert.equal(g.booked.length, 1);
  assert.equal(g.qualified.length, 0);
  assert.equal(g.attended.length, 0);
  assert.equal(g.paid.length, 0);
});

test('JP-6 toBoardCard carries the paid amount + method, and payments.view gates it', () => {
  const base = {
    id: 'p', contact_id: 'c', conversation_id: null, status: 'won', stage: 'paid',
    created_at: new Date(), stage_since: new Date(), lost_reason: null, lost_note: null, closed_at: new Date(),
    contact_name: 'Sofía', contact_channel_user_id: null, contact_phone_e164: null, origin_kind: null,
    ad_name: null, ad_headline: null, ad_is_test: null, campaign_name: null, last_sender: null, last_message_at: null,
    paid_total: '85000', paid_method: 'Efectivo',
  } as BoardOpportunityRow;
  const shown = toBoardCard(base);
  assert.equal(shown.paidAmount, '85000');
  assert.equal(shown.paidMethod, 'Efectivo');
  const hidden = toBoardCard(base, false); // a viewer without payments.view
  assert.equal(hidden.paidAmount, null, 'no amount without payments.view');
  assert.equal(hidden.paidMethod, null);
});

test('Menu floating mode: portals to <body> and flips above the trigger when there is no room below', () => {
  assert.ok(/from "react-dom"/.test(MENU) && MENU.includes('createPortal'), 'floating list is portaled with createPortal');
  assert.ok(MENU.includes('createPortal(list, document.body)'), 'portals into <body>, outside the column scroll container');
  assert.ok(MENU.includes('position: fixed') || /\bfixed\b/.test(MENU), 'the portaled list is position: fixed');
  assert.ok(/const up =/.test(MENU) && MENU.includes('spaceBelow') && MENU.includes('spaceAbove'), 'flips up when there is more room above than below');
  assert.ok(MENU.includes("querySelector<HTMLElement>('[role=\"menuitem\"]')"), 'focus moves into the portaled list on open (keyboard stays reachable)');
  assert.ok(/if \(floating\) triggerRef\.current\?\.focus\(\)/.test(MENU), 'Escape returns focus to the trigger in floating mode');
});

// ────────────────────────── JP-7: the richer board ──────────────────────────

const TZ = 'America/Bogota';
const atToday = (hhmm: string) => siteLocalToUtc(todayAtSite(TZ), hhmm, TZ)!.toISOString();

test('JP-7 computeStale: Lead (customer waited > 15 min), Calificado (> 24 h), Reservó (appt passed)', () => {
  const now = Date.now();
  // Lead: customer spoke last, long ago → stale.
  const leadStale = toBoardCard(mkRow({ id: 'a', contact_id: 'c', status: 'open', stage: 'lead', last_sender: 'user', last_message_at: new Date(now - 20 * 60_000) }), true, now);
  assert.ok(leadStale.stale && /15 min/.test(leadStale.stale.reason));
  // Lead but the BUSINESS spoke last → not stale (ball is in the customer's court).
  assert.equal(toBoardCard(mkRow({ id: 'a', contact_id: 'c', status: 'open', stage: 'lead', last_sender: 'bot', last_message_at: new Date(now - 60 * 60_000) }), true, now).stale, null);
  // Lead, recent → not stale.
  assert.equal(toBoardCard(mkRow({ id: 'a', contact_id: 'c', status: 'open', stage: 'lead', last_sender: 'user', last_message_at: new Date(now - 5 * 60_000) }), true, now).stale, null);
  // Calificado > 24 h → stale.
  const qStale = toBoardCard(mkRow({ id: 'b', contact_id: 'c', status: 'open', stage: 'qualified', stage_since: new Date(now - 30 * 3_600_000) }), true, now);
  assert.ok(qStale.stale && /24 h/.test(qStale.stale.reason));
  assert.equal(toBoardCard(mkRow({ id: 'b', contact_id: 'c', status: 'open', stage: 'qualified', stage_since: new Date(now - 2 * 3_600_000) }), true, now).stale, null);
  // Reservó whose appointment already passed, still not completed → stale; a future one → not.
  const bStale = toBoardCard(mkRow({ id: 'd', contact_id: 'c', status: 'open', stage: 'booked', appt_start_at: new Date(now - 3_600_000), appt_status: 'confirmed' }), true, now);
  assert.ok(bStale.stale && /ya pasó/.test(bStale.stale.reason));
  assert.equal(toBoardCard(mkRow({ id: 'd', contact_id: 'c', status: 'open', stage: 'booked', appt_start_at: new Date(now + 3_600_000), appt_status: 'confirmed' }), true, now).stale, null);
  // The thresholds are exported constants.
  assert.equal(STALE_LEAD_MINUTES, 15);
  assert.equal(STALE_QUALIFIED_HOURS, 24);
});

test('JP-7 qualificationLineOf: evidence + who qualified (Bot / first name)', () => {
  const bot = toBoardCard(mkRow({ id: 'a', contact_id: 'c', status: 'open', stage: 'qualified', qualification_service: 'Corte con barba', qualification_timeframe: 'el sábado', qualified_by: 'bot' }));
  assert.equal(qualificationLineOf(bot), 'Corte con barba · el sábado · Bot');
  const person = toBoardCard(mkRow({ id: 'a', contact_id: 'c', status: 'open', stage: 'qualified', qualification_service: 'Corte', qualification_timeframe: 'mañana', qualified_by: 'u1', qualified_by_name: 'Ana Ruiz' }));
  assert.equal(qualificationLineOf(person), 'Corte · mañana · Ana');
  assert.equal(qualificationLineOf(mkCard({ stage: 'qualified' })), null, 'no evidence → no line');
});

test('JP-7 apptLineOf: Hoy/Mañana + 12h time + confirmed state', () => {
  const now = Date.now();
  const today = toBoardCard(mkRow({ id: 'a', contact_id: 'c', status: 'open', stage: 'booked', appt_start_at: new Date(atToday('14:30')), appt_status: 'confirmed', appt_tz: TZ }), true, now);
  const line = apptLineOf(today)!;
  assert.ok(line.startsWith('Hoy · '), `expected "Hoy · …", got "${line}"`);
  assert.ok(line.includes('Confirmada'));
  const scheduled = toBoardCard(mkRow({ id: 'a', contact_id: 'c', status: 'open', stage: 'booked', appt_start_at: new Date(atToday('09:00')), appt_status: 'scheduled', appt_tz: TZ }), true, now);
  assert.ok(apptLineOf(scheduled)!.includes('Sin confirmar'));
  assert.equal(apptLineOf(mkCard({ stage: 'booked' })), null, 'no appointment → no line');
});

test('JP-7 stageTotals sums per stage and is 0 without payments.view', () => {
  const rows = [
    mkRow({ id: '1', contact_id: 'a', status: 'open', stage: 'booked', appt_list_price: '90000' }),
    mkRow({ id: '2', contact_id: 'b', status: 'won', stage: 'attended', appt_list_price: '45000' }),
    mkRow({ id: '3', contact_id: 'c', status: 'won', stage: 'paid', paid_total: '60000' }),
  ];
  const t = stageTotals(rows.map((r) => toBoardCard(r, true)));
  assert.deepEqual(t, { bookedExpected: 90000, bookedUnclosed: 0, attendedPending: 45000, paidCollected: 60000 });
  // D3: a Reservó sale whose appointment is «sin cerrar» leaves «valor reservado» and is counted apart.
  const unclosed = toBoardCard(mkRow({ id: '4', contact_id: 'd', status: 'open', stage: 'booked', appt_list_price: '30000', appt_unclosed: true }), true);
  assert.equal(unclosed.apptUnclosed, true);
  assert.deepEqual(stageTotals([...rows.map((r) => toBoardCard(r, true)), unclosed]), { bookedExpected: 90000, bookedUnclosed: 30000, attendedPending: 45000, paidCollected: 60000 });
  // Without payments.view the per-card amounts are null → totals collapse to 0 (and the page never
  // even builds totals for a Setter — see the revenue-gate test below).
  const hidden = stageTotals(rows.map((r) => toBoardCard(r, false)));
  assert.deepEqual(hidden, { bookedExpected: 0, bookedUnclosed: 0, attendedPending: 0, paidCollected: 0 });
  // §5 follow-up: a PRE-TRACKING attended visit (appt_payment_tracked=false) is not "pending to
  // collect" — it must not inflate the attendedPending total (nothing is owed on a historical visit).
  const withPreTracking = [...rows, mkRow({ id: '4', contact_id: 'd', status: 'won', stage: 'attended', appt_list_price: '99999', appt_payment_tracked: false })];
  const t2 = stageTotals(withPreTracking.map((r) => toBoardCard(r, true)));
  assert.equal(t2.attendedPending, 45000, 'the pre-tracking attended visit is excluded from pending-to-collect');
});

test('JP-7 funnelSteps: counts + conversion % from the previous step', () => {
  const cards = [
    ...Array.from({ length: 10 }, (_, i) => mkCard({ id: `l${i}`, stage: 'lead' })),
    ...Array.from({ length: 5 }, (_, i) => mkCard({ id: `q${i}`, stage: 'qualified' })),
    ...Array.from({ length: 4 }, (_, i) => mkCard({ id: `b${i}`, stage: 'booked' })),
    ...Array.from({ length: 2 }, (_, i) => mkCard({ id: `a${i}`, stage: 'attended' })),
    mkCard({ id: 'p0', stage: 'paid' }),
  ];
  const f = funnelSteps(cards);
  assert.deepEqual(f.map((s) => s.count), [10, 5, 4, 2, 1]);
  assert.deepEqual(f.map((s) => s.convPct), [null, 50, 80, 50, 50]);
});

test('JP-7 lossReasonCounts', () => {
  const lost = [mkCard({ id: '1', lostReason: 'precio' }), mkCard({ id: '2', lostReason: 'precio' }), mkCard({ id: '3', lostReason: 'no_asistio' })];
  assert.deepEqual(lossReasonCounts(lost), [{ reason: 'precio', count: 2 }, { reason: 'no_asistio', count: 1 }]);
});

test('JP-7 toBoardCard gates the appointment list price behind payments.view', () => {
  const row = mkRow({ id: 'a', contact_id: 'c', status: 'won', stage: 'attended', appt_list_price: '90000' });
  assert.equal(toBoardCard(row, true).apptListAmount, '90000');
  assert.equal(toBoardCard(row, false).apptListAmount, null);
});

test('RESTORE GUARD: per-card and drawer amounts follow payments.view alone, so a Setter sees them', () => {
  // pipeline-restore (2026-11): the archived redesign gated these on analytics.view AND payments.view,
  // silently hiding paid/list amounts from the Setter. Only the TOTALS are an analytics.view view.
  assert.ok(SYSTEM_ROLE_PERMISSIONS.setter.has('payments.view'), 'Setter has payments.view');
  assert.ok(!SYSTEM_ROLE_PERMISSIONS.setter.has('analytics.view'), 'Setter has no analytics.view');
  assert.ok(PAGE.includes('const canViewPayments = can(scope, "payments.view", client.id);'), 'per-card amounts gate on payments.view');
  assert.doesNotMatch(PAGE, /canViewPayments\s*=[^;]*analytics\.view/, 'per-card amounts never require analytics.view');
  // ux-3 C: the drawer is the shared ficha; its amount is applied in lib/ficha (load + build).
  const fichaBuild = readFileSync(new URL('../../web/lib/ficha/build.ts', import.meta.url), 'utf8');
  const fichaLoad = readFileSync(new URL('../../web/lib/ficha/load.ts', import.meta.url), 'utf8');
  assert.ok(fichaBuild.includes('payment: has(viewer, "payments.view") && sale.payment'), 'the drawer payment gates on payments.view');
  assert.ok(fichaLoad.includes('opp && p.has("payments.view") ? getOpportunityPaymentSummary'), 'and is only read with payments.view');
  for (const src of [fichaBuild, fichaLoad]) assert.doesNotMatch(src, /analytics\.view/, 'the drawer payment never requires analytics.view');
});

test('JP-7 revenue totals are a Client-Owner/agency view — the Setter never gets them', () => {
  // The Setter's SYSTEM role lacks analytics.view (the revenue gate), so the page never builds totals.
  assert.ok(!SYSTEM_ROLE_PERMISSIONS.setter.has('analytics.view'), 'Setter has no analytics.view');
  assert.ok(SYSTEM_ROLE_PERMISSIONS.owner.has('analytics.view'), 'Owner has analytics.view');
  assert.ok(PAGE.includes('const canViewRevenue = can(scope, "analytics.view"'), 'the page gates on analytics.view');
});

// ── JP-7b ────────────────────────────────────────────────────────────────────────────────

test('JP-7b §1 cohortFunnelSteps: monotonic reached counts, conversion never above 100%', () => {
  // A cohort where the OLD snapshot gave >100%: more are booked NOW than were ever qualified-column.
  // Cohort of 100 leads; 60 reached qualified, 50 booked, 20 attended, 10 paid.
  const steps = cohortFunnelSteps({ cohort: 100, reached_qualified: 60, reached_qualified_explicit: 25, reached_qualified_implicit: 35, reached_booked: 50, reached_attended: 20, reached_paid: 10, lost: 0, lost_precio: 0, lost_horario: 0, lost_no_respondio: 0, lost_no_asistio: 0, lost_otro: 0 });
  assert.deepEqual(steps.map((s) => s.reached), [100, 60, 50, 20, 10], 'reached is monotonic (Lead ≥ … ≥ Pagó)');
  assert.deepEqual(steps.map((s) => s.convPct), [null, 60, 83, 40, 50], 'conversion = reached(next) ÷ reached(prev)');
  for (const s of steps) if (s.convPct !== null) assert.ok(s.convPct <= 100, `${s.label} ≤ 100%`);
  // §6 (G-02): the Calificado split rides on that step only and partitions its reached count.
  const qualified = steps.find((s) => s.stage === 'qualified')!;
  assert.deepEqual(qualified.split, { explicit: 25, implicit: 35 }, 'explicit + implicit = reached qualified (25 + 35 = 60)');
  assert.equal(steps.find((s) => s.stage === 'lead')!.split, undefined, 'the split is on Calificado only');
});

test('JP-7b §1 cohortFunnelSteps caps a degenerate ratio at 100% (never the old 150%/353%)', () => {
  // Even if the data were inconsistent (more booked than qualified), the % is clamped, not >100.
  const steps = cohortFunnelSteps({ cohort: 10, reached_qualified: 4, reached_qualified_explicit: 2, reached_qualified_implicit: 2, reached_booked: 9, reached_attended: 0, reached_paid: 0, lost: 0, lost_precio: 0, lost_horario: 0, lost_no_respondio: 0, lost_no_asistio: 0, lost_otro: 0 });
  const booked = steps.find((s) => s.stage === 'booked')!;
  assert.equal(booked.convPct, 100, 'clamped to 100%, never 225%');
});

test('JP-7b §1 cohortTopLoss: the most common loss reason (or null)', () => {
  assert.equal(cohortTopLoss({ cohort: 50, reached_qualified: 0, reached_qualified_explicit: 0, reached_qualified_implicit: 0, reached_booked: 0, reached_attended: 0, reached_paid: 0, lost: 0, lost_precio: 0, lost_horario: 0, lost_no_respondio: 0, lost_no_asistio: 0, lost_otro: 0 }), null, 'no losses → null');
  assert.deepEqual(cohortTopLoss({ cohort: 50, reached_qualified: 0, reached_qualified_explicit: 0, reached_qualified_implicit: 0, reached_booked: 0, reached_attended: 0, reached_paid: 0, lost: 7, lost_precio: 2, lost_horario: 5, lost_no_respondio: 0, lost_no_asistio: 0, lost_otro: 0 }), { reason: 'horario', count: 5 });
});

test('JP-9 cardUrgency + sortBoardColumn: customer-waiting / today-unconfirmed / overdue-unpaid; urgent first', () => {
  const now = new Date('2026-11-04T15:00:00Z');
  const leadWaiting = mkCard({ id: 'l', stage: 'lead', spokeLast: 'customer' });
  const leadCalm = mkCard({ id: 'lc', stage: 'lead', spokeLast: 'business' });
  assert.equal(cardUrgency(leadWaiting, now), 'lead_waiting');
  assert.equal(cardUrgency(leadCalm, now), null);
  const bookedToday = mkCard({ id: 'b', stage: 'booked', apptStartAt: now.toISOString(), apptTz: 'America/Bogota', apptStatus: 'scheduled' });
  assert.equal(cardUrgency(bookedToday, now), 'reservo_today_unconfirmed');
  assert.equal(cardUrgency({ ...bookedToday, apptStatus: 'confirmed' }, now), null, 'confirmed is not urgent');
  const overdue = mkCard({ id: 'a', stage: 'attended', hasPayment: false, stageSince: new Date(now.getTime() - 3 * 86_400_000).toISOString() });
  assert.equal(cardUrgency(overdue, now), 'asistio_overdue');
  assert.equal(cardUrgency({ ...overdue, stageSince: new Date(now.getTime() - 3_600_000).toISOString() }, now), null, '≤ 1 day is not overdue');
  assert.equal(cardUrgency({ ...overdue, hasPayment: true }, now), null, 'paid is never overdue');
  // §5 follow-up: a pre-tracking visit (paymentTracked=false) is never "unpaid/overdue" — there was
  // no payment system when it happened, so a backfilled historical sale must not nag to collect.
  assert.equal(cardUrgency({ ...overdue, paymentTracked: false }, now), null, 'a pre-tracking visit is never overdue');
  assert.equal(sortBoardColumn([leadCalm, leadWaiting], now)[0].id, 'l', 'urgent cards sort first');
});

test('JP-9 contactAvatar: initials for a real name, "#" for masked phone, "?" (muted) for nameless', () => {
  assert.deepEqual(contactAvatar('Daniel Felipe', null, null), { avatar: 'DF', nameMuted: false });
  assert.deepEqual(contactAvatar('☆DaX☆', null, null), { avatar: 'D', nameMuted: false }, 'leading symbols skipped');
  assert.deepEqual(contactAvatar('sergio pabon', null, null), { avatar: 'SP', nameMuted: false });
  assert.deepEqual(contactAvatar(null, '+573229990000', null), { avatar: '#', nameMuted: false });
  assert.deepEqual(contactAvatar('.', null, null), { avatar: '?', nameMuted: true });
});

test('JP-9 reminderText (Recordar): a ready reminder, never auto-sent', () => {
  const card = mkCard({ stage: 'booked', name: 'Kevin Steven', apptService: 'Corte', apptStaffName: 'Paola', apptStartAt: '2026-11-05T15:30:00.000Z', apptTz: 'America/Bogota' });
  const text = reminderText(card, new Date('2026-11-04T12:00:00Z'));
  assert.ok(text.startsWith('Hola Kevin Steven, te recordamos tu cita de corte'), 'personalised reminder');
  assert.ok(text.includes('con Paola'), 'names the barber');
  // The panel writes it to the composer draft key, then opens the conversation (no send).
});

test('ux-3 C: the sale drawer is the shared «Desde Pipeline» ficha and reuses the engine actions', () => {
  // The design is the ficha system's (docs/ux/ficha-system.md): Venta, Últimos mensajes, Próxima cita.
  assert.ok(DRAWER.includes('<PersonFicha') && DRAWER.includes('<FichaDock') && DRAWER.includes('inset="surface"'), 'the shared person ficha, docked beside the board');
  assert.equal(DRAWER.includes('presentation="drawer"'), false, 'never as an overlay drawer');
  assert.equal(/<(FichaSection|FichaRow|SaleProgress|ApptRow)\b/.test(DRAWER), false, 'no local section');
  // The actions are the SAME ones as the card — delegated to the parent (which calls the engine).
  for (const action of ['onQualify', 'onUnqualify', 'onLose', 'onReopen']) assert.ok(DRAWER.includes(action), `drawer action: ${action}`);
  // The reads load via the server action in an async effect (state only set in `.then` — lint-safe).
  assert.ok(DRAWER.includes('loadPipelineFichaAction(clientId, opportunityId).then('), 'the drawer loads via the action, async');
  // The board's modals own the keyboard while open.
  assert.ok(DRAWER.includes('trapPaused={modalOpen}'), 'the focus trap pauses under a modal');
});

test('ux-3 C: the drawer loader gates on pipeline.view, builds for the viewer, and never reads commission', () => {
  assert.ok(ACTIONS.includes('export async function loadPipelineFichaAction'), 'the loader exists');
  assert.ok(/resolveClientModuleContext\(clientId, "crm", "pipeline\.view"\)/.test(ACTIONS), 'gated by pipeline.view under CRM');
  assert.ok(ACTIONS.includes('fichaViewerFor(scope, client.id), "pipeline"'), 'the view is built for this viewer (money → payments.view, actions → pipeline.edit)');
  // Every write still refuses without pipeline.edit, whatever the UI shows.
  assert.ok(/requirePipelineActor[\s\S]*?resolveClientModuleContext\(clientId, "crm", "pipeline\.edit"\)/.test(ACTIONS), 'the actions need pipeline.edit');
  assert.ok(!/commission/i.test(ACTIONS) && !/comisi[oó]n/i.test(ACTIONS), 'the drawer never reads commission');
});

// fase-1 D — the one tag of a sale card.
test('saleTagOf: Sin cerrar (passed, not closed) · Próxima with day and time · No asistió in Perdidas', () => {
  const now = new Date('2024-12-04T15:00:00.000Z');
  const booked = (over: Partial<BoardCard>) => mkCard({ stage: 'booked', apptTz: 'America/Bogota', ...over });
  assert.deepEqual(saleTagOf(booked({ apptStartAt: '2024-12-06T21:00:00.000Z' }), now), { tone: 'neutral', text: 'Próxima · vie 6 dic, 4:00 p. m.' });
  assert.deepEqual(saleTagOf(booked({ apptStartAt: '2024-12-03T21:00:00.000Z' }), now), { tone: 'warn', text: 'Sin cerrar' }, 'passed and nobody closed it');
  assert.deepEqual(saleTagOf(booked({ apptStartAt: '2024-12-06T21:00:00.000Z', apptUnclosed: true }), now)?.tone, 'warn', 'the server\'s D3 flag wins');
  assert.deepEqual(saleTagOf(booked({ status: 'lost', lostReason: 'no_asistio' }), now), { tone: 'danger', text: 'No asistió' });
  assert.equal(saleTagOf(booked({ status: 'lost', lostReason: 'precio' }), now), null);
  assert.equal(saleTagOf(mkCard({ stage: 'attended', apptStartAt: '2024-12-03T21:00:00.000Z' }), now), null, 'only Reservó carries the appointment tag');
});
