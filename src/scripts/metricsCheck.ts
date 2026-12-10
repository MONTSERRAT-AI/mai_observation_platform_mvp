/**
 * data-2 — the READ-ONLY metrics check (docs/data/metrics.md §4). Recomputes one client's month two
 * ways — through the metrics module the screens use, and through independent SQL written from the
 * dictionary's prose (no shared fragment) — and checks the invariants and the bridges.
 *
 *   DATABASE_URL=… npx tsx src/scripts/metricsCheck.ts --tenant <uuid> --client <uuid> --period 2026-11
 *
 * Safety: the session is opened with default_transaction_read_only=on (PGOPTIONS) and the script
 * refuses to run unless the server confirms it. Only aggregates are printed (no names, no phones).
 * Exit code 1 when any check fails.
 */
process.env.PGOPTIONS = `${process.env.PGOPTIONS ?? ''} -c default_transaction_read_only=on`.trim();

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const tenantId = args.get('tenant');
const clientId = args.get('client');
if (!tenantId || !clientId) {
  console.error('usage: metricsCheck --tenant <uuid> --client <uuid> [--period YYYY-MM] [--now ISO]');
  process.exit(2);
}

const { query, pool } = await import('../db/client.js');
const m = await import('../db/repositories/metrics.js');
const { resolveMetricsPeriod } = await import('../metrics/period.js');
const { AUTOMATION_ORIGINS } = await import('../metrics/sql.js');
// saas-3.2: the automation universe as a SQL list (both bot values + the booking page).
const AUTO_IN = `(${AUTOMATION_ORIGINS.map((v) => `'${v}'`).join(', ')})`;
const { getValueDashboardContext, loadValueDashboard } = await import('../db/repositories/valueDashboard.js');
const { valuePeriodOf } = await import('../analytics/valueDashboardModel.js');
const { loadRecountInput, recountConversations } = await import('../metrics/conversationRecount.js');

const ro = await query<{ default_transaction_read_only: string }>('SHOW default_transaction_read_only');
if (ro.rows[0]?.default_transaction_read_only !== 'on') {
  console.error('refusing: the session is not read-only');
  process.exit(3);
}

const now = args.get('now') ? new Date(args.get('now')!) : new Date();
const tz =
  (await query<{ timezone: string }>(`SELECT timezone FROM sites WHERE tenant_id = $1 AND client_id = $2 ORDER BY created_at, id LIMIT 1`, [tenantId, clientId])).rows[0]?.timezone ??
  'America/Bogota';
const period = resolveMetricsPeriod({ period: args.get('period') ?? 'last_month' }, now, tz);
const w = period.window!;

/* ── independent SQL: written from the dictionary, no module fragment ─────────────────────────── */
const TEST_APPT = `COALESCE(
  upper(btrim(c.name)) = 'TEST'
  OR EXISTS (SELECT 1 FROM attribution_touches t JOIN ads d ON d.id = t.ad_id
              WHERE t.id = COALESCE((SELECT o.origin_touch_id FROM opportunities o WHERE o.id = a.opportunity_id), c.first_touch_id) AND d.is_test), false)`;
