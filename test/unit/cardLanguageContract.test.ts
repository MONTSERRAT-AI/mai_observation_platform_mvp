import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// «Agenda Lenguaje Tarjeta» (card 5a, S5): the appointment detail and the charge panel share
// one visual language on desktop and phone, without changing functions or permissions.
const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

test('the card tokens are the approved sheet’s, Claro and Grafito (palette 3a), scoped to .u-c5', () => {
  const css = r('web/app/globals.css');
  const claro = css.slice(css.indexOf('.u-c5 {'), css.indexOf('.dark .u-c5 {'));
  const grafito = css.slice(css.indexOf('.dark .u-c5 {'), css.indexOf('@layer components {', css.indexOf('.dark .u-c5 {')));
  for (const v of ['--c5-bg: #ffffff', '--c5-bd: #ededef', '--c5-sec: #6e6e73', '--c5-foot: #fafafb', '--c5-pri: #111111', '--c5-amber-bg: #fdf4e3', '--c5-ok-bg: #eef7f1', '--c5-red-fg: #b42318']) assert.ok(claro.includes(v), `Claro ${v}`);
  for (const v of ['--c5-bg: #16171a', '--c5-bd: #2a2c31', '--c5-field: #1f2125', '--c5-foot: #131417', '--c5-pri: #ececee', '--c5-seg-sel: #34363c']) assert.ok(grafito.includes(v), `Grafito ${v}`);
  // Sizes in their own classes so Agenda's compact desktop density does not shrink the card.
  // Section titles are sentence case (ux-4 charge-panel fix): no ALL-CAPS.
  assert.ok(css.includes('.c5-cap { font-size: 12px; line-height: 16px; font-weight: 600; color: var(--c5-sec); }'));
  assert.ok(css.includes('.c5-k { width: 112px;') && css.includes('.c5-row { display: flex; align-items: center; gap: 8px; min-height: 40px; font-size: 14px; }'));
});

test('the charge step wears card 5a; inside the appointment dock it fills the dock', () => {
  // ux-4 B: the appointment detail is the shared ficha; the charge step keeps its card language
  // and opens inside the same dock (docked beside the agenda, the phone's sheet below md).
  assert.ok(r('web/components/scheduling/agenda/ChargePanel.tsx').includes('variant="card"'));
  assert.ok(r('web/components/scheduling/agenda/ChargePanel.tsx').includes('if (docked) return panel;'), 'inline inside the dock');
  assert.ok(r('web/components/scheduling/agenda/SidePanel.tsx').includes('"u-ag u-c5 flex h-full min-h-0 flex-col bg-[var(--c5-bg)] outline-none"'), 'the card frame fills the dock');
});

test('what the sheet marks «Propuesto» is not built, and decisions already taken stay', () => {
  const host = r('web/components/scheduling/agenda/AgendaAppointmentFicha.tsx') + r('web/components/ficha/AppointmentFicha.tsx');
  for (const proposed of ['Nota interna', 'visitas ·', 'reactivarla']) assert.ok(!host.includes(proposed), `no ${proposed}`);
  assert.ok(!r('web/components/scheduling/AgendaView.tsx').includes('Servicio | Estado'));
  // «registrado por ti / por el equipo» is a boolean: no member name is resolved or sent.
  assert.ok(r('web/lib/paymentActions.ts').includes('recordedByMe: v.payment.recorded_by === me'));
  assert.ok(r('web/lib/ficha/build.ts').includes('raw.payment.recordedByMe ? "registrado por ti" : "registrado por el equipo"'));
  // The review link opens WhatsApp with a drafted text; it never claims to have sent it.
  assert.ok(host.includes('Abrir en WhatsApp') && !host.includes('Enviar por WhatsApp'));
});

test('the CURRENT state is a read-only chip in the header, for every state', () => {
  const ficha = r('web/components/ficha/AppointmentFicha.tsx');
  const header = ficha.slice(ficha.indexOf('header={'), ficha.indexOf('footer={'));
  assert.ok(header.includes('<ApptStatusChip status={view.status} label={view.statusLabel} unclosed={view.unclosed} />'), 'one chip for all states, beside the title');
  assert.ok(!/<FichaRow label="Estado de la cita"/.test(ficha), 'no separate state row in the body');
});
