import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { query } from '../../src/db/client.js';
import { issueToken } from '../../src/db/repositories/handoffTokens.js';
import { setClientModuleEnabled } from '../../src/db/repositories/clientModules.js';
import { localWallClockToUtc, utcToZonedParts } from '../../src/scheduling/timezone.js';
import { OPEN_9_18, seedWorkflow, type Scenario } from './fixtures.js';
import { captureTenant, diffTenant, normalizeDiff, type NormalizedDiff } from './tenantEffects.js';
import { addDays, localToday, upcomingWeekday, WED } from './clock.js';

/**
 * saas-3.1 — harness for the CONTRACT (characterization) tests of the 12 machine routes behind the
 * bot's 13 tools. Written and committed BEFORE the route logic moved to src/tools, passing on the old
 * code; they must keep passing UNCHANGED after the move.
 *
 * Each call goes through the REAL Next route handler (in-process, react-server conditions) and
 * records, in a committed snapshot:
 *   - the HTTP status and content type;
 *   - the exact JSON body, KEY ORDER INCLUDED (compared as an ordered string, so a reordered key
 *     is a failure — n8n hands that text to the model);
 *   - EVERY database effect: all rows of every tenant-scoped table before and after, diffed
 *     (tenantEffects.ts, the saas-2.3 harness).
 *
 * Values that depend on the run are rendered as stable tokens, identically in the body and in the
 * effects, so the snapshot is exact everywhere else:
 *   - ids → `<name>` (seeded rows) or `<table#n@callN>` (rows a call created); other uuids
 *     (public references) → `<unlabeled-uuid>`;
 *   - days → `<today>` / `<T-n>` (on or before today) or `<D+n>` (relative to D0, the first
 *     Wednesday at least 7 days ahead — always a working day, always in the future);
 *   - instants → `<D+n HH:MM[:SS] fmt>` in Bogotá wall clock, or `<now>` for "now" timestamps;
 *   - spoken date labels («miércoles, 16 de diciembre», and the outbound «miércoles 16 de diciembre»)
 *     → `<label:D+n>`, computed here with Intl
 *     directly (NOT with the code under test, so a format change still fails).
 * A day strictly between today and D0 would make a snapshot depend on the weekday the suite runs,
 * so the harness refuses it loudly instead of rendering it.
 *
 * The process runs in UTC (utcProcess.ts), like production and CI.
 */

export const TZ = 'America/Bogota';
export const WF = 'wf-main'; // one tenant per test: a fixed ref keeps snapshots stable
export const ALL_CAPS = ['handoff', 'scheduling.read', 'scheduling.write', 'crm.read', 'crm.write', 'pipeline.write'] as const;
export const WA = '573001234567'; // the sender's wa_id (synthetic)
export const WA_E164 = '+573001234567';
export const BSUID = 'CO.1234567890123456'; // a synthetic BSUID (user_id without phone)

export interface ToolCtx {
  s: Scenario;
  connectionId: string;
  token: string;
  tokenId: string;
  labels: Record<string, string>;
  /** Exact strings replaced in every text value (emails of seeded members, …). */
  textLabels: Record<string, string>;
  calls: number;
  /** D0 (YYYY-MM-DD, Bogotá): the first Wednesday ≥ 7 days ahead. */
  d0: string;
  today: string;
}

/** n fresh uuids in ascending order. Several outputs order rows BY ID (the explanation's staff,
 *  "Staff who do: …"); production ids are fixed, so to keep a snapshot stable the ids are handed
 *  out in the same order as the names. */
export function sortedIds(n: number): string[] {
  return Array.from({ length: n }, () => randomUUID()).sort();
}

