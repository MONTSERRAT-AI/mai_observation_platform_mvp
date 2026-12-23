import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { ENGINE_MODEL } from '../../src/engine/provider.js';
import { ShadowBudget, CAP } from '../support/shadowBudget.js';

const init = { body: JSON.stringify({ model: ENGINE_MODEL.model, input: 'Prueba' }) };
const reply = () => Response.json({ status: 'completed', usage: { input_tokens: 1000, output_tokens: 50,
  input_tokens_details: { cached_tokens: 200 } } });

test('shadow budget: charge metered usage and refuse BEFORE another request would exceed the cap', async () => {
  const b = new ShadowBudget();
  await b.request(init, async data => {
    assert.equal(JSON.parse(String(data.body)).max_output_tokens, 4096);
    return reply();
  });
  assert.equal(b.spent, 0.000224);
  b.spent = CAP - 0.001;
  let sent = false;
  await assert.rejects(b.request(init, async () => { sent = true; return reply(); }));
  assert.ok(!sent && b.stopped);
  assert.equal(b.calls, 1);
});

test('shadow budget: unknown usage or network failure freezes the run, including retries', async () => {
  for (const send of [async () => Response.json({}), async () => { throw new Error('timeout'); }]) {
    const b = new ShadowBudget();
    await assert.rejects(b.request(init, send));
    assert.ok(b.stopped && b.spent > 0 && b.spent < CAP);
    await assert.rejects(b.request(init, async () => reply()));
    assert.equal(b.calls, 1);
  }
});


test('shadow budget: keep previous reservations and expose only a safe error code', async () => {
  assert.throws(() => new ShadowBudget(-1));
  assert.throws(() => new ShadowBudget(NaN));
  const b = new ShadowBudget(0.1);
  await assert.rejects(b.request(init, async () =>
    Response.json({ error: { code: 'expired_secret_key', message: 'private' } }, { status: 401 })));
  assert.deepEqual(b.failure, { http: 401, code: 'expired_secret_key' });
  assert.ok(b.stopped && b.spent > 0.1);
});
