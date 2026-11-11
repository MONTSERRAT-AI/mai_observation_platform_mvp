import { query } from '../client.js';

/**
 * PHASE 2 §4 (B-02) — reconstruct the data-processing authorization for existing booking-page
 * contacts. The booking page's privacy checkbox was MANDATORY to submit, so every contact created or
 * updated by a booking-page booking DID accept — but the acceptance was discarded (never stored). In
 * production ~51 such contacts read "unknown".
 *
 * The candidate set: a contact with no authorization yet whose origin is `booking_page` OR who has at
 * least one PUBLIC (booking-page) appointment. Each is recorded as authorized, source `booking_page`,
 * reconstructed = true, policy_version `reconstructed` (the exact historical policy text/hash can't be
 * reproduced — the reconstructed marker + version say so honestly), with the booking's own timestamp:
 * the earliest public appointment's created_at, else the contact's origin_set_at, else created_at.
 *
 * DRY-RUN by default; `apply` writes. Idempotent: it only touches rows where data_authorization_at IS
 * NULL, so a second run is a no-op and it never overwrites a real (booking-page or reconstructed) value.
 */
export interface DataAuthorizationBackfillSummary {
  apply: boolean;
  scanned: number; // candidates (what a dry-run would write)
  updated: number; // rows actually written (0 on a dry-run)
}

/** The candidate predicate, parameterised by the contacts alias so the count and the update share it. */
const candidateFrom = (alias: string, tenantParam: string | null) => `
  FROM contacts ${alias}
 WHERE ${alias}.data_authorization_at IS NULL
   AND (${alias}.origin_kind = 'booking_page'
        OR EXISTS (SELECT 1 FROM appointments a
                    WHERE a.tenant_id = ${alias}.tenant_id AND a.contact_id = ${alias}.id AND a.origin = 'public'))
   ${tenantParam ? `AND ${alias}.tenant_id = ${tenantParam}` : ''}`;

export async function backfillDataAuthorization(
  opts: { apply?: boolean; tenantId?: string } = {},
): Promise<DataAuthorizationBackfillSummary> {
  const apply = opts.apply ?? false;
  const params: unknown[] = [];
  const tenantParam = opts.tenantId ? `$${params.push(opts.tenantId)}` : null;

  const count = await query<{ n: number }>(`SELECT count(*)::int AS n ${candidateFrom('c', tenantParam)}`, params);
  const scanned = count.rows[0]?.n ?? 0;
  if (!apply || scanned === 0) return { apply, scanned, updated: 0 };

  const upd = await query(
    `UPDATE contacts c SET
        data_authorization_at = sub.ts,
        data_authorization_source = 'booking_page',
        data_authorization_reconstructed = true,
        data_authorization_policy_version = 'reconstructed',
        updated_at = now()
      FROM (
        SELECT c2.id,
               COALESCE(
                 (SELECT min(a.created_at) FROM appointments a
                   WHERE a.tenant_id = c2.tenant_id AND a.contact_id = c2.id AND a.origin = 'public'),
                 c2.origin_set_at, c2.created_at) AS ts
          ${candidateFrom('c2', tenantParam)}
      ) sub
     WHERE c.id = sub.id`,
    params,
  );
  return { apply, scanned, updated: upd.rowCount ?? 0 };
}