/** Like fixtures.seedScenario (same site, staff, services and hours), with ids in name order. */
async function seedToolScenario(): Promise<Scenario> {
  const tenantId = randomUUID();
  await query(`INSERT INTO tenants (id, name) VALUES ($1, $2)`, [tenantId, `Test Tenant ${tenantId.slice(0, 8)}`]);
  const mkClient = async (name: string, isDefault: boolean): Promise<string> =>
    (await query<{ id: string }>(`INSERT INTO clients (tenant_id, name, is_default) VALUES ($1, $2, $3) RETURNING id`, [tenantId, name, isDefault])).rows[0].id;
  const defaultClientId = await mkClient('Unassigned', true);
  const clientId = await mkClient('Business A', false);
  const otherClientId = await mkClient('Business B', false);
  const slug = `shop-${tenantId.slice(0, 8)}`;
  const siteId = (await query<{ id: string }>(
    `INSERT INTO sites (tenant_id, client_id, slug, name, timezone, opening_hours, scheduling_config)
       VALUES ($1, $2, $3, 'Test Barbershop', 'America/Bogota', $4,
         '{"slot_interval_min":30,"min_notice_min":0,"booking_horizon_days":365,"default_buffer_before_min":0,"default_buffer_after_min":0}'::jsonb)
     RETURNING id`,
    [tenantId, clientId, slug, JSON.stringify(OPEN_9_18)],
  )).rows[0].id;
  const [staffA, staffB] = sortedIds(2);
  for (const [id, name] of [[staffA, 'Ana'], [staffB, 'Beto']]) {
    await query(`INSERT INTO staff (id, tenant_id, site_id, name, working_hours) VALUES ($1, $2, $3, $4, '{}'::jsonb)`, [id, tenantId, siteId, name]);
  }
  const [serviceHaircut, serviceBeard, serviceColor] = sortedIds(3);
  for (const [id, name, dur, price] of [[serviceHaircut, 'Haircut', 60, 30], [serviceBeard, 'Beard trim', 30, 15], [serviceColor, 'Color', 90, 80]] as const) {
    await query(`INSERT INTO services (id, tenant_id, client_id, name, duration_min, price) VALUES ($1, $2, $3, $4, $5, $6)`, [id, tenantId, clientId, name, dur, price]);
    await query(`INSERT INTO site_services (tenant_id, site_id, service_id) VALUES ($1, $2, $3)`, [tenantId, siteId, id]);
  }
  for (const svc of [serviceHaircut, serviceBeard]) {
    for (const st of [staffA, staffB]) await query(`INSERT INTO staff_services (tenant_id, staff_id, service_id) VALUES ($1, $2, $3)`, [tenantId, st, svc]);
  }
  await query(`INSERT INTO staff_services (tenant_id, staff_id, service_id) VALUES ($1, $2, $3)`, [tenantId, staffA, serviceColor]);
  return { tenantId, defaultClientId, clientId, otherClientId, siteId, siteSlug: slug, staffA, staffB, serviceHaircut, serviceBeard, serviceColor };
}

export async function setupTools(opts: { scheduling?: boolean; crm?: boolean; inbox?: boolean } = {}): Promise<ToolCtx> {
  const s = await seedToolScenario();
  const mods: Array<'scheduling' | 'crm' | 'inbox'> = [];
  if (opts.scheduling ?? true) mods.push('scheduling');
  if (opts.crm ?? true) mods.push('crm');
  if (opts.inbox ?? true) mods.push('inbox');
  for (const m of mods) {
    for (const c of [s.clientId, s.otherClientId]) await setClientModuleEnabled({ tenantId: s.tenantId, clientId: c, moduleKey: m, enabled: true });
  }
  const { connectionId } = await seedWorkflow(s.tenantId, s.clientId, WF);
  const issued = await issueToken(s.tenantId, connectionId, [...ALL_CAPS]);
  const wf = await query<{ id: string }>(`SELECT id FROM workflows WHERE tenant_id=$1 AND n8n_workflow_id=$2`, [s.tenantId, WF]);
  return {
    s, connectionId, token: issued.rawToken, tokenId: issued.row.id, calls: 0,
    d0: upcomingWeekday(WED, 7), today: localToday(),
    textLabels: {},
    labels: {
      [s.tenantId]: 'tenant', [s.clientId]: 'client', [s.otherClientId]: 'otherClient', [s.defaultClientId]: 'defaultClient',
      [s.siteId]: 'site', [s.staffA]: 'staffA', [s.staffB]: 'staffB', [connectionId]: 'connection',
      [issued.row.id]: 'token', [wf.rows[0].id]: 'workflow',
      [s.serviceHaircut]: 'svcHaircut', [s.serviceBeard]: 'svcBeard', [s.serviceColor]: 'svcColor',
    },
  };
}

