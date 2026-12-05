import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FAMILY_COLOR, SERVICE_COLORS, SERVICE_COLOR_LABEL, colorForFamily, nextServiceColor, parseServiceColor } from '../../src/scheduling/serviceColors.js';
import { isAutomationOrigin } from '../../src/metrics/state.js';
import { serviceColorClass, serviceColorOf } from '../../web/lib/serviceColor.js';
import { STATE_TAG, stateTagOf } from '../../web/components/scheduling/agenda/status.js';

/**
 * fase-2 A — service colours, status tags and the automation mark. The palette is ONE list
 * (src/scheduling/serviceColors.ts) mirrored by the migration's CHECK and by the CSS tokens; every
 * colour's text reads on its fill in BOTH themes; the state is a tag in the semantic colours; the
 * mascot marks automation origins only.
 */
const r = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
const css = r('web/app/globals.css');

// ── colour maths (WCAG 2.x) ───────────────────────────────────────────────────────────────
type RGB = [number, number, number];
const hex = (h: string): RGB => {
  const m = h.trim().replace('#', '');
  assert.match(m, /^[0-9a-f]{6}$/i, `a 6-digit hex: ${h}`);
  return [0, 2, 4].map((i) => parseInt(m.slice(i, i + 2), 16)) as RGB;
};
const lum = ([r, g, b]: RGB) => {
  const ch = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
};
const contrast = (a: RGB, b: RGB) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
/** `fg` at `alpha` over `bg` (what color-mix(fg N%, transparent) paints on bg). */
const over = (fg: RGB, bg: RGB, alpha: number): RGB => fg.map((c, i) => Math.round(c * alpha + bg[i] * (1 - alpha))) as RGB;

/** The custom properties of the FIRST `selector {` block that declares `marker`. */
function tokens(selector: string, marker: string): Map<string, string> {
  let from = 0;
  for (;;) {
    const at = css.indexOf(`${selector} {`, from);
    assert.ok(at >= 0, `a ${selector} block with ${marker}`);
    const body = css.slice(at, css.indexOf('}', at));
    if (body.includes(marker)) {
      const out = new Map<string, string>();
      for (const m of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) out.set(m[1], m[2].trim());
      return out;
    }
    from = at + 1;
  }
}
const light = tokens(':root', '--svc-blue-fill');
const dark = tokens('.dark', '--svc-blue-fill');
const resolve = (t: Map<string, string>, v: string): RGB => {
  const ref = v.match(/^var\((--[\w-]+)\)$/);
  if (ref) return resolve(t, t.get(ref[1]) ?? light.get(ref[1])!);
  return hex(v);
};
const INKS = { dark: hex(light.get('--svc-ink-dark')!), light: hex(light.get('--svc-ink-light')!) };

test('the palette: 12 curated colours, one list for the module, the migration and the tokens', () => {
  assert.equal(SERVICE_COLORS.length, 12, 'about 12 colours, no free picker');
  assert.equal(new Set(SERVICE_COLORS).size, 12);
  for (const c of SERVICE_COLORS) {
    assert.ok(SERVICE_COLOR_LABEL[c] && /^[A-ZÁÉÍÓÚ][a-záéíóúñ]+$/.test(SERVICE_COLOR_LABEL[c]), `a Spanish name for ${c}`);
    for (const slot of ['fill', 'edge', 'dot', 'ink']) {
      assert.ok(light.has(`--svc-${c}-${slot}`), `light --svc-${c}-${slot}`);
      assert.ok(dark.has(`--svc-${c}-${slot}`), `dark --svc-${c}-${slot}`);
    }
    assert.ok(css.includes(`.u-svc-${c} { --svc-fill: var(--svc-${c}-fill); --svc-edge: var(--svc-${c}-edge); --svc-dot: var(--svc-${c}-dot); --svc-ink: var(--svc-${c}-ink); }`), `.u-svc-${c}`);
  }
  const migration = r('migrations/1851200000000_service-colors.ts');
  const keys = migration.match(/const COLORS = \[([^\]]+)\]/)![1].match(/'(\w+)'/g)!.map((k) => k.slice(1, -1));
  assert.deepEqual(keys, [...SERVICE_COLORS], 'the CHECK allows exactly the palette');
  assert.ok(/ADD COLUMN color text,/.test(migration) && /color IS NULL OR color IN/.test(migration), 'nullable, CHECK-constrained');
  assert.equal(parseServiceColor('teal'), 'teal');
  assert.equal(parseServiceColor('#ff0000'), null, 'never a free colour');
  assert.equal(parseServiceColor('red'), null);
});

