import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildSections, type NavContext } from '../../web/lib/sectionNav.js';
import { AGENCY_PERMISSIONS, SYSTEM_ROLE_PERMISSIONS, systemRoleEffectivePermissions, type SystemRoleKey } from '../../web/lib/permissions/catalog.js';

/**
 * ux-1 PR A — removals: the floating MAI launcher, and Inbox «Canales» / «Plantillas».
 * The work is archived on archive/inbox-channels-templates-2026-11; tables and data stay.
 */

const ROOT = resolve(process.cwd());
const WEB = join(ROOT, 'web');
const APP = join(WEB, 'app');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const DEF = 'dddddddd-0000-4000-8000-000000000003';
const ALL = ['inbox', 'crm', 'scheduling', 'catalog', 'campaigns', 'meetings'];
const agency = (): NavContext => ({ clientId: A, modules: ALL, isAgency: true, permissions: [...AGENCY_PERMISSIONS], staffBound: false, memberClientId: null, defaultClientId: DEF });
const member = (role: SystemRoleKey): NavContext => ({
  clientId: A, modules: ALL, isAgency: false, permissions: [...systemRoleEffectivePermissions(role, SYSTEM_ROLE_PERMISSIONS[role])],
  staffBound: role === 'staff', memberClientId: A, defaultClientId: null,
});
const ROLES: Array<[string, NavContext]> = [['agency', agency()], ['owner', member('owner')], ['setter', member('setter')], ['staff', member('staff')]];

/** Does an App Router page exist for this pathname? Static segments first, then a dynamic dir. */
function routeExists(pathname: string): boolean {
  const segments = pathname.split('?')[0].split('#')[0].split('/').filter(Boolean);
  const walk = (dir: string, rest: string[]): boolean => {
    const entries = readdirSync(dir).filter((e) => statSync(join(dir, e)).isDirectory());
    // Route groups `(x)` do not add a segment.
    for (const g of entries.filter((e) => /^\(.+\)$/.test(e))) if (walk(join(dir, g), rest)) return true;
    if (rest.length === 0) return existsSync(join(dir, 'page.tsx'));
    const [head, ...tail] = rest;
    if (entries.includes(head) && walk(join(dir, head), tail)) return true;
    return entries.filter((e) => /^\[[^.].*\]$/.test(e)).some((d) => walk(join(dir, d), tail));
  };
  return walk(APP, segments);
}

test('Canales and Plantillas have no page: the routes are gone', () => {
  assert.equal(existsSync(join(APP, 'clients/[clientId]/inbox/canales')), false);
  assert.equal(existsSync(join(APP, 'clients/[clientId]/inbox/plantillas')), false);
});

test('the only route that could catch /inbox/canales|plantillas 404s them for every role', () => {
  // /inbox/<segment> falls into the legacy [conversationId] redirect. A non-UUID segment is
  // notFound() whatever the role (and an unauthorized role or a disabled module is notFound too).
  const src = read('web/app/clients/[clientId]/inbox/[conversationId]/page.tsx');
  assert.match(src, /if \(!can\(scope, "inbox\.view", clientId\)\) notFound\(\);/);
  assert.match(src, /if \(!isUuid\(id\)\) notFound\(\);/);
  assert.ok(src.indexOf('isUuid(id)') < src.indexOf('getConversationForClient('), 'the slug is rejected before any lookup');
});

test('nav: no role sees Canales/Plantillas, Inbox is a plain link, and every link has a page', () => {
  for (const [name, ctx] of ROLES) {
    const sections = buildSections(ctx);
    const inbox = sections.find((s) => s.id === 'inbox');
    if (inbox) {
      assert.equal(inbox.kind, 'link', `${name}: Inbox has no submenu`);
      assert.deepEqual(inbox.pages.map((p) => p.label), ['Conversaciones'], `${name}: only Conversaciones`);
    }
    for (const s of sections) {
      for (const p of s.pages) {
        assert.ok(!/\/inbox\/(canales|plantillas)/.test(p.href), `${name}: ${p.href} is a removed route`);
        assert.ok(routeExists(p.href), `${name}: «${p.label}» → ${p.href} has no page (dead link)`);
      }
    }
  }
});

test('no source in web/ still links to the removed routes', () => {
  const offenders: string[] = [];
  const scan = (dir: string) => {
    for (const e of readdirSync(dir)) {
      if (e === 'node_modules' || e === '.next') continue;
      const p = join(dir, e);
      if (statSync(p).isDirectory()) scan(p);
      else if (/\.(tsx?|css)$/.test(e) && /\/inbox\/(canales|plantillas)\b/.test(readFileSync(p, 'utf8'))) offenders.push(p.slice(ROOT.length + 1));
    }
  };
  scan(WEB);
  assert.deepEqual(offenders, []);
});

test('the floating MAI launcher is not mounted; the mascot artwork is kept', () => {
  assert.equal(existsSync(join(WEB, 'components/inbox/MaiAssistant.tsx')), false);
  assert.ok(!read('web/components/inbox/InboxModuleFrame.tsx').includes('MaiAssistant'));
  assert.ok(existsSync(join(WEB, 'components/inbox/MaiMascot.tsx')), 'the artwork stays for the bot indicator');
  assert.match(read('web/app/globals.css'), /\[data-mai-mascot\]/);
});

test('kept on purpose: tables, the pilot code, the composer pieces and outbound templates', () => {
  // No destructive migration: the migrations that create the kept tables are still the only ones
  // that mention them (ux-1 adds none).
  const migrations = readdirSync(join(ROOT, 'migrations')).filter((f) => /inbox-channels|inbox-templates|mai-snoozes|inbox-quick-replies/.test(f));
  assert.deepEqual(migrations.sort(), ['1850000000000_inbox-channels.ts', '1850100000000_inbox-templates.ts', '1850200000000_mai-snoozes.ts', '1850300000000_inbox-quick-replies.ts']);
  // The native WhatsApp assistant pilot: unreachable from the UI now, but its code is kept.
  for (const f of ['web/components/NativeAssistantAccountPanel.tsx', 'web/lib/nativeAssistantActions.ts', 'src/nativeAssistant/worker.ts']) assert.ok(existsSync(join(ROOT, f)), `${f} kept`);
  // The Meta webhook receiver and the worker loops are untouched.
  assert.ok(existsSync(join(APP, 'api/inbox-channels/meta/route.ts')));
  const worker = read('src/index.ts');
  for (const loop of ['startOutbound();', 'startNativeAssistant();', 'startAutoReturn();']) assert.ok(worker.includes(loop), `${loop} still runs`);
  // Inbox composer: official-template selector and quick-reply insertion still work.
  assert.match(read('web/components/inbox/TemplateSelector.tsx'), /from "\.\/TemplatePreview"/);
  assert.match(read('web/components/Composer.tsx'), /loadQuickReplies/);
  // «Envíos a otras apps» WhatsApp template step keeps its model import.
  assert.match(read('web/components/outbound/stepper/WhatsappStep.tsx'), /@worker\/inboxTemplates\/model\.js/);
});
