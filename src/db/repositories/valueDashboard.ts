import { query } from '../client.js';
import { countWorkflowsForClient } from './clients.js';
import { VALUE_DASHBOARD_SQL } from './valueDashboardSql.js';
import { appointmentOutcomes, type OutcomeRow } from './metrics.js';
import { AUTOMATION_ORIGINS } from '../../metrics/sql.js';
import {
  addBuckets,
  bucket,
  EMPTY_BUCKET,
  lensFromRows,
  periodDays,
  localToday,
  daysBetweenInclusive,
  formatDayEs,
  type AssumptionVersion,
  type Bucket,
  type CohortRow,
  type ConversationClasses,
  type Franja,
  type TurnStats,
  type UnitDay,
  type ValueDashboardData,
  type ValuePeriod,
} from '../../analytics/valueDashboardModel.js';

/**
 * VALUE DASHBOARD — server-side aggregation. Every number the dashboard shows is computed HERE,
 * in PostgreSQL, from the metrics module and the tagged queries in valueDashboardSql.ts; the
 * browser only receives aggregates (rows per channel × status, ≤ 92 daily points, per-workflow
 * health) — never appointment, message or execution histories.
 *
 * Isolation: every query is filtered by BOTH tenant_id and client_id (executions by an
 * explicit tenant filter too — §1). The caller (web/lib/valueDashboardAccess.ts) has already
 * checked the session may see this client's insights; these functions trust only the ids it
 * passes, never anything from the URL.
 *
 * Cost: one bounded batch. data-4 removed the evidence gate (execution ↔ message contrast and
 * manual review): the conversation metrics (Q2d, Q3) are read from the messages MAI stores and
 * always shown, with the conversation's owner from src/conversations/owner.ts.
 */

/** A turn counts as answered when its first reply arrives within this window (docs/data/metrics.md §2.4). */
export const CONVERSATION_PARAMS = { ventana: '30 minutes' } as const;

/* ------------------------------------------------------- tagged SQL runner -- */

const compiled = new Map<string, { text: string; names: string[] }>();

function compile(tag: string): { text: string; names: string[] } {
  const hit = compiled.get(tag);
  if (hit) return hit;
  const marker = `-- ${tag}\n`;
  const i = VALUE_DASHBOARD_SQL.indexOf(marker);
  if (i < 0) throw new Error(`value dashboard: unknown query ${tag}`);
  const out = bindPsqlPlaceholders(VALUE_DASHBOARD_SQL.slice(i, VALUE_DASHBOARD_SQL.indexOf(';', i) + 1));
  compiled.set(tag, out);
  return out;
}

/** :'name' placeholders → $n, in first-seen order (values are bound, never interpolated). */
export function bindPsqlPlaceholders(raw: string): { text: string; names: string[] } {
  const names: string[] = [];
  const text = raw.replace(/:'([a-z]+)'/g, (_, name: string) => {
    if (!names.includes(name)) names.push(name);
    return `$${names.indexOf(name) + 1}`;
  });
  return { text, names };
}

/** Run one tagged query with BIND parameters (the :'name' placeholders become $n). */
export async function runTagged<T extends Record<string, unknown>>(tag: string, params: Record<string, unknown>): Promise<T[]> {
  const { text, names } = compile(tag);
  const values = names.map((n) => {
    if (!(n in params)) throw new Error(`value dashboard: ${tag} needs :${n}`);
    return params[n];
  });
  return (await query<T>(text, values)).rows;
}

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/* ----------------------------------------------------------------- context -- */

export interface ValueDashboardContext {
  tenantId: string;
  clientId: string;
  clientName: string;
  sites: Array<{ id: string; name: string; timezone: string; createdAt: string }>;
  /** The primary site's timezone (first created) — period boundaries and day buckets. */
  tz: string;
  schedulingSince: string | null;
}

const FALLBACK_TZ = 'America/Bogota';

export async function getValueDashboardContext(tenantId: string, clientId: string): Promise<ValueDashboardContext | null> {
  const [client, sites] = await Promise.all([
    query<{ name: string }>(`SELECT name FROM clients WHERE tenant_id = $1 AND id = $2`, [tenantId, clientId]),
    query<{ id: string; name: string; timezone: string; created_at: Date }>(
      `SELECT id, name, timezone, created_at FROM sites WHERE tenant_id = $1 AND client_id = $2 ORDER BY created_at, id`,
      [tenantId, clientId],
    ),
  ]);
  if (client.rows.length === 0) return null;
  const list = sites.rows.map((s) => ({ id: s.id, name: s.name, timezone: s.timezone, createdAt: s.created_at.toISOString() }));
  return {
    tenantId,
    clientId,
    clientName: client.rows[0].name,
    sites: list,
    tz: list[0]?.timezone ?? FALLBACK_TZ,
    schedulingSince: list[0]?.createdAt ?? null,
  };
}