/** A Bogotá wall-clock instant on D0+offset. */
export const at = (c: ToolCtx, dayOffset: number, hhmm: string): Date => localWallClockToUtc(`${addDays(c.d0, dayOffset)}T${hhmm}`, TZ);
export const day = (c: ToolCtx, dayOffset: number): string => addDays(c.d0, dayOffset);

// ── routes ────────────────────────────────────────────────────────────────────────────────────

const ROUTES = {
  services: { path: '/api/scheduling/v1/services', mod: '../../web/app/api/scheduling/v1/services/route.js' },
  staff: { path: '/api/scheduling/v1/staff', mod: '../../web/app/api/scheduling/v1/staff/route.js' },
  staffStatus: { path: '/api/scheduling/v1/staff/status', mod: '../../web/app/api/scheduling/v1/staff/status/route.js' },
  availability: { path: '/api/scheduling/v1/availability', mod: '../../web/app/api/scheduling/v1/availability/route.js' },
  appointments: { path: '/api/scheduling/v1/appointments', mod: '../../web/app/api/scheduling/v1/appointments/route.js' },
  cancel: { path: '/api/scheduling/v1/appointments/:id/cancel', mod: '../../web/app/api/scheduling/v1/appointments/[id]/cancel/route.js' },
  reschedule: { path: '/api/scheduling/v1/appointments/:id/reschedule', mod: '../../web/app/api/scheduling/v1/appointments/[id]/reschedule/route.js' },
  // saas-3.4-0: the reminder's «Confirmo» button (n8n's «Confirmar cita (recordatorio)»), not one of the 13 tools
  confirm: { path: '/api/scheduling/v1/appointments/:id/confirm', mod: '../../web/app/api/scheduling/v1/appointments/[id]/confirm/route.js' },
  lookup: { path: '/api/crm/v1/contacts/lookup', mod: '../../web/app/api/crm/v1/contacts/lookup/route.js' },
  upsert: { path: '/api/crm/v1/contacts/upsert', mod: '../../web/app/api/crm/v1/contacts/upsert/route.js' },
  qualify: { path: '/api/crm/v1/opportunities/qualify', mod: '../../web/app/api/crm/v1/opportunities/qualify/route.js' },
  escalations: { path: '/api/handoff/v1/escalations', mod: '../../web/app/api/handoff/v1/escalations/route.js' },
  // setup only: the inbound push n8n makes before the agent runs (not one of the 13 tools)
  messages: { path: '/api/handoff/v1/messages', mod: '../../web/app/api/handoff/v1/messages/route.js' },
} as const;
export type RouteName = keyof typeof ROUTES;

type Handler = (req: Request, ctx?: { params: Promise<{ id: string }> }) => Promise<Response>;
const modCache = new Map<string, Record<string, Handler>>();
async function handler(route: RouteName, method: 'GET' | 'POST'): Promise<Handler> {
  const spec = ROUTES[route].mod;
  let m = modCache.get(spec);
  if (!m) {
    m = (await import(new URL(spec, import.meta.url).href)) as Record<string, Handler>;
    modCache.set(spec, m);
  }
  const h = m[method];
  assert.ok(h, `${route} has no ${method} handler`);
  return h;
}

export interface CallOpts {
  method?: 'GET' | 'POST';
  /** Query string: pairs keep their order (repeated keys allowed). */
  query?: Array<[string, string]> | Record<string, string>;
  body?: unknown;
  /** Raw body text (overrides `body`). */
  raw?: string;
  /** Path id for cancel/reschedule (a uuid or `by-time`) and confirm (a uuid). */
  id?: string;
  /** Authorization header: undefined → the full-capability token; null → none. */
  auth?: string | null;
  /** X-Workflow-Ref: undefined → WF (scheduling/crm routes only); null → none. */
  workflowRef?: string | null;
  headers?: Record<string, string>;
}

export interface CallResult {
  status: number;
  contentType: string | null;
  json: any;
  text: string;
  effects: NormalizedDiff;
}

const NEEDS_WF_HEADER: ReadonlySet<RouteName> = new Set(['services', 'staff', 'staffStatus', 'availability', 'appointments', 'cancel', 'reschedule', 'confirm', 'lookup', 'upsert', 'qualify']);