test('contrast: every block text reads on its fill in light and dark, and the chosen ink is the better one', () => {
  for (const [theme, t] of [['light', light], ['dark', dark]] as const) {
    for (const c of SERVICE_COLORS) {
      const fill = resolve(t, t.get(`--svc-${c}-fill`)!);
      const ink = resolve(t, t.get(`--svc-${c}-ink`)!);
      const other = ink.join() === INKS.dark.join() ? INKS.light : INKS.dark;
      const main = contrast(ink, fill);
      assert.ok(main >= 7, `${theme} ${c}: the name at ${main.toFixed(2)}:1 (AAA)`);
      assert.ok(main >= contrast(other, fill), `${theme} ${c}: the ink is chosen for contrast`);
      // The service line / range / professional: the ink at 78 % over the fill (.u-svc-sub).
      const sub = contrast(over(ink, fill, 0.78), fill);
      assert.ok(sub >= 4.5, `${theme} ${c}: secondary text at ${sub.toFixed(2)}:1`);
      // The dot must stand out from the surface it sits on (a non-text graphic, 3:1).
      const surface = theme === 'light' ? hex('#ffffff') : hex('#1c1c1e');
      const dot = resolve(t, t.get(`--svc-${c}-dot`)!);
      assert.ok(contrast(dot, surface) >= 2.5, `${theme} ${c}: the dot shows on the surface (${contrast(dot, surface).toFixed(2)})`);
    }
  }
  assert.ok(css.includes('.u-svc-sub { color: color-mix(in srgb, var(--svc-ink, var(--foreground)) 78%, transparent); }'));
  assert.ok(css.includes('.u-ag .u-ag-c-sub { font-size: 12.5px; line-height: 15px; color: color-mix(in srgb, var(--svc-ink, var(--ag-ink2)) 78%, transparent); }'));
});

test('status tags: each state its semantic colour, opaque, readable in both themes', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(STATE_TAG).map(([k, v]) => [k, `${v.label}|${v.tone}`])),
    {
      scheduled: 'Sin confirmar|neutral',
      confirmed: 'Confirmada|neutral',
      completed: 'Completada|ok',
      cancelled: 'Cancelada|danger',
      no_show: 'No asistió|danger',
      unclosed: 'Sin cerrar|warn',
    },
  );
  assert.equal(stateTagOf('weird').label, 'Sin confirmar', 'an unknown state never crashes');
  for (const [theme, t] of [['light', light], ['dark', dark]] as const) {
    for (const tone of ['neutral', 'danger', 'warn', 'ok']) {
      const bg = resolve(t, t.get(`--tag-${tone}-bg`)!);
      const fg = resolve(t, t.get(`--tag-${tone}-fg`)!);
      assert.ok(contrast(fg, bg) >= 4.5, `${theme} ${tone} tag at ${contrast(fg, bg).toFixed(2)}:1`);
    }
  }
  for (const tone of ['danger', 'warn', 'ok']) assert.ok(css.includes(`.u-st-tag[data-tone="${tone}"] { background: var(--tag-${tone}-bg); color: var(--tag-${tone}-fg); }`));
});

