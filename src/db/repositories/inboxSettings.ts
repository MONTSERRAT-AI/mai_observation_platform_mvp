import { query } from '../client.js';

/**
 * JP-2 / PHASE 2 §1 per-client inbox settings.
 * - `auto_return_minutes`: how long a conversation may sit out of the bot's hands before the platform
 *   returns it to the bot (0 = never). Default 1440 (24 h). Mirrors pipeline.ts: the repo COALESCEs the
 *   default so a missing row behaves exactly like a default one.
 * - `escalation_alert_enabled`: whether the people with inbox access are emailed when the bot escalates
 *   (default on). `claimEscalationAlertSlot` gates one email per escalation with a per-client cooldown.
 */
export const DEFAULT_AUTO_RETURN_MINUTES = 1440;

export interface InboxSettings {
  auto_return_minutes: number;
  escalation_alert_enabled: boolean;
}

/** The client's settings, with defaults filled in for a missing row (never throws). */
export async function getInboxSettings(tenantId: string, clientId: string): Promise<InboxSettings> {
  const r = await query<InboxSettings>(
    `SELECT auto_return_minutes, escalation_alert_enabled
       FROM inbox_settings WHERE tenant_id = $1 AND client_id = $2`,
    [tenantId, clientId],
  );
  return {
    auto_return_minutes: r.rows[0]?.auto_return_minutes ?? DEFAULT_AUTO_RETURN_MINUTES,
    escalation_alert_enabled: r.rows[0]?.escalation_alert_enabled ?? true,
  };
}

/**
 * Upsert the client's auto-return threshold (minutes; 0 = never). The caller validates the range and
 * authorization; the CHECK constraint (0–10080) is the DB belt. Returns the stored value.
 */
export async function setInboxAutoReturnMinutes(
  tenantId: string,
  clientId: string,
  minutes: number,
): Promise<number> {
  const r = await query<{ auto_return_minutes: number }>(
    `INSERT INTO inbox_settings (tenant_id, client_id, auto_return_minutes)
       VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, client_id)
       DO UPDATE SET auto_return_minutes = EXCLUDED.auto_return_minutes, updated_at = now()
     RETURNING auto_return_minutes`,
    [tenantId, clientId, minutes],
  );
  return r.rows[0]!.auto_return_minutes;
}

/** Turn escalation alerts on/off for a client. Agency or Client Owner only (checked by the caller). */
export async function setEscalationAlertEnabled(
  tenantId: string,
  clientId: string,
  enabled: boolean,
): Promise<boolean> {
  const r = await query<{ escalation_alert_enabled: boolean }>(
    `INSERT INTO inbox_settings (tenant_id, client_id, escalation_alert_enabled)
       VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, client_id)
       DO UPDATE SET escalation_alert_enabled = EXCLUDED.escalation_alert_enabled, updated_at = now()
     RETURNING escalation_alert_enabled`,
    [tenantId, clientId, enabled],
  );
  return r.rows[0]!.escalation_alert_enabled;
}

/**
 * Atomically decide whether to send an escalation alert now, and record the send time. Returns true to
 * exactly ONE caller per cooldown window (and only if alerts are enabled). A burst of escalations for
 * the same client therefore produces at most one email per `cooldownSeconds` — so a storm can't spam,
 * while a lone escalation always alerts. The in-app "Te esperan" count still reflects every escalation.
 */
export async function claimEscalationAlertSlot(
  tenantId: string,
  clientId: string,
  cooldownSeconds: number,
): Promise<boolean> {
  const r = await query<{ ok: number }>(
    `INSERT INTO inbox_settings (tenant_id, client_id, escalation_alert_last_sent_at)
       VALUES ($1, $2, now())
     ON CONFLICT (tenant_id, client_id) DO UPDATE
       SET escalation_alert_last_sent_at = now(), updated_at = now()
       WHERE inbox_settings.escalation_alert_enabled = true
         AND (inbox_settings.escalation_alert_last_sent_at IS NULL
              OR inbox_settings.escalation_alert_last_sent_at < now() - make_interval(secs => $3))
     RETURNING 1 AS ok`,
    [tenantId, clientId, cooldownSeconds],
  );
  return (r.rowCount ?? 0) > 0;
}

export interface EscalationRecipient {
  email: string;
  name: string | null;
}

/**
 * Who to email for this client's escalations: the explicit recipient list if one is set, otherwise the
 * default — every business member of the client who is an Owner or a Setter (the people with inbox
 * access). Agency logins are not emailed by default (they aren't the business's front line).
 */
export async function resolveEscalationRecipients(
  tenantId: string,
  clientId: string,
): Promise<EscalationRecipient[]> {
  const explicit = await query<EscalationRecipient>(
    `SELECT u.email, u.name
       FROM inbox_escalation_recipients r
       JOIN "user" u ON u.id = r.user_id
      WHERE r.tenant_id = $1 AND r.client_id = $2 AND u.email IS NOT NULL AND btrim(u.email) <> ''`,
    [tenantId, clientId],
  );
  if (explicit.rows.length > 0) return explicit.rows;

  const def = await query<EscalationRecipient>(
    `SELECT DISTINCT u.email, u.name
       FROM tenant_members tm
       JOIN "user" u ON u.id = tm.user_id
      WHERE tm.tenant_id = $1 AND tm.member_client_id = $2
        AND tm.client_role IN ('owner', 'setter')
        AND u.email IS NOT NULL AND btrim(u.email) <> ''`,
    [tenantId, clientId],
  );
  return def.rows;
}
