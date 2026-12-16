import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * ux-2 — SOURCE CONTRACT for the ficha system (docs/ux/ficha-system.md). It pins the rules a
 * restyle could silently break: sentence case, tokens only, Spanish copy, one origin chip, the
 * review page's two gates, and that no production screen uses the new fichas before ux-3/ux-4.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const r = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
function files(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(join(ROOT, dir))) {
    const rel = join(dir, e);
    if (e === 'node_modules' || e === '.next') continue;
    if (statSync(join(ROOT, rel)).isDirectory()) files(rel, out);
    else if (/\.(tsx?|ts)$/.test(e)) out.push(rel);
  }
  return out;
}
const FICHA = [...files('web/components/ficha'), ...files('web/lib/ficha')];
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('sentence case: no ALL-CAPS labels, no tracked-out caps', () => {
  for (const f of FICHA) {
    const src = code(r(f));
    assert.ok(!/\buppercase\b|text-transform/.test(src), `${f}: no uppercase`);
    assert.ok(!/\btracking-(wide|wider|widest)\b/.test(src), `${f}: no tracked caps`);
  }
});

test('light and dark come from tokens only: no hex colours, no `dark:` variants, no theme reads', () => {
  for (const f of files('web/components/ficha')) {
    const src = code(r(f));
    assert.ok(!/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b(?=[\s"'`;)])/.test(src), `${f}: no hex colour`);
    assert.ok(!/(bg|text|border|ring|fill|stroke)-\[#/.test(src), `${f}: no hard-coded colour utility`);
    assert.ok(!/(?<![\w-])dark:/.test(src), `${f}: no dark: variant`);
    assert.ok(!/\buseTheme\s*\(|\bresolvedTheme\b/.test(src), `${f}: never reads the theme`);
    assert.ok(!/\bshadow-(sm|md|lg|xl|2xl)\b/.test(src), `${f}: elevation only through the shadow tokens`);
  }
});

test('Spanish everywhere: none of the English labels the audit found', () => {
  const banned = [/custom fields/i, /\bMerge\b/, /\bDismiss\b/, /"Customer"/, /Open conversation/i, /Preferred/i, /\bUnqualified\b/i, /ID de canal"/];
  // ux-3: and every surface that hosts a ficha, plus the full page's timeline.
  const HOSTS = [
    'web/components/contacts/ContactFicha.tsx',
    'web/components/contacts/ContactRecordPage.tsx',
    'web/components/contacts/OriginAssignForm.tsx',
    'web/components/contacts/ContactTimeline.tsx',
    'web/components/contacts/DuplicateCandidates.tsx',
    'web/components/inbox/InboxFicha.tsx',
    'web/components/pipeline/PipelineFicha.tsx',
  ];
  for (const f of [...FICHA, ...HOSTS]) {
    const src = code(r(f));
    for (const b of [...banned, /"(Agent|Automation|System)"/, /\d+\} messages|>Keep:|>Duplicate:/]) assert.ok(!b.test(src), `${f}: ${b}`);
  }
});

test('one origin chip for the platform: the ficha draws components/ui/OriginChip', () => {
  assert.ok(r('web/components/ficha/Chips.tsx').includes('from "@/components/ui/OriginChip"'));
  const defs = files('web').filter((f) => /export function OriginChip\(/.test(r(f)));
  assert.deepEqual(defs, ['web/components/ui/OriginChip.tsx']);
});

test('the footer type allows two buttons and an overflow, nothing more; cancel/no-show confirm first', () => {
  const shell = r('web/components/ficha/FichaShell.tsx');
  const sig = shell.slice(shell.indexOf('export function FichaFooter('), shell.indexOf('}) {', shell.indexOf('export function FichaFooter(')));
  assert.deepEqual([...sig.matchAll(/^\s{2}(\w+)\??:/gm)].map((m) => m[1]), ['primary', 'secondary', 'overflow', 'onConfirmRequest']);
  const build = r('web/lib/ficha/build.ts');
  assert.ok(/key: "cancel",\s*label: "Cancelar cita",\s*confirm:/.test(build) && /key: "no_show",\s*label: "Marcar inasistencia",\s*confirm:/.test(build));
});

test('/dev/fichas: staging or local dev only, agency users only, a 404 for everyone else; read-only', () => {
  const page = r('web/app/dev/fichas/page.tsx');
  assert.ok(page.includes('if (!(isStagingEnv() || process.env.NODE_ENV !== "production")) notFound();'));
  assert.ok(page.includes('if (!hasFullAccess(scope)) notFound();'));
  assert.ok(page.indexOf('notFound();') < page.indexOf('loadFichaReview('), 'gates before any data');
  for (const f of ['web/lib/ficha/review.ts', 'web/lib/ficha/load.ts', 'web/app/dev/fichas/page.tsx']) {
    assert.ok(!/\b(INSERT|UPDATE|DELETE)\s/i.test(code(r(f)).replace(/updated_at|UPDATE"\)/g, '')), `${f}: SELECT only`);
  }
  assert.ok(!/Action\(/.test(r('web/components/ficha/review/FichaReview.tsx')), 'the board calls no server action');
});

test('the fichas reach production only through the rolled-out surfaces (ux-3), never as a local copy', () => {
  const users = [...files('web/app'), ...files('web/components'), ...files('web/lib')]
    .filter((f) => !f.startsWith(join('web', 'components', 'ficha')) && !f.startsWith(join('web', 'lib', 'ficha')))
    .filter((f) => /from ["']@\/(components|lib)\/ficha\//.test(r(f)))
    .map((f) => relative('web', f))
    .sort();
  assert.deepEqual(users, [
    'app/api/inbox/[clientId]/conversations/[conversationId]/contact/route.ts', // ux-3 B: the Inbox ficha, built for the viewer
    'app/clients/[clientId]/contacts/[contactId]/page.tsx', // ux-3 D: the full contact page, built for the viewer
    'app/clients/[clientId]/contacts/page.tsx', // ux-3 A: the Contactos ficha, built for the viewer
    'app/clients/[clientId]/scheduling/agenda/page.tsx', // the shared title rule for «Agendar»
    'app/dev/fichas/page.tsx',
    'components/ClientInboxWorkspace.tsx', // ux-4 A: the Inbox ficha opens in the shared dock
    'components/contacts/ContactFicha.tsx',
    'components/contacts/ContactRecordPage.tsx',
    'components/contacts/ContactsTable.tsx', // ux-4 D: the list uses the shared avatar, chips and professional label
    'components/contacts/OriginAssignForm.tsx',
    'components/contacts/form/ContactFormDrawer.tsx', // ux-4 A: «Nuevo contacto» shares the dock's breakpoint
    'components/contacts/form/ContactSections.tsx', // ux-4 D: the editor's client-type chip is the shared one
    'components/contacts/usePersonFichaActions.ts',
    'components/inbox/InboxFicha.tsx',
    'components/pipeline/PipelineFicha.tsx',
    'components/scheduling/AgendaView.tsx', // ux-4 B: the appointment ficha opens in the shared dock
    'components/scheduling/MyDayPanel.tsx', // fase-4b: «Mi día»'s charge step opens in the shared dock
    'components/scheduling/OccupancyScreen.tsx', // fase-5 B: the Ocupación day detail opens in the shared dock
    'components/scheduling/agenda/AgendaAppointmentFicha.tsx', // ux-4 B: the Agenda hosts the shared AppointmentFicha
    'components/scheduling/agenda/ChargePanel.tsx', // ux-4 B: the charge step fills the dock
    'components/scheduling/agenda/SidePanel.tsx', // ux-4 B: a side panel inside a dock fills it
    'components/turns/turnsKit.tsx', // saas-5a: the turn's customer is titled by the shared rule (personTitle)
  ]);
  // A surface hosts the shared ficha; it never re-draws a section of its own.
  for (const f of ['web/components/contacts/ContactFicha.tsx', 'web/components/inbox/InboxFicha.tsx', 'web/components/pipeline/PipelineFicha.tsx', 'web/components/contacts/ContactRecordPage.tsx']) {
    const src = code(r(f));
    assert.ok(/<(PersonFicha|PersonRecord)\b/.test(src), `${f} renders the shared PersonFicha / PersonRecord`);
    assert.doesNotMatch(src, /<(FichaSection|FichaRow|SaleProgress|ApptRow)\b|function Ficha\w+\(/, `${f} has no local section`);
  }
});

test('MAI does not call: no «Llamar», tel: link or phone icon anywhere in the ficha system', () => {
  assert.ok(FICHA.length > 5);
  for (const f of FICHA) assert.doesNotMatch(r(f), /tel:|IconPhone|label: "Llamar"/, `${f} has no call action`);
  const doc = r('docs/ux/ficha-system.md');
  assert.match(doc, /MAI does not call/);
  assert.match(doc, /Esta persona aún no ha escrito por WhatsApp/);
  assert.match(doc, /Conversación» is always first/);
});

test('the rules are written down', () => {
  assert.ok(existsSync(join(ROOT, 'docs/ux/ficha-system.md')));
  const doc = r('docs/ux/ficha-system.md');
  for (const must of ['FichaDock', 'never as an overlay', 'Conversación', 'Llamar', 'Agendar', 'Abrir ficha completa', 'Detalles técnicos', 'payments.view', 'StaffAvatar', 'OriginChip', '/dev/fichas']) {
    assert.ok(doc.includes(must), `the doc covers ${must}`);
  }
});
