import { strict as assert } from 'node:assert';
import { test, after, afterEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { zonedPartsToUtc } from '../../src/scheduling/timezone.js';
import {
  agendaViewCookie, agendaViewCookieName, monthLabel, monthWindow, resolveAgendaView, siteDayOf, stepMonth, summariseMonth, type MonthAppt,
} from '../../web/lib/agendaMonth.js';
import { dom } from './support/dom.js';

/**
 * fase-2 B — the MONTH view and the remembered view: the pure rules (lib/agendaMonth), the desktop
 * grid and the phone calendar in happy-dom, and the server contract that a professional login
 * reads only its own appointments in every view.
 */
const TZ = 'America/Bogota';
const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
const at = (y: number, m: number, d: number, h: number, min = 0) => zonedPartsToUtc(y, m, d, h, min, TZ).toISOString();
let n = 0;
const appt = (start: string, over: Partial<MonthAppt> = {}): MonthAppt => ({ id: `a${++n}`, start_at: start, status: 'confirmed', staff_id: 'ana', service_color: 'blue', ...over });

test('the view: ?view= wins, else this user\'s last one, else Día; a deep link to one appointment lands on Día', () => {
  assert.equal(resolveAgendaView({ param: 'month', remembered: 'week' }), 'month');
  assert.equal(resolveAgendaView({ remembered: 'week' }), 'week');
  assert.equal(resolveAgendaView({ remembered: 'month' }), 'month');
  assert.equal(resolveAgendaView({ remembered: 'staff' }), 'day', 'anything unknown is Día');
  assert.equal(resolveAgendaView({}), 'day');
  assert.equal(resolveAgendaView({ remembered: 'month', deepLink: true }), 'day');
  assert.equal(resolveAgendaView({ param: 'week', remembered: 'month', deepLink: true }), 'week', 'unless the link names one');
  // Per user: two logins in one browser never read each other's choice; the id is not in it.
  const a = agendaViewCookieName('11111111-1111-4111-8111-111111111111');
  const b = agendaViewCookieName('22222222-2222-4222-8222-222222222222');
  assert.notEqual(a, b);
  assert.equal(a, agendaViewCookieName('11111111-1111-4111-8111-111111111111'), 'stable');
  assert.ok(!a.includes('1111'), 'the user id is not written in the cookie');
  assert.equal(agendaViewCookie(a, 'month'), `${a}=month; path=/; max-age=31536000; samesite=lax`);
});

test('the month window and labels are the site\'s', () => {
  const w = monthWindow('2024-03-17', TZ);
  assert.equal(w.from.toISOString(), '2024-03-01T05:00:00.000Z');
  assert.equal(w.to.toISOString(), '2024-04-01T05:00:00.000Z');
  assert.equal(monthLabel('2024-12-05'), 'Diciembre 2024');
  assert.equal(stepMonth('2024-12-31', 1), '2025-01-01');
  assert.equal(stepMonth('2024-03-31', -1), '2024-02-01');
  assert.equal(siteDayOf('2024-04-01T04:30:00Z', TZ), '2024-03-31', '23:30 in Bogotá is still the 31st');
});

test('month counts: per site day, cancelled not counted, up to 3 colours (most frequent first), the list by time', () => {
  const rows = [
    appt(at(2024, 3, 4, 15), { service_color: 'teal' }),
    appt(at(2024, 3, 4, 9), { service_color: 'pink' }),
    appt(at(2024, 3, 4, 10), { service_color: 'teal' }),
    appt(at(2024, 3, 4, 11), { service_color: 'lime' }),
    appt(at(2024, 3, 4, 12), { service_color: 'plum' }),
    appt(at(2024, 3, 4, 13), { status: 'cancelled', service_color: 'coral' }),
    appt(at(2024, 3, 31, 23, 30)),
    appt(at(2024, 2, 29, 23, 30)), // February on site
    appt(at(2024, 4, 1, 8)),
  ];
  const days = summariseMonth({ day: '2024-03-01', timeZone: TZ, appointments: rows });
  assert.equal(days.length % 7, 0, 'whole Monday-first weeks');
  assert.equal(days[0].key, '2024-02-26', 'starts on the Monday before the 1st');
  const d4 = days.find((d) => d.key === '2024-03-04')!;
  assert.equal(d4.count, 5);
  assert.deepEqual(d4.colors, ['teal', 'pink', 'lime'], 'teal ×2 first, then the order of the day; max 3');
  assert.deepEqual(d4.appts.map((a) => a.start_at), [9, 10, 11, 12, 15].map((h) => at(2024, 3, 4, h)), 'by start time');
  assert.equal(days.find((d) => d.key === '2024-03-31')!.count, 1);
  assert.equal(days.find((d) => d.key === '2024-02-29')!.count, 0, 'a padding day of another month counts nothing');
  assert.equal(days.filter((d) => d.inMonth).reduce((s, d) => s + d.count, 0), 6);

  // = what each Día shows: for every day, the appointments inside the page's day window.
  for (const d of days.filter((x) => x.inMonth)) {
    const [y, m, dd] = d.key.split('-').map(Number);
    const from = Date.parse(zonedPartsToUtc(y, m, dd, 0, 0, TZ).toISOString());
    const to = Date.parse(zonedPartsToUtc(y, m, dd + 1, 0, 0, TZ).toISOString());
    const inDay = rows.filter((a) => a.status !== 'cancelled' && Date.parse(a.start_at) >= from && Date.parse(a.start_at) < to);
    assert.equal(d.count, inDay.length, d.key);
  }
});

test('greyed days: the site closed (weekday or a closure); the one professional in view off (hours or time off)', () => {
  const hours = { mon: [{ start: '09:00', end: '18:00' }], tue: [{ start: '09:00', end: '18:00' }], wed: [{ start: '09:00', end: '13:00' }, { start: '14:00', end: '19:00' }] };
  const blocks = [
    { staff_id: null, starts_at: at(2024, 3, 12, 0), ends_at: at(2024, 3, 13, 0) }, // tue 12: site closure
    { staff_id: 'ana', starts_at: at(2024, 3, 18, 9), ends_at: at(2024, 3, 18, 18) }, // mon 18: Ana off
    { staff_id: 'ana', starts_at: at(2024, 3, 19, 9), ends_at: at(2024, 3, 19, 12) }, // tue 19: a gap, not a day off
  ];
  const team = summariseMonth({ day: '2024-03-01', timeZone: TZ, appointments: [], openingHours: hours, blocks });
  const k = (days: typeof team, key: string) => days.find((d) => d.key === key)!;
  assert.equal(k(team, '2024-03-04').closed, false, 'a Monday is open');
  assert.equal(k(team, '2024-03-07').closed, true, 'Thursday: the site does not open');
  assert.equal(k(team, '2024-03-12').closed, true, 'a site closure covering its hours');
  assert.equal(k(team, '2024-03-18').off, false, 'the whole team: one person off greys nothing');
  const ana = summariseMonth({ day: '2024-03-01', timeZone: TZ, appointments: [], openingHours: hours, blocks, staff: { id: 'ana', workingHours: {} } });
  assert.equal(k(ana, '2024-03-18').off, true, 'Ana\'s time off covers her day');
  assert.equal(k(ana, '2024-03-19').off, false, 'three hours off is not a day off');
  const part = summariseMonth({ day: '2024-03-01', timeZone: TZ, appointments: [], openingHours: hours, staff: { id: 'ana', workingHours: { mon: [{ start: '09:00', end: '18:00' }] } } });
  assert.equal(k(part, '2024-03-05').off, true, 'Ana does not work Tuesdays');
  assert.equal(k(part, '2024-03-04').off, false);
});

test('server: a professional login reads ONLY its own appointments in every view; the month is one read', () => {
  const page = r('web/app/clients/[clientId]/scheduling/agenda/page.tsx');
  const reads = page.match(/listAgendaRange\(tenantId, \{[^}]*\}\)/g) ?? [];
  assert.equal(reads.length, 3, 'the window, the previous one, the week strip');
  for (const call of reads) assert.ok(call.includes('...ownOnly'), `own column for a professional: ${call}`);
  assert.ok(page.includes('const ownOnly = isStaff && myStaffId ? { staffId: myStaffId } : {};'));
  assert.ok(!/listAppointments\(/.test(page), 'no other appointment read on the Agenda');
  assert.ok(page.includes('isStaff ? s.id === myStaffId'), 'its own lane only');
  assert.ok(page.includes('view === "month" ? month.from') && page.includes('view === "month" ? month.to'), 'Mes = ONE window over the site month');
  assert.ok(page.includes('(await cookies()).get(viewCookie)?.value'), 'the remembered view is read on the server (no flash of another view)');
  const view = r('web/components/scheduling/AgendaView.tsx');
  assert.ok(view.includes('params.set("view", nextView);'), 'every navigation names its view');
  assert.ok(view.includes('if (patch.view) rememberAgendaView(props.viewCookie, nextView);'), 'the switch remembers the choice');
  assert.ok(view.includes('<FilterSelect\n              label="Profesional"') && view.includes('!props.lockStaffId && props.staff.length > 1'), 'the team logins filter with the shared bar\'s «Profesional»; a professional has no filter');
});

const d = await dom();
const { MonthGrid } = await import('../../web/components/scheduling/agenda/MonthGrid.js');
const { MobileMonth, SWIPE_PX } = await import('../../web/components/scheduling/mobile/MobileMonth.js');
after(() => d.cleanup());
afterEach(() => d.cleanup());

const full = (start: string, over: Record<string, unknown> = {}) => ({
  ...appt(start), public_reference: 'R', staff_name: 'Ana', service_id: 's', service_end_at: start, service_name: 'Corte', service_category: null,
  duration_min: 30, price: null, origin: 'internal', contact_id: 'c', contact_name: 'Mariana', primary_identity: null, source_conversation_id: null,
  can_modify: true, payment_state: null, guest_name: null, guest_phone: null, guest_email: null, review: [], ...over,
});

test('desktop month: count + 3 appointments + «+N»; a day opens Día, an appointment opens its ficha; today inked', async () => {
  const rows = [9, 10, 11, 12, 13].map((h, i) => full(at(2024, 3, 6, h), { id: `x${i}`, service_color: i === 0 ? 'teal' : 'blue' }));
  const days = summariseMonth({ day: '2024-03-01', timeZone: TZ, appointments: rows, openingHours: { mon: [{ start: '09:00', end: '18:00' }], wed: [{ start: '09:00', end: '18:00' }] } });
  const opened: string[] = [];
  const dayed: string[] = [];
  const host = await d.render(d.h(MonthGrid, { days, today: '2024-03-06', timezone: TZ, onDay: (k: string) => dayed.push(k), onOpen: (id: string) => opened.push(id) }));
  const cell = host.querySelector('[data-month-day="2024-03-06"]')!;
  assert.equal(cell.getAttribute('data-count'), '5');
  assert.equal(d.textOf(cell.querySelector('[data-month-count]')!), '5');
  assert.equal(cell.querySelectorAll('[data-month-appt]').length, 3);
  assert.equal(d.textOf(cell.querySelector('[data-month-more]')!), '+2');
  assert.ok(cell.querySelector('[data-month-appt="x0"]')!.className.includes('u-svc-teal'), 'the service colour');
  assert.ok(cell.hasAttribute('data-today'));
  assert.ok(host.querySelector('[data-month-day="2024-03-07"]')!.hasAttribute('data-closed'), 'Thursday: closed, greyed');
  (cell.querySelector('[data-month-appt="x1"]') as HTMLButtonElement).click();
  assert.deepEqual(opened, ['x1']);
  assert.deepEqual(dayed, [], 'an appointment opens its ficha, not the day');
  (cell.querySelector('button[aria-label^="Abrir el"]') as HTMLButtonElement).click();
  (cell.querySelector('[data-month-more]') as HTMLButtonElement).click();
  assert.deepEqual(dayed, ['2024-03-06', '2024-03-06'], 'the day and «+N» open Día');
  assert.equal(host.querySelectorAll('button button').length, 0, 'no button inside a button');
});

test('phone month: dots (max 3), tap a day → its list, tap again → Día, swipe → the next / previous month', async () => {
  const rows = ['teal', 'pink', 'lime', 'plum'].map((c, i) => full(at(2024, 3, 6, 9 + i), { id: `p${i}`, service_color: c }));
  const days = summariseMonth({ day: '2024-03-01', timeZone: TZ, appointments: rows });
  const months: number[] = [];
  const dayed: string[] = [];
  const opened: string[] = [];
  const props = { days, date: '2024-03-01', todayKey: '2024-03-02', timezone: TZ, nowMs: Date.parse('2024-03-02T15:00:00Z'), onMonth: (x: number) => months.push(x), onDay: (k: string) => dayed.push(k), onOpen: (id: string) => opened.push(id) };
  const host = await d.render(d.h(MobileMonth, props));
  const btn = () => host.querySelector('[data-m-month-day="2024-03-06"]') as HTMLButtonElement;
  assert.equal(btn().querySelectorAll('.u-svc-dot').length, 3, 'max 3 service colours');
  assert.equal(host.querySelector('[data-m-month-list]')!.getAttribute('data-m-month-list'), '2024-03-02', 'today is selected first');
  await d.click(btn());
  assert.equal(host.querySelector('[data-m-month-list]')!.getAttribute('data-m-month-list'), '2024-03-06', 'the tapped day lists below');
  const listed = [...host.querySelectorAll('[data-m-month-list] button')].filter((b) => (b.getAttribute('aria-label') ?? '').includes('Mariana'));
  assert.equal(listed.length, 4, 'its 4 appointments');
  await d.click(listed[1]);
  assert.deepEqual(opened, ['p1'], 'an appointment opens its ficha');
  assert.deepEqual(dayed, []);
  await d.click(btn());
  assert.deepEqual(dayed, ['2024-03-06'], 'a second tap opens Día');
  const grid = host.querySelector('[data-m-month] [role="grid"]')!;
  const swipe = (dx: number, dy = 0) => {
    const T = (x: number, y: number) => ({ clientX: x, clientY: y });
    grid.dispatchEvent(Object.assign(new Event('touchstart', { bubbles: true }), { touches: [T(200, 300)] }));
    grid.dispatchEvent(Object.assign(new Event('touchend', { bubbles: true }), { changedTouches: [T(200 + dx, 300 + dy)] }));
  };
  swipe(-(SWIPE_PX + 10));
  swipe(SWIPE_PX + 10);
  swipe(-(SWIPE_PX + 10), 200); // mostly vertical: a scroll, not a swipe
  swipe(-20); // too short
  assert.deepEqual(months, [1, -1], 'left = next month, right = previous');
  for (const b of host.querySelectorAll('[data-m-month-day]')) assert.ok(b.className.includes('min-h-[52px]'), 'large tap targets');
});