function buildRequest(c: ToolCtx, route: RouteName, o: CallOpts): Request {
  const method = o.method ?? (o.body !== undefined || o.raw !== undefined ? 'POST' : 'GET');
  const qs = new URLSearchParams(Array.isArray(o.query) ? o.query : Object.entries(o.query ?? {}));
  const path = ROUTES[route].path.replace(':id', encodeURIComponent(o.id ?? ''));
  const headers: Record<string, string> = {};
  const auth = o.auth === undefined ? `Bearer ${c.token}` : o.auth;
  if (auth !== null) headers.Authorization = auth;
  const wf = o.workflowRef === undefined ? (NEEDS_WF_HEADER.has(route) ? WF : null) : o.workflowRef;
  if (wf !== null) headers['x-workflow-ref'] = wf;
  if (method === 'POST') headers['content-type'] = 'application/json';
  Object.assign(headers, o.headers ?? {});
  const body = method === 'POST' ? (o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body))) : undefined;
  return new Request(`http://t${path}${qs.size ? `?${qs}` : ''}`, { method, headers, body });
}

/** Call a route WITHOUT capturing effects (setup steps). */
export async function raw(c: ToolCtx, route: RouteName, o: CallOpts = {}): Promise<{ status: number; json: any }> {
  const req = buildRequest(c, route, o);
  const h = await handler(route, req.method as 'GET' | 'POST');
  const res = await h(req, o.id !== undefined ? { params: Promise.resolve({ id: o.id }) } : undefined);
  return { status: res.status, json: await res.json() };
}

/** Call a route and capture its status, body and every database effect. */
export async function call(c: ToolCtx, route: RouteName, o: CallOpts = {}): Promise<CallResult> {
  const since = new Date(Date.now() - 1000);
  const before = await captureTenant(c.s.tenantId);
  labelExisting(c, before);
  const req = buildRequest(c, route, o);
  const h = await handler(route, req.method as 'GET' | 'POST');
  const res = await h(req, o.id !== undefined ? { params: Promise.resolve({ id: o.id }) } : undefined);
  const text = await res.text();
  const n = ++c.calls;
  const effects = normalizeDiff(diffTenant(before, await captureTenant(c.s.tenantId)), {
    labels: c.labels, since,
    onNewId: (id, label) => { c.labels[id] = `${label}@call${n}`; },
    instant: (d, col) => { try { return instantToken(c, d, since); } catch (e) { throw new Error(`${(e as Error).message} [column ${col}]`); } },
    // scheduling_events.seq is a GLOBAL bigserial: its value depends on what ran before
    text: (s, col) => (col === 'seq' && /^\d+$/.test(s) ? '<seq>' : normText(c, s, since)),
    // a first CRM upsert writes phone + email identities microseconds apart (see contentOrder)
    contentOrder: (table) => table === 'contact_identities',
  });
  return { status: res.status, contentType: res.headers.get('content-type'), json: JSON.parse(text), text, effects };
}

/** Give every not-yet-named row that exists BEFORE a call a stable name (`table~n`, in creation
 *  order, ties by content), so a call that updates a setup row names it deterministically. */
function labelExisting(c: ToolCtx, cap: Awaited<ReturnType<typeof captureTenant>>): void {
  const key = (r: Record<string, unknown>): string =>
    Object.keys(r).sort().filter((k) => k !== 'id' && !k.endsWith('_id') && !(r[k] instanceof Date)).map((k) => `${k}=${JSON.stringify(r[k])}`).join('|');
  const known = lowerLabels(c);
  for (const [table, { pk, rows: rs }] of cap) {
    if (pk.length !== 1) continue;
    const list = [...rs.values()].filter((r) => r[pk[0]] != null && !(String(r[pk[0]]).toLowerCase() in known));
    list.sort((a, b) => {
      const ta = a.created_at instanceof Date ? a.created_at.getTime() : 0;
      const tb = b.created_at instanceof Date ? b.created_at.getTime() : 0;
      return ta - tb || key(a).localeCompare(key(b));
    });
    let n = Object.values(c.labels).filter((v) => v.startsWith(`${table}~`)).length;
    for (const r of list) c.labels[String(r[pk[0]])] = `${table}~${++n}`;
  }
}
const lowerLabels = (c: ToolCtx): Record<string, true> => Object.fromEntries(Object.keys(c.labels).map((k) => [k.toLowerCase(), true]));

// ── normalization ─────────────────────────────────────────────────────────────────────────────

