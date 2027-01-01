import type { PoolClient } from 'pg';
import { pool } from '../db/client.js';
import { cloudHost } from './cloudHost.js';

// Manual tests can intentionally bypass a destination pause. An inactive
// Cloud connection must still fence its instance, including a newly edited URL.
export async function inactiveCloud(tenantId: string, url: string, db: Pick<PoolClient, 'query'> = pool): Promise<boolean> {
  const host = cloudHost(url);
  if (!host) return false;
  const rows = await db.query<{ n8n_base_url: string; is_active: boolean }>(
    'SELECT n8n_base_url, is_active FROM n8n_connections WHERE tenant_id=$1', [tenantId],
  );
  const matches = rows.rows.filter(r => cloudHost(r.n8n_base_url) === host);
  return matches.length > 0 && matches.every(r => !r.is_active);
}

export const INACTIVE_CLOUD = 'La conexión de n8n está inactiva. No se envió nada.';