/* ------------------------------------------------------------- assumptions -- */

interface AssumptionRow {
  id: string;
  status: 'proposed' | 'confirmed';
  method_version: string;
  min_conversacion_atendida: number;
  min_conversacion_con_cita: number;
  min_agendar_manual: number;
  costo_hora: string;
  effective_from: string;
  proposed_by: string;
  proposed_at: Date;
  confirmed_by: string | null;
  confirmed_at: Date | null;
  based_on_id: string | null;
}

export async function listAssumptionVersions(tenantId: string, clientId: string): Promise<AssumptionVersion[]> {
  const r = await query<AssumptionRow>(
    `SELECT id, status, method_version, min_conversacion_atendida, min_conversacion_con_cita, min_agendar_manual,
            costo_hora, to_char(effective_from, 'YYYY-MM-DD') AS effective_from, proposed_by, proposed_at,
            confirmed_by, confirmed_at, based_on_id
       FROM value_estimate_assumptions
      WHERE tenant_id = $1 AND client_id = $2
      ORDER BY created_at DESC, id DESC
      LIMIT 100`,
    [tenantId, clientId],
  );
  return r.rows.map((x) => ({
    id: x.id,
    status: x.status,
    methodVersion: x.method_version,
    minConversacionAtendida: x.min_conversacion_atendida,
    minConversacionConCita: x.min_conversacion_con_cita,
    minAgendarManual: x.min_agendar_manual,
    costoHora: Number(x.costo_hora),
    effectiveFrom: x.effective_from,
    proposedBy: x.proposed_by,
    proposedAt: x.proposed_at.toISOString(),
    confirmedBy: x.confirmed_by,
    confirmedAt: x.confirmed_at ? x.confirmed_at.toISOString() : null,
    basedOnId: x.based_on_id,
  }));
}

async function peopleNames(ids: string[]): Promise<Record<string, string>> {
  if (ids.length === 0) return {};
  const r = await query<{ id: string; label: string }>(
    `SELECT id, coalesce(nullif(btrim(name), ''), email) AS label FROM "user" WHERE id = ANY($1::text[])`,
    [ids],
  );
  return Object.fromEntries(r.rows.map((x) => [x.id, x.label]));
}

/* ---------------------------------------------------------------- the load -- */

/*
 * data-2: the appointment figures (reservations, their states, their money) come from THE metrics
 * module (src/db/repositories/metrics.ts) — the same reads as Ventas and the Pipeline, with the one
 * test rule and the five D3 states. The validated Q4a/Q4b stay in valueDashboardSql.ts as the spec's
 * reference text; test/integration/valueDashboard.test.ts checks the module's counts against them.
 */

/** By creation date: count every reservation; value = list price (only «reservado para después» reads it). */
function createdLens(rows: OutcomeRow[]) {
  return lensFromRows(rows.map((r) => ({ canal: r.origin!, estado: r.state!, count: r.with_cancelled, withPrice: r.with_price, value: r.list_price })));
}

/** By appointment date: value = cobrado (recorded payments) + the «estimado» list price of visits
 * attended before payment tracking started. Money is always measured, so withPrice = count. */
function datedLens(rows: OutcomeRow[]) {
  return lensFromRows(
    rows.map((r) => ({
      canal: r.origin!,
      estado: r.state!,
      count: r.with_cancelled,
      withPrice: r.with_cancelled,
      value: r.collected_total + r.attended_untracked_list_price,
      estimated: r.attended_untracked_list_price,
    })),
  );
}

/** fase-1 C — «N de M citas cobradas»: the automation appointments DATED in the period that already
 * happened (the universe of «Valor generado», docs/data/metrics.md §2.2: no cancelled, no future
 * ones); how many have a recorded payment. */
function automationCharges(rows: OutcomeRow[]): { citas: number; cobradas: number } {
  const auto = rows.filter((r) => (AUTOMATION_ORIGINS as readonly string[]).includes(r.origin ?? ''));
  return { citas: auto.reduce((n, r) => n + r.attended + r.no_show + r.unclosed, 0), cobradas: auto.reduce((n, r) => n + r.charged_visits, 0) };
}

