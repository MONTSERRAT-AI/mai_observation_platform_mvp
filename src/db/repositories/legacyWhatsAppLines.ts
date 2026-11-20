import { isUniqueViolation, query } from '../client.js';
import type { LegacyWhatsAppLine } from '../../inboxChannels/types.js';

// New Meta rows have a canonical address; older rows can contain display separators.
// Compare only verified receiver addresses. Never extract digits from a label or ID.
// Only the conflict flag is used. Other businesses' account details never leave SQL.
const nativeConflict = (number: 'line.receiver_number' | '$3') => `EXISTS (
  SELECT 1 FROM inbox_channel_accounts native
  WHERE native.kind = 'whatsapp' AND native.transport = 'meta'
    AND native.last_verified_at IS NOT NULL AND native.address ~ '^[+]?[1-9][0-9 ().-]*$'
    AND '+' || regexp_replace(native.address, '[^0-9]', '', 'g') = ${number}
)`;

export async function listLegacyWhatsAppLines(tenantId: string, clientId: string): Promise<LegacyWhatsAppLine[]> {
  const result = await query<LegacyWhatsAppLine>(`
    SELECT line.receiver_number AS "receiverNumber",
      CASE WHEN ${nativeConflict('line.receiver_number')} THEN 'review' ELSE 'confirmed' END AS state
    FROM inbox_legacy_whatsapp_lines line
    WHERE line.tenant_id = $1 AND line.client_id = $2
    ORDER BY line.receiver_number`, [tenantId, clientId]);
  return result.rows;
}

type AgencyContext = { tenantId: string; clientId: string; actorUserId: string };

export async function confirmLegacyWhatsAppLine(
  context: AgencyContext, receiverNumber: string, previousReceiverNumber?: string,
): Promise<boolean> {
  const params = [context.tenantId, context.clientId, receiverNumber, context.actorUserId];
  try {
    const result = previousReceiverNumber === undefined
      ? await query(`
        INSERT INTO inbox_legacy_whatsapp_lines AS line (tenant_id, client_id, receiver_number, confirmed_by)
        SELECT $1::uuid, $2::uuid, $3, $4 WHERE NOT ${nativeConflict('$3')}
        ON CONFLICT (receiver_number) DO UPDATE SET receiver_number = EXCLUDED.receiver_number
          WHERE line.tenant_id = EXCLUDED.tenant_id AND line.client_id = EXCLUDED.client_id`, params)
      : await query(`
        UPDATE inbox_legacy_whatsapp_lines
        SET receiver_number = $3, confirmed_by = $4, confirmed_at = now()
        WHERE tenant_id = $1 AND client_id = $2 AND receiver_number = $5 AND NOT ${nativeConflict('$3')}`,
        [...params, previousReceiverNumber]);
    return result.rowCount === 1;
  } catch (error) {
    // Another declaration already owns the proposed number. The correction rolled
    // back atomically, so its previously confirmed receiver stays intact.
    if (isUniqueViolation(error)) return false;
    throw error;
  }
}

export async function withdrawLegacyWhatsAppLine(tenantId: string, clientId: string, receiverNumber: string): Promise<boolean> {
  const result = await query(`
    DELETE FROM inbox_legacy_whatsapp_lines
    WHERE tenant_id = $1 AND client_id = $2 AND receiver_number = $3`,
    [tenantId, clientId, receiverNumber]);
  return result.rowCount === 1;
}
