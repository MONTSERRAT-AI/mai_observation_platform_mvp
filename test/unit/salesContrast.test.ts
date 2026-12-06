import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const css = await readFile(new URL('../../web/components/scheduling/sales-results.css', import.meta.url), 'utf8');
const surfaces = await readFile(new URL('../../web/components/results/results.css', import.meta.url), 'utf8');
const block = (source: string, selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const value = source.match(new RegExp(`^${escaped}\\s*\\{([^}]+)\\}`, 'm'))?.[1];
  assert.ok(value, `Missing actual CSS scope ${selector}`);
  return value;
};
const variables = (source: string) => new Map([...source.matchAll(/(--[\w-]+)\s*:\s*(#[\da-f]{6})\b/gi)].map((m) => [m[1], m[2]]));
const rgb = (value: string) => [1, 3, 5].map((at) => parseInt(value.slice(at, at + 2), 16));
const luminance = (channels: number[]) => channels.reduce((n, c, i) => {
  const s = c / 255;
  return n + (s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4) * [.2126, .7152, .0722][i];
}, 0);
const ratio = (a: number[], b: number[]) => (Math.max(luminance(a), luminance(b)) + .05) / (Math.min(luminance(a), luminance(b)) + .05);
const color = (vars: Map<string, string>, key: string) => {
  const value = vars.get(key); assert.ok(value, `Missing ${key}`); return rgb(value);
};

test('service text stays readable against every actual theme fill, including percentages and hover', () => {
  const brightness = Number(css.match(/\.sales-block:hover\s*\{\s*filter:\s*brightness\(([\d.]+)\)/)?.[1] ?? 1);
  const percentageOpacity = Number(css.match(/\.sales-block > small\s*\{[^}]*opacity:\s*([\d.]+)/)?.[1] ?? 1);
  for (const theme of ['.rs-sales', '.dark .rs-sales']) {
    const vars = variables(block(css, theme));
    for (let i = 0; i < 4; i++) {
      const fill = color(vars, `--sales-series-${i}-bg`), ink = color(vars, `--sales-series-${i}-ink`);
      for (const hover of [1, brightness]) {
        const bg = fill.map((v) => Math.min(255, v * hover));
        const fg = ink.map((v) => Math.min(255, v * hover));
        const percentage = fg.map((v, j) => v * percentageOpacity + bg[j] * (1 - percentageOpacity));
        assert.ok(ratio(fg, bg) >= 4.5, `${theme} series ${i}, hover ${hover}: label contrast ${ratio(fg, bg)}`);
        assert.ok(ratio(percentage, bg) >= 4.5, `${theme} series ${i}, hover ${hover}: percentage contrast ${ratio(percentage, bg)}`);
      }
      const selection = Math.max(ratio(color(vars, '--sales-selection-ring'), fill), ratio(color(vars, '--sales-selection-edge'), fill));
      assert.ok(selection >= 3, `${theme} series ${i}: selection must remain visible`);
    }
  }
});

test('ranking, distribution and detail marks remain distinct from their real light and dark surfaces', () => {
  for (const selector of ['.rs-sales .sales-share-strip > button', '.rs-sales .sales-rank-track > i', '.rs-sales .sales-mix-bar > i', '.rs-sales .sales-sub-service > i > i']) {
    assert.match(block(css, selector), /box-shadow:\s*inset 0 0 0 1px var\(--sales-mark-edge\)/, `${selector} needs its real contrasting boundary`);
  }
  for (const prefix of ['', '.dark ']) {
    const vars = variables(block(css, prefix + '.rs-sales'));
    const themeSurfaces = variables(block(surfaces, prefix + '.rs-surface'));
    const card = color(themeSurfaces, '--kFFFFFF'), track = color(themeSurfaces, '--kF1F2F4');
    for (const key of ['--sales-plot-0', '--sales-plot-1', '--sales-plot-2', '--sales-plot-3', '--sales-rank-active', '--sales-rank-rest', '--sales-attended', '--sales-no-show', '--sales-other-state', '--sales-unclosed']) {
      for (const surface of [card, track]) {
        const contrast = Math.max(ratio(color(vars, key), surface), ratio(color(vars, '--sales-mark-edge'), surface));
        assert.ok(contrast >= 3, `${prefix}${key} fill or actual boundary contrast against chart surface`);
      }
    }
    for (const surface of [card, track]) assert.ok(ratio(color(vars, '--sales-swatch-edge'), surface) >= 3, `${prefix}legend boundary contrast`);
  }
  assert.doesNotMatch(css, /\.sales-share-strip > button\s*\{[^}]*opacity:/, 'unselected dark segments must not fade into their surface');
});

test('Sales retains purple accents and dark chart fills without pastel bars', () => {
  for (const theme of ['.rs-sales', '.dark .rs-sales']) {
    const vars = variables(block(css, theme));
    const keys = [0, 1, 2, 3].flatMap(i => [`--sales-series-${i}-bg`, `--sales-plot-${i}`]);
    keys.push('--sales-rank-active', '--sales-rank-rest', '--sales-attended', '--sales-mark-edge', '--sales-swatch-edge');
    for (const key of keys) {
      const [red, green, blue] = color(vars, key);
      assert.ok(red > green && blue > green, `${theme} ${key} must remain purple`);
      if (theme.startsWith('.dark') && !key.endsWith('-edge')) assert.ok(luminance([red, green, blue]) < .09, `${key} must remain a dark fill rather than a pastel`);
    }
  }
  assert.match(block(css, '.rs-sales .sales-tabs > button[aria-selected=true]'), /border-bottom-color:\s*var\(--sales-mark-edge\)/);
});
