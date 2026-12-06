/**
 * fase-5 A — the READ-ONLY check of Ocupación (docs/data/metrics.md, `ocupacion`). For one client and
 * one period it reads the occupancy the screens read (`occupancyDays`: the rollup, completed from the
 * source) and checks it against independent counts:
 *   - completeness: every professional who takes bookings has every day of the period (from the day
 *     their profile was created); no day is unavailable;
 *   - freshness: every stored day = the same day recomputed now from the source (schedule engine +
 *     appointments), so the rollup is not stale;
 *   - booked + outside-hours minutes = the service minutes of the professional's non-cancelled,
 *     non-test appointments, recounted in plain SQL from the appointments (no shared fragment);
 *   - Σ days = the period (per professional and for the site); site = Σ professionals;
 *   - «Mi rendimiento» (performanceReads, team mode) reads the same minutes per professional.
 *
 *   DATABASE_URL=… npx tsx src/scripts/occupancyCheck.ts --tenant <uuid> --client <uuid> --period 2026-11
 *
 * Safety: default_transaction_read_only=on, refused unless the server confirms it; nothing is written
 * (the source computation only reads). Prints only aggregates; professionals are «P1», «P2» (no
 * names). Exit 1 when any check fails.
 */
process.env.PGOPTIONS = `${process.env.PGOPTIONS ?? ''} -c default_transaction_read_only=on`.trim();
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const tenantId = args.get('tenant');
const clientId = args.get('client');
if (!tenantId || !clientId) {
  console.error('usage: occupancyCheck --tenant <uuid> --client <uuid> [--period YYYY-MM | this_month | …] [--now ISO]');
  process.exit(2);
}
const { query, pool } = await import('../db/client.js');
const { occupancyDays, sumOccupancyByStaff } = await import('../db/repositories/scheduling/occupancyReads.js');
const { computeStaffDays, enumerateLocalDays, localDayKey } = await import('../occupancy/compute.js');
const { performanceReads } = await import('../db/repositories/performance.js');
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

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const h = (min: number) => `${Math.round(min / 6) / 10} h`;
const pct = (b: number, a: number) => (a > 0 ? `${Math.round((b / a) * 100)} %` : '—');

/* ── what the screens read ───────────────────────────────────────────────────────────────────── */
const read = await occupancyDays(tenantId, clientId, w.fromDay, w.toDay);
const totals = sumOccupancyByStaff(read.rows);
const alias = new Map(totals.map((t, i) => [t.staff_id, `P${i + 1}`]));
console.log(`Ocupación ${period.label} (${w.fromDay} … ${w.toDay}), ${totals.length} profesionales`);
console.log(`  días guardados ${read.rows.filter((r) => r.source === 'stored').length} · calculados desde la fuente ${read.rows.filter((r) => r.source === 'computed').length} · no disponibles ${read.unavailable.length}`);

/* ── completeness ────────────────────────────────────────────────────────────────────────────── */
check('ningún día no disponible', read.unavailable.length === 0, `${read.unavailable.length}`);
const targets = (
  await query<{ staff_id: string; site_id: string; timezone: string; created_at: Date }>(
    `SELECT st.id AS staff_id, st.site_id, si.timezone, st.created_at FROM staff st JOIN sites si ON si.id = st.site_id
      WHERE st.tenant_id = $1 AND si.client_id = $2 AND st.active AND st.takes_bookings AND si.active`,
    [tenantId, clientId],
  )
).rows;
const have = new Set(read.rows.map((r) => `${r.staff_id}|${r.day}`));
let holes = 0;
for (const t of targets) {
  const first = localDayKey(t.created_at, t.timezone);
  for (const d of enumerateLocalDays(first > w.fromDay ? first : w.fromDay, w.toDay, t.timezone)) if (!have.has(`${t.staff_id}|${d}`)) holes++;
}
check('cada profesional que recibe reservas tiene cada día del periodo', holes === 0, `${holes} huecos`);
const dupes = read.rows.length - have.size;
check('ningún día contado dos veces', dupes === 0, `${dupes}`);

/* ── freshness: stored = recomputed now ──────────────────────────────────────────────────────── */
let stale = 0;
let compared = 0;
for (const t of targets) {
  const mine = read.rows.filter((r) => r.staff_id === t.staff_id && r.source === 'stored' && r.site_id === t.site_id);
  if (!mine.length) continue;
  const fresh = await computeStaffDays(tenantId, clientId, t.site_id, t.staff_id, mine.map((r) => r.day));
  for (const r of mine) {
    const f = fresh?.get(r.day);
    compared++;
    if (!f || f.availableMin !== r.available_min || f.bookedMin !== r.booked_min) stale++;
  }
}
check('cada día guardado = el mismo día recalculado ahora desde la fuente', stale === 0, `${stale} de ${compared} distintos`);