test('the mascot reads on every palette colour: MAI red on its own light disc', () => {
  const red = hex(r('web/components/inbox/MaiMascot.tsx').match(/export const MAI_RED = "(#[0-9a-f]{6})"/i)![1]);
  for (const t of [light, dark]) {
    const disc = resolve(t, t.get('--svc-bot-disc')!);
    assert.ok(contrast(red, disc) >= 3, `the red on its disc (${contrast(red, disc).toFixed(2)}:1)`);
  }
  assert.ok(css.includes('.u-svc-bot { display: inline-flex;') && css.includes('background: var(--svc-bot-disc); box-shadow: 0 0 0 1px var(--svc-edge, var(--line)); }'), 'a disc with a hairline of the block colour');
  const tag = r('web/components/scheduling/agenda/StateTag.tsx');
  assert.ok(tag.includes('<MaiMascot size={Math.round(size * 0.75)} />') && !tag.includes('animated'), 'the STATIC artwork (no animation)');
  assert.ok(tag.includes('title={AUTOMATION_TITLE}'));
});

test('automation = the WhatsApp bot and the booking page only; the mark is always behind that check', () => {
  assert.equal(isAutomationOrigin('n8n'), true);
  assert.equal(isAutomationOrigin('public'), true);
  for (const o of ['internal', 'walk_in', '', null, undefined, 'agent']) assert.equal(isAutomationOrigin(o as string), false, String(o));
  for (const rel of ['web/components/scheduling/AgendaView.tsx', 'web/components/scheduling/agenda/ApptCard.tsx', 'web/components/scheduling/mobile/MobileAgenda.tsx']) {
    const src = r(rel);
    const marks = src.match(/<AutomationMark\b/g)?.length ?? 0;
    const guarded = src.match(/\? <AutomationMark\b/g)?.length ?? 0;
    assert.ok(marks >= 1, `${rel} draws the mark`);
    assert.equal(guarded, marks, `${rel}: every mark is conditional`);
  }
  const view = r('web/components/scheduling/AgendaView.tsx') + r('web/components/scheduling/agenda/ApptCard.tsx');
  assert.ok(view.includes('const bot = isAutomationOrigin(appt.origin);') && view.includes('{bot ? <AutomationMark /> : null}'), 'day block');
  assert.ok(view.includes('{isAutomationOrigin(c.a.origin) ? <AutomationMark size={14} /> : null}'), 'week chip');
  assert.equal(view.match(/AUTOMATION_TITLE\.toLocaleLowerCase\("es"\)/g)?.length, 2, 'the blocks say «agendada por MAI» to screen readers');
});

test('a new service gets the next unused colour; an existing one keeps its colour as the starting value', () => {
  assert.equal(nextServiceColor([]), SERVICE_COLORS[0]);
  assert.equal(nextServiceColor(['blue', 'orange']), 'violet');
  assert.equal(nextServiceColor(['blue', null, 'violet', 'nonsense']), 'orange', 'gaps are filled first');
  assert.equal(nextServiceColor([...SERVICE_COLORS, ...SERVICE_COLORS.slice(0, 5)]), SERVICE_COLORS[5], 'all taken → the least used');
  // The old families keep the colour the Agenda showed them in (their dots before fase-2).
  assert.deepEqual(FAMILY_COLOR, { cut: 'blue', grooming: 'orange', color: 'violet', feature: 'green' });
  assert.equal(colorForFamily(null), 'blue');
  assert.equal(serviceColorOf({ name: 'Corte clásico', category: null, color: null }), 'blue');
  assert.equal(serviceColorOf({ name: 'Barba', category: null }), 'orange', 'the name fallback, as before');
  assert.equal(serviceColorOf({ name: 'Corte', category: 'feature' }), 'green', 'the stored family wins over the name');
  assert.equal(serviceColorOf({ name: 'Corte', category: 'feature', color: 'pink' }), 'pink', 'the chosen colour wins');
  assert.equal(serviceColorClass('pink'), 'u-svc-pink');
  assert.equal(serviceColorClass('#fff'), '');
  const migration = r('migrations/1851200000000_service-colors.ts');
  assert.ok(migration.includes("WHEN 'cut' THEN 'blue'") && migration.includes("WHEN 'grooming' THEN 'orange'") && migration.includes("WHEN 'color' THEN 'violet'") && migration.includes("WHEN 'feature' THEN 'green'"), 'the backfill keeps the colours already shown');
  const repo = r('src/db/repositories/scheduling/services.ts');
  assert.ok(repo.includes('if (input.color) return input.color;') && repo.includes('return nextServiceColor('), 'the server gives the next unused colour');
});

