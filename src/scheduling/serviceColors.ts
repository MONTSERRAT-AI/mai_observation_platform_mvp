/**
 * fase-2 A — the SERVICE COLOUR palette: the single source of truth for which colours a service
 * may wear on the Agenda (and everywhere a service shows its dot).
 *
 * A curated palette of 12, not a free colour picker: every colour has a light and a dark value
 * designed together (tokens `--svc-<key>-fill | -edge | -dot | -ink` in web/app/globals.css), and
 * the text colour of each is chosen for contrast, not by the operator
 * (test/unit/serviceColors.test.ts checks every pair in both themes).
 *
 * Stored on `services.color` (migration 1851200000000, CHECK-constrained to these keys). NULL
 * means «never chosen»: the screens then show the colour the service's old family gave it
 * (`colorForFamily`), so nothing changed colour on the day this shipped.
 */

/** Palette ORDER matters: it is the order of the picker and of «the next unused colour». */
export const SERVICE_COLORS = [
  'blue',
  'orange',
  'violet',
  'green',
  'pink',
  'teal',
  'sand',
  'sky',
  'coral',
  'lime',
  'plum',
  'slate',
] as const;
export type ServiceColor = (typeof SERVICE_COLORS)[number];

/** Spanish names, for the picker's accessible names and tooltips. */
export const SERVICE_COLOR_LABEL: Record<ServiceColor, string> = {
  blue: 'Azul',
  orange: 'Naranja',
  violet: 'Violeta',
  green: 'Verde',
  pink: 'Rosa',
  teal: 'Turquesa',
  sand: 'Arena',
  sky: 'Celeste',
  coral: 'Coral',
  lime: 'Lima',
  plum: 'Ciruela',
  slate: 'Pizarra',
};

export function isServiceColor(v: unknown): v is ServiceColor {
  return typeof v === 'string' && (SERVICE_COLORS as readonly string[]).includes(v);
}

/** Narrow arbitrary input (a form value, an API body) to a storable colour, else null. */
export function parseServiceColor(v: unknown): ServiceColor | null {
  return isServiceColor(v) ? v : null;
}

/**
 * The colour each of the four old families (services.category) wore on the Agenda — the
 * STARTING value of a service that already had one (cut was blue, grooming orange, colour
 * violet, feature green: the desktop dots before this change).
 */
export const FAMILY_COLOR: Record<'cut' | 'grooming' | 'color' | 'feature', ServiceColor> = {
  cut: 'blue',
  grooming: 'orange',
  color: 'violet',
  feature: 'green',
};

export function colorForFamily(family: string | null | undefined): ServiceColor {
  return (family && FAMILY_COLOR[family as keyof typeof FAMILY_COLOR]) || 'blue';
}

/**
 * «New services get the next unused colour»: the first colour, in palette order, that none of
 * `used` wears; when all 12 are taken, the least used one (earliest in the palette on a tie), so
 * the catalogue keeps spreading over the palette instead of piling onto one colour.
 */
export function nextServiceColor(used: ReadonlyArray<string | null | undefined>): ServiceColor {
  const counts = new Map<ServiceColor, number>(SERVICE_COLORS.map((c) => [c, 0]));
  for (const c of used) if (isServiceColor(c)) counts.set(c, (counts.get(c) ?? 0) + 1);
  let best: ServiceColor = SERVICE_COLORS[0];
  for (const c of SERVICE_COLORS) if ((counts.get(c) ?? 0) < (counts.get(best) ?? 0)) best = c;
  return best;
}
