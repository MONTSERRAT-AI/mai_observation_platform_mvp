import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Grid cards: the «M_AI Agenda» capture's geometry (2026-10-24) — real duration (HOUR_PX), small
// notices that never cover the name — painted since fase-2 A (2026-12-05) in the SERVICE's own
// colour with the state as a small tag (test/unit/serviceColors.test.ts owns the colours).
const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
// The Day block lives in agenda/ApptCard.tsx (fase-2 A) — read with the view it belongs to.
const view = r('web/components/scheduling/AgendaView.tsx') + r('web/components/scheduling/agenda/ApptCard.tsx');
const css = r('web/app/globals.css');

test('the block: no side bar, the service colour as fill + hairline, the state as a tag', () => {
  assert.ok(!view.includes('u-appt2-bar') && !css.includes('.u-appt2-bar'), 'no vertical side bar');
  assert.ok(css.includes('background: var(--svc-fill, var(--surface)); border: 1px solid var(--svc-edge, var(--line));'), 'the service colour is the fill');
  assert.ok(!css.includes('.u-ag .u-appt2[data-status="no_show"]'), 'a no-show is a red tag, not a red block');
  assert.ok(view.includes('<StateTag key="st" state={shown} compact={one} />'), 'the status tag in the day block (its dot on a one-line block)');
  assert.ok(!view.includes('u-appt2-dot'), 'no service dot inside a block that already is the colour');
});

test('day card: the line breaks follow the capture’s, in minutes — nothing is grown to fit', () => {
  assert.ok(view.includes('const HOUR_PX = 88;'), 'the whole grid at the capture’s scale (not per card)');
  assert.ok(view.includes('const h = height - 3;') && view.includes('height: h,'), 'the card is exactly its duration');
  assert.ok(view.includes('const one = h < 56;') && view.includes('const three = h >= 68;'), '< 40 min one line · 40–48 two · ≥ 49 three (the capture’s own)');
  assert.ok(css.includes('.u-ag .u-ag-c-name { font-size: 14px; line-height: 17px; font-weight: 500; }') && css.includes('.u-ag .u-ag-c-sub { font-size: 12.5px;'), 'the capture’s type, not reduced');
  assert.ok(!/formatDurationMin|· \{formatDuration/.test(view), 'no redundant duration: the range says it');
  // A shared lane drops the range first and keeps only the first (most important) mark.
  assert.ok(css.includes('@container (max-width: 109px) {\n  .u-ag .u-appt2 [data-drop] { display: none; }\n  .u-ag .u-appt2 .u-ag-marks > :not(:first-child) { display: none; }'));
  assert.ok(css.includes('.u-ag .u-appt2[data-marked] [data-drop-sm] { display: none; }'), 'a marked one-liner gives its range away before the name');
});

test('notices stay small: «!» review amber, «$» pending charge neutral, «⊘» no-show red', () => {
  assert.ok(css.includes('.u-ag .u-ag-mk { display: inline-flex; flex: none; align-items: center; justify-content: center; height: 15px;'));
  assert.ok(css.includes('.u-ag .u-ag-mk[data-kind="rev"] { background: var(--warn-soft); color: var(--warn); }'));
  assert.ok(css.includes('.u-ag .u-ag-noshow { color: var(--danger); }'));
  assert.ok(r('web/components/scheduling/agenda/AgendaChrome.tsx').includes('no_show: "⊘"'), '«!» stays the review mark');
  assert.ok(view.includes('const rev = review && !cancelled;') && view.includes('const pay = appt.payment_state === "pending" && !cancelled;'));
});

test('week keeps its board and the same look; the preview spells out the notices', () => {
  assert.ok(view.includes('aria-label="Semana por profesional"') && view.includes('const shown = chips.slice(0, 6);'));
  assert.ok(view.includes('<StateTag state={agendaStateOf(c.a, nowMs)} />'), 'the week chip carries the tag');
  assert.ok(css.includes('@container (max-width: 179px) {\n  .u-ag .u-appt2 .u-st-tag:where([data-tone="neutral"], [data-tone="ok"]) { display: none; }'), 'a narrow chip keeps only a red / amber dot');
  const pv = r('web/components/scheduling/agenda/AppointmentPreview.tsx');
  assert.ok(pv.includes('! Requiere revisión') && pv.includes('{reviewReasons.join(" · ")}') && pv.includes('$ Cobro pendiente'));
  assert.ok(view.includes('!e.currentTarget.matches(":focus-visible")') && view.includes('if (e.pointerType !== "mouse" || selectedId || modal) return;'), 'keyboard focus shows it; touch opens the detail');
});

test('phone list: the same block (no bar) in the service colour, the range, the tag, the mascot at the top right', () => {
  const m = r('web/components/scheduling/mobile/MobileAgenda.tsx');
  assert.ok(m.includes('"border-[var(--svc-edge)] bg-[var(--svc-fill)] text-[var(--svc-ink)] shadow-[0_1px_3px_rgba(17,19,22,0.08)]"'), 'the desktop block\'s fill and ink');
  assert.ok(!m.includes('w-1 flex-none'), 'no side bar');
  assert.ok(m.includes('{fmt(a.start_at, tz)}–{end}'));
  assert.ok(m.includes('<StateTag state={agendaStateOf(a, now.getTime())} size="md" className="ml-auto" />'), 'the state is the tag');
  assert.ok(m.includes('{isAutomationOrigin(a.origin) ? <AutomationMark size={20} /> : null}'), 'the mascot closes the first line (top right)');
});
