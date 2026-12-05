/**
 * fase-4 — the READ-ONLY check of the professional's dashboard (docs/data/metrics.md §2.5).
 * For one client and one month, recomputes each professional's figures two ways — through the
 * module the screen reads (performanceReads + src/metrics/performance.ts) and through independent
 * SQL written from the dictionary's prose (no shared fragment) — and checks the invariants:
 *   - cobrado en servicios, atendidas, citas cobradas, ticket = the independent count;
 *   - Σ per service = Σ per day = Σ per week = the professional's total;
 *   - occupancy minutes = the rollup's raw sums, and booked + outside-hours minutes = the service
 *     minutes of his non-cancelled, non-test appointments (recounted from the appointments);
 *   - Σ per professional = the business total = an independent business count.
 *
 *   DATABASE_URL=… npx tsx src/scripts/performanceCheck.ts --tenant <uuid> --client <uuid> --period 2026-11 [--staff <id>,<id>]
 *
 * Without --staff: the two professionals with the most attended appointments in the month.
 * Safety: default_transaction_read_only=on, refused unless the server confirms it. Prints only
 * aggregates; professionals are «P1», «P2» (no names). Exit 1 when any check fails.
 */
process.env.PGOPTIONS = `${process.env.PGOPTIONS ?? ''} -c default_transaction_read_only=on`.trim();
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const tenantId = args.get('tenant');
const clientId = args.get('client');
if (!tenantId || !clientId) {
  console.error('usage: performanceCheck --tenant <uuid> --client <uuid> [--period YYYY-MM] [--staff id,id] [--now ISO]');
  process.exit(2);
}
const { query, pool } = await import('../db/client.js');
const { performanceReads } = await import('../db/repositories/performance.js');
const perf = await import('../metrics/performance.js');
const { resolveMetricsPeriod } = await import('../metrics/period.js');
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
const c = period.compare!;
const win = (x: typeof w) => ({ fromIso: x.fromIso, toIso: x.toIso, fromDay: x.fromDay, toDay: x.toDay });

/* ── independent SQL: from the dictionary's prose, no module fragment ─────────────────────────── */
const IS_TEST = `COALESCE(
  upper(btrim(c.name)) = 'TEST'
  OR EXISTS (SELECT 1 FROM attribution_touches t JOIN ads d ON d.id = t.ad_id
              WHERE t.id = COALESCE((SELECT o.origin_touch_id FROM opportunities o WHERE o.id = a.opportunity_id), c.first_touch_id) AND d.is_test), false)`;
const SERVICE_MONEY = `(SELECT SUM(l.line_total) FROM payments p JOIN payment_lines l ON l.payment_id = p.id AND l.kind = 'service'
                        WHERE p.appointment_id = a.id AND p.voided_at IS NULL AND p.status = 'recorded')`;
interface Ind { staff_id: string; cobrado: string; atendidas: string; cobradas: string; service_min: string }
const independent = async (staffId: string | null) =>
  (
    await query<Ind>(
      `SELECT COALESCE($5::uuid, '00000000-0000-0000-0000-000000000000') AS staff_id,
              COALESCE(SUM(${SERVICE_MONEY}), 0) AS cobrado,
              count(*) FILTER (WHERE a.status = 'completed') AS atendidas,
              count(*) FILTER (WHERE ${SERVICE_MONEY} IS NOT NULL) AS cobradas,
              COALESCE(SUM(EXTRACT(EPOCH FROM (a.service_end_at - a.start_at)) / 60) FILTER (WHERE a.status <> 'cancelled'), 0) AS service_min
         FROM appointments a LEFT JOIN contacts c ON c.id = a.contact_id
        WHERE a.tenant_id = $1 AND a.client_id = $2 AND a.start_at >= $3 AND a.start_at < $4
          AND ($5::uuid IS NULL OR a.staff_id = $5) AND NOT ${IS_TEST}`,
      [tenantId, clientId, w.fromIso, w.toIso, staffId],
    )
  ).rows[0];
const rawOcc = async (staffId: string) =>
  (
    await query<{ available: string; booked: string; outside: string }>(
      `SELECT COALESCE(SUM(available_min),0) AS available, COALESCE(SUM(booked_min),0) AS booked, COALESCE(SUM(outside_hours_min),0) AS outside
         FROM staff_day_occupancy WHERE tenant_id = $1 AND client_id = $2 AND staff_id = $3 AND day >= $4 AND day <= $5`,
      [tenantId, clientId, staffId, w.fromDay, w.toDay],
    )
  ).rows[0];

