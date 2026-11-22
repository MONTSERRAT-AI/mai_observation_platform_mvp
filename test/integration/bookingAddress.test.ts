import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, mock, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { createAccessRole } from '../../src/db/repositories/accessRoles.js';
import { createSite, getPublicBookingSiteBySlug, listRetiredSlugs, renameSiteSlug } from '../../src/db/repositories/scheduling/sites.js';
import { BUSINESS_GRANTABLE_KEYS } from '../../web/lib/permissions/catalog.js';
import { cleanupTenant, closeDb, seedMember, seedScenario, seedSiteForClient, type Scenario } from './fixtures.js';

/**
 * «Dirección de tu página» — through the REAL server action and PostgreSQL (migration
 * 1850900000000): only the Dueño and the agency may change it; the rules (format, 3–40,
 * reserved) and uniqueness across every client INCLUDING retired addresses; every previous
 * address keeps resolving to the page (a page renamed twice still answers on its first
 * address), the page answers 308 to the current one with the query kept, and the booking API
 * keeps serving a page already open on an old address.
 */

let CURRENT: string | null = null;
mock.module('../../web/lib/session.ts', {
  namedExports: { getServerSession: async () => (CURRENT ? { user: { id: CURRENT, email: `${CURRENT.slice(0, 8)}@test.local` }, session: {} } : null) },
});
const reqFromWeb = createRequire(pathToFileURL(resolvePath(process.cwd(), 'web/lib/access.ts')));
const urlOf = (spec: string) => pathToFileURL(reqFromWeb.resolve(spec)).href;
class Redirected extends Error {
  constructor(public readonly to: string, public readonly permanent: boolean) {
    super(`redirect ${to}`);
  }
}
mock.module(urlOf('next/navigation'), {
  namedExports: {
    redirect: (to: string) => {
      throw new Redirected(to, false);
    },
    permanentRedirect: (to: string) => {
      throw new Redirected(to, true);
    },
    notFound: () => {
      throw new Error('notFound');
    },
  },
});
mock.module(urlOf('next/headers'), {
  namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [] }) },
});
mock.module(urlOf('next/cache'), { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });

const { setBookingAddressAction, updateSiteAction, createSiteAction } = await import('../../web/lib/schedulingAdminActions.js');
const servicesRoute = await import('../../web/app/api/booking/[slug]/services/route.ts');
const bookPage = await import('../../web/app/book/[siteSlug]/page.tsx');

const tenants: string[] = [];
let s: Scenario;
const who: Record<string, string> = {};
const uniq = () => randomUUID().slice(0, 6);