const pad = (n: number): string => String(n).padStart(2, '0');
const dayDiff = (a: string, b: string): number => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** `today` / `T-n` (on or before today) or `D+n` (relative to D0). */
export function dayRef(c: ToolCtx, d: string): string {
  if (d <= c.today) {
    const k = dayDiff(c.today, d);
    return k === 0 ? 'today' : `T${k}`;
  }
  const k = dayDiff(c.d0, d);
  if (k < 0) throw new Error(`a day between today and D0 (${d}) reached a contract snapshot — it would depend on the weekday the suite runs; make the test relative to D0`);
  return `D+${k}`;
}
export const dayToken = (c: ToolCtx, d: string): string => `<${dayRef(c, d)}>`;

function instantToken(c: ToolCtx, d: Date, since: Date, suffix = ''): string {
  // A DATE column: node-pg parses it at process-local midnight, and the process runs in UTC.
  if (!suffix && d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0) {
    return `<date ${dayRef(c, d.toISOString().slice(0, 10))}>`;
  }
  if (d.getTime() >= since.getTime() - 1000 && d.getTime() <= Date.now() + 120_000) return '<now>';
  // written by this test's own setup, seconds before the call (e.g. the old updated_at of a row)
  if (d.getTime() > Date.now() - 15 * 60_000 && d.getTime() < since.getTime() - 1000) return '<earlier>';
  const p = utcToZonedParts(d, TZ);
  const local = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  const sec = d.getUTCSeconds(); // Bogotá's offset is whole hours: seconds are zone-independent
  const clock = `${pad(p.hour)}:${pad(p.minute)}${sec || d.getUTCMilliseconds() ? `:${pad(sec)}.${String(d.getUTCMilliseconds()).padStart(3, '0')}` : ''}`;
  return `<${dayRef(c, local)} ${clock}${suffix ? ` ${suffix}` : ''}>`;
}

