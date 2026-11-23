import type { PoolClient } from 'pg';
import { DEFAULT_CURRENCY } from './constants.js';
import { isoWithOffset, localDate, localText, localTime, localTime12h } from './localTime.js';
import type { BookingChannel } from './registry.js';

/**
 * SNAPSHOT BUILDERS — the full field catalog of one event, read at the moment it happens.
 *
 * Called by the emitter INSIDE the domain transaction (so they see the row being written) and by
 * the preview route (most recent real record). Output is a FLAT map keyed by the registry's field
 * keys ("appointment.starts_at" → value); the payload builder later picks only a trigger's fields
 * and nests them. Every key of the event type's registry catalog is present (null when unknown).
 *
 * What is NEVER read here: commission columns (payment_lines.commission_*, staff.commission_pct_*),
 * guest walk-in details (display-only, never an identity: not used to message anyone), and any
 * secret. The tests assert no snapshot key mentions commissions.
 */

type Runner = Pick<PoolClient, 'query'>;
export type Snapshot = Record<string, string | number | null>;

/** Is this contact test data? THE pipeline definition (src/db/repositories/pipeline.ts NOT_TEST):
 *  literally named "TEST", or its origin ad is a test ad. `ct` must be in scope. */
export const TEST_CONTACT_SQL = `(upper(btrim(ct.name)) = 'TEST' OR EXISTS (
    SELECT 1 FROM attribution_touches att JOIN ads ad ON ad.id = att.ad_id
     WHERE att.id = ct.first_touch_id AND ad.is_test IS TRUE))`;

const CONTACT_COLS = `ct.id AS contact_id, ct.name AS contact_name, ct.phone_e164 AS contact_phone,
  ct.channel AS contact_channel, ct.channel_user_id AS contact_channel_user_id,
  COALESCE(${TEST_CONTACT_SQL}, false) AS contact_is_test`;

interface ContactCols {
  contact_id: string | null;
  contact_name: string | null;
  contact_phone: string | null;
  contact_channel: string | null;
  contact_channel_user_id: string | null;
  contact_is_test: boolean;
}

const digits = (s: string | null) => (s ?? '').replace(/\D/g, '');

function contactFields(r: ContactCols): Snapshot {
  const name = r.contact_name?.trim() || null;
  const waId = r.contact_channel === 'whatsapp' && r.contact_channel_user_id ? r.contact_channel_user_id : null;
  return {
    'contact.id': r.contact_id,
    'contact.name': name,
    'contact.first_name': name ? name.split(/\s+/)[0] : null,
    'contact.phone': r.contact_phone,
    // Only when it says something the phone doesn't (a BSUID, a different number).
    'contact.whatsapp_id': waId && digits(waId) !== digits(r.contact_phone) ? waId : null,
  };
}

const num = (v: string | null): number | null => (v == null ? null : Number(v));

// ── Appointments ──────────────────────────────────────────────────────────────

/** appointments.origin (+ whether a bot conversation made it) → the public booking channel. The
 *  machine API is n8n; with a source conversation it is the WhatsApp bot (the only bot channel
 *  today), without one it is some other API caller. */
export function bookingChannelOf(origin: string, hasSourceConversation: boolean): BookingChannel {
  if (origin === 'public') return 'booking_page';
  if (origin === 'walk_in') return 'walk_in';
  if (origin === 'internal') return 'agenda';
  return hasSourceConversation ? 'whatsapp' : 'api';
}

export interface AppointmentExtras {
  /** appointment.rescheduled: where it was before. */
  previousStartAt?: Date | null;
  /** appointment.cancelled: who + why. */
  cancelledBy?: 'client' | 'business' | 'bot' | 'system' | null;
  cancellationReason?: string | null;
}

interface AppointmentSnapRow extends ContactCols {
  id: string;
  tenant_id: string;
  client_id: string;
  public_reference: string;
  status: string;
  start_at: Date;
  service_end_at: Date;
  duration_min_snapshot: number;
  origin: string;
  source_conversation_id: string | null;
  service_id: string;
  service_name_snapshot: string;
  price_snapshot: string | null;
  staff_id: string;
  staff_name: string;
  site_id: string;
  site_name: string;
  site_address: string | null;
  site_timezone: string;
}

export interface BuiltSnapshot {
  clientId: string;
  snapshot: Snapshot;
  isTestData: boolean;
}

