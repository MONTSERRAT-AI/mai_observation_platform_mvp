import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * §6/§9 SOURCE CONTRACT — Contacts and the pipeline are separate views of one customer, LINKED:
 *  - a contact's single pipeline signal (the open sale's stage) deep-links to that sale's drawer;
 *  - the record's every sale links to its drawer too;
 *  - the board opens that drawer from its separately authorized server-loaded card (never a set-state-in-effect);
 *  - and the machine (bot) contact shape is UNCHANGED by §5's deletions — it never carried
 *    owner/tasks/do_not_contact, and must not start to.
 */
const web = fileURLToPath(new URL('../../web/', import.meta.url));
const read = (rel: string): string => readFileSync(`${web}${rel}`, 'utf8');
const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('§6 the contacts list carries ONE pipeline signal that links to the open sale, else "Sin venta abierta"', () => {
  const t = read('components/contacts/ContactsTable.tsx');
  // The signal is shown only for an OPEN sale, and it is a real link into that sale's drawer.
  assert.match(t, /c\.pipeline_status === "open" && c\.pipeline_opportunity_id && c\.pipeline_stage/, 'the signal is the OPEN sale');
  assert.match(t, /\/clients\/\$\{clientId\}\/pipeline\?opp=\$\{c\.pipeline_opportunity_id\}/, 'it deep-links to that sale (?opp=)');
  assert.ok(t.includes('Sin venta abierta'), 'no open sale reads "Sin venta abierta"');
  // The deep-link must lift above the row's stretched name link to be clickable.
  assert.match(t, /pipeline\?opp=[\s\S]{0,200}relative z-10/, 'the pipeline link sits above the row overlay');
});

test('§6 the pipeline page validates ?opp= and hands it to the board', () => {
  const page = read('app/clients/[clientId]/pipeline/page.tsx');
  assert.match(page, /sp\.opp && isUuid\(sp\.opp\)/, '?opp= is validated as a UUID (unknown → no open)');
  assert.ok(page.includes('getPipelineBoardDetail(scope.tenantId, client.id, openOppId)'), 'detail is authorized independently of the visible page');
  assert.match(page,/const initialCard = detail \? toBoardCard\(detail, canViewPayments/,'the separately authorized detail is money-redacted before serialization');
  assert.match(page,/let panel = \{ cards, initialCard, summary:/,'the gated detail enters the server panel data');
  assert.match(page,/panelProps = \{\s*clientId: client\.id, \.\.\.panel/,'the panel contract preserves the authorized detail');
  assert.ok(page.includes('<PipelinePanel {...panelProps}/>'), 'the gated panel data is handed to the component');
});

test('§6 the board initializes the separately loaded detail without a set-state effect', () => {
  const panel = read('components/pipeline/PipelinePanel.tsx');
  assert.match(panel, /useState<BoardCard\s*\|\s*null>\(initialCard\)/);
  assert.ok(panel.includes('key={selected.id}'));
  const effects = stripComments(panel).match(/useEffect\([\s\S]*?\n {2}\}/g) ?? [];
  for (const effect of effects) assert.ok(!effect.includes('initialCard'));
});

test('§6 the record links every sale to its own drawer', () => {
  const card = read('components/contacts/ContactOpportunityCard.tsx');
  assert.match(card, /\/clients\/\$\{clientId\}\/pipeline\?opp=\$\{opp\.id\}/, 'each OppBlock links to its sale');
  assert.ok(card.includes('clientId: string'), 'the card takes the validated clientId');
});

test('§5/§9 the machine (bot) contact shape never carried owner / tasks / do_not_contact — and still does not', () => {
  const src = stripComments(read('lib/crmApi.ts'));
  for (const retired of ['owner_user_id', 'assigned_to', 'do_not_contact', 'crm_tasks']) {
    assert.ok(!src.includes(retired), `the machine projection must not reference "${retired}"`);
  }
  // The bot's three shapes are intact (buscar_cliente reads these — their field sets are unchanged).
  for (const shape of ['interface MachineContact', 'interface CompactContact', 'interface EnrichmentContact']) {
    assert.ok(src.includes(shape), `${shape} still exists`);
  }
});
