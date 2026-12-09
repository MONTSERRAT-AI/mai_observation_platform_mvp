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
  assert.ok(page.includes('initialCard={initialCard}'), 'the gated detail card is passed to the panel');
});

test('§6 the board initializes the separately loaded detail without a set-state effect', () => {
  const panel = read('components/pipeline/PipelinePanel.tsx');
  assert.match(panel, /useState<BoardCard\s*\|\s*null>\(initialCard\)/);
  // ux-4 A: the dock stays mounted across sales; the ficha inside is keyed by the sale.
  assert.ok(read('components/pipeline/PipelineFicha.tsx').includes('<PersonFicha key={opportunityId}'));
  const effects = stripComments(panel).match(/useEffect\([\s\S]*?\n {2}\}/g) ?? [];
  for (const effect of effects) assert.ok(!effect.includes('initialCard'));
});

test('§6 the record links every sale to its own drawer', () => {
  // ux-3: the sale section links through the shared rule; only inside the Pipeline is it unlinked.
  assert.match(read('lib/ficha/rules.ts'), /sale: \(clientId: string, opportunityId: string\) => `\/clients\/\$\{clientId\}\/pipeline\?opp=\$\{opportunityId\}`/);
  assert.ok(read('lib/ficha/build.ts').includes('href: context === "pipeline" ? null : fichaHref.sale(raw.clientId, sale.id)'));
});

test('§5/§9 the machine (bot) contact shape never carried owner / tasks / do_not_contact — and still does not', () => {
  // saas-3.1: the projections moved to the shared tools layer; the web crmApi.ts re-exports them.
  const src = stripComments(readFileSync(fileURLToPath(new URL('../../src/tools/crm/contacts.ts', import.meta.url)), 'utf8'));
  for (const retired of ['owner_user_id', 'assigned_to', 'do_not_contact', 'crm_tasks']) {
    assert.ok(!src.includes(retired), `the machine projection must not reference "${retired}"`);
  }
  // The bot's three shapes are intact (buscar_cliente reads these — their field sets are unchanged).
  for (const shape of ['interface MachineContact', 'interface CompactContact', 'interface EnrichmentContact']) {
    assert.ok(src.includes(shape), `${shape} still exists`);
  }
});
