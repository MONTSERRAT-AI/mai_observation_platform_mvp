import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseClientSurface } from '../../web/lib/clientSurface.js';

/** The pure client-surface parser behind the header breadcrumb. */

const CID = '5f0c3d54-1234-4abc-9def-0123456789ab';

test('recognizes every client-level surface', () => {
  assert.deepEqual(parseClientSurface(`/clients/${CID}/team`), { clientId: CID, label: 'Usuarios y permisos' });
  assert.deepEqual(parseClientSurface(`/clients/${CID}/modules`), { clientId: CID, label: 'Módulos del negocio' });
  assert.deepEqual(parseClientSurface(`/clients/${CID}/contacts`), { clientId: CID, label: 'Contactos' });
  // Detail routes still resolve to the same surface.
  assert.deepEqual(parseClientSurface(`/clients/${CID}/contacts/abc-123`), { clientId: CID, label: 'Contactos' });
  assert.deepEqual(parseClientSurface(`/clients/${CID}/scheduling/agenda`), { clientId: CID, label: 'Agenda' });
  assert.deepEqual(parseClientSurface(`/clients/${CID}/scheduling/agenda/`), { clientId: CID, label: 'Agenda' });
  assert.deepEqual(parseClientSurface(`/clients/${CID}/scheduling/reviews`), { clientId: CID, label: 'Reseñas' });
  // Per-client scheduling admin (canonical route).
  assert.deepEqual(parseClientSurface(`/clients/${CID}/scheduling/admin`), {
    clientId: CID,
    label: 'Configuración de agenda',
  });
  // Final design: the Workflows LIST page + the client-level Inbox (incl. its thread).
  assert.deepEqual(parseClientSurface(`/clients/${CID}/workflows`), { clientId: CID, label: 'Actividad de automatizaciones' });
  assert.deepEqual(parseClientSurface(`/clients/${CID}/inbox`), { clientId: CID, label: 'Inbox' });
  assert.deepEqual(parseClientSurface(`/clients/${CID}/inbox/abc-123`), { clientId: CID, label: 'Inbox' });
});

test('the trail is TWO segments — no module group between the client and the page', () => {
  // The group segment ("Client / CRM / Contacts") is gone, and with it the field.
  //
  // Two reasons it had to go, and neither is cosmetic. The rail already groups these
  // pages under WORKSPACE / CRM / SCHEDULING / ADMINISTRATION headings a couple of
  // hundred pixels to the left, so the breadcrumb spent a segment restating context the
  // reader can see. And "CRM" was not a link — there is no /clients/x/crm page — so a
  // three-segment trail implied a hierarchy you could climb and then refused to let you.
  //
  // Asserted structurally rather than by name: the parser must return EXACTLY the two
  // keys, so re-adding a third segment fails here rather than silently reappearing.
  for (const path of ['contacts', 'scheduling/agenda', 'scheduling/staff', 'inbox', 'team', 'modules']) {
    const parsed = parseClientSurface(`/clients/${CID}/${path}`);
    assert.ok(parsed, `${path} resolves`);
    assert.deepEqual(Object.keys(parsed!).sort(), ['clientId', 'label'], `${path} carries no third segment`);
  }
});

test('every label a person reads is in Spanish', () => {
  // The surfaces are Spanish; a trail that says "Users & access" over a screen titled
  // "Usuarios y accesos" is the mixed-language state this rework removed.
  const labels = ['contacts', 'scheduling/agenda', 'scheduling/staff', 'scheduling/admin', 'team', 'modules', 'workflows']
    .map((p) => parseClientSurface(`/clients/${CID}/${p}`)?.label);
  for (const l of labels) {
    assert.ok(l, 'the surface resolves');
    // No English left behind. "Inbox" is deliberately absent from this list: it is the
    // word the product uses in Spanish too.
    assert.equal(/^(Users|Modules|Contacts|Workflows|Scheduling|Staff|Team)\b/.test(l!), false, `"${l}" is not English`);
  }
});

test('workflow routes and non-client paths are NOT client surfaces', () => {
  // A SPECIFIC workflow is a workflow route (parseWorkflowRoute), not the list surface.
  assert.equal(parseClientSurface(`/clients/${CID}/workflows/wf1/executions`), null);
  assert.equal(parseClientSurface(`/clients/${CID}/workflows/all/analytics`), null);
  assert.equal(parseClientSurface(`/clients/${CID}`), null);
  assert.equal(parseClientSurface('/contacts'), null);
  assert.equal(parseClientSurface('/scheduling/agenda'), null);
  assert.equal(parseClientSurface('/'), null);
  // A surface name embedded elsewhere doesn't match.
  assert.equal(parseClientSurface(`/clients/${CID}/teamster`), null);
});

test('every client page under app/clients/[clientId] names its client (F02)', () => {
  // «Elige un cliente» aparecía en Pipeline, Métodos de pago y Ocupación: páginas sin
  // patrón. Se recorre el árbol real para que una página nueva no vuelva a quedar fuera.
  // Quedan fuera las rutas de UN workflow (parseWorkflowRoute) y las que solo redirigen.
  const root = join(process.cwd(), 'web/app/clients/[clientId]');
  const REDIRECT_ONLY = new Set(['scheduling/availability', 'scheduling/exceptions']);
  const pages: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full, rel ? `${rel}/${name}` : name);
      else if (name === 'page.tsx' && rel) pages.push(rel);
    }
  };
  walk(root, '');
  const checked = pages
    .filter((p) => !p.startsWith('workflows/') && !REDIRECT_ONLY.has(p))
    .map((p) => p.replace(/\[[^\]]+\]/g, 'x'));
  assert.ok(checked.length > 20, 'the walk found the client pages');
  for (const p of checked) {
    assert.ok(parseClientSurface(`/clients/${CID}/${p}`), `${p} resolves to a client surface`);
  }
  assert.deepEqual(parseClientSurface(`/clients/${CID}/pipeline`), { clientId: CID, label: 'Pipeline' });
  assert.deepEqual(parseClientSurface(`/clients/${CID}/scheduling/payment-methods`), { clientId: CID, label: 'Métodos de pago' });
});

test('client id is URL-decoded', () => {
  const parsed = parseClientSurface('/clients/a%20b/team');
  assert.deepEqual(parsed, { clientId: 'a b', label: 'Usuarios y permisos' });
});

test('reuniones es una superficie de cliente, y también la ficha de una reunión', () => {
  // Sin esto el selector de la cabecera decía «Elige un cliente» dentro de una reunión
  // que ya pertenece a uno: parseClientSurface devolvía null y no había cliente que
  // mostrar. Es presentación: el clientId sale de la URL que el servidor ya validó.
  assert.deepEqual(parseClientSurface('/clients/c1/reuniones'), { clientId: 'c1', label: 'Reuniones' });
  assert.deepEqual(
    parseClientSurface('/clients/c1/reuniones/cc00c4cf-a69f-46a3-acf7-f22e90fed109'),
    { clientId: 'c1', label: 'Reuniones' },
    'la ficha de una reunión sigue siendo del mismo cliente',
  );
  // El id se decodifica, como en el resto de patrones.
  assert.deepEqual(parseClientSurface('/clients/a%20b/reuniones'), { clientId: 'a b', label: 'Reuniones' });
  // Y no se cuela nada por prefijo textual.
  assert.equal(parseClientSurface('/clients/c1/reunionesomething'), null);
});
