import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BOT_VALUE, BOT_VALUES, BOT_VALUES_SQL, LEGACY_BOT_VALUE, botValueSql, isBotValue } from '../../src/scheduling/botValues.ts';
import { AUTOMATION_ORIGINS, originGroupSql } from '../../src/metrics/sql.ts';

/**
 * saas-3.2 guard — the bot is recorded as 'n8n' (history) or 'bot' (the engine, 3.4), and every reader
 * treats the two as ONE bot origin/actor through src/scheduling/botValues.ts. This fails if code
 * filters, compares, groups or labels by 'n8n' alone, which would make a report lose the engine's rows.
 *
 *  1. A quoted 'n8n' literal may appear only in botValues.ts and in the files where it names n8n THE
 *     SYSTEM (the assistant switch n8n/shadow/mai, URL kinds of the entry watcher, the n8n cost pool).
 *  2. Everywhere (allowlisted files included), no comparison / SQL filter / CASE / IN-list / label map
 *     keyed by 'n8n' without 'bot'.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCAN = ['src', 'web', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', '.next', 'tests', 'test', 'public', 'fonts']);
const EXT = /\.(ts|tsx|mjs|js|sql)$/;

/** Files where 'n8n' names n8n the system, never the bot as an origin/actor. Rule 2 still applies. */
const SYSTEM_N8N_FILES = new Set([
  'src/scheduling/botValues.ts',
  'src/assistant/mode.ts',
  'src/assistant/types.ts',
  'src/assistant/switch.ts',
  'src/assistant/bridge.ts',
  'web/components/whatsapp/AssistantSwitchCard.tsx',
  'web/app/api/handoff/v1/mode/route.ts',
  'web/app/api/handoff/v1/messages/route.ts',
  'scripts/saas/assistant-mode-check.sql',
  // generated from the live dashboard SQL (src/scripts/c1DashboardParitySql.ts): its 'n8n' is botValueSql()'s own output
  'scripts/saas/c1-dashboard-parity-check.sql',
  'src/watcher/entryWatcher.ts',
  'src/saas/testNumberOverride.ts',
  'src/db/repositories/nativeAssistantUsage.ts',
  'src/analytics/nativeAssistantCostRecords.ts',
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(`${dir}/${e.name}`, out);
    } else if (EXT.test(e.name) && !/\.test\.(ts|tsx|mjs)$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(`${dir}/${e.name}`);
  }
  return out;
}

