import { query } from '../db/client.js';
import { matchesFilters } from './filters.js';
import { localShortDateTime } from './localTime.js';
import { anchorDef, decideOccurrence, type Schedule } from './schedule.js';
import { TEST_CONTACT_SQL, bookingChannelOf } from './snapshot.js';

/**
 * UPCOMING OCCURRENCES of a scheduled trigger (hooks-3) — what WILL be sent, for the preview and the
 * trigger list ("próximo envío vie 2:30 p. m. (Juan)"). Read-only; nothing is recorded or sent.
 * Applies the same rules as the scheduler: valid status, filters, not test data, booked before the
 * fire time (when the trigger asks), quiet hours (deferred sends show their real time; skipped ones
 * are left out).
 */

export interface UpcomingOccurrence {
  appointment_id: string;
  /** anchor + offset. */
  fire_at: string;
  /** When it will actually go out (quiet hours may defer it). */
  send_at: string;
  first_name: string | null;
  /** "Juan · vie 20 nov, 2:30 p. m." (the send time, site timezone). */
  label: string;
}

interface Row {
  id: string;
  status: string;
  created_at: Date;
  anchor_at: Date;
  timezone: string;
  contact_name: string | null;
  origin: string;
  has_source_conversation: boolean;
  service_id: string;
  staff_id: string;
  site_id: string;
}

const SCAN_CAP = 300;

export async function upcomingOccurrences(
  tenantId: string,
  clientId: string,
  schedule: Schedule,
  filters: Record<string, unknown>,
  limit = 5,
  now: Date = new Date(),
): Promise<UpcomingOccurrence[]> {
  const def = anchorDef(schedule.anchor);
  if (!def) return [];
  const anchor = `a.${def.column}`;
  const r = await query<Row>(
    `SELECT a.id, a.status, a.created_at, ${anchor} AS anchor_at, s.timezone, ct.name AS contact_name,
            a.origin, a.source_conversation_id IS NOT NULL AS has_source_conversation, a.service_id, a.staff_id, a.site_id
       FROM appointments a
       JOIN sites s ON s.id = a.site_id AND s.tenant_id = a.tenant_id
       LEFT JOIN contacts ct ON ct.id = a.contact_id AND ct.tenant_id = a.tenant_id AND ct.client_id = a.client_id
      WHERE a.tenant_id = $1 AND a.client_id = $2 AND ${anchor} IS NOT NULL
        AND a.status = ANY($3::text[])
        AND ${anchor} + ($4::int * interval '1 minute') > $5
        AND NOT COALESCE(${TEST_CONTACT_SQL}, false)
      ORDER BY ${anchor}
      LIMIT ${SCAN_CAP}`,
    [tenantId, clientId, def.validStatuses, schedule.offset_minutes, now],
  );
  const out: UpcomingOccurrence[] = [];
  for (const row of r.rows) {
    if (out.length >= limit) break;
    const snap = {
      'appointment.booking_channel': bookingChannelOf(row.origin, row.has_source_conversation),
      'service.id': row.service_id,
      'staff.id': row.staff_id,
      'site.id': row.site_id,
    };
    if (!matchesFilters(filters, snap)) continue;
    const anchorAt = new Date(row.anchor_at);
    const fire = new Date(anchorAt.getTime() + schedule.offset_minutes * 60_000);
    // Judge it as the scheduler will at fire time.
    const d = decideOccurrence(def, schedule, { status: row.status, createdAt: new Date(row.created_at), anchor: anchorAt, isTestData: false, timeZone: row.timezone }, fire);
    if (d.kind !== 'send') continue;
    const first = row.contact_name?.trim().split(/\s+/)[0] || null;
    const when = localShortDateTime(d.sendAt, row.timezone);
    out.push({
      appointment_id: row.id,
      fire_at: fire.toISOString(),
      send_at: d.sendAt.toISOString(),
      first_name: first,
      label: first ? `${first} · ${when}` : when,
    });
  }
  return out;
}
