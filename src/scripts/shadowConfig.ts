import { pool } from '../db/client.js';
import { applyShadowConfig, planShadowConfig, ShadowConfigRefused, SHADOW_VERSIONS } from '../saas/shadowConfig.js';

/**
 * saas-S — publish Gallery's shadow configuration (src/saas/shadowConfig.ts) for a client on
 * MAI_ENGINE_SHADOW_CLIENT_IDS.
 *
 *   npm run saas:shadow-config -- --client <uuid>            # DRY-RUN (default): read-only plan
 *   npm run saas:shadow-config -- --client <uuid> --apply    # save + publish (a new version)
 *
 * Prints the database host, the client's name, the versions — never a secret.
 */
async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const i = process.argv.indexOf('--client');
  const clientId = i > 0 ? (process.argv[i + 1] ?? '') : '';
  let host = '(unparseable)';
  try { host = new URL(process.env.DATABASE_URL ?? '').hostname; } catch { /* keep */ }
  const out = [`=== saas-S shadow config — ${apply ? 'APPLY' : 'DRY-RUN (read-only)'} — ${host} ===`];
  try {
    if (!/^[0-9a-f-]{36}$/i.test(clientId)) throw new ShadowConfigRefused('Falta --client <uuid>.');
    if (!apply) {
      const p = await planShadowConfig(clientId);
      out.push(`client: ${p.clientName}`, `published now: ${p.current ? `${p.current.core} + ${p.current.pack}` : 'none'}`,
        `target: ${SHADOW_VERSIONS.core} + ${SHADOW_VERSIONS.pack}, «tu», confirmation off`, `action: ${p.action}`, '(run with --apply to write)');
    } else {
      const r = await applyShadowConfig(clientId);
      out.push(`client: ${r.plan.clientName}`, r.versionNo === null ? 'configuration: unchanged' : `configuration: published as version ${r.versionNo}`);
    }
  } catch (err) {
    if (!(err instanceof ShadowConfigRefused)) throw err;
    out.push(`REFUSED, nothing changed: ${err.message}`);
    process.exitCode = 1;
  }
  // eslint-disable-next-line no-console
  console.log(out.join('\n'));
}

main().finally(() => pool.end());
