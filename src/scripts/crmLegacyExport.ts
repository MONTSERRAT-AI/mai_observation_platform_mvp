/**
 * PHASE 3 §5 — BACKUP before the permanent removal of Dueño / Tareas / No contactar.
 *
 * READ-ONLY. Writes the current values of the three fields being deleted to a timestamped JSON file,
 * so the operator has a restore source after the deletion migration runs. Run this IN PRODUCTION
 * FIRST — before deploying the migration that drops the columns/table — and keep the file.
 *
 *   npm run crm-legacy:export                     # writes ./crm-legacy-backup-<ISO>.json
 *   npm run crm-legacy:export -- --out=/some/dir  # choose the directory
 *   npm run crm-legacy:export -- --tenant=<uuid>  # one tenant only
 *
 * Captures: contacts' owner (assigned_to) + the owner_changed audit events, every crm_tasks row,
 * and the do_not_contact flags. SELECT * on crm_tasks / the events so nothing is lost to a column
 * this script didn't know about.
 */
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { query, pool } from '../db/client.js';

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  const eq = hit.indexOf('=');
  return eq === -1 ? '' : hit.slice(eq + 1);
}

async function main(): Promise<void> {
  const tenantId = arg('tenant') || undefined;
  const outDir = arg('out') || process.cwd();
  const params: unknown[] = [];
  const tenantFilter = tenantId ? (params.push(tenantId), ` AND tenant_id = $1`) : '';

  const owners = await query(
    `SELECT id AS contact_id, tenant_id, client_id, assigned_to
       FROM contacts WHERE assigned_to IS NOT NULL${tenantFilter} ORDER BY tenant_id, client_id, id`,
    params,
  );
  const ownerEvents = await query(
    `SELECT * FROM crm_activity_events WHERE event_type = 'owner_changed'${tenantFilter}
      ORDER BY occurred_at`,
    params,
  );
  const tasks = await query(
    `SELECT * FROM crm_tasks WHERE true${tenantFilter} ORDER BY created_at`,
    params,
  );
  const doNotContact = await query(
    `SELECT id AS contact_id, tenant_id, client_id, do_not_contact
       FROM contacts WHERE do_not_contact = true${tenantFilter} ORDER BY tenant_id, client_id, id`,
    params,
  );

  const backup = {
    exportedAt: new Date().toISOString(),
    scope: tenantId ? { tenantId } : { tenantId: 'ALL' },
    fields: ['assigned_to', 'crm_tasks', 'do_not_contact'],
    counts: {
      contactsWithOwner: owners.rowCount ?? 0,
      ownerChangedEvents: ownerEvents.rowCount ?? 0,
      tasks: tasks.rowCount ?? 0,
      contactsDoNotContact: doNotContact.rowCount ?? 0,
    },
    data: {
      owners: owners.rows,
      ownerChangedEvents: ownerEvents.rows,
      tasks: tasks.rows,
      doNotContact: doNotContact.rows,
    },
  };

  const stamp = backup.exportedAt.replace(/[:.]/g, '-');
  const file = resolve(outDir, `crm-legacy-backup-${stamp}.json`);
  writeFileSync(file, JSON.stringify(backup, null, 2), 'utf8');

  console.log('=== §5 CRM legacy backup (Dueño / Tareas / No contactar) ===');
  console.log(tenantId ? `scope: tenant ${tenantId}` : 'scope: ALL tenants');
  for (const [k, v] of Object.entries(backup.counts)) console.log(`  ${k.padEnd(22)} ${v}`);
  console.log(`\nwrote: ${file}`);
  console.log('Keep this file. Run it in PRODUCTION before deploying the §5 deletion migration.');
}

main()
  .then(() => pool.end())
  .catch((err) => {
    console.error(err);
    return pool.end().finally(() => process.exit(1));
  });
