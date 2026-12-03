import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { closeDb } from './fixtures.js';
import { customFieldValueExpr, mappingValueExprFromColumns } from '../../src/db/customFieldSql.js';
import { buildExecutionResolver, extractMapping, METADATA_NODE_NAME } from '../../src/n8n/executionData.js';

/** data-3: the column-driven extraction (value dashboard evidence) returns EXACTLY what the
 *  bound-param seam and the JS resolver return for the same mapping — one rule, three entry points. */
after(closeDb);

const item = (json: unknown) => ({ main: [[{ json }], []] });
const RAW = {
  resultData: {
    runData: {
      Trigger: [{ data: { main: [[{ json: { contacts: [{ user_id: 'CO.123' }], messages: [{ id: 'in-1' }] } }]] } }],
      'Send message': [{ data: item({ messages: [{ id: 'wamid.ABC' }] }) }],
      'Failed send': [{ data: { main: [[], [{ json: { error: { message: 'x' } } }]] } }],
      '③ Push': [{ data: item({ message_id: '0b7a3d0e-0000-4000-8000-000000000001', n: 7 }) }],
    },
    metadata: { reply: { id: 'meta-1' } },
  },
};

const CASES: Array<[string | null, string | null]> = [
  ['Send message', 'messages.0.id'],
  ['Trigger', 'contacts.0.wa_id'],      // absent field
  ['Trigger', 'contacts.0.user_id'],
  ['Failed send', 'messages.0.id'],     // error branch only → nothing sent
  ['③ Push', 'message_id'],
  ['③ Push', 'n'],
  ['Missing node', 'x'],
  [METADATA_NODE_NAME, 'reply.id'],
  [null, 'x'],                          // role not configured
  ['Send message', null],
];

test('mappingValueExprFromColumns ≡ customFieldValueExpr ≡ extractMapping', async () => {
  const resolver = buildExecutionResolver(RAW);
  for (const [node, path] of CASES) {
    const params: unknown[] = [JSON.stringify(RAW), node, path];
    const colExpr = mappingValueExprFromColumns('$1::jsonb', '$2::text', '$3::text');
    const seamExpr = node !== null && path !== null ? customFieldValueExpr({ nodeName: node, jsonPath: path }, '$1::jsonb', params) : 'NULL';
    const r = await query<{ col: string | null; seam: string | null }>(`SELECT ${colExpr} AS col, ${seamExpr} AS seam`, params);
    const js = node !== null && path !== null ? extractMapping(resolver, node, path) : undefined;
    const jsText = js === undefined || js === null ? null : typeof js === 'string' ? js : JSON.stringify(js);
    assert.equal(r.rows[0].col, jsText, `${node} / ${path}: column-driven vs resolver`);
    assert.equal(r.rows[0].col, r.rows[0].seam, `${node} / ${path}: column-driven vs bound seam`);
  }
});
