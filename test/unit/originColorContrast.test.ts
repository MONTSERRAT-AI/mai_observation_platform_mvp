import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/**
 * §9 colour-contrast test (the one globals.css forward-references next to the
 * `--origin-*` palette). §1 introduced ONE categorical colour system for lead
 * origin, and promised the text on every chip clears WCAG AA — in BOTH themes.
 * This asserts it from the source of truth, so a future tweak to a hue that drops
 * below AA fails here instead of in production.
 *
 * The chips render ~10px text (0.625rem), which is "normal" text for WCAG, so the
 * bar is 4.5:1 (not the 3:1 large-text allowance).
 */

const CSS = readFileSync(new URL('../../web/app/globals.css', import.meta.url), 'utf8');

// The base surfaces/inks the chips sit on, per theme — used to resolve var()/alpha.
// (A transparent "manual" chip is an outline: its text sits on the surface.)
const THEME = {
  light: { surface: '#ffffff', chip: '#edeff3', muted: '#6e7075' },
  dark: { surface: '#171719', chip: '#24242a', muted: '#a8a8ad' },
} as const;

type Rgb = [number, number, number];

function hexToRgb(hex: string): Rgb {
  const h = hex.replace('#', '').trim();
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** Composite a colour with alpha over an opaque background (straight-alpha over). */
function over(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return [0, 1, 2].map((i) => Math.round(fg[i] * alpha + bg[i] * (1 - alpha))) as Rgb;
}

/** Resolve a CSS colour token (hex, transparent, var(--chip|--muted), or rgba()) to an opaque RGB. */
function resolve(value: string, theme: typeof THEME['light' | 'dark']): Rgb {
  const v = value.trim();
  if (v.startsWith('#')) return hexToRgb(v);
  if (v === 'transparent') return hexToRgb(theme.surface);
  if (v.includes('var(--chip)')) return hexToRgb(theme.chip);
  if (v.includes('var(--muted)')) return hexToRgb(theme.muted);
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)/.exec(v);
  if (m) {
    const rgb: Rgb = [Number(m[1]), Number(m[2]), Number(m[3])];
    const a = m[4] === undefined ? 1 : Number(m[4]);
    return a >= 1 ? rgb : over(rgb, a, hexToRgb(theme.surface));
  }
  throw new Error(`unresolvable colour token: ${value}`);
}

function luminance([r, g, b]: Rgb): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

/** Parse the `--origin-*` tokens in document order: the first 11 are the light (`:root`) block,
 *  the next 11 the dark (`.dark`) block — the two consecutive blocks §1 defined them in. */
function parseOriginTokens(): { light: Record<string, string>; dark: Record<string, string> } {
  const re = /--origin-(ad|whatsapp|booking|unknown|manual)-(bg|fg|border):\s*([^;]+);/g;
  const ordered: Array<[string, string]> = [];
  for (let m = re.exec(CSS); m; m = re.exec(CSS)) ordered.push([`${m[1]}-${m[2]}`, m[3].trim()]);
  // 5 kinds × (bg + fg) + manual-border = 11 per theme.
  assert.equal(ordered.length, 22, 'expected 11 origin tokens per theme, in two consecutive blocks');
  const toMap = (pairs: Array<[string, string]>) => Object.fromEntries(pairs);
  return { light: toMap(ordered.slice(0, 11)), dark: toMap(ordered.slice(11)) };
}

const KINDS = ['ad', 'whatsapp', 'booking', 'unknown', 'manual'] as const;
const AA = 4.5;

test('§1/§9 origin chips clear WCAG AA (4.5:1) in BOTH themes', () => {
  const tokens = parseOriginTokens();
  for (const themeName of ['light', 'dark'] as const) {
    const theme = THEME[themeName];
    const map = tokens[themeName];
    for (const kind of KINDS) {
      const fg = resolve(map[`${kind}-fg`], theme);
      // A transparent "manual" chip is an outline — its ink sits on the page surface, not a fill.
      const bgToken = map[`${kind}-bg`];
      const bg = bgToken.trim() === 'transparent' ? hexToRgb(theme.surface) : resolve(bgToken, theme);
      const ratio = contrast(fg, bg);
      assert.ok(ratio >= AA, `${themeName} "${kind}" origin chip is ${ratio.toFixed(2)}:1 (< ${AA}:1 AA)`);
    }
  }
});

test('§1 the origin palette never reuses a SEMANTIC hue (categorical ≠ attention/success/danger)', () => {
  // The whole point of §1: origin is CATEGORICAL colour, kept distinct from the semantic set, so a
  // coloured origin chip can never be misread as "urgent"/"paid". Guard the foregrounds against the
  // semantic inks (warn amber, success green, danger red) in both themes.
  const semantic = new Set(
    [/--warn:\s*([^;]+);/g, /--success:\s*([^;]+);/g, /--danger:\s*([^;]+);/g].flatMap((re) => {
      const out: string[] = [];
      for (let m = re.exec(CSS); m; m = re.exec(CSS)) {
        const v = m[1].trim();
        if (v.startsWith('#')) out.push(v.toLowerCase());
      }
      return out;
    }),
  );
  const tokens = parseOriginTokens();
  for (const themeName of ['light', 'dark'] as const) {
    for (const kind of KINDS) {
      const fg = tokens[themeName][`${kind}-fg`].trim().toLowerCase();
      if (fg.startsWith('#')) {
        assert.ok(!semantic.has(fg), `${themeName} "${kind}" origin ink ${fg} reuses a semantic hue`);
      }
    }
  }
});