let staffIds = (args.get('staff') ?? '').split(',').filter(Boolean);
if (staffIds.length === 0) {
  staffIds = (
    await query<{ staff_id: string }>(
      `SELECT a.staff_id FROM appointments a WHERE a.tenant_id = $1 AND a.client_id = $2 AND a.status = 'completed' AND a.start_at >= $3 AND a.start_at < $4
        GROUP BY a.staff_id ORDER BY count(*) DESC, a.staff_id LIMIT 2`,
      [tenantId, clientId, w.fromIso, w.toIso],
    )
  ).rows.map((r) => r.staff_id);
}

let failures = 0;
const check = (label: string, module: number, ind: number) => {
  const ok = Math.abs(module - ind) < 0.005;
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: módulo ${module} · independiente ${ind}`);
};

console.log(`Periodo ${w.label} (${w.fromDay} … ${w.toDay}), zona ${tz}`);
for (const [i, staffId] of staffIds.entries()) {
  const P = `P${i + 1}`;
  const r = await performanceReads({ tenantId, clientId, now, tz, window: win(w), compare: win(c), staffId, team: false });
  const t = perf.performanceTotals(r.current, r.occupancy);
  const ind = await independent(staffId);
  const occ = await rawOcc(staffId);
  check(`${P} cobrado en servicios`, t.cobrado, Number(ind.cobrado));
  check(`${P} atendidas`, t.atendidas, Number(ind.atendidas));
  check(`${P} citas cobradas`, t.paidVisits, Number(ind.cobradas));
  check(`${P} ticket promedio`, t.ticket ?? 0, Number(ind.cobradas) ? Number(ind.cobrado) / Number(ind.cobradas) : 0);
  check(`${P} minutos de horario`, t.availableMin, Number(occ.available));
  check(`${P} minutos con citas`, t.bookedMin, Number(occ.booked));
  check(`${P} minutos con citas + fuera de horario = minutos de servicio de sus citas`, Number(occ.booked) + Number(occ.outside), Math.round(Number(ind.service_min)));
  const services = perf.performanceServiceRows(r.services);
  const days = perf.performanceDayBuckets(r.days, w.fromDay, w.toDay);
  const weeks = perf.performanceWeekBuckets(days);
  for (const [name, list] of [['servicio', services], ['día', days], ['semana', weeks]] as const) {
    check(`${P} Σ cobrado por ${name} = total`, list.reduce((n, x) => n + x.cobrado, 0), t.cobrado);
    check(`${P} Σ atendidas por ${name} = total`, list.reduce((n, x) => n + x.atendidas, 0), t.atendidas);
  }
  console.log(`     ${P}: ocupación ${t.ocupacion ?? '—'} % · ${services.length} servicios · r.team = ${r.team === null ? 'null (no lee a nadie más)' : 'LEÍDO'}`);
  if (r.team !== null) failures++;
}

const anyStaff = staffIds[0];
if (anyStaff) {
  const r = await performanceReads({ tenantId, clientId, now, tz, window: win(w), compare: null, staffId: anyStaff, team: true });
  const ids = [...new Set([...r.team!.outcomes.map((o) => o.staff_id!), ...r.team!.occupancy.map((o) => o.staff_id)])];
  const team = perf.performanceTeam(ids.map((id) => ({ id, name: id })), r.team!.outcomes, r.team!.occupancy);
  const biz = await independent(null);
  check('Equipo Σ cobrado por profesional = negocio (independiente)', team.total.cobrado, Number(biz.cobrado));
  check('Equipo Σ atendidas por profesional = negocio (independiente)', team.total.atendidas, Number(biz.atendidas));
  check('Equipo Σ citas cobradas = negocio (independiente)', team.total.paidVisits, Number(biz.cobradas));
  console.log(`     Equipo: ${team.rows.length} profesionales · ocupación ${team.total.ocupacion ?? '—'} %`);
}
console.log(failures ? `${failures} comprobaciones fallaron` : 'Todo cuadra');
await pool.end();
process.exit(failures ? 1 : 0);