export async function loadValueDashboard(
  ctx: ValueDashboardContext,
  period: ValuePeriod,
  now: Date,
): Promise<Omit<ValueDashboardData, 'viewer' | 'canPropose' | 'canConfirm'>> {
  const { tenantId: tenant, clientId: client, tz } = ctx;
  const cur = { tenant, client, from: period.startUtc, to: period.endUtc };
  const prev = { tenant, client, from: period.prevStartUtc, to: period.startUtc };
  const nowIso = now.toISOString();
  const conv = { ...cur, now: nowIso, tz, ventana: CONVERSATION_PARAMS.ventana };

  const curW = { fromIso: period.startUtc, toIso: period.endUtc };
  const prevW = { fromIso: period.prevStartUtc, toIso: period.startUtc };
  const byState = ['origin', 'state'] as const;
  const auto = { origins: AUTOMATION_ORIGINS, tz };

  const [
    createdRows, createdPrevRows, datedRows, datedPrevRows, createdDaily, createdPrevDaily, datedDaily, q5h, q6, q7, q7s, q8w, q2d, q3, versions, workflowCount,
  ] = await Promise.all([
    appointmentOutcomes(tenant, client, curW, now, { basis: 'created', groupBy: [...byState] }),
    appointmentOutcomes(tenant, client, prevW, now, { basis: 'created', groupBy: [...byState] }),
    appointmentOutcomes(tenant, client, curW, now, { basis: 'start', groupBy: [...byState] }),
    appointmentOutcomes(tenant, client, prevW, now, { basis: 'start', groupBy: [...byState] }),
    appointmentOutcomes(tenant, client, curW, now, { basis: 'created', ...auto, groupBy: ['day', 'origin'] }),
    appointmentOutcomes(tenant, client, prevW, now, { basis: 'created', ...auto, groupBy: ['day', 'origin'] }),
    appointmentOutcomes(tenant, client, curW, now, { basis: 'start', ...auto, groupBy: ['day'] }),
    runTagged('Q5h', cur),
    runTagged('Q6', cur),
    runTagged('Q7', cur),
    runTagged('Q7s', { tenant, client, from: period.startUtc }),
    runTagged('Q8w', cur),
    runTagged('Q2d', conv),
    runTagged('Q3', conv),
    listAssumptionVersions(tenant, client),
    countWorkflowsForClient(tenant, client),
  ]);

  /* conversations (data-4: always, from the messages MAI stores) */
  const sum = (k: string) => q2d.reduce((n, r) => n + num(r[k]), 0);
  const classes: ConversationClasses = {
    conIntervencionHumana: sum('con_intervencion_humana'),
    conIntervencionHumanaYCitaBot: sum('con_intervencion_humana_y_cita_bot'),
    u2CitaBot: sum('u2_cita_bot'),
    enCurso: sum('en_curso'),
    u1RespondidaPorBot: sum('u1_respondida_por_bot'),
    conTurnosSinRespuesta: sum('con_turnos_sin_respuesta'),
  };
  const t = q3[0] ?? {};
  const turns: TurnStats = {
    turnos: num(t.turnos),
    respondidosPorBot: num(t.respondidos_por_bot),
    respondidosPorPersona: num(t.respondidos_por_persona),
    respuestaTardia: num(t.respuesta_tardia),
    sinRespuestaObservable: num(t.sin_respuesta_observable),
    enCurso: num(t.en_curso),
    medianaBotS: numOrNull(t.mediana_bot_s),
    p90BotS: numOrNull(t.p90_bot_s),
  };
  const conversations: ValueDashboardData['conversations'] = { classes, turns };

  /* daily series and countable units */
  const days = periodDays(period);
  const prevDays = periodDays({ fromDay: period.prevFromDay, days: period.prevDays });
  const byDay = new Map(days.map((d) => [d, { day: d, created: 0, reserved: EMPTY_BUCKET as Bucket, collected: EMPTY_BUCKET as Bucket }]));
  const u3 = new Map<string, number>();
  for (const r of createdDaily) {
    const day = r.day!;
    if (r.origin === 'public') u3.set(day, (u3.get(day) ?? 0) + r.with_cancelled);
    const d = byDay.get(day);
    if (!d) continue;
    d.created += r.with_cancelled;
    // «Reservado para después» of the day: the reservations made that day that have not happened yet.
    d.reserved = addBuckets(d.reserved, bucket(r.upcoming, r.upcoming_with_price, r.upcoming_list_price));
  }
  for (const r of datedDaily) {
    const d = byDay.get(r.day!);
    if (d) d.collected = bucket(r.with_cancelled, r.with_cancelled, r.collected_total + r.attended_untracked_list_price, r.attended_untracked_list_price);
  }
  const u3Prev = new Map<string, number>();
  for (const r of createdPrevDaily) if (r.origin === 'public') u3Prev.set(r.day!, (u3Prev.get(r.day!) ?? 0) + r.with_cancelled);
  // «Tiempo liberado estimado» stays page-only (ESTIMATE_COUNTS_CONVERSATIONS): U1/U2 unset.
  const units: UnitDay[] = days.map((d) => ({ day: d, u1: null, u2: null, u3: u3.get(d) ?? 0 }));
  const prevUnits: UnitDay[] = prevDays.map((d) => ({ day: d, u1: null, u2: null, u3: u3Prev.get(d) ?? 0 }));

  /* out of hours */
  const outOfHours: Record<Franja, number> = { antes_de_abrir: 0, despues_de_cerrar: 0, dia_sin_atencion: 0, en_pausa: 0, dentro: 0, sin_horario: 0 };
  for (const r of q5h) outOfHours[String(r.franja) as Franja] = num(r.reservas);

  /* bot actions on existing appointments (count only) */
  const q6m = new Map(q6.map((r) => [String(r.event_type), num(r.gestiones)]));
  const botActions = {
    rescheduled: q6m.get('appointment_rescheduled') ?? 0,
    cancelled: q6m.get('appointment_cancelled') ?? 0,
    confirmed: q6m.get('appointment_confirmed') ?? 0,
  };

  /* new-client cohort */
  const s7 = q7s[0];
  const startedAt = s7?.tracking_started_at instanceof Date ? s7.tracking_started_at.toISOString() : null;
  const tracking = startedAt
    ? {
        startedAt,
        effectiveStart: s7.inicio_efectivo instanceof Date ? s7.inicio_efectivo.toISOString() : null,
        partial: Boolean(s7.periodo_parcial),
      }
    : null;
  const cohortRows: CohortRow[] = q7
    .map((r) => ({
      origen: String(r.origen),
      clientesNuevos: num(r.clientes_nuevos),
      completadas: num(r.completadas),
      completadasSinPrecio: num(r.completadas_sin_precio),
      valor: numOrNull(r.valor_servicios_completados_en_periodo),
    }))
    .sort((a, b) => b.clientesNuevos - a.clientesNuevos);

  /* health */
  const healthWf = q8w
    .map((r) => ({ id: String(r.n8n_workflow_id), name: (r.name as string | null) ?? null, executions: num(r.ejecuciones), errors: num(r.con_error) }))
    .sort((a, b) => b.errors - a.errors || b.executions - a.executions);
  const health = {
    executions: healthWf.reduce((s, w) => s + w.executions, 0),
    errors: healthWf.reduce((s, w) => s + w.errors, 0),
    workflows: healthWf,
    usesN8n: workflowCount > 0,
  };

  /* comparison and coverage: the scheduling records start with the first site */
  const sinceDay = ctx.schedulingSince ? localToday(new Date(ctx.schedulingSince), tz) : null;
  const comparison =
    sinceDay === null
      ? { available: false, reason: 'Sin agenda configurada' }
      : sinceDay > period.prevFromDay
        ? { available: false, reason: `Sin comparación: la agenda registra citas desde el ${formatDayEs(sinceDay)}` }
        : { available: true, reason: null };
  const coverage =
    sinceDay !== null && sinceDay > period.fromDay && sinceDay <= period.toDay
      ? { coveredDays: daysBetweenInclusive(sinceDay, period.toDay), since: sinceDay }
      : null;

  const peopleIds = [...new Set(versions.flatMap((v) => [v.proposedBy, v.confirmedBy]).filter((x): x is string => !!x))];

  return {
    generatedAt: nowIso,
    tz,
    client: { id: client, name: ctx.clientName },
    sites: ctx.sites.map((s) => ({ id: s.id, name: s.name })),
    period,
    schedulingSince: ctx.schedulingSince,
    comparison,
    coverage,
    created: createdLens(createdRows),
    dated: datedLens(datedRows),
    charges: automationCharges(datedRows),
    prevCreated: createdLens(createdPrevRows),
    prevDated: datedLens(datedPrevRows),
    daily: [...byDay.values()],
    outOfHours,
    botActions,
    cohort: { tracking, rows: cohortRows },
    health,
    conversations,
    units,
    prevUnits,
    assumptions: { versions, people: await peopleNames(peopleIds) },
  };
}