export async function buildAppointmentSnapshot(c: Runner, tenantId: string, appointmentId: string, extras: AppointmentExtras = {}): Promise<BuiltSnapshot | null> {
  const r = await c.query<AppointmentSnapRow>(
    `SELECT a.id, a.tenant_id, a.client_id, a.public_reference, a.status, a.start_at, a.service_end_at,
            a.duration_min_snapshot, a.origin, a.source_conversation_id, a.service_id, a.service_name_snapshot,
            a.price_snapshot::text AS price_snapshot, a.staff_id, st.name AS staff_name,
            a.site_id, s.name AS site_name, s.address AS site_address, s.timezone AS site_timezone,
            ${CONTACT_COLS}
       FROM appointments a
       JOIN sites s ON s.id = a.site_id AND s.tenant_id = a.tenant_id
       JOIN staff st ON st.id = a.staff_id AND st.tenant_id = a.tenant_id
       LEFT JOIN contacts ct ON ct.id = a.contact_id AND ct.tenant_id = a.tenant_id AND ct.client_id = a.client_id
      WHERE a.tenant_id = $1 AND a.id = $2`,
    [tenantId, appointmentId],
  );
  const a = r.rows[0];
  if (!a) return null;
  return { clientId: a.client_id, snapshot: appointmentSnapshotFromRow(a, extras), isTestData: a.contact_is_test };
}

function appointmentSnapshotFromRow(a: AppointmentSnapRow, extras: AppointmentExtras): Snapshot {
  const tz = a.site_timezone;
  const start = new Date(a.start_at);
  const prev = extras.previousStartAt ? new Date(extras.previousStartAt) : null;
  return {
    'appointment.id': a.id,
    'appointment.reference': a.public_reference,
    'appointment.status': a.status,
    'appointment.starts_at': isoWithOffset(start, tz),
    'appointment.ends_at': isoWithOffset(new Date(a.service_end_at), tz),
    'appointment.duration_minutes': a.duration_min_snapshot,
    'appointment.starts_at_local_date': localDate(start, tz),
    'appointment.starts_at_local_time': localTime(start, tz),
    'appointment.starts_at_time_ampm': localTime12h(start, tz),
    'appointment.starts_at_local_text': localText(start, tz),
    'appointment.booking_channel': bookingChannelOf(a.origin, a.source_conversation_id !== null),
    'appointment.previous_starts_at': prev ? isoWithOffset(prev, tz) : null,
    'appointment.previous_starts_at_local_date': prev ? localDate(prev, tz) : null,
    'appointment.previous_starts_at_local_time': prev ? localTime(prev, tz) : null,
    'appointment.previous_starts_at_time_ampm': prev ? localTime12h(prev, tz) : null,
    'appointment.previous_starts_at_local_text': prev ? localText(prev, tz) : null,
    'appointment.cancelled_by': extras.cancelledBy ?? null,
    'appointment.cancellation_reason': extras.cancellationReason?.trim() || null,
    'service.id': a.service_id,
    'service.name': a.service_name_snapshot,
    'service.price': num(a.price_snapshot),
    'staff.id': a.staff_id,
    'staff.name': a.staff_name,
    'site.id': a.site_id,
    'site.name': a.site_name,
    'site.address': a.site_address,
    'site.timezone': tz,
    ...contactFields(a),
  };
}

// ── Payments ──────────────────────────────────────────────────────────────────

interface PaymentSnapRow extends ContactCols {
  id: string;
  client_id: string;
  total: string;
  method_key: string;
  method_label: string | null;
  paid_at: Date;
  voided_at: Date | null;
  void_reason: string | null;
  appointment_id: string;
  public_reference: string;
  start_at: Date;
  service_name_snapshot: string;
  staff_name: string;
  site_name: string;
  site_timezone: string;
}

