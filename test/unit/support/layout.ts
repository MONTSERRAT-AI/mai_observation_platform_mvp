/**
 * A REAL-LAYOUT harness: some bugs only exist in a browser's layout engine (a chip spilling out of
 * its grid track, a two-line cell taller than its row). happy-dom has no layout, so this renders the
 * markup in headless Chrome with the app's real CSS — globals.css compiled by the same
 * @tailwindcss/postcss plugin `next build` uses, and the self-hosted Geist fonts — and lets an
 * in-page script measure it.
 *
 * No browser library: Chrome's own `--dump-dom` runs the page (with a virtual-time budget so the
 * fonts load), and the in-page script writes its findings into a <pre id="layout-result">, which we
 * read back from the dumped DOM.
 *
 * Chrome is found via $CHROME_BIN / $CHROME_PATH or the usual install paths (GitHub's ubuntu runners
 * ship Google Chrome). Without one, `findChrome()` returns null: callers skip locally but must FAIL
 * in CI (`process.env.CI`), so the check can never silently stop running.
 */
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const WEB = fileURLToPath(new URL('../../../web/', import.meta.url));

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

export function findChrome(): string | null {
  for (const c of CHROME_CANDIDATES) if (c && existsSync(c)) return c;
  return null;
}

let cssCache: string | null = null;

/** web/app/globals.css through the app's own Tailwind plugin, scanning web/ for class names. */
export async function compileAppCss(): Promise<string> {
  if (cssCache) return cssCache;
  const req = createRequire(pathToFileURL(resolvePath(WEB, 'package.json')));
  const postcss = req('postcss') as typeof import('postcss');
  const tailwind = req('@tailwindcss/postcss') as (opts: { base: string }) => import('postcss').AcceptedPlugin;
  const from = resolvePath(WEB, 'app/globals.css');
  const out = await postcss.default([tailwind({ base: WEB })]).process(readFileSync(from, 'utf8'), { from });
  cssCache = out.css;
  return cssCache;
}

/** The fonts next/font/local would inject (web/app/layout.tsx), as plain @font-face rules. */
function fontCss(): string {
  const sans = pathToFileURL(resolvePath(WEB, 'app/fonts/geist-sans-subset.woff2')).href;
  const mono = pathToFileURL(resolvePath(WEB, 'app/fonts/geist-mono-subset.woff2')).href;
  return `@font-face{font-family:"Geist Harness";src:url("${sans}") format("woff2");font-weight:100 900;}
@font-face{font-family:"Geist Mono Harness";src:url("${mono}") format("woff2");font-weight:100 900;}
html{--font-geist-sans:"Geist Harness";--font-geist-mono:"Geist Mono Harness";}`;
}

export interface PageOpts {
  /** The markup to measure (rendered with renderToStaticMarkup). */
  body: string;
  /** In-page script BODY: an async function body that returns a JSON-serialisable value. */
  measure: string;
  width: number;
  height?: number;
  theme?: 'light' | 'dark';
  /** Also write a PNG screenshot here (manual review only). */
  screenshot?: string;
}

/** Load the page in headless Chrome at the given viewport and return what `measure` returned. */
export async function measureInChrome<T>(chrome: string, opts: PageOpts): Promise<T> {
  const css = await compileAppCss();
  const dir = mkdtempSync(join(tmpdir(), 'mai-layout-'));
  try {
    writeFileSync(join(dir, 'app.css'), css);
    const html = `<!doctype html><html lang="es" class="h-full antialiased ${opts.theme === 'dark' ? 'dark' : ''}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${fontCss()}</style><link rel="stylesheet" href="app.css"></head>
<body class="bg-background text-foreground">${opts.body}
<pre id="layout-result" hidden></pre>
<script>
(async () => {
  const el = document.getElementById('layout-result');
  try {
    await document.fonts.ready;
    const value = await (async () => { ${opts.measure} })();
    el.textContent = JSON.stringify({ ok: true, value });
  } catch (e) {
    el.textContent = JSON.stringify({ ok: false, error: String(e && e.stack || e) });
  }
})();
</script></body></html>`;
    const file = join(dir, 'page.html');
    writeFileSync(file, html);
    const args = [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--allow-file-access-from-files',
      `--user-data-dir=${join(dir, 'profile')}`,
      '--virtual-time-budget=5000',
      `--window-size=${opts.width},${opts.height ?? 900}`,
    ];
    if (opts.screenshot) {
      spawnSync(chrome, [...args, `--screenshot=${opts.screenshot}`, pathToFileURL(file).href], { timeout: 60_000 });
    }
    const run = spawnSync(chrome, [...args, '--dump-dom', pathToFileURL(file).href], { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    const m = /<pre id="layout-result"[^>]*>([\s\S]*?)<\/pre>/.exec(run.stdout ?? '');
    if (!m || !m[1]) throw new Error(`Chrome produced no result (status ${run.status}): ${(run.stderr ?? '').slice(0, 2000)}`);
    const decoded = m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    const parsed = JSON.parse(decoded) as { ok: boolean; value?: T; error?: string };
    if (!parsed.ok) throw new Error(`In-page measure failed: ${parsed.error}`);
    return parsed.value as T;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