const ind = (
  await query<Record<string, string>>(
    `SELECT count(*) FILTER (WHERE a.status <> 'cancelled' AND a.start_at >= $3 AND a.start_at < $4) AS citas,
            count(*) FILTER (WHERE a.status = 'completed' AND a.start_at >= $3 AND a.start_at < $4) AS atendidas,
            count(*) FILTER (WHERE a.status = 'no_show' AND a.start_at >= $3 AND a.start_at < $4) AS no_llegaron,
            count(*) FILTER (WHERE a.status IN ('scheduled','confirmed') AND a.service_end_at <= $5 AND a.start_at >= $3 AND a.start_at < $4) AS sin_cerrar,
            count(*) FILTER (WHERE a.status IN ('scheduled','confirmed') AND a.service_end_at > $5 AND a.start_at >= $3 AND a.start_at < $4) AS proximas,
            COALESCE(SUM((SELECT SUM(p.total) FROM payments p WHERE p.appointment_id = a.id AND p.voided_at IS NULL)) FILTER (WHERE a.start_at >= $3 AND a.start_at < $4), 0) AS cobrado_total,
            COALESCE(SUM((SELECT SUM(l.line_total) FROM payments p JOIN payment_lines l ON l.payment_id = p.id AND l.kind = 'service' WHERE p.appointment_id = a.id AND p.voided_at IS NULL)) FILTER (WHERE a.start_at >= $3 AND a.start_at < $4), 0) AS cobrado_servicios,
            COALESCE(SUM((SELECT SUM(p.total) FROM payments p WHERE p.appointment_id = a.id AND p.voided_at IS NULL)) FILTER (WHERE a.start_at >= $3 AND a.start_at < $4 AND a.origin IN ${AUTO_IN}), 0) AS valor_automatizacion,
            count(*) FILTER (WHERE a.created_at >= $3 AND a.created_at < $4 AND a.origin IN ${AUTO_IN}) AS reservas_automatizacion,
            COALESCE(SUM(a.price_snapshot) FILTER (WHERE a.created_at >= $3 AND a.created_at < $4 AND a.origin IN ${AUTO_IN} AND a.status IN ('scheduled','confirmed') AND a.service_end_at > $5), 0) AS reservado_despues
       FROM appointments a LEFT JOIN contacts c ON c.id = a.contact_id
      WHERE a.tenant_id = $1 AND a.client_id = $2 AND NOT ${TEST_APPT}`,
    [tenantId, clientId, w.fromIso, w.toIso, now.toISOString()],
  )
).rows[0];
const indCohort = (
  await query<Record<string, string>>(
    `SELECT count(*) AS ventas,
            COALESCE(SUM((SELECT SUM(p.total) FROM appointments ap JOIN payments p ON p.appointment_id = ap.id AND p.voided_at IS NULL WHERE ap.opportunity_id = o.id)), 0) AS cobrado_cohorte,
            COALESCE(SUM((SELECT SUM(p.total) FROM appointments ap JOIN payments p ON p.appointment_id = ap.id AND p.voided_at IS NULL WHERE ap.opportunity_id = o.id)) FILTER (WHERE o.stage = 'paid' AND o.status <> 'lost'), 0) AS cobrado_pago
       FROM opportunities o JOIN contacts c ON c.id = o.contact_id
      WHERE o.tenant_id = $1 AND o.client_id = $2 AND COALESCE(o.lead_at, o.created_at) >= $3 AND COALESCE(o.lead_at, o.created_at) < $4
        AND upper(btrim(c.name)) IS DISTINCT FROM 'TEST'
        AND NOT EXISTS (SELECT 1 FROM attribution_touches t JOIN ads d ON d.id = t.ad_id WHERE t.id = COALESCE(o.origin_touch_id, c.first_touch_id) AND d.is_test)`,
    [tenantId, clientId, w.fromIso, w.toIso],
  )
).rows[0];

/* ── the module (what the screens read) ───────────────────────────────────────────────────────── */
const total = await m.appointmentTotals(tenantId, clientId, w, now, { basis: 'start' });
const byService = m.sumOutcomes(await m.appointmentOutcomes(tenantId, clientId, w, now, { basis: 'start', groupBy: ['service'] }));
const byStaff = m.sumOutcomes(await m.appointmentOutcomes(tenantId, clientId, w, now, { basis: 'start', groupBy: ['staff'] }));
const auto = await m.appointmentTotals(tenantId, clientId, w, now, { basis: 'start', origins: AUTOMATION_ORIGINS });
const autoCreated = await m.appointmentTotals(tenantId, clientId, w, now, { basis: 'created', origins: AUTOMATION_ORIGINS });
const cohort = await m.cohortMoney(tenantId, clientId, w);
const money = await m.moneyBridge(tenantId, clientId, w);
const count = await m.countBridge(tenantId, clientId, w);
const res = m.bridgeResiduals(money, count);

