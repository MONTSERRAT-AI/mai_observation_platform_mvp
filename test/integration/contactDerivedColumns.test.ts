import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { cleanupTenant, closeDb, seedContact, seedScenario } from './fixtures.js';
import { listContacts, recomputePreferredChannel } from '../../src/db/repositories/contacts.js';
import { pipelineOnBookingCreated } from '../../src/pipeline/hooks.js';
import type { AppointmentRow } from '../../src/db/repositories/scheduling/appointments.js';

/**
 * §9 — the DERIVED contact columns the list/record/CSV all read from one place:
 *  §2 "Visitas atendidas" (completed count + last-visit date),
 *  §3 "Canal preferido" (most-booked channel over the last ≤10, ties → most recent, else the
 *      first-contact channel; maintained by the booking hook), and
 *  §4 "Barbero habitual" (most completed visits, ties → MOST RECENT, never lowest staff id).
 */
type Scenario = Awaited<ReturnType<typeof seedScenario>>;
const tenants: string[] = [];
after(async () => { for (const t of tenants) await cleanupTenant(t); await closeDb(); });
const one = async <T>(sql: string, p: unknown[]): Promise<T> => (await query<T>(sql, p)).rows[0];
const contact = (s: Scenario) => seedContact(s.tenantId, s.clientId, { name: `C ${randomUUID().slice(0, 6)}`, channelUserId: `wa:${randomUUID().slice(0, 8)}` });

/** Insert one appointment directly (bypassing the booking flow, like customerType.test.ts). */
async function appt(s: Scenario, contactId: string, o: { staffId?: string; origin?: string; status?: string; agoDays: number }): Promise<AppointmentRow> {
  const origin = o.origin ?? 'public';
  const createdBy = origin === 'n8n' ? 'n8n' : origin === 'public' ? 'public' : 'system';
  return one<AppointmentRow>(
    `INSERT INTO appointments (tenant_id, client_id, site_id, staff_id, service_id,
        start_at, service_end_at, blocked_from, blocked_until, service_name_snapshot, duration_min_snapshot,
        price_snapshot, buffer_before_min_snapshot, buffer_after_min_snapshot, status, origin, created_by_type, contact_id)
     VALUES ($1,$2,$3,$4,$5,
        now() - make_interval(days => $6::int), now() - make_interval(days => $6::int) + interval '60 min',
        now() - make_interval(days => $6::int), now() - make_interval(days => $6::int) + interval '60 min',
        'Haircut', 60, '50000', 0, 0, $7, $8, $9, $10) RETURNING *`,
    [s.tenantId, s.clientId, s.siteId, o.staffId ?? s.staffA, s.serviceHaircut, o.agoDays, o.status ?? 'completed', origin, createdBy, contactId],
  );
}

async function itemOf(s: Scenario, contactId: string) {
  const { items } = await listContacts(s.tenantId, { clientId: s.clientId, includeTest: true, limit: 200 });
  const it = items.find((i) => i.id === contactId);
  assert.ok(it, 'contact present in listContacts');
  return it!;
}

test('§2 Visitas atendidas = COMPLETED count + last-visit date; no-shows never count', async () => {
  const s = await seedScenario({ enableCrm: true }); tenants.push(s.tenantId);
  const c = await contact(s);
  await appt(s, c, { agoDays: 10, status: 'completed' });
  await appt(s, c, { agoDays: 3, status: 'completed' }); // the most recent visit
  await appt(s, c, { agoDays: 1, status: 'no_show' });
  const it = await itemOf(s, c);
  assert.equal(it.visit_count, 2, 'only completed appointments are "Visitas atendidas"');
  assert.ok(it.last_visit_at, 'the last-visit date is set');
  const daysAgo = Math.round((Date.now() - new Date(it.last_visit_at!).getTime()) / 86_400_000);
  assert.ok(daysAgo >= 2 && daysAgo <= 4, `last visit is the most recent completed (~3d ago), got ${daysAgo}d`);

  const none = await contact(s);
  assert.equal((await itemOf(s, none)).visit_count, 0, 'no visits → 0');
  assert.equal((await itemOf(s, none)).last_visit_at, null, 'no visits → no last-visit date');
});

test('§3 Canal preferido = most-booked channel over the last 10, ties broken by the most recent', async () => {
  const s = await seedScenario({ enableCrm: true }); tenants.push(s.tenantId);
  // A clear WhatsApp (n8n) majority.
  const wa = await contact(s);
  await appt(s, wa, { origin: 'n8n', agoDays: 9 });
  await appt(s, wa, { origin: 'n8n', agoDays: 7 });
  await appt(s, wa, { origin: 'public', agoDays: 1 });
  await recomputePreferredChannel({ tenantId: s.tenantId, clientId: s.clientId, contactId: wa });
  let it = await itemOf(s, wa);
  assert.equal(it.preferred_booking_channel, 'whatsapp', '2 WhatsApp vs 1 página → WhatsApp');
  assert.equal(it.preferred_booking_channel_is_first_contact, false, 'derived from real bookings');

  // A 1–1 tie broken by the MOST RECENT booking → página de reservas (the newer one).
  const tie = await contact(s);
  await appt(s, tie, { origin: 'n8n', agoDays: 8 });
  await appt(s, tie, { origin: 'public', agoDays: 2 });
  await recomputePreferredChannel({ tenantId: s.tenantId, clientId: s.clientId, contactId: tie });
  assert.equal((await itemOf(s, tie)).preferred_booking_channel, 'pagina_reservas', 'tie → the most recent channel');

  // An agenda / walk-in booking is Presencial.
  const walk = await contact(s);
  await appt(s, walk, { origin: 'walk_in', agoDays: 1 });
  await recomputePreferredChannel({ tenantId: s.tenantId, clientId: s.clientId, contactId: walk });
  assert.equal((await itemOf(s, walk)).preferred_booking_channel, 'presencial', 'walk_in/internal → Presencial');
});

