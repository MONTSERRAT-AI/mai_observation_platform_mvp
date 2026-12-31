import { strict as assert } from 'node:assert';
import { randomUUID, randomInt } from 'node:crypto';
import { query } from '../../src/db/client.js';
import { EVAL_PROMPTS, seedEvalBusiness, dropEvalTenant, scopeOf } from '../../src/eval/seed.js';
import { allowEngineClient } from '../../src/eval/runner.js';
import { createAppointmentTool } from '../../src/tools/scheduling/appointments.js';
import { registerInboundMessage } from '../../src/messaging/register.js';
import { ManualClock } from '../../src/engine/clock.js';
import { EngineAgent } from '../../src/engine/engineAgent.js';
import { EngineRuntime } from '../../src/engine/runtime.js';
import { ENGINE_RULES } from '../../src/engine/rules.js';
import type { ModelProvider } from '../../src/engine/provider.js';
import { engineSide, type ShadowStep } from '../../src/shadow/review.js';
import { prepareCancellation, changeBeforeAnswer, reviewCancellation, type CancellationCase } from './cancellationMatrix.js';
import { advice, reviewClarification, type ClarificationCase } from './clarificationMatrix.js';
import { openingPrompt, prepareOpenings, reviewOpenings, type OpeningCase } from './openingMatrix.js';
import { service, staff, customer, review, type Example } from './shadowMatrix.js';

// Include even tables the test did not anticipate. Only the draft and its steps may change.
async function snapshot(tenant: string) {
  const tables = await query<{ name: string }>(`SELECT quote_ident(t.table_name) AS name
    FROM information_schema.tables t JOIN information_schema.columns c USING (table_schema, table_name)
    WHERE t.table_schema='public' AND t.table_type='BASE TABLE' AND c.column_name='tenant_id'
    AND t.table_name NOT IN ('agent_turns','agent_turn_steps') ORDER BY t.table_name`);
  const state: string[] = [];
  for (const { name } of tables.rows) {
    const r = await query(`SELECT md5(string_agg(x::text,'|' ORDER BY x::text)) AS h FROM public.${name} x
      WHERE tenant_id=$1`, [tenant]);
    state.push(name + ':' + r.rows[0].h);
  }
  return state;
}

export async function exercise(c: Example | ClarificationCase | CancellationCase | OpeningCase, provider: (client: string) => ModelProvider) {
  const prompt = 'core' in c ? EVAL_PROMPTS[c.core] : undefined;
  const b = await seedEvalBusiness('openings' in c ? openingPrompt : 'slots' in c ? EVAL_PROMPTS['core@5'] : prompt && {
    ...prompt, payload: { ...prompt.payload, about: { ...prompt.payload.about,
      otros: [...prompt.payload.about.otros, { tema: 'Asesoría de estilo', respuesta: advice }] } },
  });
  const { tenantId, clientId } = b;
  const restore = allowEngineClient(clientId);
  try {
    const wa = '57300' + String(randomInt(1000000, 10000000));
    await query("INSERT INTO client_assistant_settings (tenant_id,client_id,mode) VALUES ($1,$2,'shadow')", [tenantId, clientId]);
    let original: string | null = null;
    if ('own' in c && (c.own || c.id === 'ocupado')) {
      const r = await createAppointmentTool(scopeOf(b), { idempotencyKey: randomUUID(), body: {
        site_id: b.siteId, service, staff, day: c.day, time: '15:00',
        customer_name: c.own ? customer : 'Otro ejemplo', customer_phone: '+' + (c.own ? wa : wa.replace('57300','57301')),
      } });
      assert.ok(r.ok, 'Fallo al preparar la cita');
      original = (r.body.appointment as { id: string }).id;
    }
    const input = async (text: string, sender: 'bot' | 'user') => {
      const r = await registerInboundMessage({
        tenantId, clientId, threadNamespace: b.namespace, conversationRef: wa, sender, text,
        contentType: 'text', contentDetail: null, externalMessageId: 'wamid.' + randomUUID(),
        occurredAt: new Date(Date.now() - (sender === 'bot' ? 30000 : 0)), metadata: null,
        profileName: c.key === 'sin-nombre-2' ? 'sol_azul77' : null,
        channelLink: { accountId: b.accountId, recipientAddress: wa },
      });
      assert.ok(r.ok);
    };
    if ('openings' in c) await prepareOpenings(c, b);
    if ('slots' in c) original = await prepareCancellation(c, b, wa);
    async function runTurn(number: number) {
      const before = await snapshot(tenantId);
      let attempts = 0;
      const forbidden = async (): Promise<never> => { attempts++; throw new Error('Salida inesperada'); };
      const clock = new ManualClock(Date.now());
      const rt = new EngineRuntime({
        clock, agent: new EngineAgent({ provider: provider(clientId), sendEmail: forbidden }),
        sender: { send: forbidden, presence: forbidden }, sendEmail: forbidden, env: process.env,
        clientIds: () => [], shadowClientIds: () => [clientId], sweepMs: 0,
      });
      clock.advance(ENGINE_RULES.groupWaitMs + 1000);
      await rt.tick();
      await rt.drain();
      assert.equal(attempts, 0);
      assert.deepEqual(await snapshot(tenantId), before);
      const turns = await query('SELECT id, kind, output_mode, status, error_code, reply_message_id FROM agent_turns WHERE tenant_id=$1 ORDER BY created_at, id', [tenantId]);
      assert.equal(turns.rowCount, number, 'Un turno por mensaje de prueba');
      const turn = turns.rows[number - 1];
      assert.equal(turn.kind, 'shadow');
      assert.equal(turn.output_mode, 'draft');
      assert.equal(turn.reply_message_id, null);
      assert.equal(turn.status, 'drafted', 'Sin borrador: ' + turn.error_code);
      const steps = await query<ShadowStep>('SELECT kind,name,ok,error_code,payload FROM agent_turn_steps WHERE turn_id=$1 ORDER BY seq', [turn.id]);
      return steps.rows;
    }
    const multi = 'slots' in c && c.start;
    if (multi) {
      await input(multi, 'user');
      const first = await runTurn(1);
      const side = engineSide(first);
      assert.deepEqual(side.actions, []);
      assert.deepEqual(first.filter(s => s.kind === 'tool_call').map(s => s.name), ['ver_mis_citas']);
      assert.match(side.reply ?? '', /cuál.*cancel/i);
      // Only this synthetic harness can feed a shadow draft back as a sent message.
      await input(side.reply!, 'bot');
    }
    if (c.previous) await input(c.previous, 'bot');
    if ('slots' in c) await changeBeforeAnswer(c, b, original!);
    for (const text of ('slots' in c ? c.text.split('\n') : [c.text])) await input(text, 'user');
    const steps = await runTurn(multi ? 2 : 1);
    if ('openings' in c) return reviewOpenings(c, steps);
    if ('slots' in c) return reviewCancellation(c, steps, original!);
    return 'expected' in c ? reviewClarification(c, steps) : review(c, steps, original);
  } finally {
    restore();
    await dropEvalTenant(tenantId);
  }
}
