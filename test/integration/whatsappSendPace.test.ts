import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { paceWhatsappSend } from '../../src/connections/sendPace.js';
import { closeDb } from './fixtures.js';

/**
 * saas-ES PR 3d — the shared per-number pace against PostgreSQL: concurrent senders never exceed the
 * limit in any second of the database clock, numbers are independent, the wait is bounded, and old
 * rows are tidied.
 */

let n = 0;
const phone = () => `9${String(Date.now()).slice(-9)}${String(++n).padStart(3, '0')}`;
const used: string[] = [];
after(async () => {
  if (used.length) await query(`DELETE FROM whatsapp_send_pace WHERE phone_number_id = ANY($1::text[])`, [used]);
  await closeDb();
});

test('concurrent senders on one number never pass the limit in any second, and all of them go', async () => {
  const p = phone(); used.push(p);
  const results = await Promise.all(Array.from({ length: 7 }, () => paceWhatsappSend(p, { perSecond: 3 })));
  assert.equal(results.filter((r) => r.paced).length, 7, 'everyone gets a slot');
  assert.ok(results.some((r) => r.waitedMs > 0), 'some had to wait for the next second');
  const rows = (await query<{ sent: number }>(`SELECT sent FROM whatsapp_send_pace WHERE phone_number_id = $1`, [p])).rows;
  // A waiter's attempt in a full second is counted too, so the GRANTED sends per second are min(sent, limit).
  const granted = rows.reduce((sum, r) => sum + Math.min(r.sent, 3), 0);
  assert.equal(granted, 7);
  assert.ok(rows.length >= 3, 'seven sends at three per second need at least three seconds of the database clock');
});

test('numbers are independent', async () => {
  const a = phone(), b = phone(); used.push(a, b);
  for (let i = 0; i < 3; i++) await paceWhatsappSend(a, { perSecond: 3 });
  const r = await paceWhatsappSend(b, { perSecond: 3, maxWaitMs: 0 });
  assert.deepEqual(r, { waitedMs: 0, paced: true });
});

test('the wait is bounded: a full second past the maximum wait lets the send go (never holds a reply forever)', async () => {
  const p = phone(); used.push(p);
  await paceWhatsappSend(p, { perSecond: 1 });
  const sleeps: number[] = [];
  const r = await paceWhatsappSend(p, { perSecond: 1, maxWaitMs: 0, sleep: async (ms) => { sleeps.push(ms); } });
  // Either the second rolled over (paced) or the bound let it go unpaced; it never sleeps past the bound.
  assert.deepEqual(sleeps, []);
  assert.equal(r.waitedMs, 0);
});

test('fail-open on a value the counter cannot hold, and old rows are tidied by the first send of a second', async () => {
  assert.deepEqual(await paceWhatsappSend('not-a-number'), { waitedMs: 0, paced: false });
  const p = phone(); used.push(p);
  await query(`INSERT INTO whatsapp_send_pace (phone_number_id, second, sent) VALUES ($1, date_trunc('second', now() - interval '5 minutes'), 9)`, [p]);
  // Wait for a fresh second so this call is its first send.
  await new Promise((r) => setTimeout(r, 1000 - (Date.now() % 1000) + 20));
  await paceWhatsappSend(p);
  const old = (await query(`SELECT 1 FROM whatsapp_send_pace WHERE phone_number_id = $1 AND second < now() - interval '1 minute'`, [p])).rowCount;
  assert.equal(old, 0);
});
