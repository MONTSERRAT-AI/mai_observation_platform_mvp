import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * ux-1 C — THEME PARITY GUARD. Light and dark render the SAME elements in the SAME places;
 * only token (paint) values may differ. This fails on:
 *   1. CSS: a rule that applies only in one theme (`.dark …`, `[data-theme="dark"] …`,
 *      `@media (prefers-color-scheme: dark)`, or the light-only `:not(.dark)`) declaring
 *      anything but custom properties and paint (colour, background, border colour, shadow…).
 *      `display: none` in dark only, a different radius, height or padding — all fail.
 *   2. TSX: a Tailwind `dark:` variant that is not a paint utility (`dark:hidden`,
 *      `dark:flex`, `dark:rounded-full`, `dark:p-2`…).
 *   3. TSX: reading the resolved theme to branch rendering, outside the theme pickers.
 */

const WEB = resolve(process.cwd(), 'web');
const SKIP = new Set(['node_modules', '.next', 'public']);
function files(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (SKIP.has(e)) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) files(p, ext, out);
    else if (ext.test(e)) out.push(p);
  }
  return out;
}
const rel = (p: string) => relative(resolve(process.cwd()), p);

/** Paint-only properties: what a theme may change. */
const PAINT = /^(--[\w-]+|color|background(-color|-image)?|border(-(top|right|bottom|left|block|inline)(-(start|end))?)?-color|outline-color|box-shadow|text-shadow|text-decoration-color|caret-color|accent-color|fill|stroke|color-scheme|scrollbar-color|-webkit-text-fill-color|opacity|filter|backdrop-filter|mix-blend-mode)$/;
/** A custom property is a token, but a geometry token (radius, spacing, size, type) changes shape. */
const GEOMETRY_TOKEN = /^--(?:[\w]+-)*(radius|space|spacing|gap|size|width|height|padding|margin|font-size|font-weight|leading|offset)(?:-[\w-]+)?$/;
const THEMED = /(^|[\s,>+~(])\.dark\b|\[data-theme=["']?dark|:not\(\.dark\)|\[data-theme=["']?light/;

interface Violation { file: string; selector: string; property: string }

/** A tiny CSS walker: rules with their selector and the @media/@supports chain around them. */
export function cssThemeViolations(css: string, file: string): Violation[] {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: Violation[] = [];
  const stack: string[] = [];
  let buf = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') { stack.push(buf.trim()); buf = ''; continue; }
    if (ch === '}') {
      const selector = stack.pop() ?? '';
      if (!selector.startsWith('@')) {
        const themed = THEMED.test(selector) || stack.some((s) => /prefers-color-scheme:\s*dark/.test(s));
        // Keyframes steps (from / 50% …) are not rules a theme can guard.
        const inKeyframes = stack.some((s) => s.startsWith('@keyframes'));
        if (themed && !inKeyframes) {
          for (const decl of buf.split(';')) {
            const prop = decl.split(':')[0]?.trim().toLowerCase();
            if (prop && (!PAINT.test(prop) || GEOMETRY_TOKEN.test(prop))) out.push({ file, selector: selector.replace(/\s+/g, ' '), property: prop });
          }
        }
      }
      buf = '';
      continue;
    }
    if (ch === ';' && stack.length === 0) { buf = ''; continue; }
    buf += ch;
  }
  return out;
}

/** `dark:` variants that are not paint. Chains like `dark:hover:bg-x` are checked on their utility. */
const PAINT_UTILITY = /^(text|bg|border|ring|shadow|fill|stroke|outline|decoration|placeholder|opacity|from|via|to|divide|caret|accent)-/;
const NON_PAINT = /^(text-(xs|sm|base|lg|xl|\dxl|left|right|center|justify|start|end|wrap|nowrap|balance|clip|ellipsis|\[\d)|border(-[xytrbl]|-[se])?(-\d|-\[\d|$)|border-(solid|dashed|dotted|double|none|collapse|separate)$|ring(-\d|-\[\d|-inset|-offset-\d|$)|outline(-\d|-none|-dashed|-dotted|-double|-offset|$)|divide-[xy]|shadow-(none)$|bg-(fixed|local|scroll|clip|origin|repeat|no-repeat|cover|contain|auto|center|top|bottom|left|right)|opacity-0$)/;
export function tsxDarkVariantViolations(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/(?<![\w-])dark:((?:[\w-]+:)*)(!?[\w\-[\]./#%(),]+)/g)) {
    const utility = m[2].replace(/^!/, '');
    if (!PAINT_UTILITY.test(utility) || NON_PAINT.test(utility)) out.push(`dark:${m[1]}${m[2]}`);
  }
  return out;
}

/** The only components allowed to read the theme: the pickers that switch it. */
const THEME_PICKERS = new Set(['web/components/AccountMenu.tsx', 'web/components/scheduling/mobile/config/ConfigMobile.tsx']);

test('the walker catches theme-only structure and lets paint through', () => {
  assert.deepEqual(cssThemeViolations('.dark .a { color: red; --x: 1; border-color: #000; box-shadow: none }', 'x'), []);
  assert.deepEqual(cssThemeViolations('.dark .a [b] { display: none; }', 'x').map((v) => v.property), ['display']);
  assert.deepEqual(cssThemeViolations('.dark .a { --radius-bubble-tail: 14px; --bubble-bg: #000 }', 'x').map((v) => v.property), ['--radius-bubble-tail']);
  assert.deepEqual(cssThemeViolations('@media (min-width: 768px) { .dark .u-ib .a { border-radius: 9999px; height: 34px } }', 'x').map((v) => v.property), ['border-radius', 'height']);
  assert.deepEqual(cssThemeViolations('@media (prefers-color-scheme: dark) { .a { position: absolute } }', 'x').map((v) => v.property), ['position']);
  assert.deepEqual(cssThemeViolations('.a { display: none } .b:not(.c) { width: 1px }', 'x'), [], 'unthemed rules are free');
  assert.deepEqual(tsxDarkVariantViolations('className="dark:bg-subtle dark:hover:text-foreground dark:border-line-strong"'), []);
  assert.deepEqual(tsxDarkVariantViolations('className="dark:hidden dark:md:flex dark:rounded-full dark:border-2 dark:p-2"'), ['dark:hidden', 'dark:md:flex', 'dark:rounded-full', 'dark:border-2', 'dark:p-2']);
});

test('CSS: a theme may change paint only — never what renders, where, or its shape', () => {
  const found = files(WEB, /\.css$/).flatMap((f) => cssThemeViolations(readFileSync(f, 'utf8'), rel(f)));
  assert.deepEqual(found.map((v) => `${v.file}: ${v.selector} { ${v.property} }`), []);
});

test('TSX: no structural `dark:` variant', () => {
  const found = files(WEB, /\.tsx?$/).flatMap((f) => tsxDarkVariantViolations(readFileSync(f, 'utf8')).map((v) => `${rel(f)}: ${v}`));
  assert.deepEqual(found, []);
});

test('TSX: rendering never branches on the theme (only the theme pickers read it)', () => {
  const found = files(WEB, /\.tsx?$/)
    .filter((f) => /\buseTheme\s*\(|\bresolvedTheme\b|matchMedia\(\s*["'`]\(prefers-color-scheme/.test(readFileSync(f, 'utf8')))
    .map(rel)
    .filter((f) => !THEME_PICKERS.has(f));
  assert.deepEqual(found, []);
});