/* ── conversations (§2.4): the screen's payload vs the independent recount ──────────────────── */
const ctx = await getValueDashboardContext(tenantId, clientId);
if (!ctx) {
  console.error('unknown client');
  process.exit(2);
}
const screen = (await loadValueDashboard(ctx, valuePeriodOf(period), now)).conversations;
const rc = recountConversations(await loadRecountInput(query, { tenantId, clientId, fromIso: w.fromIso, toIso: w.toIso, now }));
const k = screen.classes;
const tu = screen.turns;
const convRows: Array<[string, number | null, number | null]> = [
  ['Conversaciones', k.conIntervencionHumana + k.u2CitaBot + k.enCurso + k.u1RespondidaPorBot + k.conTurnosSinRespuesta, rc.conversaciones],
  ['Sin intervención humana', k.u2CitaBot + k.enCurso + k.u1RespondidaPorBot + k.conTurnosSinRespuesta, rc.conversaciones - rc.conIntervencion],
  ['Con intervención del equipo', k.conIntervencionHumana, rc.conIntervencion],
  ['Con reserva del bot', k.u2CitaBot + k.conIntervencionHumanaYCitaBot, rc.citaBot + rc.conIntervencionYCita],
  ['  · con intervención', k.conIntervencionHumanaYCitaBot, rc.conIntervencionYCita],
  ['Respondidas por el bot', k.u1RespondidaPorBot, rc.respondidasBot],
  ['  · en curso (conversaciones)', k.enCurso, rc.enCursoConv],
  ['  · con turnos sin respuesta o tardíos', k.conTurnosSinRespuesta, rc.conTurnosSinRespuesta],
  ['Turnos del cliente', tu.turnos, rc.turnos],
  ['  · respondidos por el bot', tu.respondidosPorBot, rc.bot],
  ['Respondidos por una persona', tu.respondidosPorPersona, rc.persona],
  ['Respuestas tardías', tu.respuestaTardia, rc.tardia],
  ['Turnos sin respuesta', tu.sinRespuestaObservable, rc.sinRespuesta],
  ['Turnos en curso', tu.enCurso, rc.enCurso],
  ['Primera respuesta del bot · mediana (s)', tu.medianaBotS, rc.medianaBotS],
  ['Primera respuesta del bot · p90 (s)', tu.p90BotS, rc.p90BotS],
];

const rows: Array<[string, number, number]> = [
  ['Citas (por fecha de la cita, sin canceladas)', total.booked, Number(ind.citas)],
  ['Atendidas', total.attended, Number(ind.atendidas)],
  ['No llegaron', total.no_show, Number(ind.no_llegaron)],
  ['Sin cerrar', total.unclosed, Number(ind.sin_cerrar)],
  ['Próximas', total.upcoming, Number(ind.proximas)],
  ['Cobrado total de las citas', total.collected_total, Number(ind.cobrado_total)],
  ['Cobrado en servicios', total.collected_services, Number(ind.cobrado_servicios)],
  ['Valor generado por la automatización', auto.collected_total, Number(ind.valor_automatizacion)],
  ['Reservas creadas por automatización', autoCreated.with_cancelled, Number(ind.reservas_automatizacion)],
  ['Reservado para después', autoCreated.upcoming_list_price, Number(ind.reservado_despues)],
  ['Ventas que entraron', cohort.sales, Number(indCohort.ventas)],
  ['Cobrado de las ventas que entraron', cohort.collected, Number(indCohort.cobrado_cohorte)],

];
const invariants: Array<[string, number]> = [
  ['turnos − (bot + persona + tardías + sin respuesta + en curso)', tu.turnos - (tu.respondidosPorBot + tu.respondidosPorPersona + tu.respuestaTardia + tu.sinRespuestaObservable + tu.enCurso)],
  ['citas − (atendidas + no llegaron + sin cerrar + próximas)', total.booked - (total.attended + total.no_show + total.unclosed + total.upcoming)],
  ['Σ por servicio − total (cobrado)', byService.collected_total - total.collected_total],
  ['Σ por servicio − total (citas)', byService.booked - total.booked],
  ['Σ por profesional − total (cobrado)', byStaff.collected_total - total.collected_total],
  ['Σ por profesional − total (citas)', byStaff.booked - total.booked],
  ['Puente Ventas ↔ Pipeline (residuo)', res.ventasPipeline],
  ['Puente Ventas ↔ Valor (residuo)', res.ventasValor],
  ['Puente citas ↔ reservas creadas (residuo)', res.citasReservas],
  ['Cobrado de las ventas que entraron: puente − módulo', money.cohortCollected - cohort.collected],
];