const LABEL_LOCALES = ['es-CO', 'en-US'];
const labelCache = new Map<string, Array<[string, string]>>();
/** Spoken date labels for every day in [today-60, D0+60], longest first. Intl directly. */
function dateLabels(c: ToolCtx): Array<[string, string]> {
  const key = `${c.today}|${c.d0}`;
  let out = labelCache.get(key);
  if (out) return out;
  out = [];
  for (let k = -60; k <= dayDiff(c.today, c.d0) + 60; k++) {
    const d = addDays(c.today, k);
    if (d > c.today && d < c.d0) continue;
    const noon = localWallClockToUtc(`${d}T12:00`, TZ);
    for (const loc of LABEL_LOCALES) {
      const l = new Intl.DateTimeFormat(loc, { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' }).format(noon);
      out.push([l, `<label:${dayRef(c, d)}>`]);
      // The outbound form has no comma («miércoles 16 de diciembre»). Without it that literal day
      // froze into the snapshot and the suite failed as soon as D0 moved to the next Wednesday.
      if (loc === 'es-CO') out.push([l.replace(', ', ' '), `<label:${dayRef(c, d)}>`]);
    }
  }
  out.sort((a, b) => b[0].length - a[0].length);
  labelCache.set(key, out);
  return out;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_INSTANT_RE = /\b(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})?/g;
const ISO_DAY_RE = /\b(\d{4}-\d{2}-\d{2})\b/g;

function normText(c: ToolCtx, s: string, since: Date): string {
  let out = s;
  for (const [from, to] of Object.entries(c.textLabels)) out = out.split(from).join(to);
  out = out.replace(ISO_INSTANT_RE, (m, _y, _mo, _d, _h, _mi, sec, frac, zone) => {
    const t = Date.parse(zone ? m : `${m}Z`);
    if (Number.isNaN(t) || !zone) return m; // a zone-less local wall clock is left as-is (rare)
    const fmt = `${sec !== undefined ? 'ss' : 'mm'}${frac ?? ''}${zone}`;
    return instantToken(c, new Date(t), since, fmt);
  });
  out = out.replace(ISO_DAY_RE, (m) => dayToken(c, m));
  for (const [from, to] of dateLabels(c)) if (out.includes(from)) out = out.split(from).join(to);
  return out;
}

/** Normalize a response body: ids, days, instants and labels → tokens. KEY ORDER IS KEPT. */
export function normBody(c: ToolCtx, v: unknown, since: Date = new Date(Date.now() - 60_000)): unknown {
  if (v === null || typeof v !== 'object') {
    if (typeof v !== 'string') return v;
    const labelled = v.replace(UUID_RE, (m) => {
      const name = c.labels[m] ?? Object.entries(c.labels).find(([k]) => k.toLowerCase() === m.toLowerCase())?.[1];
      return name ? `<${name}>` : '<unlabeled-uuid>';
    });
    return normText(c, labelled, since);
  }
  if (Array.isArray(v)) return v.map((x) => normBody(c, x, since));
  const o: Record<string, unknown> = {};
  // keys too (has_availability is keyed by day); order kept
  for (const k of Object.keys(v as Record<string, unknown>)) o[normBody(c, k, since) as string] = normBody(c, (v as Record<string, unknown>)[k], since);
  return o;
}

// ── snapshots ─────────────────────────────────────────────────────────────────────────────────

/**
 * Committed snapshots, keyed by test name. Compare by default; write with CONTRACT_SNAPSHOT_UPDATE=1.
 * A missing entry FAILS (never silently recorded in CI). The body is compared as an ORDERED string
 * (JSON.stringify keeps insertion order on both sides), the effects structurally.
 */
export class ToolSnapshots {
  private data: Record<string, unknown>;
  private dirty = false;
  private seen = new Set<string>();
  constructor(private readonly file: string) {
    this.data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  }
  private get updating(): boolean { return process.env.CONTRACT_SNAPSHOT_UPDATE === '1'; }
  /** `bodyTransform` (rare, explained at the call site) rewrites a part of the normalized body that
   *  depends on random ids — e.g. a list ordered by id — before it is compared. */
  record(c: ToolCtx, name: string, r: CallResult, extra: Record<string, unknown> = {}, bodyTransform?: (b: any) => any): void {
    assert.ok(!this.seen.has(name), `duplicate snapshot name "${name}"`);
    this.seen.add(name);
    // Response.json() output is compact JSON: the text IS JSON.stringify of the parsed body.
    assert.equal(r.text, JSON.stringify(r.json), 'the body is compact JSON');
    const body = normBody(c, r.json);
    const value = JSON.parse(JSON.stringify({ status: r.status, contentType: r.contentType, body: bodyTransform ? bodyTransform(body) : body, effects: r.effects, ...extra }));
    if (this.updating) { this.data[name] = value; this.dirty = true; return; }
    assert.ok(name in this.data, `no committed snapshot for "${name}" (run once with CONTRACT_SNAPSHOT_UPDATE=1 and review it)`);
    const expected = this.data[name] as { body: unknown };
    assert.deepStrictEqual(value, expected, `"${name}" differs from the committed snapshot`);
    assert.equal(JSON.stringify(value.body), JSON.stringify(expected.body), `"${name}": same body but a different KEY ORDER`);
  }
  save(): void {
    if (!this.dirty) return;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(this.data).sort()) sorted[k] = this.data[k];
    writeFileSync(this.file, JSON.stringify(sorted, null, 2) + '\n');
  }
}

// ── the auth/scope matrix every machine route shares ─────────────────────────────────────────

export const UNAUTHORIZED = { error: { code: 'unauthorized', message: 'Invalid or missing credentials.' } };

/**
 * The refusals every scheduling/CRM machine route makes BEFORE its own logic, each pinned with
 * "nothing written": no token, a token without the route's capability, missing X-Workflow-Ref,
 * a workflow of another connection, the module off, and a workflow of the default client.
 */
export interface AuthCase {
  name: string;
  prepare: (c: ToolCtx) => Promise<CallOpts>;
}

export function authCases(capability: string, module: 'scheduling' | 'crm' | null): AuthCase[] {
  const others = ALL_CAPS.filter((x) => x !== capability);
  const cases: AuthCase[] = [
    { name: 'no Authorization header → 401', prepare: async () => ({ auth: null }) },
    { name: 'unknown bearer token → 401', prepare: async () => ({ auth: 'Bearer hk_not-a-real-token' }) },
    {
      name: `token without ${capability} → the same 401`,
      prepare: async (c) => {
        const t = await issueToken(c.s.tenantId, c.connectionId, [...others]);
        c.labels[t.row.id] = 'tokenWithoutCapability';
        return { auth: `Bearer ${t.rawToken}` };
      },
    },
  ];
  if (module === null) return cases; // the handoff routes take workflow_ref in the body
  cases.push(
    { name: 'missing X-Workflow-Ref → 400', prepare: async () => ({ workflowRef: null }) },
    { name: 'unknown workflow ref → 404', prepare: async () => ({ workflowRef: 'wf-unknown' }) },
    {
      name: 'workflow of another connection → 404',
      prepare: async (c) => {
        const other = await seedWorkflow(c.s.tenantId, c.s.clientId, 'wf-other-conn');
        c.labels[other.connectionId] = 'otherConnection';
        const w = await query<{ id: string }>(`SELECT id FROM workflows WHERE tenant_id=$1 AND n8n_workflow_id='wf-other-conn'`, [c.s.tenantId]);
        c.labels[w.rows[0].id] = 'otherWorkflow';
        return { workflowRef: 'wf-other-conn' };
      },
    },
    {
      name: `${module} module disabled → 403`,
      prepare: async (c) => {
        await setClientModuleEnabled({ tenantId: c.s.tenantId, clientId: c.s.clientId, moduleKey: module, enabled: false });
        return {};
      },
    },
    {
      name: 'workflow on the default client → 403',
      prepare: async (c) => {
        await seedWorkflow(c.s.tenantId, c.s.defaultClientId, 'wf-default', c.connectionId);
        const w = await query<{ id: string }>(`SELECT id FROM workflows WHERE tenant_id=$1 AND n8n_workflow_id='wf-default'`, [c.s.tenantId]);
        c.labels[w.rows[0].id] = 'defaultWorkflow';
        return { workflowRef: 'wf-default' };
      },
    },
  );
  return cases;
}

export const one = async <T = any>(sql: string, params: unknown[]): Promise<T> => (await query(sql, params)).rows[0] as T;
export const rows = async <T = any>(sql: string, params: unknown[]): Promise<T[]> => (await query(sql, params)).rows as T[];

/** The identities n8n derives from the webhook (whatsappIdentity): phone when wa_id is a phone,
 *  else the BSUID as an external identity. */
export function n8nIdentities(ref: string): Array<{ kind: 'phone' | 'external'; value: string; label: string }> {
  return /^\+?[1-9]\d{7,14}$/.test(ref)
    ? [{ kind: 'phone', value: ref, label: 'whatsapp' }]
    : [{ kind: 'external', value: ref, label: 'whatsapp_bsuid' }];
}

/** Setup: the customer's inbound message, pushed exactly like n8n's «① Push message + gate»;
 *  with `profileName`, also n8n's «CRM - sincronizar perfil WhatsApp» upsert. */
export async function pushInbound(c: ToolCtx, opts: { ref?: string; wamid: string; text?: string; profileName?: string }): Promise<{ conversationId: string; contactId: string | null }> {
  const ref = opts.ref ?? WA;
  const r = await raw(c, 'messages', {
    body: {
      workflow_ref: WF, conversation_ref: ref, sender: 'user', text: opts.text ?? 'hola, quiero una cita', content_type: 'text',
      external_message_id: opts.wamid, identity_label: 'whatsapp', identities: n8nIdentities(ref),
    },
  });
  assert.ok(r.status === 201 || r.status === 200, JSON.stringify(r.json));
  if (opts.profileName) {
    const isPhone = /^\+?[1-9]\d{7,14}$/.test(ref);
    const u = await raw(c, 'upsert', { body: { ...(isPhone ? { phone: ref } : { external_id: ref }), name: opts.profileName, source_label: 'whatsapp', identities: n8nIdentities(ref) } });
    assert.equal(u.status, 200, JSON.stringify(u.json));
  }
  const conv = await one<{ id: string; contact_id: string | null }>(`SELECT id, contact_id FROM conversations WHERE id = $1`, [r.json.conversation.id]);
  c.labels[conv.id] ??= `conversation:${ref}`;
  if (conv.contact_id) c.labels[conv.contact_id] ??= `contact:${ref}`;
  if (r.json.message_id) c.labels[r.json.message_id] ??= `message:${opts.wamid}`;
  return { conversationId: conv.id, contactId: conv.contact_id };
}