export async function buildPaymentSnapshot(c: Runner, tenantId: string, clientId: string, paymentId: string): Promise<BuiltSnapshot | null> {
  const r = await c.query<PaymentSnapRow>(
    `SELECT p.id, p.client_id, p.total::text AS total, p.method_key, pm.label AS method_label, p.paid_at,
            p.voided_at, p.void_reason, a.id AS appointment_id, a.public_reference, a.start_at,
            a.service_name_snapshot, st.name AS staff_name, s.name AS site_name, s.timezone AS site_timezone,
            ${CONTACT_COLS}
       FROM payments p
       JOIN appointments a ON a.id = p.appointment_id AND a.tenant_id = p.tenant_id AND a.client_id = p.client_id
       JOIN sites s ON s.id = a.site_id AND s.tenant_id = a.tenant_id
       JOIN staff st ON st.id = a.staff_id AND st.tenant_id = a.tenant_id
       LEFT JOIN payment_methods pm ON pm.tenant_id = p.tenant_id AND pm.client_id = p.client_id AND pm.key = p.method_key
       LEFT JOIN contacts ct ON ct.id = COALESCE(p.contact_id, a.contact_id) AND ct.tenant_id = p.tenant_id AND ct.client_id = p.client_id
      WHERE p.tenant_id = $1 AND p.client_id = $2 AND p.id = $3`,
    [tenantId, clientId, paymentId],
  );
  const p = r.rows[0];
  if (!p) return null;
  const tz = p.site_timezone;
  return {
    clientId: p.client_id,
    isTestData: p.contact_is_test,
    snapshot: {
      'payment.id': p.id,
      'payment.amount': Number(p.total),
      'payment.currency': DEFAULT_CURRENCY,
      'payment.method': p.method_key,
      'payment.method_label': p.method_label,
      'payment.paid_at': isoWithOffset(new Date(p.paid_at), tz),
      'payment.voided_at': p.voided_at ? isoWithOffset(new Date(p.voided_at), tz) : null,
      'payment.void_reason': p.void_reason,
      'appointment.id': p.appointment_id,
      'appointment.reference': p.public_reference,
      'appointment.starts_at': isoWithOffset(new Date(p.start_at), tz),
      'appointment.starts_at_local_text': localText(new Date(p.start_at), tz),
      'service.name': p.service_name_snapshot,
      'staff.name': p.staff_name,
      'site.name': p.site_name,
      ...contactFields(p),
    },
  };
}

// ── Conversations ─────────────────────────────────────────────────────────────

/** The canonical client of a conversation (its workflow's most recently synced row — the same rule
 *  as getWorkflowByN8nId / the inbox). null = the workflow is unassigned → no client → no event. */
const CANONICAL_CLIENT_SQL = `(SELECT w.client_id FROM workflows w
    WHERE w.tenant_id = c.tenant_id AND w.n8n_workflow_id = c.n8n_workflow_id
    ORDER BY w.last_synced_at DESC NULLS LAST LIMIT 1)`;

/** Where the conversation opens in MAI. The web's public origin (BETTER_AUTH_URL is that origin in
 *  every environment); null when unknown rather than a wrong link. */
export function conversationUrl(clientId: string, conversationId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const base = env.BETTER_AUTH_URL?.replace(/\/+$/, '');
  return base ? `${base}/clients/${clientId}/inbox/${conversationId}` : null;
}

export async function buildConversationSnapshot(
  c: Runner,
  tenantId: string,
  conversationId: string,
  escalation: { at: Date; reasonCode: string | null; detail: string | null },
): Promise<BuiltSnapshot | null> {
  const r = await c.query<ContactCols & { id: string; client_id: string | null; is_default: boolean | null; tz: string | null }>(
    `SELECT c.id, cl.id AS client_id, cl.is_default,
            (SELECT s.timezone FROM sites s WHERE s.tenant_id = c.tenant_id AND s.client_id = cl.id ORDER BY s.created_at LIMIT 1) AS tz,
            ${CONTACT_COLS}
       FROM conversations c
       LEFT JOIN clients cl ON cl.id = ${CANONICAL_CLIENT_SQL} AND cl.tenant_id = c.tenant_id
       LEFT JOIN contacts ct ON ct.id = c.contact_id AND ct.tenant_id = c.tenant_id AND ct.client_id = cl.id
      WHERE c.tenant_id = $1 AND c.id = $2`,
    [tenantId, conversationId],
  );
  const row = r.rows[0];
  // No client (unassigned workflow) or the default "Unassigned" client → nobody to deliver for.
  if (!row || !row.client_id || row.is_default) return null;
  const tz = row.tz ?? 'America/Bogota';
  return {
    clientId: row.client_id,
    isTestData: row.contact_is_test,
    snapshot: {
      'conversation.id': row.id,
      'conversation.escalated_at': isoWithOffset(escalation.at, tz),
      'conversation.escalation_reason': escalation.reasonCode,
      'conversation.escalation_summary': escalation.detail?.trim() || null,
      'conversation.url': conversationUrl(row.client_id, row.id),
      ...contactFields(row),
    },
  };
}