const fmt = (n: number) => n.toLocaleString('de-DE');
let failed = false;
console.log(`# Metrics check · ${period.label} (${w.rangeLabel}, ${tz}) · now ${now.toISOString()}\n`);
console.log('| Métrica | Módulo | Independiente | ¿Coincide? |\n|---|---:|---:|---|');
for (const [label, a, b] of rows) {
  const ok = a === b;
  failed ||= !ok;
  console.log(`| ${label} | ${fmt(a)} | ${fmt(b)} | ${ok ? '✅' : '❌'} |`);
}
const same = (a: number | null, b: number | null) => (a === null || b === null ? a === b : Math.abs(a - b) < 1e-6);
const show = (n: number | null) => (n === null ? '—' : Number.isInteger(n) ? fmt(n) : n.toLocaleString('de-DE', { maximumFractionDigits: 1 }));
console.log('\n## Conversaciones (Valor de la automatización, §2.4)\n\n| Métrica | Pantalla | Recuento independiente | ¿Coincide? |\n|---|---:|---:|---|');
for (const [label, a, b] of convRows) {
  const ok = same(a, b);
  failed ||= !ok;
  console.log(`| ${label} | ${show(a)} | ${show(b)} | ${ok ? '✅' : '❌'} |`);
}
console.log('\n| Invariante | Valor | ¿0? |\n|---|---:|---|');
for (const [label, v] of invariants) {
  failed ||= v !== 0;
  console.log(`| ${label} | ${fmt(v)} | ${v === 0 ? '✅' : '❌'} |`);
}
console.log(`\n## Puente de dinero (Ventas → Pipeline)\n
| Término | Monto |\n|---|---:|
| Cobrado de las citas del periodo (todas las fuentes) | ${fmt(money.byDate)} |
| − citas sin venta | −${fmt(money.noSale)} |
| − citas de ventas que entraron en otro periodo | −${fmt(money.otherCohort)} |
| + cobros de ventas del periodo en citas de otro periodo | +${fmt(money.cohortOutsideWindow)} |
| = Cobrado de las ventas que entraron (Pipeline, Campañas) | ${fmt(money.cohortCollected)} |
| (de ellas, en ventas que hoy no están en Pagó) | ${fmt(money.cohortNotInPaid)} |
| Residuo | ${fmt(res.ventasPipeline)} |

## Puente de dinero (Ventas → Valor de la automatización)\n
| Término | Monto |\n|---|---:|
| Cobrado de las citas del periodo | ${fmt(money.byDate)} |
| − citas creadas por el equipo (agenda, sin cita previa) | −${fmt(money.team)} |
| = Valor generado por la automatización | ${fmt(money.automation)} |
| Residuo | ${fmt(res.ventasValor)} |

## Puente de conteo (citas → reservas creadas por automatización)\n
| Término | Citas |\n|---|---:|
| Citas del periodo (sin canceladas, todas las fuentes) | ${fmt(count.citas)} |
| − creadas por el equipo | −${fmt(count.team)} |
| − del bot o la página creadas en otro periodo | −${fmt(count.automationCreatedOutside)} |
| + del bot o la página creadas en el periodo con fecha fuera de él | +${fmt(count.automationDatedOutside)} |
| + del bot o la página creadas en el periodo y canceladas | +${fmt(count.automationCancelled)} |
| = Reservas creadas por automatización | ${fmt(count.reservasCreadas)} |
| Residuo | ${fmt(res.citasReservas)} |`);

await pool.end();
process.exit(failed ? 1 : 0);
