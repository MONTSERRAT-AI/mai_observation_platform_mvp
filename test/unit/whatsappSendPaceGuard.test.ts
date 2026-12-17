import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * saas-ES PR 3d — every place that sends a WhatsApp message (a POST to `{phone}/messages`, or a call
 * to one of the sender helpers) goes through the shared pace first. A new send path without it fails here.
 */
const root = new URL('../../', import.meta.url).pathname;
function files(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap((f) => {
    const p = join(dir, f);
    return statSync(join(root, p)).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(f) ? [p] : [];
  });
}
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
/** Helpers that POST without pacing: their CALLERS must pace. (sendReminderToMeta paces inside.) */
const SENDERS = /\b(sendOfficialMetaText|sendTestMessage|sendOfficialTemplate)\(/;
/** Where those helpers (and the generic Graph client) are defined: checked through their callers. */
const DEFINERS = new Set(['src/connections/checks.ts', 'src/inboxTemplates/meta.ts', 'src/connections/graph.ts']);

test('every WhatsApp send path is paced (saas-ES 3d)', () => {
  const offenders: string[] = [];
  for (const f of [...files('src'), ...files('web/lib'), ...files('web/app')]) {
    const code = strip(readFileSync(join(root, f), 'utf8'));
    const postsMessages = /\/messages`/.test(code) && /method:\s*'POST'/.test(code);
    const callsSender = SENDERS.test(code.replace(/export async function \w+\(/g, ''));
    if (!postsMessages && !callsSender) continue;
    if (DEFINERS.has(f)) continue;
    if (!code.includes('paceWhatsappSend(')) offenders.push(f);
  }
  assert.deepEqual(offenders, []);
});