test('§3 Canal preferido falls back to the first-contact channel when there are no bookings', async () => {
  const s = await seedScenario({ enableCrm: true }); tenants.push(s.tenantId);
  const wa = await contact(s); await query(`UPDATE contacts SET origin_kind='organic_whatsapp' WHERE id=$1`, [wa]);
  const bp = await contact(s); await query(`UPDATE contacts SET origin_kind='booking_page' WHERE id=$1`, [bp]);
  const unknown = await contact(s); await query(`UPDATE contacts SET origin_kind=NULL WHERE id=$1`, [unknown]);
  await recomputePreferredChannel({ tenantId: s.tenantId, clientId: s.clientId });

  const wi = await itemOf(s, wa);
  assert.equal(wi.preferred_booking_channel, 'whatsapp', 'organic WhatsApp origin → WhatsApp (primer contacto)');
  assert.equal(wi.preferred_booking_channel_is_first_contact, true, 'flagged as the first-contact fallback');
  const bpi = await itemOf(s, bp);
  assert.equal(bpi.preferred_booking_channel, 'pagina_reservas');
  assert.equal(bpi.preferred_booking_channel_is_first_contact, true);
  const ui = await itemOf(s, unknown);
  assert.equal(ui.preferred_booking_channel, null, 'no bookings + unmapped origin → not determinable');
});

test('§3 a new booking maintains Canal preferido live (fail-safe hook)', async () => {
  const s = await seedScenario({ enableCrm: true }); tenants.push(s.tenantId);
  const c = await contact(s);
  await query(`UPDATE contacts SET origin_kind='organic_whatsapp' WHERE id=$1`, [c]);
  await recomputePreferredChannel({ tenantId: s.tenantId, clientId: s.clientId, contactId: c });
  assert.equal((await itemOf(s, c)).preferred_booking_channel_is_first_contact, true, 'starts on the first-contact fallback');

  const a = await appt(s, c, { origin: 'public', agoDays: 0 });
  await pipelineOnBookingCreated(a, 'public', null); // the real post-commit hook
  const it = await itemOf(s, c);
  assert.equal(it.preferred_booking_channel, 'pagina_reservas', 'the booking hook recomputed the channel');
  assert.equal(it.preferred_booking_channel_is_first_contact, false, 'now derived from a real booking');
});

test('§4 Barbero habitual = most completed visits; a tie breaks to the MOST RECENT, not the lowest id', async () => {
  const s = await seedScenario({ enableCrm: true }); tenants.push(s.tenantId);

  // 2 with Ana (older) + 2 with Beto (more recent): a 2–2 tie → Beto (seen most recently).
  const c1 = await contact(s);
  await appt(s, c1, { staffId: s.staffA, agoDays: 20 });
  await appt(s, c1, { staffId: s.staffA, agoDays: 18 });
  await appt(s, c1, { staffId: s.staffB, agoDays: 4 });
  await appt(s, c1, { staffId: s.staffB, agoDays: 2 });
  assert.equal((await itemOf(s, c1)).usual_staff_name, 'Beto', 'tie → the staff seen most recently');
  // ux-4 D: the same professional's id and approved photo, for the shared StaffLabel.
  await query(`UPDATE staff SET public_photo_url = 'https://cdn.example.com/beto.jpg' WHERE id = $1`, [s.staffB]);
  const withPhoto = await itemOf(s, c1);
  assert.equal(withPhoto.usual_staff_id, s.staffB);
  assert.equal(withPhoto.usual_staff_photo_url, 'https://cdn.example.com/beto.jpg');

  // The reverse recency wins the SAME 2–2 tie → Ana, proving it is recency, not staff id.
  const c2 = await contact(s);
  await appt(s, c2, { staffId: s.staffB, agoDays: 20 });
  await appt(s, c2, { staffId: s.staffB, agoDays: 18 });
  await appt(s, c2, { staffId: s.staffA, agoDays: 4 });
  await appt(s, c2, { staffId: s.staffA, agoDays: 2 });
  assert.equal((await itemOf(s, c2)).usual_staff_name, 'Ana', 'tie → most recent, independent of staff id');

  // A clear majority wins regardless of recency.
  const c3 = await contact(s);
  await appt(s, c3, { staffId: s.staffA, agoDays: 30 });
  await appt(s, c3, { staffId: s.staffA, agoDays: 25 });
  await appt(s, c3, { staffId: s.staffA, agoDays: 22 });
  await appt(s, c3, { staffId: s.staffB, agoDays: 1 }); // most recent, but the minority
  assert.equal((await itemOf(s, c3)).usual_staff_name, 'Ana', 'majority beats recency');

  // No completed visit → no usual barber ("—" in the UI).
  const c4 = await contact(s);
  await appt(s, c4, { staffId: s.staffA, agoDays: 1, status: 'no_show' });
  assert.equal((await itemOf(s, c4)).usual_staff_name, null, 'a no-show is not a visit → no usual barber');
  assert.equal((await itemOf(s, c4)).usual_staff_id, null);
});