before(async () => {
  s = await seedScenario({ enableScheduling: true });
  tenants.push(s.tenantId);
  who.agency = await seedMember(s.tenantId, { role: 'owner' });
  who.owner = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'owner' });
  who.ownerB = await seedMember(s.tenantId, { role: 'member', clientId: s.otherClientId, clientRole: 'owner' });
  who.setter = await seedMember(s.tenantId, { role: 'member', clientId: s.clientId, clientRole: 'setter' });
  const everything = await createAccessRole({
    tenantId: s.tenantId, clientId: s.clientId, name: 'Todo', description: 'todo', permissions: [...BUSINESS_GRANTABLE_KEYS],
    actorUserId: who.agency, actorEmail: null, auditChanges: {},
  });
  assert.ok(everything.ok);
  const custom = randomUUID();
  await query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1,'C',$2,true)`, [custom, `${custom.slice(0, 8)}@test.local`]);
  await query(`INSERT INTO tenant_members (tenant_id, user_id, role, member_client_id, client_role, access_role_id) VALUES ($1,$2,'member',$3,'custom',$4)`, [
    s.tenantId, custom, s.clientId, everything.ok ? everything.id : null,
  ]);
  who.customAll = custom;
});

after(async () => {
  for (const t of tenants) await cleanupTenant(t);
  await closeDb();
});

const slugOf = async (siteId: string) => (await query<{ slug: string }>(`SELECT slug FROM sites WHERE id = $1`, [siteId])).rows[0].slug;

test('permissions: only the Dueño and the agency change the address', async () => {
  const before = await slugOf(s.siteId);
  for (const u of ['setter', 'customAll', 'ownerB']) {
    CURRENT = who[u];
    const r = await setBookingAddressAction(s.clientId, s.siteId, `nope-${uniq()}`);
    assert.equal(r.ok, false, u);
  }
  CURRENT = null;
  await assert.rejects(setBookingAddressAction(s.clientId, s.siteId, `nope-${uniq()}`), (e: unknown) => e instanceof Redirected && e.to === '/login', 'no session → sign in');
  assert.equal(await slugOf(s.siteId), before, 'nothing changed');
  // The site of ANOTHER client cannot be renamed through this client.
  const other = await seedSiteForClient(s.tenantId, s.otherClientId);
  CURRENT = who.owner;
  assert.equal((await setBookingAddressAction(s.clientId, other.siteId, `x-${uniq()}`)).ok, false);
  for (const u of ['owner', 'agency']) {
    CURRENT = who[u];
    const want = `ok-${u}-${uniq()}`;
    const r = await setBookingAddressAction(s.clientId, s.siteId, want);
    assert.ok(r.ok && r.changed && r.slug === want, `${u}: ${JSON.stringify(r)}`);
  }
});

test('rules: format, 3–40 characters, reserved words; uppercase/spaces normalized; unchanged = no-op', async () => {
  CURRENT = who.owner;
  const cases: Array<[string, RegExp]> = [
    ['ab', /entre 3 y 40/],
    ['a'.repeat(41), /entre 3 y 40/],
    ['mi_pagina', /solo letras minúsculas/],
    ['peluquería', /solo letras minúsculas/],
    ['-gallery', /No empieces ni termines/],
    ['gallery-', /No empieces ni termines/],
    ['test', /está reservada/],
    ['admin', /está reservada/],
    ['api', /está reservada/],
    ['book', /está reservada/],
    ['login', /está reservada/],
    ['app', /está reservada/],
    ['', /Escribe la dirección/],
  ];
  const before = await slugOf(s.siteId);
  for (const [v, re] of cases) {
    const r = await setBookingAddressAction(s.clientId, s.siteId, v);
    assert.ok(!r.ok && re.test(r.error), `${JSON.stringify(v)} → ${JSON.stringify(r)}`);
  }
  assert.equal(await slugOf(s.siteId), before);
  const want = `Gallery-${uniq()}`;
  const r = await setBookingAddressAction(s.clientId, s.siteId, `  ${want}  `);
  assert.ok(r.ok && r.slug === want.toLowerCase(), 'trimmed + lowercased');
  const again = await setBookingAddressAction(s.clientId, s.siteId, want.toLowerCase());
  assert.deepEqual(again, { ok: true, slug: want.toLowerCase(), changed: false });
});

test('an address that predates the rules (e.g. «test») keeps working and can be re-saved as is', async () => {
  const t2 = await seedScenario({ enableScheduling: true });
  tenants.push(t2.tenantId);
  const legacy = 'tst'; // stands in for Gallery's `test`: set directly, as before the rules existed
  await query(`UPDATE sites SET slug = $2 WHERE id = $1`, [t2.siteId, `${legacy}-${t2.tenantId.slice(0, 4)}`]);
  await query(`UPDATE sites SET slug = 'a1' WHERE id = $1`, [t2.siteId]); // 2 chars: below today's minimum
  CURRENT = await seedMember(t2.tenantId, { role: 'member', clientId: t2.clientId, clientRole: 'owner' });
  assert.deepEqual(await setBookingAddressAction(t2.clientId, t2.siteId, 'a1'), { ok: true, slug: 'a1', changed: false });
  assert.equal((await getPublicBookingSiteBySlug('a1'))?.id, t2.siteId);
  // Sedes still saves the site with its (old-style) address unchanged…
  assert.ok((await updateSiteAction(t2.clientId, t2.siteId, { name: 'Gallery', slug: 'a1' })).ok);
  // …but cannot change it: one place to change it, with the rules and the redirect.
  const viaSedes = await updateSiteAction(t2.clientId, t2.siteId, { slug: `other-${uniq()}` });
  assert.ok(!viaSedes.ok && /Dirección de tu página/.test(viaSedes.error));
  // Both old addresses of this site redirect.
  assert.equal((await getPublicBookingSiteBySlug(`${legacy}-${t2.tenantId.slice(0, 4)}`))?.slug, 'a1');
});

test('the redirect chain: a page renamed twice still answers on its FIRST address', async () => {
  CURRENT = who.owner;
  const first = await slugOf(s.siteId);
  const second = `segunda-${uniq()}`;
  const third = `tercera-${uniq()}`;
  assert.ok((await setBookingAddressAction(s.clientId, s.siteId, second)).ok);
  assert.ok((await setBookingAddressAction(s.clientId, s.siteId, third)).ok);
  for (const old of [first, second]) {
    const site = await getPublicBookingSiteBySlug(old);
    assert.equal(site?.id, s.siteId, old);
    assert.equal(site?.slug, third, `${old} → the CURRENT address`);
  }
  assert.equal((await getPublicBookingSiteBySlug(third))?.slug, third);
  const retired = (await listRetiredSlugs(s.tenantId, s.siteId)).map((r) => r.slug);
  assert.ok(retired.includes(first) && retired.includes(second) && !retired.includes(third));

  // The public page: 308 (permanent) to the current address, query kept, on the same host.
  const err = await bookPage
    .default({ params: Promise.resolve({ siteSlug: first }), searchParams: Promise.resolve({ utm_source: 'instagram', x: ['1', '2'] }) })
    .catch((e: unknown) => e);
  assert.ok(err instanceof Redirected, String(err));
  assert.equal(err.permanent, true, '308, not 307');
  assert.equal(err.to, `/book/${third}?utm_source=instagram&x=1&x=2`);

  // The booking API keeps serving a page that was open on an old address.
  const res = await (servicesRoute.GET as (r: Request, c: { params: Promise<{ slug: string }> }) => Promise<Response>)(
    new Request(`http://127.0.0.1:3000/api/booking/${second}/services`),
    { params: Promise.resolve({ slug: second }) },
  );
  assert.equal(res.status, 200);

  // Taking back one of its own old addresses works (and it leaves the history).
  assert.ok((await setBookingAddressAction(s.clientId, s.siteId, second)).ok);
  assert.equal((await getPublicBookingSiteBySlug(third))?.slug, second, 'the abandoned address redirects too');
  assert.ok(!(await listRetiredSlugs(s.tenantId, s.siteId)).some((r) => r.slug === second));
});