test('one colour per service everywhere: blocks, phone, legend, ficha, «Nueva cita», Catálogo, Equipo', () => {
  const view = r('web/components/scheduling/AgendaView.tsx') + r('web/components/scheduling/agenda/ApptCard.tsx');
  assert.ok(view.includes('function appointmentToneClass(appt: Appt): string {\n  return serviceColorClass(appt.service_color);\n}'), 'the block is its service colour');
  assert.ok(view.includes('dotClass: `${serviceColorClass(sv.color)} u-svc-dot`'), '«Nueva cita» (desktop ficha)');
  assert.ok(view.includes('const f = serviceColorClass(service.color);'), '«Nueva cita» (phone)');
  assert.ok(!/serviceCategory\(appt\.service_name|apptCategoryClass/.test(view), 'no family colour left on the board');
  const page = r('web/app/clients/[clientId]/scheduling/agenda/page.tsx');
  assert.ok(page.includes('service_color: serviceColorById.get(a.service_id) ?? serviceColorOf({ name: a.service_name_snapshot }),'), 'resolved on the server');
  assert.ok(page.includes('listServices(tenantId, client.id, true)'), 'archived services keep their colour on their history');
  assert.ok(r('web/components/scheduling/mobile/MobileAgenda.tsx').includes('export const mServiceClass = (a: Pick<Appt, "service_color">) => serviceColorClass(a.service_color);'));
  assert.ok(r('web/lib/ficha/build.ts').includes('serviceColor: serviceColorOf({ color: a.serviceColor ?? null, name: a.serviceName }),'), 'the appointment ficha');
  assert.ok(r('web/components/ficha/AppointmentFicha.tsx').includes('data-service-dot={view.serviceColor}'));
  assert.ok(r('web/components/scheduling/services/ServiceMenu.tsx').includes('serviceColorClass(serviceColorOf(s))'), 'the services list');
  assert.ok(r('web/components/scheduling/mobile/config/ServicesMobile.tsx').includes('<ServiceColorPicker name="sv-color"'), 'the phone editor');
  assert.ok(r('web/components/scheduling/services/ServiceEditor.tsx').includes('<ServiceColorPicker name="svc-color"'), 'the desktop editor');
  assert.ok(r('web/components/scheduling/mobile/team/forms.tsx').includes('return `${serviceColorClass(serviceColorOf({ name, category, color }))} u-m-svc`;'), 'Equipo (phone)');
  const picker = r('web/components/scheduling/services/ServiceColorPicker.tsx');
  assert.ok(picker.includes('SERVICE_COLORS.map(') && picker.includes('type="radio"') && !/type="color"/.test(picker), 'curated swatches, no free colour input');
});

test('cancelled blocks are faded; state never repaints a block', () => {
  assert.ok(css.includes('.u-ag .u-appt2 { border-radius: 10px; background: var(--svc-fill, var(--surface)); border: 1px solid var(--svc-edge, var(--line)); color: var(--svc-ink, var(--foreground));'));
  assert.ok(css.includes('.u-ag .u-appt2[data-status="cancelled"] { background: color-mix(in srgb, var(--svc-fill, var(--surface)) 38%, var(--surface)); border-style: dashed; color: var(--muted); box-shadow: none; }'), 'cancelled: faded');
  for (const s of ['scheduled', 'completed', 'no_show']) assert.ok(!css.includes(`.u-ag .u-appt2[data-status="${s}"]`), `no ${s}-only paint`);
  const m = r('web/components/scheduling/mobile/MobileAgenda.tsx');
  assert.ok(m.includes('"border-dashed border-[var(--svc-edge)] bg-[color-mix(in_srgb,var(--svc-fill)_38%,var(--m-sf))] text-m-tx3"'), 'the phone fades it the same way');
});
