import { pool } from '../db/client.js';
import { applyEngineTestClient, EngineTestClientRefused, planEngineTestClient, tenantOfClient, type EngineTestClientPlan } from '../saas/engineTestClient.js';

/**
 * saas-3.4c — prepare MAI's test client in STAGING for the engine (src/saas/engineTestClient.ts).
 *
 *   npm run saas:engine-test-client -- --client <uuid>            # DRY-RUN (default): read-only plan
 *   npm run saas:engine-test-client -- --client <uuid> --apply    # creates the test data + publishes
 *
 * Reads DATABASE_URL, MAI_ENV and MAI_ENGINE_TEST_CLIENT_IDS. Refuses outside staging and for any
 * client not in that list. Prints counts and names of the TEST data only.
 */
const show = (title: string, p: EngineTestClientPlan): string[] => [
  title,
  `  services to create:          ${p.servicesToCreate.length ? p.servicesToCreate.join(', ') : '-'}`,
  `  services to offer at site:   ${p.servicesToOffer.length ? p.servicesToOffer.join(', ') : '-'}`,
  `  test barbers to create:      ${p.staffToCreate.length ? p.staffToCreate.join(', ') : '-'}`,
  `  barber-service links to add: ${p.staffServiceLinksToCreate}`,
  `  configuration:               ${p.publish === 'publish' ? 'save + publish' : 'already published (unchanged)'}`,
];

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const i = process.argv.indexOf('--client');
  const clientId = i > 0 ? (process.argv[i + 1] ?? '') : '';
  let host = '(unparseable)';
  try { host = new URL(process.env.DATABASE_URL ?? '').hostname; } catch { /* keep */ }
  const out = [`=== saas-3.4c engine test client — ${apply ? 'APPLY' : 'DRY-RUN (read-only)'} — ${host} ===`];
  try {
    if (!/^[0-9a-f-]{36}$/i.test(clientId)) throw new EngineTestClientRefused('Falta --client <uuid>.');
    const tenantId = await tenantOfClient(clientId);
    if (!tenantId) throw new EngineTestClientRefused('El cliente no existe.');
    if (!apply) {
      out.push(...show('plan:', await planEngineTestClient(tenantId, clientId)));
      out.push('(run with --apply to write)');
    } else {
      const r = await applyEngineTestClient(tenantId, clientId);
      out.push(...show('before:', r.before));
      out.push(r.versionNo === null ? 'configuration: unchanged' : `configuration: published as version ${r.versionNo}`);
      out.push(...show('after (expected nothing left to do):', r.after));
    }
  } catch (err) {
    if (!(err instanceof EngineTestClientRefused)) throw err;
    out.push(`REFUSED, nothing changed: ${err.message}`);
    process.exitCode = 1;
  }
  // eslint-disable-next-line no-console
  console.log(out.join('\n'));
}

main().finally(() => pool.end());
