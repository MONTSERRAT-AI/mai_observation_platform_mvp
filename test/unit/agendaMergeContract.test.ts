import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * SOURCE-LEVEL CONTRACT for the Agenda after merging origin/main into the redesign.
 *
 * The merge had to keep TWO things that pull in opposite directions: main's
 * deactivation + canonical-identity rules, and the redesigned time-grid calendar
 * (main still shipped the old horizontal card list). These assertions pin the
 * combination so a later edit can't quietly restore one at the other's expense.
 */

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel: string): string => readFileSync(`${root}${rel}`, 'utf8');
/** The Scheduling design system: its own file PLUS the shared controls it re-exports
 *  unchanged (web/components/ui/controls.tsx, promoted so CRM uses the same vocabulary). */
const SYSTEM = (): string => {
  const sys = read('web/components/scheduling/ui/system.tsx');
  assert.ok(sys.includes('export * from "@/components/ui/controls";'), 'system.tsx re-exports the shared controls');
  return `${sys}\n${read('web/components/ui/controls.tsx')}`;
};

const VIEW = 'web/components/scheduling/AgendaView.tsx';
/** fase-2 A: the Day block, moved out of AgendaView (the real-layout test renders it). */
const CARD = 'web/components/scheduling/agenda/ApptCard.tsx';
/** ux-4 B: the appointment detail is the shared AppointmentFicha, hosted by the Agenda and docked
 *  beside it (FichaDock) — the old side panel + card + phone sheet are gone. */
const HOST = 'web/components/scheduling/agenda/AgendaAppointmentFicha.tsx';
const FICHA = 'web/components/ficha/AppointmentFicha.tsx';
const PREVIEW = 'web/components/scheduling/agenda/AppointmentPreview.tsx';
const PAGE = 'web/app/clients/[clientId]/scheduling/agenda/page.tsx';
const REPO = 'src/db/repositories/scheduling/appointments.ts';

// ─────────────── main's rules: deactivation lifecycle ───────────────

test('an INACTIVE barber still gets a lane when they have appointments in range', () => {
  const page = read(PAGE);
  // The server loads everyone, then keeps actives PLUS anyone holding an
  // appointment in the visible window — deactivation is forward-looking, it must
  // never hide history that already points at that resource.
  assert.ok(page.includes('includeInactive: true'), 'staff are loaded including inactive');
  assert.ok(page.includes('const apptStaffIds = new Set(appts.map((a) => a.staff_id))'), 'ids of booked staff');
  assert.ok(
    page.includes('allStaff.filter((s) => (isStaff ? s.id === myStaffId : s.active || apptStaffIds.has(s.id)))'),
    'lanes = active OR has an appointment in range (a professional login: its own lane only, fase-2 B)',
  );
  // The lane set is derived from `appts` — the VISIBLE range — so a barber
  // deactivated mid-week still appears on the week that contains their bookings.
  assert.ok(page.includes('from: rangeStart, to: rangeEnd'), 'appts use the visible day/week range');
  assert.ok(page.includes('active: s.active'), 'the active flag reaches the client');
});

test('an inactive barber is LABELLED, and their appointments stay openable', () => {
  const src = read(VIEW);
  assert.ok(/interface StaffOpt \{[^}]*active: boolean/.test(src), 'StaffOpt carries active');
  assert.ok(src.includes('inactive: !st.active'), 'the column knows the barber is inactive');
  // An inactive lane is labelled in WORDS, and the chip explains the consequence.
  const chip = src.slice(src.indexOf('{col.inactive ? ('), src.indexOf('{col.inactive ? (') + 600);
  assert.ok(/Inactivo/.test(chip), 'the header shows an Inactivo chip');
  assert.ok(/title="[^"]*nuevas reservas/i.test(chip), 'the chip explains the consequence on hover');
  assert.ok(!/\.filter\([^)]*staff[^)]*\.active[^)]*\)[^;]*appointments/i.test(src), 'appointments are not filtered by active');
});