const QUOTED_N8N = /['"`]n8n['"`]/;

/** The shapes of "the bot = 'n8n'" (rule 2). Each returns a reason, or null. */
function botFilterViolations(src: string): string[] {
  const out: string[] = [];
  const lines = src.split('\n');
  lines.forEach((line, i) => {
    const at = `line ${i + 1}: ${line.trim().slice(0, 140)}`;
    // TS / SQL comparison of a value with 'n8n' (=, ==, ===, !=, !==, <>), either side.
    if (/(={1,3}|!==?|<>)\s*['"`]n8n['"`]/.test(line) || /['"`]n8n['"`]\s*(={1,3}|!==?|<>)/.test(line)) {
      if (/\b(origin|actor|actor_type|actorType|created_by_type|createdByType|channel|source)\b/i.test(line)) out.push(`comparison with 'n8n' — ${at}`);
    }
    // SQL CASE … WHEN 'n8n'
    if (/\bWHEN\s+'n8n'/i.test(line)) out.push(`CASE WHEN 'n8n' — ${at}`);
    // An IN (...) / ANY list or TS array that holds 'n8n' but not 'bot'
    for (const m of line.matchAll(/(\(|\[)([^()[\]]*['"`]n8n['"`][^()[\]]*)(\)|\])/g)) {
      const inner = m[2];
      if (!/['"`]bot['"`]/.test(inner) && /['"`](public|internal|walk_in|agent|system)['"`]/.test(inner)) out.push(`list with 'n8n' and no 'bot' — ${at}`);
    }
    // A label/route map keyed by n8n next to the other origin/actor keys (±4 lines)
    if (/(^|[\s{,])n8n\s*:/.test(line)) {
      const win = lines.slice(Math.max(0, i - 4), i + 5).join('\n');
      if (/(^|[\s{,])(public|agent|walk_in|internal)\s*:/.test(win)) out.push(`map keyed by n8n beside origin/actor keys — ${at}`);
    }
  });
  return out;
}

test('the bot values: both mean the bot, nothing else does', () => {
  assert.deepEqual([...BOT_VALUES], ['n8n', 'bot']);
  assert.equal(LEGACY_BOT_VALUE, 'n8n');
  assert.equal(BOT_VALUE, 'bot');
  for (const v of BOT_VALUES) assert.equal(isBotValue(v), true, v);
  for (const v of ['public', 'internal', 'walk_in', 'agent', 'system', '', null, undefined, 'N8N', 'Bot']) assert.equal(isBotValue(v as string), false, String(v));
  assert.equal(BOT_VALUES_SQL, "('n8n', 'bot')");
  assert.equal(botValueSql('a.origin'), "a.origin IN ('n8n', 'bot')");
  assert.deepEqual([...AUTOMATION_ORIGINS].sort(), ['bot', 'n8n', 'public']);
  assert.equal(originGroupSql('a.origin'), "CASE WHEN a.origin IN ('n8n', 'bot') THEN 'bot' ELSE a.origin END");
});

test("the guard's own rules catch the shapes the readers had before saas-3.2", () => {
  const before = [
    "WHERE a.tenant_id = $1 AND a.origin = 'n8n' AND a.created_at >= $3",
    "  if (actorType === 'n8n') return { kind: 'bot' };",
    "  if (origin === 'n8n') return 'n8n';",
    "`CASE a.origin WHEN 'n8n' THEN 'whatsapp' WHEN 'public' THEN 'pagina_reservas' ELSE 'presencial' END`",
    "export const AUTOMATION_ORIGINS = ['n8n', 'public'] as const;",
    "AND a.origin IN ('n8n','public')",
    "AND e.actor_type = 'n8n'",
    'export const BOOKED_VIA: Record<string, string> = {\n  public: "Reserva en línea",\n  n8n: "Agente de reservas",\n};',
    'const ACTIVITY_ACTOR = {\n  agent: "team",\n  public: "public",\n  n8n: "agent",\n};',
  ];
  for (const s of before) assert.ok(botFilterViolations(s).length > 0, `not caught: ${s}`);
  const after = [
    "WHERE a.tenant_id = $1 AND ${botValueSql('a.origin')} AND a.created_at >= $3",
    '  if (isBotValue(actorType)) return { kind: \'bot\' };',
    "export const AUTOMATION_ORIGINS = [...BOT_VALUES, 'public'] as const;",
    "AND a.origin IN ('n8n','bot','public')",
    "const MODE_TONE = { n8n: \"muted\", shadow: \"warn\", mai: \"success\" };", // the assistant switch, not an origin
    "if (to === 'n8n') return [];", // the assistant switch target
  ];
  for (const s of after) assert.deepEqual(botFilterViolations(s), [], s);
});

test("no code filters, compares, groups or labels the bot by 'n8n' alone", () => {
  const files = SCAN.flatMap((d) => walk(`${ROOT}${d}`));
  assert.ok(files.length > 500, 'the scan reaches the code');
  const literal: string[] = [];
  const filters: string[] = [];
  for (const f of files) {
    const rel = f.slice(ROOT.length);
    const src = readFileSync(f, 'utf8');
    if (!/n8n/.test(src)) continue;
    if (!SYSTEM_N8N_FILES.has(rel) && QUOTED_N8N.test(src)) {
      src.split('\n').forEach((l, i) => { if (QUOTED_N8N.test(l)) literal.push(`${rel}:${i + 1}: ${l.trim().slice(0, 140)}`); });
    }
    if (rel !== 'src/scheduling/botValues.ts') for (const v of botFilterViolations(src)) filters.push(`${rel} ${v}`);
  }
  assert.deepEqual(literal, [], "a quoted 'n8n' outside src/scheduling/botValues.ts: use isBotValue()/botValueSql() (or, if it names n8n the SYSTEM, add the file to SYSTEM_N8N_FILES with a reason)");
  assert.deepEqual(filters, [], "the bot filtered by 'n8n' alone: treat 'n8n' and 'bot' as one (src/scheduling/botValues.ts)");
});

test('every SYSTEM_N8N_FILES entry still exists and still needs the exemption', () => {
  for (const rel of SYSTEM_N8N_FILES) {
    const src = readFileSync(`${ROOT}${rel}`, 'utf8');
    assert.match(src, QUOTED_N8N, `${rel} no longer has a quoted 'n8n': remove it from SYSTEM_N8N_FILES`);
  }
});