/* ── independent: service minutes from the appointments ──────────────────────────────────────── */
const IS_TEST = `COALESCE(
  upper(btrim(c.name)) = 'TEST'
  OR EXISTS (SELECT 1 FROM attribution_touches t JOIN ads d ON d.id = t.ad_id
              WHERE t.id = COALESCE((SELECT o.origin_touch_id FROM opportunities o WHERE o.id = a.opportunity_id), c.first_touch_id) AND d.is_test), false)`;
const service = new Map(
  (
    await query<{ staff_id: string; service_min: string }>(
      `SELECT a.staff_id, SUM(EXTRACT(EPOCH FROM (a.service_end_at - a.start_at)) / 60) AS service_min
         FROM appointments a LEFT JOIN contacts c ON c.id = a.contact_id
        WHERE a.tenant_id = $1 AND a.client_id = $2 AND a.start_at >= $3 AND a.start_at < $4
          AND a.status <> 'cancelled' AND NOT ${IS_TEST}
        GROUP BY a.staff_id`,
      [tenantId, clientId, w.fromIso, w.toIso],
    )
  ).rows.map((r) => [r.staff_id, Math.round(Number(r.service_min))]),
);
for (const t of totals) {
  const sql = service.get(t.staff_id) ?? 0;
  const mod = t.booked_min + t.outside_hours_min;
  check(`${alias.get(t.staff_id)} minutos con citas + fuera de horario = minutos de servicio de sus citas (SQL)`, Math.abs(sql - mod) <= 1, `${mod} vs ${sql}`);
}
const uncounted = [...service.keys()].filter((id) => !alias.has(id));
check('ninguna cita no cancelada queda fuera (de un profesional sin horario ni filas)', uncounted.length === 0, `${uncounted.length} profesionales`);

/* ── invariants ──────────────────────────────────────────────────────────────────────────────── */
const site = { a: totals.reduce((n, t) => n + t.available_min, 0), b: totals.reduce((n, t) => n + t.booked_min, 0) };
const byDay = new Map<string, { a: number; b: number }>();
for (const r of read.rows) {
  const d = byDay.get(r.day) ?? { a: 0, b: 0 };
  d.a += r.available_min;
  d.b += r.booked_min;
  byDay.set(r.day, d);
}
const daySum = [...byDay.values()].reduce((n, d) => ({ a: n.a + d.a, b: n.b + d.b }), { a: 0, b: 0 });
check('Σ días = el periodo (sede)', daySum.a === site.a && daySum.b === site.b, `${daySum.b}/${daySum.a} vs ${site.b}/${site.a}`);
check('el calendario tiene cada día del periodo', byDay.size === w.days, `${byDay.size} de ${w.days}`);

/* ── «Mi rendimiento» reads the same minutes ─────────────────────────────────────────────────── */
if (totals.length) {
  const perf = await performanceReads({
    tenantId,
    clientId,
    now,
    tz,
    window: { fromIso: w.fromIso, toIso: w.toIso, fromDay: w.fromDay, toDay: w.toDay },
    compare: null,
    staffId: totals[0].staff_id,
    team: true,
  });
  const team = new Map(perf.team!.occupancy.map((o) => [o.staff_id, o]));
  for (const t of totals) {
    const p = team.get(t.staff_id);
    check(`${alias.get(t.staff_id)} Rendimiento = Ocupación`, !!p && p.booked_min === t.booked_min && p.available_min === t.available_min, p ? `${p.booked_min}/${p.available_min} vs ${t.booked_min}/${t.available_min}` : 'sin fila');
  }
}

/* ── the figures ─────────────────────────────────────────────────────────────────────────────── */
console.log(`\n  Sede: ${pct(site.b, site.a)} · ${h(site.b)} de ${h(site.a)}`);
for (const t of [...totals].sort((x, y) => y.booked_min / (y.available_min || 1) - x.booked_min / (x.available_min || 1))) {
  console.log(`  ${alias.get(t.staff_id)}: ${pct(t.booked_min, t.available_min)} · ${h(t.booked_min)} de ${h(t.available_min)} (fuera de horario ${h(t.outside_hours_min)})`);
}
const closed = [...byDay.values()].filter((d) => d.a === 0).length;
console.log(`  días cerrados ${closed} · días con horario ${byDay.size - closed}`);
console.log(failures ? `\n${failures} comprobación(es) fallaron` : '\nTodo cuadra');
await pool.end();
process.exit(failures ? 1 : 0);
