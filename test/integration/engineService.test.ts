import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { closeDb } from './fixtures.js';

/**
 * saas-3.4a — the Engine SERVICE as Railway runs it: its own process from src/engineMain.ts, GET
 * /health on $PORT, and a graceful stop on SIGTERM (exit 0). Without staging variables it serves no
 * client and has no agent (3.4a), so it must say «idle» and still be healthy (200).
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

after(async () => { await closeDb(); });

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

test('the Engine service boots, answers /health (idle, healthy), writes its heartbeat and stops cleanly on SIGTERM', async () => {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), DATABASE_URL: process.env.TEST_DATABASE_URL, ENGINE_SHUTDOWN_GRACE_SECONDS: '2', LOG_LEVEL: 'warn' };
  delete env.MAI_ENV;
  delete env.MAI_ENGINE_TEST_CLIENT_IDS;
  delete env.SENTRY_DSN;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/engineMain.ts'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += String(d); });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  try {
    let body: any = null;
    let status = 0;
    for (let i = 0; i < 100 && !body; i++) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        status = res.status;
        body = await res.json();
      } catch { /* not listening yet */ }
    }
    assert.ok(body, `no /health answer. stderr: ${stderr.slice(0, 2000)}`);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.service, 'engine');
    assert.equal(body.status, 'idle');
    assert.equal(body.idleReason, 'agent_not_built');
    assert.equal(body.clients, 0, 'production rules: no client');
    assert.equal(body.database, 'ok');
    const notFound = await fetch(`http://127.0.0.1:${port}/other`);
    assert.equal(notFound.status, 404);
    const beat = (await query<{ status: string }>(`SELECT status FROM ops_heartbeats WHERE name = 'engine'`)).rows[0];
    assert.equal(beat?.status, 'inert');
    child.kill('SIGTERM');
    const code = await Promise.race([exited, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 10_000))]);
    assert.equal(code, 0, `exit code; stderr: ${stderr.slice(0, 2000)}`);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});
