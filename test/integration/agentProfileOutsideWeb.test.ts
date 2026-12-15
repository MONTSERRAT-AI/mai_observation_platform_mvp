import './utcProcess.js';
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { assemblePrompt } from '../../src/agentProfile/assemble.js';
import { loadBusinessSnapshot } from '../../src/agentProfile/businessData.js';
import { GALLERY_V1_PAYLOAD } from '../../src/agentProfile/galleryV1.js';
import { getPublishedProfile, publishDraft, saveDraft } from '../../src/agentProfile/versions.js';
import { cleanupTenant, closeDb, seedScenario } from './fixtures.js';

/**
 * saas-3.3 — the configuration layer runs OUTSIDE the web app, the way the engine (its own Railway
 * service) will run it: a child process with no web path alias, no react-server condition and only
 * the repo root's node_modules loads src/agentProfile, reads the published configuration and the
 * live business data from the test database, and assembles the prompt. It must equal the prompt
 * assembled in this process.
 */

after(closeDb);

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const run = promisify(execFile);

test('src/agentProfile loads and assembles in a separate process with no web module, alias or react-server condition', async () => {
  const s = await seedScenario();
  try {
    await saveDraft({ tenantId: s.tenantId, clientId: s.clientId, payload: GALLERY_V1_PAYLOAD, actor: { userId: null, name: 'script:test' } });
    await publishDraft({ tenantId: s.tenantId, clientId: s.clientId, actor: { userId: null, name: 'script:test' } });
    const now = '2026-12-18T22:05:00.000Z';
    const turn = { context: { version: 1, mode: 'bot', conversation_id: 'c', through_message_id: 'm', history_is_authorization: false, messages: [], truncated: false }, currentText: 'hola', conversationId: 'c', messageId: 'm' };

    const dir = mkdtempSync(join(tmpdir(), 'mai-profile-'));
    const tsconfig = join(dir, 'tsconfig.json');
    writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true } }));
    const mod = (p: string) => JSON.stringify(new URL(p, `file://${ROOT}`).href);
    const script = `
      const { assemblePrompt } = await import(${mod('src/agentProfile/assemble.ts')});
      const { loadBusinessSnapshot } = await import(${mod('src/agentProfile/businessData.ts')});
      const { getPublishedProfile } = await import(${mod('src/agentProfile/versions.ts')});
      const { closePool } = await import(${mod('src/db/client.ts')});
      const p = JSON.parse(process.env.P);
      const now = new Date(p.now);
      const profile = await getPublishedProfile(p.tenantId, p.clientId);
      const business = await loadBusinessSnapshot({ tenantId: p.tenantId, clientId: p.clientId, now });
      const out = assemblePrompt({ profile, business, turn: { ...p.turn, now } });
      await closePool();
      process.stdout.write(JSON.stringify({ hash: out.promptHash, user: out.user, core: out.coreVersion }));
    `;
    const { stdout } = await run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: ROOT,
      env: { ...process.env, TSX_TSCONFIG_PATH: tsconfig, NODE_OPTIONS: '', P: JSON.stringify({ tenantId: s.tenantId, clientId: s.clientId, now, turn }) },
      maxBuffer: 16 * 1024 * 1024,
    });
    const child = JSON.parse(stdout.slice(stdout.indexOf('{"hash"')));

    const profile = await getPublishedProfile(s.tenantId, s.clientId);
    const business = await loadBusinessSnapshot({ tenantId: s.tenantId, clientId: s.clientId, now: new Date(now) });
    const here = assemblePrompt({ profile: profile!, business: business!, turn: { ...turn, now: new Date(now) } });
    assert.deepEqual(child, { hash: here.promptHash, user: here.user, core: 'core@1' });
  } finally {
    await cleanupTenant(s.tenantId);
  }
});
