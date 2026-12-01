import type { AppointmentRaw, PersonRaw } from '../../../web/lib/ficha/build.js';

/**
 * ux-2 ficha fixtures. Every date is in a PAST year relative to a fixed `NOW`, so nothing here
 * depends on the real clock (test/unit/noHardcodedDates).
 */
export const NOW = new Date('2025-03-10T15:00:00Z'); // a Monday, 10:00 in Bogotá
export const TZ = 'America/Bogota';
const at = (h: number) => new Date(NOW.getTime() + h * 3600_000).toISOString();

export function personRaw(over: Partial<PersonRaw['contact']> = {}): PersonRaw {
  return {
    clientId: 'c1',
    timezone: TZ,
    modules: { crm: true, scheduling: true, inbox: true },
    contact: {
      id: 'p1',
      name: 'Laura Gómez',
      phoneE164: '+573001234567',
      phoneDisplay: '+57 300 1234567',
      whatsappUsername: 'laura.g',
      email: 'laura@example.com',
      channel: 'whatsapp',
      channelUserId: 'CO.STGC1A2B3C4D',
      customerType: 'recurrente',
      consent: 'unknown',
      origin: { kind: 'meta_ad', adName: null, adHeadline: 'Promo corte', adIsTest: false, campaignName: 'Noviembre' },
      customFields: { barbero: 'Ana', alergias: '' },
      ...over,
    },
    fieldDefs: [
      { key: 'barbero', label: 'Barbero preferido', type: 'text' },
      { key: 'alergias', label: 'Alergias', type: 'text' },
    ],
    appointments: [
      { id: 'a-old', startAt: at(-24 * 40), endAt: at(-24 * 40 + 1), status: 'completed', serviceName: 'Corte', staffName: 'Ana María', staffPhotoUrl: null, siteTimezone: TZ },
      { id: 'a-ns', startAt: at(-24 * 10), endAt: at(-24 * 10 + 1), status: 'no_show', serviceName: 'Barba', staffName: 'Ana María', staffPhotoUrl: null, siteTimezone: TZ },
      { id: 'a-next', startAt: at(24 * 2), endAt: at(24 * 2 + 0.75), status: 'confirmed', serviceName: 'Corte clásico', staffName: 'Juan Pérez', staffPhotoUrl: 'https://cdn.example.com/juan.jpg', siteTimezone: TZ },
    ],
    sale: {
      id: 'o1',
      stage: 'booked',
      status: 'open',
      stamps: { lead: at(-24 * 5), qualified: null, booked: at(-24 * 3), attended: null, paid: null },
      lostReason: null,
      lostNote: null,
      closedAt: null,
      qualService: null,
      qualTimeframe: null,
      payment: { total: '45000.00', method: 'Efectivo' },
    },
    conversationId: 'conv1',
    messages: [
      { id: 'm1', sender: 'user', text: 'Hola, ¿tienen cita el jueves?', at: at(-3) },
      { id: 'm2', sender: 'bot', text: 'Sí, a las 10:00.', at: at(-2.9) },
      { id: 'm3', sender: 'user', text: 'Perfecto', at: at(-2) },
    ],
    notes: [{ id: 'n1', body: 'Prefiere la tarde', authorName: 'Laura', createdAt: at(-24 * 7) }],
    tags: [{ id: 't1', name: 'VIP', color: 'violet' }],
  };
}

export function appointmentRaw(over: Partial<AppointmentRaw['appt']> = {}, payment: AppointmentRaw['payment'] = null): AppointmentRaw {
  return {
    clientId: 'c1',
    appt: {
      id: 'a1',
      startAt: at(24),
      endAt: at(25),
      status: 'scheduled',
      serviceName: 'Corte',
      staffName: 'Juan Pérez',
      staffPhotoUrl: null,
      siteTimezone: TZ,
      publicReference: 'R-123',
      durationMin: 60,
      origin: 'n8n',
      price: '45000.00',
      contactId: 'p1',
      guestName: null,
      canModify: true,
      paymentLocked: false,
      ...over,
    },
    payment,
    person: personRaw(),
  };
}

export const hoursFromNow = at;
