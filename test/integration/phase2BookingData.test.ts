import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { query } from '../../src/db/client.js';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import { createAppointment } from '../../src/scheduling/booking.js';
import { resolveContactByIdentity, findContactIdsByIdentity } from '../../src/db/repositories/contactIdentities.js';
import { getContactById, getDataAuthorizationPolicy } from '../../src/db/repositories/contacts.js';
import { backfillDataAuthorization } from '../../src/db/repositories/dataAuthorizationBackfill.js';
import { cleanupTenant, closeDb, seedScenario } from './fixtures.js';

/**
 * PHASE 2 §2 (booking contact data: email/name, phone-identity rule, third-party capture G-12) and
 * §4 (booking-page data authorization B-02 + backfill), exercised through the real booking engine.
 */
const TZ = 'America/Bogota';
const NOW = zonedPartsToUtc(2026, 8, 1, 0, 0, TZ);
const wed = (h: number): Date => zonedPartsToUtc(2026, 8, 5, h, 0, TZ);

const tenants: string[] = [];
after(async () => { for (const t of tenants) await cleanupTenant(t); await closeDb(); });
async function scenario() {
  const s = await seedScenario({ enableScheduling: true, enableCrm: true });
  tenants.push(s.tenantId);
  return s;
}
type S = Awaited<ReturnType<typeof scenario>>;
const contactCount = async (s: S) =>
  (await query<{ n: number }>(`SELECT count(*)::int AS n FROM contacts WHERE tenant_id=$1 AND client_id=$2`, [s.tenantId, s.clientId])).rows[0].n;
const apptBookedBy = async (apptId: string) =>
  (await query<{ booked_by_contact_id: string | null }>(`SELECT booked_by_contact_id FROM appointments WHERE id=$1`, [apptId])).rows[0].booked_by_contact_id;

test('§2: name + email are stored on the attendee contact, and an empty value never overwrites them', async () => {
  const s = await scenario();
  const phone = '+573001112233';
  const r1 = await createAppointment({
    tenantId: s.tenantId, siteId: s.siteId, serviceId: s.serviceHaircut, staffId: s.staffA, startAt: wed(10),
    channel: 'whatsapp', channelUserId: phone, customerPhone: phone, customerName: 'Ana Gómez', customerEmail: 'ana@example.com',
    origin: 'n8n', createdByType: 'n8n', scopeClientId: s.clientId, now: NOW,
  });
  assert.ok(r1.ok);
  const id = r1.ok ? r1.value.contact_id! : '';
  let c = await getContactById(s.tenantId, id, s.clientId);
  assert.equal(c?.name, 'Ana Gómez');
  assert.equal(c?.email, 'ana@example.com');

  // A later booking with EMPTY name/email must not wipe the stored ones (COALESCE keeps the real value).
  const r2 = await createAppointment({
    tenantId: s.tenantId, siteId: s.siteId, serviceId: s.serviceHaircut, staffId: s.staffA, startAt: wed(11),
    channel: 'whatsapp', channelUserId: phone, customerPhone: phone, customerName: null, customerEmail: null,
    origin: 'n8n', createdByType: 'n8n', scopeClientId: s.clientId, now: NOW,
  });
  assert.ok(r2.ok);
  c = await getContactById(s.tenantId, id, s.clientId);
  assert.equal(c?.name, 'Ana Gómez', 'name preserved');
  assert.equal(c?.email, 'ana@example.com', 'email preserved');
});

