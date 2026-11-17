/** Run: node test/ui/inbox/serve.mjs. Serves only synthetic fixtures on loopback. */
import { bundleInbox } from './build.mjs';
import { createRequire } from 'node:module';
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const req = createRequire(join(root, 'web/package.json'));
const postcss = req('postcss');
const tailwind = req('@tailwindcss/postcss');
const dir = await mkdtemp(join(tmpdir(), 'montserrat-inbox-qa-'));
await bundleInbox({ outfile: join(dir, 'app.js'), platform: 'browser', entry: join(root, 'test/ui/inbox/browser.tsx') });
const css = await postcss([tailwind({ base: join(root, 'web') })]).process(await readFile(join(root, 'web/app/globals.css'), 'utf8'), { from: join(root, 'web/app/globals.css') });
await writeFile(join(dir, 'app.css'), css.css);
const html = `<!doctype html><html lang="es" class="dark"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mensajes · prueba local</title><link rel="stylesheet" href="/app.css"><style>@font-face{font-family:Geist;src:url('/geist.woff2')}html,body{margin:0;height:100%;font-family:Geist,Arial,sans-serif}body{--content-pad:0px}#root{display:flex;height:100dvh;width:100%;overflow:hidden}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>`;
http.createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  if (path === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(html); }
  if (path === '/geist.woff2') { res.setHeader('Content-Type', 'font/woff2'); return res.end(await readFile(join(root,'web/app/fonts/geist-sans-subset.woff2'))); }
  if (!['/app.js', '/app.css'].includes(path)) { res.statusCode = 404; return res.end(); }
  res.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/javascript');
  res.end(await readFile(join(dir, path)));
}).listen(4601, '127.0.0.1', () => console.log('Synthetic Inbox QA: http://127.0.0.1:4601 (no production connection)'));