test('uniqueness across clients: a current or RETIRED address of another page is refused — in the action AND in the database', async () => {
  const b = await seedSiteForClient(s.tenantId, s.otherClientId);
  CURRENT = who.owner;
  const mine = await slugOf(s.siteId);
  CURRENT = who.ownerB;
  const taken = await setBookingAddressAction(s.otherClientId, b.siteId, mine);
  assert.ok(!taken.ok && taken.error === 'Esa dirección ya está en uso. Elige otra.', 'a current address');

  CURRENT = who.owner;
  const retiring = await slugOf(s.siteId);
  assert.ok((await setBookingAddressAction(s.clientId, s.siteId, `nueva-${uniq()}`)).ok);
  CURRENT = who.ownerB;
  const retired = await setBookingAddressAction(s.otherClientId, b.siteId, retiring);
  assert.ok(!retired.ok && retired.error === 'Esa dirección ya está en uso. Elige otra.', 'a retired address');
  // Even a different site of the SAME client cannot take it (the old links point at the first page).
  const sibling = await seedSiteForClient(s.tenantId, s.clientId);
  assert.deepEqual(await renameSiteSlug(s.tenantId, s.clientId, sibling.siteId, retiring), { ok: false, reason: 'taken' });

  // The database refuses it on every path, not just this screen.
  await assert.rejects(
    createSite({ tenantId: s.tenantId, clientId: s.otherClientId, slug: retiring, name: 'X', timezone: 'America/Bogota', openingHours: {} as never, schedulingConfig: {} as never }),
    (e: { code?: string; constraint?: string }) => e.code === '23505' && e.constraint === 'sites_slug_retired',
  );
  await assert.rejects(query(`UPDATE sites SET slug = $2 WHERE id = $1`, [b.siteId, retiring]), (e: { code?: string }) => e.code === '23505');
  CURRENT = who.agency;
  const created = await createSiteAction({ clientId: s.otherClientId, slug: retiring, name: 'Nueva', timezone: 'America/Bogota', openingHours: {} as never });
  assert.ok(!created.ok && /ya está en uso/.test(created.error), 'site creation says it in Spanish');
  const reserved = await createSiteAction({ clientId: s.otherClientId, slug: 'admin', name: 'Nueva', timezone: 'America/Bogota', openingHours: {} as never });
  assert.ok(!reserved.ok && /reservada/.test(reserved.error), 'a new site follows the same rules');
});

test('two pages racing for the same free address: exactly one gets it', async () => {
  const a = await seedSiteForClient(s.tenantId, s.clientId);
  const b = await seedSiteForClient(s.tenantId, s.otherClientId);
  const want = `carrera-${uniq()}`;
  const [ra, rb] = await Promise.all([renameSiteSlug(s.tenantId, s.clientId, a.siteId, want), renameSiteSlug(s.tenantId, s.otherClientId, b.siteId, want)]);
  assert.equal([ra, rb].filter((r) => r.ok).length, 1, JSON.stringify([ra, rb]));
  // And racing a rename against a creation of the address being retired.
  const c = await seedSiteForClient(s.tenantId, s.clientId);
  const old = await slugOf(c.siteId);
  const [rename, create] = await Promise.allSettled([
    renameSiteSlug(s.tenantId, s.clientId, c.siteId, `luego-${uniq()}`),
    createSite({ tenantId: s.tenantId, clientId: s.otherClientId, slug: old, name: 'Y', timezone: 'America/Bogota', openingHours: {} as never, schedulingConfig: {} as never }),
  ]);
  const renamed = rename.status === 'fulfilled' && rename.value.ok;
  const stole = create.status === 'fulfilled';
  assert.ok(!(renamed && stole), 'never both: a retired address is never handed to another page');
  if (renamed) assert.equal((await getPublicBookingSiteBySlug(old))?.id, c.siteId, 'the old address still leads to its page');
});

test('an inactive page answers on none of its addresses', async () => {
  const t3 = await seedScenario({ enableScheduling: true });
  tenants.push(t3.tenantId);
  CURRENT = await seedMember(t3.tenantId, { role: 'member', clientId: t3.clientId, clientRole: 'owner' });
  const old = await slugOf(t3.siteId);
  const now = `ahora-${uniq()}`;
  assert.ok((await setBookingAddressAction(t3.clientId, t3.siteId, now)).ok);
  await query(`UPDATE sites SET active = false WHERE id = $1`, [t3.siteId]);
  assert.equal(await getPublicBookingSiteBySlug(old), null);
  assert.equal(await getPublicBookingSiteBySlug(now), null);
});