test('§2 third-party (G-12): the booker is captured on the appointment AND the attendee origin, even on a repeat', async () => {
  const s = await scenario();
  // The WRITER already has a contact (from an inbound message).
  const writer = (await resolveContactByIdentity({ tenantId: s.tenantId, clientId: s.clientId, channel: 'whatsapp', channelUserId: 'wa:writer-1' })).contact;
  const attendeePhone = '+573009998877';

  // Writer books FOR someone else (customer_phone = the attendee).
  const r1 = await createAppointment({
    tenantId: s.tenantId, siteId: s.siteId, serviceId: s.serviceHaircut, staffId: s.staffA, startAt: wed(10),
    channel: 'whatsapp', channelUserId: 'wa:writer-1', customerPhone: attendeePhone, customerName: 'Beto (amigo)',
    origin: 'n8n', createdByType: 'n8n', scopeClientId: s.clientId, now: NOW,
  });
  assert.ok(r1.ok);
  const attendeeId = r1.ok ? r1.value.contact_id! : '';
  assert.notEqual(attendeeId, writer.id, 'the attendee is a different contact from the writer');
  assert.equal(await apptBookedBy(r1.ok ? r1.value.id : ''), writer.id, 'the booking records the booker');
  const attendee = await getContactById(s.tenantId, attendeeId, s.clientId);
  assert.equal(attendee?.origin_kind, 'booked_by_contact', 'attendee origin is booked_by_contact');
  assert.equal(attendee?.origin_ref_contact_id, writer.id, 'origin_ref points at the booker');

  // A REPEAT booking for the now-EXISTING attendee still records the booker on the new appointment
  // (the old created-only capture lost this — G-12).
  const r2 = await createAppointment({
    tenantId: s.tenantId, siteId: s.siteId, serviceId: s.serviceHaircut, staffId: s.staffA, startAt: wed(11),
    channel: 'whatsapp', channelUserId: 'wa:writer-1', customerPhone: attendeePhone, customerName: 'Beto',
    origin: 'n8n', createdByType: 'n8n', scopeClientId: s.clientId, now: NOW,
  });
  assert.ok(r2.ok);
  assert.equal(await apptBookedBy(r2.ok ? r2.value.id : ''), writer.id, 'repeat booking still records the booker');
});

test('§2 phone rule: a BSUID-only contact giving a phone via identities attaches it — no duplicate contact', async () => {
  const s = await scenario();
  // A writer whose only identity is an external id (a BSUID / @username-style contact), no phone.
  const w = (await resolveContactByIdentity({ tenantId: s.tenantId, clientId: s.clientId, channel: 'whatsapp', channelUserId: 'BSUID-xyz' })).contact;
  const before = await contactCount(s);

  // They self-book and give their phone as a declared IDENTITY (not customer_phone).
  const r = await createAppointment({
    tenantId: s.tenantId, siteId: s.siteId, serviceId: s.serviceHaircut, staffId: s.staffA, startAt: wed(10),
    channel: 'whatsapp', channelUserId: 'BSUID-xyz', identities: [{ kind: 'phone', value: '+573004445566' }],
    origin: 'n8n', createdByType: 'n8n', scopeClientId: s.clientId, now: NOW,
  });
  assert.ok(r.ok);
  assert.equal(r.ok ? r.value.contact_id : '', w.id, 'the booking stays on the same contact');
  assert.equal(await contactCount(s), before, 'no duplicate contact was created');
  const owners = await findContactIdsByIdentity({ tenantId: s.tenantId, clientId: s.clientId, phone: '+573004445566' });
  assert.deepEqual(owners, [w.id], 'the phone now resolves to the SAME contact');
});

