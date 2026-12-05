import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isUnclosedAppointment, UNCLOSED_LABEL } from '../../src/metrics/state.js';
import { isUnclosedSql } from '../../src/metrics/sql.js';
import { METRICS } from '../../src/metrics/dictionary.js';
import { agendaStateOf } from '../../web/components/scheduling/agenda/status.js';
import { SALES_BREAKDOWN, salesCsv, type SalesResultRow } from '../../web/lib/salesResults.js';

/**
 * data-2 PR C — decision D3 «Sin cerrar». One rule (src/metrics/state.ts ↔ isUnclosedSql), shown on
 * the Agenda, the ficha, the Pipeline and Ventas; a QUIET daily reminder; never closed by itself.
 */
const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
/** Code only — the doc comments are allowed to SAY «no email», «no otros estados». */
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const NOW = Date.now();
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

test('the TS twin of isUnclosedSql: live + ended (end ≤ now) — never completed/no-show/cancelled', () => {
  const ended = new Date(NOW).toISOString(), ahead = new Date(NOW + 1000).toISOString();
  assert.equal(isUnclosedAppointment('scheduled', ended, NOW), true, 'end == now counts (≤, like the SQL)');
  assert.equal(isUnclosedAppointment('confirmed', new Date(ended), NOW), true);
  assert.equal(isUnclosedAppointment('confirmed', ahead, NOW), false, 'still running / upcoming');
  for (const s of ['completed', 'no_show', 'cancelled']) assert.equal(isUnclosedAppointment(s, ended, NOW), false, s);
  assert.equal(isUnclosedAppointment('scheduled', null, NOW), false);
  const sql = isUnclosedSql('a', '$1');
  assert.match(sql, /a\.status IN \('scheduled','confirmed'\)/);
  assert.match(sql, /a\.service_end_at <= \$1::timestamptz/, 'same column and the same ≤');
  assert.equal(UNCLOSED_LABEL, METRICS.sin_cerrar.label, 'one name, from the dictionary');
});

test('the Agenda SHOWS «Sin cerrar» but keeps the stored status', () => {
  assert.equal(agendaStateOf({ status: 'confirmed', service_end_at: at(-60) }, NOW), 'unclosed');
  assert.equal(agendaStateOf({ status: 'confirmed', service_end_at: at(60) }, NOW), 'confirmed');
  assert.equal(agendaStateOf({ status: 'completed', service_end_at: at(-60) }, NOW), 'completed');
  const chrome = r('web/components/scheduling/agenda/AgendaChrome.tsx');
  assert.ok(chrome.includes('unclosed: "◷"') && chrome.includes('unclosed: "Sin cerrar"'), 'glyph + words, never colour alone');
  const kit = r('web/components/scheduling/mobile/kit.tsx');
  assert.ok(kit.includes('unclosed: "◷"') && kit.includes('unclosed: "Sin cerrar"'), 'the phone says the same');
  const view = r('web/components/scheduling/AgendaView.tsx') + r('web/components/scheduling/agenda/ApptCard.tsx');
  assert.ok(view.includes('const shown = agendaStateOf(appt, nowMs);') && view.includes('data-unclosed={shown === "unclosed" ? "" : undefined}'), 'day card');
  assert.ok(view.includes('data-status={appt.status}'), 'the real status stays on the card');
});

test('the reminder is quiet, once a day, only for who can close, never emails and never closes', () => {
  const panel = r('web/components/scheduling/agenda/UnclosedPanel.tsx');
  const action = r('web/lib/unclosedActions.ts');
  const view = r('web/components/scheduling/AgendaView.tsx') + r('web/components/scheduling/agenda/ApptCard.tsx');
  assert.ok(action.includes('gateClientModule(clientId, "scheduling", "agenda.book"'), 'agenda.book = can complete / mark no-show');
  assert.ok(action.includes('canAccessSchedulingSite(scope, r.site_id) && canAccessSchedulingStaff(scope, r.staff_id)'), 'inside the login\'s reach');
  assert.ok(view.includes('useUnclosedReminder(props.clientId, props.canOperate,'), 'no list request for a login that cannot close');
  assert.ok(view.includes('{ label: "Citas sin cerrar", sub: "Ya terminaron y nadie marcó qué pasó"'), 'always reachable from the Agenda menu');
  assert.ok(panel.includes('quietDay !== todayKey') && panel.includes('Hoy no'), 'once a day: «Hoy no» hides it until tomorrow');
  assert.ok(panel.includes('useSyncExternalStore(subscribeQuiet, () => readQuiet(clientId), () => todayKey)'), 'server render reads as quiet: no hydration mismatch');
  for (const src of [panel, action].map(code)) {
    assert.doesNotMatch(src, /from "[^"]*(email|mail|resend|notif|push|outbound)[^"]*"/i, 'no email, no notification');
    assert.doesNotMatch(src, /email|sendMail|Notification\(/i, 'no email, no notification');
    assert.doesNotMatch(src, /StatusAction|setAppointmentStatus|completeWith|markNoShow|UPDATE appointments/i, 'nothing closes by itself');
  }
});

test('the ficha: «Sin cerrar» chip and «Completar y cobrar · Inasistencia» inline', () => {
  const build = r('web/lib/ficha/build.ts');
  assert.ok(build.includes('unclosed: live && ended,') && build.includes('statusLabel: live && ended ? UNCLOSED_LABEL'));
  assert.ok(r('web/components/ficha/AppointmentFicha.tsx').includes('view.notice!.completeLabel'));
});

test('Pipeline: the Reservó card says «Sin cerrar» and the summary counts it apart', () => {
  const panel = r('web/components/pipeline/PipelinePanel.tsx');
  // fase-1 D: the card's tag (saleTagOf) and a compact «N sin cerrar» chip, the amount in its ⓘ.
  assert.ok(r('web/lib/pipelineBoard.ts').includes('if (card.apptUnclosed || new Date(card.apptStartAt).getTime() <= now.getTime()) return { tone: "warn", text: "Sin cerrar" };'));
  assert.ok(panel.includes('<MetricInfo id="ventas_cita_sin_cerrar"') && panel.includes('summary.money.unclosed'));
  const repo = r('src/db/repositories/pipeline.ts');
  assert.ok(repo.includes("stage = 'booked' AND appt_unclosed IS NOT TRUE"), '«valor reservado» excludes them');
});

test('Ventas: reservas break down by NAME — Atendidas · No llegaron · Sin cerrar · Próximas (no «otros estados»)', () => {
  assert.deepEqual(SALES_BREAKDOWN.map((b) => b.label), ['Atendidas', 'No llegaron', 'Sin cerrar', 'Próximas']);
  for (const f of ['web/components/scheduling/SalesPanel.tsx', 'web/lib/salesResults.ts']) assert.doesNotMatch(code(r(f)), /Otros estados|otros estados/, f);
  const row: SalesResultRow = { key: 'k', name: 'Corte', bookings: 10, attended: 6, noShows: 1, unclosed: 2, upcoming: 1, quantity: 0, sales: null };
  assert.equal(SALES_BREAKDOWN.reduce((n, b) => n + row[b.key], 0), row.bookings, 'the parts add up to Reservas');
  const csv = salesCsv([row], 'servicios', false);
  assert.match(csv, /"Sin cerrar";"Próximas"/);
  assert.match(csv, /"Corte";"10";"6";"1";"2";"1"/);
});
