import { createCipheriv, randomBytes } from 'node:crypto';

/**
 * ops-1 §3 — SANITIZE a fresh copy of production so it can live in staging. The data-level half of
 * the two-layer defence (the code-level half is src/egress.ts); either alone must be enough, so
 * after this runs NOTHING in the copy can reach a real customer or a real external system even if
 * the kill switch were off:
 *
 *   - outbound destinations paused, URLs → https://staging.invalid/…, signing secrets replaced;
 *     every trigger disabled; queued deliveries cancelled;
 *   - handoff webhook URLs → https://staging.invalid/…, secrets replaced;
 *   - every encrypted secret (n8n API keys, OpenAI admin key, Meta tokens, channel tokens/pins,
 *     invitation tokens, encrypted sync payloads) replaced by a value encrypted with the STAGING key
 *     that authenticates nowhere (or cleared where nullable); n8n connections deactivated;
 *   - machine API keys (handoff_tokens) and meetings worker credentials revoked AND their hashes
 *     replaced, so the production bot can never authenticate against staging;
 *   - sessions, verification tokens, OAuth onboarding state and Google OAuth tokens deleted;
 *   - the native assistant disabled;
 *   - customer + staff contact points MASKED, consistently across every table (a contact's phone,
 *     its identity rows, its appointments' guest phone all get the same masked value):
 *       phones keep the country code and the last 2 digits; the middle becomes `00` + a per-copy
 *       index (the E.164 CHECK constraints forbid `*`, and no numbering plan assigns a national
 *       number starting with 00 — not even Italy's 0-prefixed landlines — so it is never dialable
 *       and never equals a real number): «+57 300 123 4567» → «+57 00 00001 67»-shaped digits;
 *       emails become c-<hash>@staging.invalid (staff: s-…, pending invitations: i-…);
 *       Meta business-scoped ids (BSUID «CO.…», also an address) and other opaque channel ids hashed.
 *   App users keep their login email and password (the team signs in as usual). Names,
 *   appointments, payments, pipeline, conversations and everything else stay identical.
 *
 * Runs inside ONE transaction the caller opens; every step is followed by a verification query that
 * must return 0 rows, and any failure throws (the caller rolls back — nothing half-sanitized).
 */