test('§4 (B-02): a booking-page booking persists the data authorization; first acceptance wins', async () => {
  const s = await scenario();
  const phone = '+573007778899';
  const r1 = await createAppointment({
    tenantId: s.tenantId, siteId: s.siteId, serviceId: s.serviceHaircut, staffId: s.staffA, startAt: wed(10),
    channel: 'public', channelUserId: phone, customerPhone: phone, customerName: 'Carla', customerEmail: 'carla@example.com',
    dataAuthorization: { source: 'booking_page', policyHash: 'hash-v1', policyVersion: 'reservas-2026-11', policyText: 'Texto de la política v1' },
    origin: 'public', createdByType: 'public', scopeClientId: s.clientId, now: NOW,
  });
  assert.ok(r1.ok);
  const id = r1.ok ? r1.value.contact_id! : '';
  let c = await getContactById(s.tenantId, id, s.clientId);
  assert.ok(c?.data_authorization_at, 'authorization recorded');
  assert.equal(c?.data_authorization_source, 'booking_page');
  assert.equal(c?.data_authorization_policy_hash, 'hash-v1');
  assert.equal(c?.data_authorization_policy_version, 'reservas-2026-11');
  assert.equal(c?.data_authorization_reconstructed, false);
  const firstAt = c?.data_authorization_at;

  // The EXACT text is stored once, resolvable by the hash the contact references.
  const pol = await getDataAuthorizationPolicy('hash-v1');
  assert.equal(pol?.text, 'Texto de la política v1', 'the accepted text is recoverable by hash');
  assert.equal(pol?.version, 'reservas-2026-11');
  const firstSeen = pol?.first_seen_at;

  // A second booking with a DIFFERENT policy keeps the FIRST authorization (never overwritten) but
  // STILL stores the new policy text (so a later version never erases the older one).
  await createAppointment({
    tenantId: s.tenantId, siteId: s.siteId, serviceId: s.serviceHaircut, staffId: s.staffA, startAt: wed(12),
    channel: 'public', channelUserId: phone, customerPhone: phone, customerName: 'Carla',
    dataAuthorization: { source: 'booking_page', policyHash: 'hash-v2', policyVersion: 'otra', policyText: 'Texto v2 (nueva política)' },
    origin: 'public', createdByType: 'public', scopeClientId: s.clientId, now: NOW,
  });
  c = await getContactById(s.tenantId, id, s.clientId);
  assert.equal(c?.data_authorization_policy_hash, 'hash-v1', 'first acceptance wins');
  assert.deepEqual(c?.data_authorization_at, firstAt, 'original timestamp kept');
  assert.equal((await getDataAuthorizationPolicy('hash-v1'))?.text, 'Texto de la política v1', 'old policy text still present');
  assert.equal((await getDataAuthorizationPolicy('hash-v2'))?.text, 'Texto v2 (nueva política)', 'new policy text also stored');

  // Re-accepting the SAME policy does not duplicate it (content-addressed, first_seen_at kept).
  await createAppointment({
    tenantId: s.tenantId, siteId: s.siteId, serviceId: s.serviceHaircut, staffId: s.staffA, startAt: wed(13),
    channel: 'public', channelUserId: '+573007770000', customerPhone: '+573007770000', customerName: 'Otra',
    dataAuthorization: { source: 'booking_page', policyHash: 'hash-v1', policyVersion: 'reservas-2026-11', policyText: 'Texto de la política v1' },
    origin: 'public', createdByType: 'public', scopeClientId: s.clientId, now: NOW,
  });
  assert.deepEqual((await getDataAuthorizationPolicy('hash-v1'))?.first_seen_at, firstSeen, 'same policy is stored once (first_seen_at kept)');
});

test('§4 backfill: booking-page contacts with no authorization are reconstructed; dry-run == apply; idempotent', async () => {
  const s = await scenario();
  // Simulate a pre-fix booking-page contact: a public appointment but NO data authorization stored.
  const phone = '+573001230000';
  const r = await createAppointment({
    tenantId: s.tenantId, siteId: s.siteId, serviceId: s.serviceHaircut, staffId: s.staffA, startAt: wed(10),
    channel: 'public', channelUserId: phone, customerPhone: phone, customerName: 'Dani',
    origin: 'public', createdByType: 'public', scopeClientId: s.clientId, now: NOW, // no dataAuthorization
  });
  assert.ok(r.ok);
  const id = r.ok ? r.value.contact_id! : '';
  assert.equal((await getContactById(s.tenantId, id, s.clientId))?.data_authorization_at, null, 'starts unauthorized');

  const dry = await backfillDataAuthorization({ tenantId: s.tenantId, apply: false });
  assert.ok(dry.scanned >= 1 && dry.updated === 0, 'dry-run counts but writes nothing');

  const applied = await backfillDataAuthorization({ tenantId: s.tenantId, apply: true });
  assert.equal(applied.updated, dry.scanned, 'apply writes exactly the dry-run count');
  const c = await getContactById(s.tenantId, id, s.clientId);
  assert.ok(c?.data_authorization_at, 'authorized after backfill');
  assert.equal(c?.data_authorization_source, 'booking_page');
  assert.equal(c?.data_authorization_reconstructed, true, 'marked reconstructed');
  assert.equal(c?.data_authorization_policy_version, 'reconstructed');

  const again = await backfillDataAuthorization({ tenantId: s.tenantId, apply: true });
  assert.equal(again.updated, 0, 'idempotent: a second apply writes nothing');
});