test('an inactive barber is NEVER offered for a new booking or a reschedule', () => {
  const src = read(VIEW);
  assert.ok(src.includes('const activeStaff = props.staff.filter((staff) => staff.active)'), 'the booking roster is the ACTIVE roster');
  assert.ok(src.includes('const staffChoices = props.lockStaffId ? activeStaff.filter((s) => s.id === props.lockStaffId) : activeStaff;'), 'the booking flow picker is built from activeStaff');
  assert.ok(src.includes('...staffChoices.map((st) => ({ id: st.id') && src.includes('...staffChoices].map((s) =>'), 'desktop (the shared ficha) and phone render only those options');
  assert.ok(src.includes('staff: props.staff.filter((s) => s.active).map((s) => ({ id: s.id, name: s.name, photoUrl: s.photoUrl, tint: tintOf(s.id) })),'), 'reschedule offers only active professionals');
  assert.ok(/<WalkInPanel[\s\S]*?staff=\{props\.staff\.filter\(\(s\) => s\.active\)/.test(src), 'the walk-in panel offers only active professionals');
});

test('identity is canonical — primary_identity replaced the raw phone column', () => {
  const repo = read(REPO);
  assert.ok(repo.includes('primary_identity: string | null;'), 'the row type exposes primary_identity');
  assert.ok(repo.includes('pid.value AS primary_identity'), 'projected from the lateral join');
  assert.ok(repo.includes('LEFT JOIN LATERAL'), 'ONE lateral join — never a per-row lookup');
  assert.ok(repo.includes('si.timezone AS site_timezone'), 'per-row site timezone survives');
  // The redesign's own column is gone everywhere, not just shadowed.
  for (const rel of [REPO, PAGE, VIEW]) {
    assert.ok(!/\bcontact_phone\b/.test(read(rel).replace(/\/\*[\s\S]*?\*\//g, '')), `${rel} no longer reads contact_phone`);
  }
});

test('the appointment detail shows canonical identity — never the internal UUID', () => {
  // The preview names the client and shows the canonical identity when it was sent.
  const preview = read(PREVIEW);
  assert.ok(preview.includes('apptClientLabel(appt)') && preview.includes('appt.primary_identity ?'), 'preview: name + canonical identity');
  // The ficha's person comes from the SERVER build (formatted phone or @usuario, never a raw id).
  const host = read(HOST);
  assert.ok(host.includes('apptClientLabel(appt)'), 'the host names the client through the one rule');
  assert.ok(host.includes('loadAppointmentFichaAction(props.clientId, appt.id)'), 'the person is built on the server');
  for (const rel of [HOST, FICHA, PREVIEW]) assert.ok(!read(rel).includes('public_reference'), `${rel}: the reference is not shown as identity`);
});

test('the redesigned CALENDAR survived — main\'s horizontal card list did not', () => {
  const src = read(VIEW);
  // The approved reference (E1–E4): one surface, the date as title, the tools beside it.
  for (const marker of ['DESKTOP / TABLET (md+) — the approved reference', '<DateTitle', '<GearMenu', '<WeekTeamBoard']) {
    assert.ok(src.includes(marker), `${marker} is present`);
  }
  assert.ok(src.includes('HOUR_PX'), 'the vertical time grid is intact');
  assert.ok(src.includes('GRID_FROM_HOUR') && src.includes('GRID_TO_HOUR'), 'the operating window has a fallback');
  assert.ok(src.includes('<AgendaAppointmentFicha') && src.includes('<FichaDock'), 'the appointment ficha is docked beside the calendar');
  assert.ok(!src.includes('flex min-h-0 flex-1 gap-3 overflow-x-auto'), 'the old card list is gone');
  assert.ok(!src.includes('function ActBtn('), 'the old inline action buttons are gone');
});

test('Day/Week survived the merge; the reference draws no KPI strip', () => {
  const page = read(PAGE);
  assert.ok(page.includes('const view = resolveAgendaView({'), 'the Día / Semana / Mes switch (fase-2 B: ?view=, else the remembered one)');
  assert.ok(page.includes('const rangeStart =') && page.includes('const rangeEnd ='), 'the visible range');
  const src = read(VIEW);
  // The strip was already hidden; the approved calendar has none, so the view does not
  // carry its maths any more (the page's summaries stay available to other screens).
  assert.ok(!src.includes('function Kpi(') && !src.includes('── KPI STRIP'), 'no KPI strip in the calendar');
});

test('Week is ONE row per professional with in-flow chips and a +N that opens the whole day', () => {
  const src = read(VIEW);
  const board = src.slice(src.indexOf('function WeekTeamBoard('), src.indexOf('function WeekOverflowDialog('));
  assert.ok(board.includes('grid-cols-[112px_repeat(7,minmax(0,1fr))]'), 'professional column + seven days (reference E3)');
  assert.ok(board.includes('h-[32px]'), 'appointments are 32px chips');
  assert.ok(board.includes('onClick={() => onMore(cell,'), 'the +N opens EVERY appointment of that day');
  assert.ok(!board.slice(board.indexOf('+{rest.length} más') - 400, board.indexOf('+{rest.length} más')).includes('absolute'), 'the +N is in flow, never over a chip');
  assert.ok(board.includes('onClick={() => onDay(day)}'), 'a day header opens that day');
});

test('Week view matches the weekly reading model without changing Day view', () => {
  const src = read(VIEW);
  assert.ok(src.includes('sticky left-0 z-20 w-[60px]'), 'the hour rail leads the day grid');
  assert.ok(!src.includes('sticky right-0 z-20'), 'no trailing rail');
  assert.ok(src.includes('+{rest.length} más'), 'overflow is a compact +N marker');
  assert.ok(src.includes('function WeekOverflowDialog('), 'the marker opens an accessible appointment chooser');
  // Day keeps the proportional grid: a 90-minute booking stays twice a 45-minute one.
  assert.ok(src.includes('height={Math.max(22, ((endMin - startMin) / 60) * HOUR_PX)}'), 'day cards keep real duration heights');
});

test('closed columns and professional load are stated, not left to colour alone', () => {
  const src = read(VIEW);
  assert.ok(src.includes('sub: away ? "Ausencia" : closed ? "No trabaja" : `${n} cita${n === 1 ? "" : "s"}`'), 'a column header carries its own load or why it has none');
  assert.ok(src.includes('"Sede cerrada" : "No trabaja"'), 'a closed lane says so in words');
  assert.ok(src.includes('note = siteClosed ? "Sede cerrada"'), 'the week says it too');
});

test('avatar initials survive an environment-tagged seed name', () => {
  const src = read(VIEW);
  assert.ok(src.includes('function initialsOf('), 'initials are derived in one shared place');
  // "[DEV] Daniela Ríos" must not collapse to "D" for every professional on the board.
  assert.ok(src.includes('replace(/^\\s*[[(][^\\])]*[\\])]\\s*/, "")'), 'a leading [DEV]/(test) tag is stripped first');
  assert.ok(src.includes('.slice(0, 2)'), 'two words make the initials, as the reference writes them');
});

test('Day view is one lane per professional; week is the board by professional', () => {
  const src = read(VIEW);
  assert.ok(src.includes('aria-label="Agenda del día por profesional"'), 'professional lanes are the day');
  assert.ok(src.includes('aria-label="Semana por profesional"'), 'the week board');
  assert.ok(!src.includes('setDesktopLayout('), 'the reference has no row/column toggle');
});

test('the calendar reads the SITE timezone, never the browser', () => {
  const src = read(VIEW);
  assert.ok(src.includes('const tz = props.timezone;'), 'the site timezone drives the grid');
  assert.ok(src.includes('timeZone: tz'), 'zoned formatting uses it');
  // A bare toLocale*/getHours would silently fall back to the viewer's zone.
  assert.ok(!/new Date\([^)]*\)\.getHours\(\)/.test(src), 'no browser-local hour reads');
});

test('module gating and the real lifecycle actions survived', () => {
  const src = read(VIEW);
  for (const action of [
    'confirmAppointmentAction',
    'completeAppointmentAction',
    'noShowAppointmentAction',
    'rescheduleAppointmentAction',
    'cancelAppointmentAction',
    'createManualAppointmentAction',
  ]) {
    assert.ok(src.includes(action), `${action} is still wired`);
  }
  // Contact / conversation links only when the owning module is enabled.
  assert.ok(src.includes('appt.contact_id && props.contactsBase'), 'contact link is CRM-gated');
  // ux-4 B: «Conversación» is the ficha's quick action, built on the server only with the Inbox
  // (module on + inbox.view, never for a professional login) — for every booking, not only the agent's.
  assert.ok(read('web/lib/ficha/load.ts').includes('const wantInbox = modules.inbox && p.has("inbox.view") && !viewer.isProfessional;'), 'conversation is inbox-gated');
  assert.ok(!src.includes('appt.source_conversation_id && props.inboxBase'), 'the agenda no longer builds its own agent-only link');
  assert.ok(src.includes('listAppointmentActivityAction'), 'activity is the real read action');
});

test('the TODOs explaining still-missing backend were not dropped', () => {
  const src = read(VIEW);
  // These document why the UI omits things the design showed; losing them in a
  // merge would make the omissions look accidental.
  assert.ok((src.match(/TODO\(agenda\)/g)?.length ?? 0) >= 5, 'the agenda TODOs survived');
  assert.ok(/TODO\(agenda\)[\s\S]*waitlist/i.test(src), 'the waitlist gap is still explained');
});

// ─────────────── the UX consolidation pass (Senior Frontend Engineer) ───────────────

test('selecting an appointment opens the shared ficha, docked beside the calendar', () => {
  const view = read(VIEW) + read(CARD);
  const host = read(HOST);
  const ficha = read(FICHA);
  const frame = read('web/components/scheduling/agenda/SidePanel.tsx');
  // The other agenda panels (Nueva cita, walk-in, blocks) keep the shared side-panel frame.
  assert.ok(frame.includes('fixed bottom-3 right-3 top-3 z-50 flex w-[min(520px,calc(100vw-24px))]'), '520 px floating panel with 12 px margins');
  assert.ok(!frame.includes('bg-black/'), 'no scrim: the agenda stays visible');
  assert.ok(frame.includes('cancelLabel="Seguir editando"') && frame.includes('confirmLabel="Descartar cambios"'), 'the discard question');
  assert.ok(frame.includes('useNavigationGuard') && frame.includes('e.defaultPrevented') && frame.includes('[data-own-escape]'), 'guarded, Escape on the top layer');
  // Inside the ficha's dock the side panel fills it (the charge step, deep-linked «Reagendar»).
  assert.ok(frame.includes('const docked = useFichaDock() !== null;') && frame.includes('u-ag u-c5 flex h-full min-h-0 flex-col'), 'a side panel fills a dock');
  // ux-4 B: ONE dock while an appointment is open; the shared ficha inside, from the shared plan.
  assert.ok(view.includes('<FichaDock') && view.includes('inset="surface"') && view.includes('<AgendaAppointmentFicha'), 'the ficha is docked beside the grid');
  assert.ok(view.includes('data-agenda-row'), 'the agenda and the ficha share one row');
  assert.ok(host.includes('<AppointmentFicha') && host.includes('appointmentActionPlan({'), 'the host composes the shared ficha from the shared plan');
  // Cancel / no-show confirm first, saying what happens.
  const build = read('web/lib/ficha/build.ts');
  assert.ok(build.includes('No se le avisa a nadie, salvo que una automatización del negocio lo haga.'), 'cancelling says nobody is told');
  assert.ok(build.includes('la venta se marca perdida con el motivo «No asistió»'), 'no-show says the sale is lost');
  // Reagendar happens inside the same dock and moves the same appointment.
  assert.ok(view.includes('<RescheduleInline') && host.includes('<RescheduleInline') && read('web/components/scheduling/agenda/RescheduleInline.tsx').includes('rescheduleAppointmentAction('), 'reschedule inside the dock, the real move action');
  // The phone gets the same ficha as a full-screen sheet, portalled out of the hidden desktop column.
  assert.ok(read('web/components/ficha/FichaDock.tsx').includes('if (sheet) return createPortal(card, document.body);'), 'phone: the sheet is portalled');
  assert.ok(read('web/components/scheduling/agenda/status.ts').includes('NEXT_STATUSES'), 'transitions mirror the engine');
  for (const fake of ['Añadir formulario', 'política de pagos', 'cita de grupo', 'Finalizar compra', 'Nota interna', 'inasistencias ·']) {
    assert.ok(!host.toLowerCase().includes(fake.toLowerCase()) && !ficha.toLowerCase().includes(fake.toLowerCase()), `no "${fake}" control`);
  }
});

test('hovering an appointment shows an informational, viewport-clamped preview', () => {
  const view = read(VIEW) + read(CARD);
  const preview = read(PREVIEW);
  assert.ok(view.includes('e.pointerType !== "mouse"'), 'touch never depends on hover — a tap opens the detail');
  assert.ok(view.includes(':focus-visible'), 'keyboard focus is the hover alternative');
  assert.ok(view.includes('hidePreviewSoon') && view.includes('keepPreview'), 'the pointer can cross into the preview without flicker');
  assert.ok(preview.includes('role="tooltip"') && !preview.includes('<button'), 'the preview is information, never a form');
  assert.ok(preview.includes('vw - margin') && preview.includes('vh - h - margin'), 'it is clamped inside the viewport');
});

test('the calendar speaks 24-hour time, never AM/PM', () => {
  const src = read(VIEW);
  assert.ok(src.includes('hourCycle: "h23"'), 'the time formatter is 24-hour');
  assert.ok(!/hour12:\s*true/.test(src), 'no AM/PM formatting remains');
});

test('the screen has ONE h1 — the date IS the title (reference), and it opens a month picker', () => {
  const src = read(VIEW);
  assert.ok(src.includes('<DateTitle'), 'the date title comes from the shared chrome');
  assert.ok(!src.includes('<h1'), 'the view itself renders no second <h1>');
  const chrome = read('web/components/scheduling/agenda/AgendaChrome.tsx');
  const title = chrome.slice(chrome.indexOf('export function DateTitle('));
  assert.equal((title.match(/<h1/g) ?? []).length, 1, 'exactly one h1');
  assert.ok(title.includes('aria-label="Elegir fecha"'), 'it opens a date picker');
});

test('the Month view is not offered as a dead disabled control', () => {
  const src = read(VIEW);
  assert.ok(src.includes('["day", "D", "Día"]') && src.includes('["week", "S", "Semana"]'), 'D/S, each with its full name as label');
  assert.ok(!/>\s*Month\s*</.test(src) && !/>\s*Mes\s*</.test(src), 'Month/Mes is hidden until it exists');
  assert.ok(!src.includes('Seg disabled'), 'no permanently-disabled segment remains');
});

test('the new-appointment modal explains itself — search, empty, and disabled states', () => {
  const src = read(VIEW);
  assert.ok(src.includes('Buscando…'), 'the search shows a loading label');
  assert.ok(src.includes('Sin cupos este día'), 'an empty day says so out loud');
  assert.ok(src.includes('"Elige un horario"'), 'the disabled primary explains why');
  // A real dialog: the booking flow renders through MScreen (role="dialog", aria-modal),
  // full screen on the phone and framed as the 520 px side panel from md up.
  const kit = read('web/components/scheduling/mobile/kit.tsx');
  assert.ok(kit.includes('role="dialog"') && kit.includes('aria-modal="true"'), 'the flow is a labelled dialog');
  assert.ok(src.includes('framed={!isPhone}'), 'framed as the side panel on desktop');
});

test('manual booking is a three-step operator flow with one rich final confirmation', () => {
  const src = read(VIEW);
  assert.ok(src.includes('const stepName = step === 1 ? "Cliente y servicio" : step === 2 ? "Profesional, fecha y hora" : "Confirmar";'), 'three explicit steps');
  assert.ok(!src.includes('label: "Detalles"'), 'the low-value details screen is removed');
  assert.ok(src.includes('"Nada se guarda hasta que confirmes"'), 'the final confirmation explains commit timing');
  // fase-2 A: the booking previews its SERVICE's own colour (not its category's).
  assert.ok(src.includes('const heroColor = selectedService ? serviceColorClass(selectedService.color) : "";'), 'the colour preview is the service colour');
  assert.ok(src.includes('"Crear cita"'), 'the final action names its outcome');
  assert.ok(src.includes('visibleSlots'), 'any-professional availability collapses duplicate clock times');
  // «Sin cita · ahora» hands over to the one-step walk-in panel — with what was already chosen.
  assert.ok(src.includes('Sin cita · ahora') && src.includes('onWalkIn={(context) => setModal({ mode: "walkin", ...context })}'), 'walk-in from Nueva cita');
});

test('manual booking has a real selectable month with concise availability labels', () => {
  const src = read(VIEW);
  assert.ok(src.includes('function siteMidnightIso('), 'selected local days are converted in the site timezone');
  assert.ok(src.includes('function calendarDays(') && src.includes('Mes anterior') && src.includes('Mes siguiente'), 'the full month calendar is navigable');
  assert.ok(src.includes('changeDate(day.key)'), 'choosing a day refreshes the booking date');
  assert.ok(src.includes('from: siteMidnightIso(monthStart, props.timezone)') && src.includes('to: siteMidnightIso(monthEnd, props.timezone)'), 'one real monthly availability query feeds day and professional counts');
  // A new appointment preselects no service — only one handed over from «Atención sin cita».
  assert.ok(src.includes(': props.modal.serviceId && props.services.some((sv) => sv.id === (props.modal as { serviceId?: string }).serviceId)') && src.includes('        : "",\n  );'), 'new appointments do not preselect a service');
  assert.ok(!src.includes('horarios libres hoy'), 'calendar and professional cards avoid noisy slot counts');
});

test('control geometry comes from ONE Scheduling system, not per-screen strings', () => {
  const sys = SYSTEM();
  assert.ok(sys.includes('md: "h-[44px] px-4 lg:h-[40px]"') && sys.includes('sm: "h-[44px] px-3.5 lg:h-[36px] lg:text-[13px]"'), 'two button sizes, both 44px on touch');
  for (const v of ['primary:', 'secondary:', 'tertiary:', 'destructive:']) assert.ok(sys.includes(v), `variant ${v}`);
  const css = read('web/app/globals.css');
  for (const [k, px] of [['control', 12], ['card', 16], ['modal', 24], ['event', 8]] as const) {
    assert.ok(css.includes(`--sch-radius-${k}: ${px}px`), `radius token ${k} = ${px}px`);
  }
  // The calendar's toolbar (32px, 9px radius — the compact density) comes from ONE place.
  const src = read(VIEW);
  assert.ok(src.includes('className={TB_ICON}') && src.includes('className={TB_PRIMARY}'), 'the toolbar uses the shared agenda chrome');
  for (const old of ['rounded-[7px]', 'className={CONTROL_CLS}', 'className={OUTLINE_CLS}']) {
    assert.ok(!src.includes(old), `the old ad-hoc "${old}" is gone`);
  }
});

test('control heights are absolute px, because this app scales the rem ramp', () => {
  // The root font-size is a preference (90% compact), so Tailwind's rem steps shrink:
  // h-11 = 39.6px (not 44), h-9 = 32.4px. Control heights are written in px.
  for (const rel of [VIEW, HOST, 'web/components/scheduling/ui/system.tsx', 'web/components/ui/controls.tsx', 'web/components/scheduling/ui/Menu.tsx']) {
    const src = read(rel).replace(/\/\*[\s\S]*?\*\//g, '');
    for (const rem of [' h-7\\b', ' h-8\\b', ' h-9\\b', ' h-11\\b']) {
      assert.ok(!new RegExp(rem).test(src), `${rel}: no rem-scale${rem.replace('\\\\b', '')} control height`);
    }
  }
  assert.ok(SYSTEM().includes('export const INPUT = `${FIELD} h-[44px] lg:h-[40px]`;'), 'fields are a real 44px on touch');
});

test('a confirmation inside the detail is IN PLACE: a sheet over the ficha, «Volver» first', () => {
  const shell = read('web/components/ficha/FichaShell.tsx');
  const sys = SYSTEM();
  // Cancel / no-show confirm in the ficha's own confirmation (docs/ux/ficha-system.md): it covers
  // the body (nothing else can be reached), focus lands on the safe choice, cancel keeps its reasons.
  assert.ok(shell.includes('className="absolute inset-0 z-20 flex flex-col justify-end') && shell.includes('role="alertdialog"') && shell.includes('aria-modal="true"'), 'covers the ficha');
  assert.ok(shell.includes('back.current?.focus();'), 'focus lands on «Volver»');
  assert.ok(shell.includes('copy.reasons && copy.reasons.length > 0'), 'optional reasons (cancel)');
  assert.ok(read('web/lib/ficha/build.ts').includes('reasons: CANCEL_REASONS'), 'the agenda\'s cancel reasons');
  assert.ok(read(FICHA).includes('disabled: pending'), 'the primary waits for the answer');
  assert.ok(sys.includes('querySelector<HTMLElement>("[data-autofocus]")') && sys.includes('data-autofocus>'), 'the shared confirm layer keeps its safe default');
  assert.ok(read('web/components/ui/Overlay.tsx').includes('!el.closest("[inert]")'), 'the focus trap ignores inert content');
});

test('blocked time shows in EVERY agenda layout, not only the day columns', () => {
  const src = read(VIEW);
  // Day lanes: dated blocks / absences (BlockBand) and series (scheduleLayer).
  assert.ok(src.includes('<BlockBand') && src.includes('{scheduleLayer(col.key, shownDayKeys[0], col.closed === true, laneCards)}'), 'the day lanes draw blocks, breaks and series (their labels avoid the cards)');
  // Week: a whole-day absence is a cell that says so; a partial block is a chip.
  assert.ok(src.includes('allDay.staff_id === null ? "Sede cerrada" : "Ausencia"'), 'week says Ausencia / Sede cerrada');
  assert.ok(src.includes('min-w-0 flex-1 truncate font-medium">Bloqueado</span>'), 'week draws partial blocks as chips');
  // The phone's list draws them through lib/mobileAgenda.buildDay (unit-tested).
  const phone = read('web/components/scheduling/mobile/MobileAgenda.tsx');
  assert.ok(phone.includes('buildDay(visible, props.blocks, props.date, tz, now, { staffInView })'), 'the phone list includes blocks');
  assert.ok(phone.includes('⊘ Bloqueado ·'), 'and draws them as blocks');
  assert.ok(phone.includes('const open = it.block.series ? onOpenSeries : onOpenBlock;'), 'and every block opens on the phone too');
});

test('drag selections go down to 15 minutes: grid range, working span and pauses', () => {
  const agenda = read(VIEW) + read(CARD);
  assert.ok(agenda.includes('const minuteAt = (el: HTMLElement, clientY: number, nearest = false) => {'), 'the dragged edge snaps to the nearest quarter hour');
  assert.ok(agenda.includes('m < d.anchor ? d.anchor + 15 : Math.max(d.anchor + 15, exact)'), 'never shorter than the 15 minutes pressed');
  const editor = readFileSync(fileURLToPath(new URL('../../web/components/scheduling/schedule/WeeklyScheduleEditor.tsx', import.meta.url)), 'utf8');
  assert.ok(editor.includes('const minLen = STEP;') && editor.includes('const STEP = 15;'), 'a working span can be 15 min');
  assert.ok(editor.includes('const resizeBreak = (i: number, edge: "start" | "end", delta: number) => {'), 'a pause is resized by its edges');
  assert.ok(editor.includes('Math.min(bs + delta, be - STEP)') && editor.includes('Math.max(be + delta, bs + STEP)'), 'a pause is at least 15 min');
});

test('the agenda title is THE page title: same class and size on Calendario, Equipo and Horarios', () => {
  const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
  const css = r('web/app/globals.css');
  assert.ok(/\.u-page-title \{ font-size: 24px; line-height: 30px; \}/.test(css), '24px / 30px from md up, in px');
  assert.ok(r('web/components/scheduling/agenda/AgendaChrome.tsx').includes('export const AG_H1 = "u-page-title '), 'Agenda, Equipo, Horarios');
});

test('calendar: the grid sits in its own frame; a click marks 15 min; the slot menu takes focus, not its item', () => {
  const src = read(VIEW) + read(CARD);
  assert.ok(src.includes('relative mx-2 mb-2 flex min-h-0 flex-1 rounded-[12px] border border-[var(--line)] bg-[var(--surface)] ${isWeek || isMonth ? "" : "overflow-hidden"}'), 'framed grid; Semana and Mes do not clip');
  assert.ok(!src.includes('relative flex min-h-0 flex-1 border-t border-[var(--line)]'), 'no rule under the bar');
  assert.ok(src.includes('setSlotPop((cur) => (cur ? { ...cur, dragging: false, dragged: d.moved, at } : cur));') && !src.includes('to: from + 60'), 'a click keeps the 15 minutes pressed');
  assert.ok(src.includes('if (!props.dragging) menu.current?.focus({ preventScroll: true });') && src.includes('tabIndex={-1}\n          data-slot-menu=""'), 'no focus ring after a pointer click; ↓/↑ reach the items');
  const chrome = readFileSync(fileURLToPath(new URL('../../web/components/scheduling/agenda/AgendaChrome.tsx', import.meta.url)), 'utf8');
  assert.ok(chrome.includes('export const AG_HEAD = "flex shrink-0 flex-wrap items-start gap-2 px-5 py-2.5";'), 'the bar: 10px above and below, 20px at the sides');
});

test('ONE colour model: the service colours the block; the state is the tag inside it', () => {
  const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
  const css = r('web/app/globals.css');
  // fase-2 A (2026-12-05): the block's fill is its SERVICE's palette colour in every state; the
  // state is the small tag (agenda/StateTag) — never a dashed, filled or red block.
  assert.ok(css.includes('.u-ag .u-appt2 { border-radius: 10px; background: var(--svc-fill, var(--surface)); border: 1px solid var(--svc-edge, var(--line)); color: var(--svc-ink, var(--foreground));'), 'the service colour is the block');
  assert.ok(!css.includes('.u-ag .u-appt2[data-status="scheduled"]'), 'unconfirmed is a tag, not a dashed block');
  assert.ok(!css.includes('.u-ag .u-appt2[data-status="completed"]'), 'completed is a tag, not a fill');
  assert.ok(!css.includes('.u-appt2-bar'), 'no side bar');
  assert.ok(css.includes('.u-ag .u-appt2[data-selected][data-selected] { box-shadow: 0 0 0 2px var(--foreground); }'), 'selection beats hover');
  assert.ok(!css.includes('data-mode='), 'no «Estado» colouring left');
  const view = r('web/components/scheduling/AgendaView.tsx') + r(CARD);
  assert.ok(!/colorBy|COLOR_BY_KEY|data-mode/.test(view), 'no Servicio | Estado switch, no stored preference');
  assert.equal(view.match(/data-selected=\{/g)?.length, 2, 'day cards and week chips mark selection');
  const chrome = r('web/components/scheduling/agenda/AgendaChrome.tsx');
  assert.ok(!/colorBy|aria-label="Color de las citas"/.test(chrome), 'the filters have no colour switch');
  assert.ok(chrome.includes('aria-label="Colores de los servicios"') && !chrome.includes('Contorno: confirmada'), 'the legend lists the services by colour, no explanatory sentence');
  const phone = r('web/components/scheduling/mobile/MobileAgenda.tsx');
  assert.ok(!/colorBy|onColorBy|MSegmented\s+label="Color de las citas"/.test(phone), 'the phone has no switch either');
  assert.ok(phone.includes('"border-[var(--svc-edge)] bg-[var(--svc-fill)] text-[var(--svc-ink)] shadow-[0_1px_3px_rgba(17,19,22,0.08)]"') && !phone.includes('border-dashed !border-m-tx3/50'), 'the phone blocks follow the same model');
});

test('Claro rail: graphite tokens on the default rail; Light keeps Light; dark mode untouched', () => {
  const css = readFileSync(fileURLToPath(new URL('../../web/app/globals.css', import.meta.url)), 'utf8');
  const block = css.slice(css.indexOf("html:not(.dark)[data-sidebar-theme='black'] {"), css.indexOf("html:not(.dark)[data-sidebar-theme='black'] [data-collapsed] {"));
  for (const v of ['--sidebar-bg: #1a1a1a;', '--sidebar-fg: #f5f5f7;', '--sidebar-muted: #c7c7cc;', '--sidebar-sub: #a1a1a6;', '--sidebar-section: #8e8e93;', '--sidebar-field: #232325;', '--sidebar-hover: #232325;', '--sidebar-border: #2c2c2e;', '--sidebar-tile: #2c2c2e;', '--frame-edge: #e0e2e7;']) {
    assert.ok(block.includes(v), v);
  }
  assert.ok(css.includes("html:not(.dark)[data-sidebar-theme='black'] [data-collapsed] {\n  --focus-edge: #2f6be4;"), 'the focus ring on the rail');
});

test('completion is a subtle success tag — the state never borrows the service colour (fase-2 A)', () => {
  const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
  // ux-4 B: the appointment ficha's state is the shared read-only chip in its header.
  assert.ok(r('web/components/ficha/AppointmentFicha.tsx').includes('<ApptStatusChip status={view.status} label={view.statusLabel} unclosed={view.unclosed} />'), 'the ficha header chip');
  const chrome = r('web/components/scheduling/agenda/AgendaChrome.tsx');
  assert.ok(!chrome.includes('u-ag-done-chip') && !chrome.includes('toneClass'), 'one chip rule: the semantic tones, never the service colour');
  const css = r('web/app/globals.css');
  assert.ok(!css.includes('.u-ag-done-chip'), 'no service-coloured completed chip');
  assert.ok(css.includes('--status-scheduled-bg: #f1f2f5;') && css.includes('--status-cancelled-bg: #fcebeb;'), 'Sin confirmar neutral, Cancelada red');
  assert.ok(r('web/components/scheduling/agenda/AppointmentPreview.tsx').includes('<StateChip status={appt.status} size="sm" />'), 'hover preview');
  assert.ok(r('web/components/scheduling/staff/StaffTab.tsx').includes('<StateChip status={x.status} size="sm" />'), 'ficha · Resumen');
  assert.ok(r('web/components/scheduling/AgendaView.tsx').includes('<StateTag state={appt.status} size="md" />'), 'week «+N citas» list');
});

test('audit 23 Oct: tile labels avoid cards, cards are opaque, the brush gates painting', () => {
  const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
  const view = r('web/components/scheduling/AgendaView.tsx') + r(CARD);
  assert.ok(view.includes('function tileLabel(top: number, height: number, cards: Array<[number, number]>)'), 'a pause/block label moves to the first stretch no card covers');
  assert.ok(!view.includes('TileFranja'), 'no franja: the hatch itself marks unavailable time');
  const hatch = r('web/app/globals.css');
  for (const cls of ['.u-ag .u-sch-break { background: repeating-linear-gradient(135deg', '.u-ag .u-sch-block { background: repeating-linear-gradient(135deg', '.u-ag .u-sch-closed { background: repeating-linear-gradient(135deg']) assert.ok(hatch.includes(cls), cls);
  assert.ok(view.includes('${siteWide ? "u-sch-closed" : "u-sch-block"}'), 'a site closure is told apart from one person\'s absence');
  // The review mark is the compact «!» on short cards (the words «! Revisar» only from 90 min),
  // and it is first in priority, so even a 15-min card keeps it without losing the name.
  assert.ok(view.includes('...(rev') && view.includes('title="Requiere revisión" data-kind="rev" className="u-ag-mk"'), 'a one-line card keeps the review mark, small, and room for the name');
  const css = r('web/app/globals.css');
  // Every block is opaque: the service fill is an opaque token in both themes (serviceColors.test).
  assert.ok(css.includes('background: var(--svc-fill, var(--surface));') && !css.includes('.dark .u-ag .u-appt2 { background: rgba(255, 255, 255, 0.03); }'), 'Grafito blocks are opaque');
  assert.ok(css.includes('.u-ag .u-appt2[data-status="cancelled"] { background: color-mix(in srgb, var(--svc-fill, var(--surface)) 38%, var(--surface));'), 'a cancelled block is opaque too (mixed into the surface, not transparent)');
  assert.ok(view.includes('if (e.button !== 0 || !painting || !canSlotMenu(col.key)'), 'only the brush starts a painted range');
  assert.ok(view.includes('aria-pressed={paint}') && view.includes('window.addEventListener("keydown", onKey, true);'), 'a toggle; Esc closes the menu first, then the brush');
});

test('feedback: highlight only after the server confirms; recalculating is said in words; menus open briefly', () => {
  const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
  const view = r('web/components/scheduling/AgendaView.tsx') + r(CARD);
  assert.ok(view.includes('createdId = r.id;') && view.includes('props.onDone(siteDayKey(slotStart, props.timezone), createdId);'), 'a new booking is highlighted once saved');
  assert.ok(!view.includes('animate-pulse motion-reduce:animate-none') && view.includes('${flash ? "u-ag-flash" : ""}'), 'a fading halo, not a blink');
  const css = r('web/app/globals.css');
  assert.ok(css.includes('.u-ag .u-ag-flash { animation: none; box-shadow: 0 0 0 2px var(--foreground); }'), 'reduced motion: a still ring');
  assert.ok(r('web/components/scheduling/agenda/ScheduleFormParts.tsx').includes('if (props.loading && items.length === 0) return <Recalc />;'), 'no stale «all clear» while recalculating');
  assert.ok(r('web/components/scheduling/agenda/AgendaChrome.tsx').includes('const POP = "u-pop-in '), 'menus open in 150 ms');
  assert.ok(r('web/components/ficha/AppointmentFicha.tsx').includes('{pending ? "Guardando…" : ""}'), 'the change being saved is announced');
});