export interface SqlClient {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface SanitizeStep {
  step: string;
  rows: number;
  ok: boolean;
}

export const STAGING_INVALID_BASE = 'https://staging.invalid';

/** Same format as src/crypto.ts (aes-256-gcm, "iv:tag:ciphertext"), but with an explicit key — the
 *  STAGING key — so the copy's secrets decrypt in staging (no crashes) to values that work nowhere. */
export function encryptWithKey(keyHex: string, plaintext: string): string {
  if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) throw new Error('staging ENCRYPTION_KEY must be 64 hex chars');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

const unusable = (label: string) => `staging-unusable-${label}-${randomBytes(16).toString('hex')}`;

/** ITU country codes of length 1 and 2 (everything else is 3) — E.164 codes are prefix-free. */
const CC1 = ['1', '7'];
const CC2 = [
  '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49',
  '51', '52', '53', '54', '55', '56', '57', '58', '60', '61', '62', '63', '64', '65', '66', '81', '82', '84',
  '86', '90', '91', '92', '93', '94', '95', '98',
];

/** Every column that holds a phone-like / channel address (masked through ONE map). */
const ADDRESS_SOURCES = `
  SELECT phone_e164 AS v FROM contacts
  UNION ALL SELECT channel_user_id FROM contacts
  UNION ALL SELECT value FROM contact_identities WHERE kind IN ('phone', 'external')
  UNION ALL SELECT guest_phone FROM appointments
  UNION ALL SELECT phone FROM staff
  UNION ALL SELECT emergency_contact_phone FROM staff
  UNION ALL SELECT phone_e164 FROM user_profiles
  UNION ALL SELECT recipient_address FROM inbox_channel_conversations
  UNION ALL SELECT identity FROM inbox_channel_app_contacts
  UNION ALL SELECT unnest(allowed_recipients) FROM native_assistant_accounts`;

async function setupMaskFunctions(c: SqlClient): Promise<void> {
  await c.query(`DROP TABLE IF EXISTS pg_temp.staging_phone_map`);
  // digits → masked digits. Injective by construction: rank is unique within (cc, last2), and the
  // length pins the rank's width (see the header). Ordered by md5 so the index leaks no order.
  await c.query(`
    CREATE TEMP TABLE staging_phone_map ON COMMIT DROP AS
    WITH src AS (
      SELECT DISTINCT regexp_replace(v, '\\D', '', 'g') AS d
        FROM (${ADDRESS_SOURCES}) a
       WHERE v IS NOT NULL AND v ~ '^\\+?[0-9 ().-]+$' AND length(regexp_replace(v, '\\D', '', 'g')) BETWEEN 6 AND 15
    ), cc AS (
      SELECT d, CASE WHEN left(d, 1) = ANY($1::text[]) THEN 1 WHEN left(d, 2) = ANY($2::text[]) THEN 2 ELSE 3 END AS ccl FROM src
    ), ranked AS (
      SELECT d, ccl, left(d, ccl) AS cc, right(d, 2) AS last2,
             row_number() OVER (PARTITION BY left(d, ccl), right(d, 2), length(d) ORDER BY md5(d)) AS rk
        FROM cc
    )
    SELECT d, cc || '00' || lpad(rk::text, greatest(length(d) - ccl - 4, length(rk::text), 3 - ccl, 1), '0') || last2 AS masked
      FROM ranked`,
    [CC1, CC2],
  );
  await c.query(`CREATE UNIQUE INDEX ON pg_temp.staging_phone_map (d)`);
  const dup = await c.query(`SELECT masked FROM pg_temp.staging_phone_map GROUP BY masked HAVING count(*) > 1`);
  if (dup.rows.length) throw new Error('phone mask is not injective (bug) — aborting');

  // A channel address: phone-like → '+'? + masked digits; BSUID «CC.xxx» → «CC.STG<hash>»; other → stg-<hash>.
  await c.query(`
    CREATE OR REPLACE FUNCTION pg_temp.mask_addr(v text) RETURNS text LANGUAGE sql STABLE AS $$
      SELECT CASE
        WHEN v IS NULL THEN NULL
        WHEN v ~ '^\\+?[0-9 ().-]+$' AND length(regexp_replace(v, '\\D', '', 'g')) BETWEEN 6 AND 15 THEN
          (CASE WHEN left(v, 1) = '+' THEN '+' ELSE '' END) ||
          (SELECT masked FROM pg_temp.staging_phone_map WHERE d = regexp_replace(v, '\\D', '', 'g'))
        WHEN v ~ '^[A-Z]{2}\\.' THEN left(v, 3) || 'STG' || upper(left(md5(v), 20))
        ELSE 'stg-' || left(md5(v), 16)
      END
    $$`);
  // Phone columns under an E.164 CHECK: always '+digits'.
  await c.query(`
    CREATE OR REPLACE FUNCTION pg_temp.mask_phone(v text) RETURNS text LANGUAGE sql STABLE AS $$
      SELECT CASE WHEN v IS NULL THEN NULL
        WHEN length(regexp_replace(v, '\\D', '', 'g')) BETWEEN 6 AND 15 AND v ~ '^\\+?[0-9 ().-]+$'
          THEN '+' || (SELECT masked FROM pg_temp.staging_phone_map WHERE d = regexp_replace(v, '\\D', '', 'g'))
        ELSE 'stg-' || left(md5(v), 16) END
    $$`);
  await c.query(`
    CREATE OR REPLACE FUNCTION pg_temp.mask_email(v text, prefix text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
      SELECT CASE WHEN v IS NULL OR v LIKE '%@staging.invalid' THEN v
        ELSE prefix || '-' || left(md5(lower(trim(v))), 16) || '@staging.invalid' END
    $$`);
}

/** Every secret-looking column in the schema, each handled below (the drift guard checks this list). */
export const KNOWN_SECRET_COLUMNS = [
  'outbound_destinations.secret_encrypted',
  'outbound_destinations.previous_secret_encrypted',
  'handoff_webhooks.secret_encrypted',
  'handoff_webhooks.pending_secret_encrypted', // emptied (saas-2.8)
  'n8n_connections.n8n_api_key_encrypted',
  'openai_connections.admin_key_encrypted',
  'whatsapp_meta_connections.access_token_encrypted',
  'inbox_channel_accounts.access_token_encrypted',
  'inbox_channel_accounts.registration_pin_encrypted',
  'inbox_channel_sync_events.payload_encrypted',
  'inbox_channel_pending_updates.payload_encrypted', // rows deleted
  'inbox_channel_onboarding.oauth_state_hash', // rows deleted
  'invitations.token_ciphertext',
  'invitations.token_hash',
  'handoff_tokens.token_hash',
  'worker_credentials.token_hash',
  'meeting_processing_jobs.lease_token_hash', // a short-lived lease, not a credential
];

export interface SanitizeOptions {
  /** The STAGING environment's ENCRYPTION_KEY (64 hex). Must differ from production's. */
  stagingEncryptionKey: string;
}

/** Sanitize the copy the client is connected to. Call inside a transaction; throws on any failure. */
export async function sanitizeStagingCopy(c: SqlClient, opts: SanitizeOptions): Promise<SanitizeStep[]> {
  const enc = (label: string) => encryptWithKey(opts.stagingEncryptionKey, unusable(label));
  const steps: SanitizeStep[] = [];

  // Fail closed on schema drift: a secret-looking column this module does not know about means a
  // migration added a secret we would copy verbatim. Stop and teach this file about it first.
  const unknown = (
    await c.query<{ col: string }>(
      `SELECT table_name || '.' || column_name AS col FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name ~ '(encrypted|ciphertext|token_hash|secret|state_hash)$'`,
    )
  ).rows
    .map((r) => r.col)
    .filter((col) => !KNOWN_SECRET_COLUMNS.includes(col));
  if (unknown.length) throw new Error(`unknown secret column(s) ${unknown.join(', ')} — handle them in src/staging/sanitize.ts before refreshing`);

  /** Run `apply`, then `verify` (must return 0 rows) — else throw with the step name. */
  async function step(name: string, apply: () => Promise<number>, verify: string): Promise<void> {
    const rows = await apply();
    const bad = await c.query(verify);
    if (bad.rows.length) throw new Error(`sanitize step failed verification: ${name} (${bad.rows.length} row(s) left)`);
    steps.push({ step: name, rows, ok: true });
  }
  const run = async (sql: string, params?: unknown[]) => (await c.query(sql, params)).rowCount ?? 0;
  /** Replace one encrypted column row by row (each row gets its own unusable value). */
  async function reencrypt(table: string, idCol: string, col: string, where = 'TRUE'): Promise<number> {
    const ids = await c.query<{ id: string }>(`SELECT ${idCol}::text AS id FROM ${table} WHERE ${col} IS NOT NULL AND ${where}`);
    for (const { id } of ids.rows) await c.query(`UPDATE ${table} SET ${col} = $2 WHERE ${idCol}::text = $1`, [id, enc(table)]);
    return ids.rows.length;
  }

  // ── outbound webhooks ──────────────────────────────────────────────────────
  await step(
    'Destinos de envío: pausados, URL → https://staging.invalid/…, clave de firma reemplazada',
    async () => {
      const n = await run(
        `UPDATE outbound_destinations
            SET status = 'paused', url = '${STAGING_INVALID_BASE}/outbound/' || id,
                previous_secret_encrypted = NULL, previous_secret_expires_at = NULL,
                consecutive_failures = 0, failing_since = NULL, auto_paused_at = NULL, auto_paused_reason = NULL, updated_at = now()`,
      );
      await reencrypt('outbound_destinations', 'id', 'secret_encrypted');
      return n;
    },
    `SELECT id FROM outbound_destinations WHERE status <> 'paused' OR url NOT LIKE '${STAGING_INVALID_BASE}/%' OR previous_secret_encrypted IS NOT NULL`,
  );
  await step(
    'Disparadores: todos desactivados',
    () => run(`UPDATE outbound_triggers SET enabled = false, updated_at = now() WHERE enabled`),
    `SELECT id FROM outbound_triggers WHERE enabled`,
  );
  await step(
    'Entregas en cola: canceladas',
    () =>
      run(`UPDATE outbound_deliveries SET status = 'cancelled', sending_started_at = NULL,
             last_error = 'Cancelado al copiar a entorno de pruebas.', updated_at = now()
           WHERE status IN ('pending', 'sending')`),
    `SELECT id FROM outbound_deliveries WHERE status IN ('pending', 'sending')`,
  );

  // ── handoff + integrations ─────────────────────────────────────────────────
  await step(
    'Webhooks de handoff: URL → https://staging.invalid/…, secreto reemplazado, clave preparada vaciada',
    async () => {
      const n = await run(`UPDATE handoff_webhooks SET url = '${STAGING_INVALID_BASE}/handoff/' || id,
             pending_secret_encrypted = NULL, pending_secret_created_at = NULL, updated_at = now()`);
      await reencrypt('handoff_webhooks', 'id', 'secret_encrypted');
      return n;
    },
    `SELECT id FROM handoff_webhooks WHERE url NOT LIKE '${STAGING_INVALID_BASE}/%' OR pending_secret_encrypted IS NOT NULL`,
  );
  await step(
    'Conexiones n8n: desactivadas, URL inválida, API key reemplazada (ingesta apagada)',
    async () => {
      const n = await run(`UPDATE n8n_connections SET is_active = false, n8n_base_url = '${STAGING_INVALID_BASE}/n8n/' || id, updated_at = now()`);
      await reencrypt('n8n_connections', 'id', 'n8n_api_key_encrypted');
      return n;
    },
    `SELECT id FROM n8n_connections WHERE is_active OR n8n_base_url NOT LIKE '${STAGING_INVALID_BASE}/%'`,
  );
  await step(
    'OpenAI admin key: reemplazada (sincronización apagada)',
    async () => {
      await run(`UPDATE openai_connections SET key_hint = 'staging', updated_at = now()`);
      return reencrypt('openai_connections', 'tenant_id', 'admin_key_encrypted');
    },
    `SELECT tenant_id FROM openai_connections WHERE key_hint <> 'staging'`,
  );
  await step(
    'Conexiones de plantillas de Meta: token reemplazado, marcadas inválidas',
    async () => {
      await run(`UPDATE whatsapp_meta_connections SET token_hint = 'staging', status = 'invalid',
                   last_error = 'Copia de pruebas: el token se reemplazó.', updated_at = now()`);
      return reencrypt('whatsapp_meta_connections', 'id', 'access_token_encrypted');
    },
    `SELECT id FROM whatsapp_meta_connections WHERE token_hint <> 'staging' OR status <> 'invalid'`,
  );
  await step(
    'Cuentas de canal (WhatsApp oficial): token reemplazado, PIN borrado',
    async () => {
      await run(`UPDATE inbox_channel_accounts SET registration_pin_encrypted = NULL WHERE registration_pin_encrypted IS NOT NULL`);
      // saas-2.4: the replaced token is not the one production proved can send, and its hint must
      // not show production's last four. reencrypt() writes the legacy format = key version 1.
      await run(`UPDATE inbox_channel_accounts SET token_hint = 'stag', send_verified_at = NULL,
                   token_key_version = CASE WHEN access_token_encrypted IS NULL THEN NULL ELSE 1 END
                 WHERE token_hint IS NOT NULL OR send_verified_at IS NOT NULL OR token_key_version IS NOT NULL`);
      return reencrypt('inbox_channel_accounts', 'id', 'access_token_encrypted');
    },
    `SELECT id FROM inbox_channel_accounts WHERE registration_pin_encrypted IS NOT NULL
       OR send_verified_at IS NOT NULL OR (token_hint IS NOT NULL AND token_hint <> 'stag')`,
  );
  await step(
    'Eventos de sincronización cifrados: contenido borrado',
    () =>
      run(`UPDATE inbox_channel_sync_events SET payload_encrypted = NULL,
             state = CASE WHEN state IN ('pending', 'processing') THEN 'error' ELSE state END,
             issue = CASE WHEN state IN ('pending', 'processing') THEN 'Copia de pruebas.' ELSE issue END,
             lease_until = NULL
           WHERE payload_encrypted IS NOT NULL OR state IN ('pending', 'processing')`),
    `SELECT id FROM inbox_channel_sync_events WHERE payload_encrypted IS NOT NULL OR state IN ('pending', 'processing')`,
  );
  await step(
    'Ediciones de WhatsApp en espera (cifradas): borradas',
    () => run(`DELETE FROM inbox_channel_pending_updates`),
    `SELECT id FROM inbox_channel_pending_updates`,
  );
  await step(
    'Asistente nativo: desactivado',
    () => run(`UPDATE native_assistant_accounts SET enabled = false, updated_at = now() WHERE enabled`),
    `SELECT channel_account_id FROM native_assistant_accounts WHERE enabled`,
  );

  // ── credentials that authenticate INTO MAI ────────────────────────────────
  await step(
    'Claves de máquina (bot de producción): revocadas y hash reemplazado',
    () =>
      run(`UPDATE handoff_tokens SET revoked_at = COALESCE(revoked_at, now()),
             token_hash = 'staging-revoked-' || md5(id::text || random()::text)`),
    `SELECT id FROM handoff_tokens WHERE revoked_at IS NULL OR token_hash NOT LIKE 'staging-revoked-%'`,
  );
  await step(
    'Credenciales de workers de reuniones: revocadas y hash reemplazado',
    () =>
      run(`UPDATE worker_credentials SET
             revoked_actor = CASE WHEN revoked_at IS NULL THEN 'system' ELSE revoked_actor END,
             revoked_actor_label = CASE WHEN revoked_at IS NULL THEN 'staging:refresh' ELSE revoked_actor_label END,
             revoked_reason = CASE WHEN revoked_at IS NULL THEN 'Copia de pruebas' ELSE revoked_reason END,
             revoked_by_user_id = CASE WHEN revoked_at IS NULL THEN NULL ELSE revoked_by_user_id END,
             revoked_at = COALESCE(revoked_at, now()),
             token_hash = md5(id::text || random()::text) || md5(random()::text || id::text) -- CHECK: 64 hex
           `),
    `SELECT id FROM worker_credentials WHERE revoked_at IS NULL`,
  );
  await step(
    'Invitaciones: token borrado (los enlaces de producción no sirven aquí)',
    () =>
      run(`UPDATE invitations SET token_ciphertext = NULL, token_hash = 'staging-' || md5(id::text || random()::text)
           WHERE token_hash NOT LIKE 'staging-%' OR token_ciphertext IS NOT NULL`),
    `SELECT id FROM invitations WHERE token_ciphertext IS NOT NULL OR token_hash NOT LIKE 'staging-%'`,
  );
  await step(
    'Sesiones y tokens de verificación: borrados',
    async () => (await run(`DELETE FROM session`)) + (await run(`DELETE FROM verification`)) + (await run(`DELETE FROM inbox_channel_onboarding`)),
    `SELECT 1 FROM session UNION ALL SELECT 1 FROM verification UNION ALL SELECT 1 FROM inbox_channel_onboarding`,
  );
  await step(
    'Tokens OAuth de Google guardados: borrados (las contraseñas se conservan)',
    () =>
      run(`UPDATE account SET "accessToken" = NULL, "refreshToken" = NULL, "idToken" = NULL
           WHERE "accessToken" IS NOT NULL OR "refreshToken" IS NOT NULL OR "idToken" IS NOT NULL`),
    `SELECT id FROM account WHERE "accessToken" IS NOT NULL OR "refreshToken" IS NOT NULL OR "idToken" IS NOT NULL`,
  );
  await run(`DELETE FROM public_booking_rate_buckets`);

  // ── contact points (masked, consistent across tables) ─────────────────────
  await setupMaskFunctions(c);
  // Originals that are not also an output (a re-run masks masked values; outputs are expected).
  const originals = `SELECT d FROM pg_temp.staging_phone_map EXCEPT SELECT masked FROM pg_temp.staging_phone_map`;
  const leftover = (col: string, table: string, where = 'TRUE') =>
    `SELECT 1 FROM ${table} WHERE ${where} AND ${col} IS NOT NULL AND regexp_replace(${col}, '\\D', '', 'g') IN (${originals}) AND ${col} ~ '^\\+?[0-9 ().-]+$'`;
  await step(
    'Teléfonos de clientes enmascarados (contactos, identidades, citas, chats)',
    async () =>
      (await run(`UPDATE contacts SET phone_e164 = pg_temp.mask_phone(phone_e164) WHERE phone_e164 IS NOT NULL`)) +
      (await run(`UPDATE contacts SET channel_user_id = pg_temp.mask_addr(channel_user_id) WHERE channel_user_id IS NOT NULL`)) +
      (await run(`UPDATE contact_identities SET value = pg_temp.mask_addr(value) WHERE kind IN ('phone', 'external')`)) +
      (await run(`UPDATE appointments SET guest_phone = pg_temp.mask_phone(guest_phone) WHERE guest_phone IS NOT NULL`)) +
      (await run(`UPDATE inbox_channel_conversations SET recipient_address = pg_temp.mask_addr(recipient_address)`)) +
      (await run(`UPDATE inbox_channel_app_contacts SET identity = pg_temp.mask_addr(identity)`)) +
      (await run(`UPDATE native_assistant_accounts SET allowed_recipients = ARRAY(SELECT pg_temp.mask_addr(x) FROM unnest(allowed_recipients) x)`)),
    [
      leftover('phone_e164', 'contacts'),
      leftover('channel_user_id', 'contacts'),
      leftover('value', 'contact_identities', `kind IN ('phone', 'external')`),
      leftover('guest_phone', 'appointments'),
      leftover('recipient_address', 'inbox_channel_conversations'),
      `SELECT 1 FROM contacts WHERE channel_user_id ~ '^[A-Z]{2}\\.' AND channel_user_id NOT LIKE '___STG%'`,
      `SELECT 1 FROM contact_identities WHERE value ~ '^[A-Z]{2}\\.' AND value NOT LIKE '___STG%'`,
    ].join(' UNION ALL '),
  );
  await step(
    'Teléfonos del equipo enmascarados (staff, perfiles de usuario)',
    async () =>
      (await run(`UPDATE staff SET phone = pg_temp.mask_phone(phone), emergency_contact_phone = pg_temp.mask_phone(emergency_contact_phone)
                   WHERE phone IS NOT NULL OR emergency_contact_phone IS NOT NULL`)) +
      (await run(`UPDATE user_profiles SET phone_e164 = pg_temp.mask_phone(phone_e164) WHERE phone_e164 IS NOT NULL`)),
    [leftover('phone', 'staff'), leftover('emergency_contact_phone', 'staff'), leftover('phone_e164', 'user_profiles')].join(' UNION ALL '),
  );
  await step(
    'Emails de clientes y del equipo → c-/s-<hash>@staging.invalid (los emails de inicio de sesión se conservan)',
    async () =>
      (await run(`UPDATE contacts SET email = pg_temp.mask_email(email, 'c') WHERE email IS NOT NULL`)) +
      (await run(`UPDATE contact_identities SET value = pg_temp.mask_email(value, 'c') WHERE kind = 'email'`)) +
      (await run(`UPDATE appointments SET guest_email = pg_temp.mask_email(guest_email, 'c') WHERE guest_email IS NOT NULL`)) +
      (await run(`UPDATE staff SET email = pg_temp.mask_email(email, 's') WHERE email IS NOT NULL`)) +
      (await run(`UPDATE invitations SET email = pg_temp.mask_email(email, 'i') WHERE status <> 'accepted'`)),
    `SELECT 1 FROM contacts WHERE email IS NOT NULL AND email NOT LIKE '%@staging.invalid'
     UNION ALL SELECT 1 FROM contact_identities WHERE kind = 'email' AND value NOT LIKE '%@staging.invalid'
     UNION ALL SELECT 1 FROM appointments WHERE guest_email IS NOT NULL AND guest_email NOT LIKE '%@staging.invalid'
     UNION ALL SELECT 1 FROM staff WHERE email IS NOT NULL AND email NOT LIKE '%@staging.invalid'
     UNION ALL SELECT 1 FROM invitations WHERE status <> 'accepted' AND email NOT LIKE '%@staging.invalid'`,
  );
  // saas-2.7: production's alerts, alert recipients, watcher state and heartbeats are production's.
  // Copied, the staging notifier would email production incidents to production's recipients and the
  // watcher would compare staging's Meta reads with production's baseline. Staging's recipients are
  // added in staging's own «Alertas» page. The recipients' audit is insert-only history and stays.
  // (Guarded: a copy taken before the migration reached production has no such tables.)
  const opsTables = ['ops_alert_recipients', 'ops_alert_notifications', 'ops_alerts', 'entry_watch_state', 'ops_heartbeats'];
  const present = (await c.query<{ t: string }>(`SELECT t FROM unnest($1::text[]) t WHERE to_regclass('public.' || t) IS NOT NULL`, [opsTables])).rows.map((r) => r.t);
  if (present.length) {
    await step(
      'Alertas, destinatarios, estado del vigía y latidos de producción: borrados',
      async () => {
        let n = 0;
        for (const t of present) n += await run(`DELETE FROM ${t}`);
        return n;
      },
      present.map((t) => `SELECT 1 FROM ${t}`).join(' UNION ALL '),
    );
  }

  // saas-3.4a (design §13.6): production's engine turns never reach staging. Their steps carry
  // customer texts, and a copied 'waiting' turn must never be answered from staging. The switch
  // itself needs no reset: production can only be on n8n (src/assistant/switch.ts refuses «mai»
  // while the engine is unavailable there, and «shadow» until piece 6.1).
  const hasTurns = (await c.query<{ ok: boolean }>(
    `SELECT to_regclass('public.agent_turns') IS NOT NULL AS ok`)).rows[0]?.ok;
  if (hasTurns) {
    await step(
      'Turnos del motor de producción: borrados',
      async () => run(`DELETE FROM agent_turns`),
      `SELECT 1 FROM agent_turns`,
    );
  }

  return steps;
}

/** Main tables compared production vs staging in the refresh summary. */
export const SUMMARY_TABLES = [
  'tenants', 'clients', 'user', 'contacts', 'contact_identities', 'appointments', 'payments', 'opportunities',
  'conversations', 'handoff_messages', 'staff', 'services', 'sites', 'executions', 'workflows', 'outbound_destinations',
  'outbound_triggers', 'campaigns', 'ads', 'meetings',
] as const;

export async function tableCounts(c: SqlClient): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of SUMMARY_TABLES) {
    const r = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM "${t}"`);
    out[t] = Number(r.rows[0].n);
  }
  return out;
}
