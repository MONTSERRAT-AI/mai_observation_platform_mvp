import { strict as assert } from 'node:assert';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { checkUrlShape, isBlockedAddress, resolveOutboundUrl } from '../../src/outbound/urlPolicy.js';
import { pinnedTransport } from '../../src/outbound/transport.js';

/**
 * HOOKS-1 §4 — the SSRF policy (src/outbound/urlPolicy.ts) and the pinned transport. Exhaustive on
 * purpose: a client owner types the URL MAI calls from inside Railway's network.
 */

test('every blocked IPv4 range is refused (edges included)', () => {
  const blocked = [
    '0.0.0.0', '0.255.255.255', // this network
    '10.0.0.0', '10.255.255.255', // RFC 1918
    '100.64.0.0', '100.127.255.255', '100.100.100.200', // CGNAT (+ Alibaba metadata)
    '127.0.0.1', '127.255.255.254', // loopback
    '169.254.0.1', '169.254.169.254', '169.254.170.2', // link-local + cloud metadata
    '172.16.0.0', '172.31.255.255', // RFC 1918
    '192.0.0.1', '192.0.2.10', '192.88.99.1', // IETF, TEST-NET-1, 6to4 relay
    '192.168.0.1', '192.168.255.255', // RFC 1918
    '198.18.0.1', '198.19.255.255', // benchmarking
    '198.51.100.7', '203.0.113.9', // TEST-NET-2/3
    '224.0.0.1', '239.255.255.255', // multicast
    '240.0.0.1', '255.255.255.255', // reserved + broadcast
  ];
  for (const ip of blocked) assert.equal(isBlockedAddress(ip), true, `${ip} must be blocked`);
});

test('public IPv4 addresses next to the blocked ranges are allowed', () => {
  for (const ip of ['1.1.1.1', '8.8.8.8', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.0', '192.167.255.255', '192.169.0.0', '93.184.216.34', '223.255.255.255']) {
    assert.equal(isBlockedAddress(ip), false, `${ip} is public`);
  }
});

test('IPv6: loopback, unspecified, ULA, link-local, multicast, NAT64, 6to4, Teredo, doc — and IPv4-mapped of private', () => {
  const blocked = [
    '::', '::1', '0:0:0:0:0:0:0:1',
    'fc00::1', 'fd00:ec2::254', 'fdff:ffff::1', // ULA (+ AWS metadata)
    'fe80::1', 'febf::1', // link-local
    'fec0::1', // site-local
    'ff02::1', // multicast
    '64:ff9b::a00:1', '64:ff9b:1::1', // NAT64
    '2002:7f00:1::1', // 6to4 (embeds 127.0.0.1)
    '2001:0:4136:e378::1', // Teredo
    '2001:db8::1', // documentation
    '100::1', // discard
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:192.168.1.1', '::ffff:100.64.0.1', // IPv4-mapped
    '0:0:0:0:0:ffff:a00:1', // mapped, long form
    '::127.0.0.1', // IPv4-compatible (deprecated)
    'fe80::1%eth0', // zoned
  ];
  for (const ip of blocked) assert.equal(isBlockedAddress(ip), true, `${ip} must be blocked`);
  for (const ip of ['2606:4700:4700::1111', '2a00:1450:4001:82a::200e', '::ffff:8.8.8.8']) assert.equal(isBlockedAddress(ip), false, `${ip} is public`);
});

test('unparsable addresses fail closed', () => {
  for (const ip of ['', 'localhost', '1.2.3', '::g', '1::2::3']) assert.equal(isBlockedAddress(ip), true, `${JSON.stringify(ip)}`);
});

test('URL shape: https only, port 443 only, no credentials, no IP literal in any notation, no internal names', () => {
  const refused: Array<[string, string]> = [
    ['http://hooks.example.com/x', 'not_https'],
    ['ftp://hooks.example.com/x', 'not_https'],
    ['https://hooks.example.com:8443/x', 'port'],
    ['https://hooks.example.com:80/x', 'port'],
    ['https://user:pass@hooks.example.com/x', 'credentials'],
    ['https://127.0.0.1/x', 'ip_literal'],
    ['https://2130706433/x', 'ip_literal'], // decimal 127.0.0.1
    ['https://0x7f.0.0.1/x', 'ip_literal'], // hex
    ['https://0177.0.0.1/x', 'ip_literal'], // octal
    ['https://[::1]/x', 'ip_literal'],
    ['https://[::ffff:169.254.169.254]/x', 'ip_literal'],
    ['https://8.8.8.8/x', 'ip_literal'], // even a public literal: names only
    ['https://localhost/x', 'internal_host'],
    ['https://api.localhost/x', 'internal_host'],
    ['https://postgres/x', 'internal_host'], // single label → Railway private DNS
    ['https://web.railway.internal/x', 'internal_host'],
    ['https://metadata.google.internal/computeMetadata/v1/', 'internal_host'],
    ['https://printer.local/x', 'internal_host'],
    ['not a url', 'invalid'],
    [`https://hooks.example.com/${'a'.repeat(2100)}`, 'too_long'],
  ];
  for (const [url, why] of refused) {
    const r = checkUrlShape(url);
    assert.equal(r.ok, false, url);
    assert.equal(!r.ok && r.error, why, url);
  }
  assert.equal(checkUrlShape('https://hooks.example.com/webhook/abc?x=1').ok, true);
  assert.equal(checkUrlShape('https://hooks.example.com:443/webhook').ok, true, 'explicit :443 is the default port');
  assert.equal(checkUrlShape(42).ok, false);
});

test('DNS: refused when ANY answer is private; pins the first public answer; DNS failure is reported', async () => {
  const mixed = await resolveOutboundUrl('https://hooks.example.com/x', async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '10.0.0.5', family: 4 },
  ]);
  assert.equal(mixed.ok, false);
  assert.equal(!mixed.ok && mixed.error, 'private_address');

  const mapped = await resolveOutboundUrl('https://hooks.example.com/x', async () => [{ address: '::ffff:127.0.0.1', family: 6 }]);
  assert.equal(!mapped.ok && mapped.error, 'private_address');

  const ok = await resolveOutboundUrl('https://hooks.example.com/x', async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ]);
  assert.ok(ok.ok);
  assert.equal(ok.ok && ok.address, '93.184.216.34');
  assert.equal(ok.ok && ok.family, 4);

  const nx = await resolveOutboundUrl('https://nope.example.com/x', async () => {
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  });
  assert.equal(!nx.ok && nx.error, 'dns_failed');
  const empty = await resolveOutboundUrl('https://nope.example.com/x', async () => []);
  assert.equal(!empty.ok && empty.error, 'dns_failed');
});

test('DNS rebinding: public at save, private at send → the send-time check refuses', async () => {
  let answer = '93.184.216.34';
  const lookup = async () => [{ address: answer, family: 4 }];
  assert.equal((await resolveOutboundUrl('https://rebind.example.com/x', lookup)).ok, true, 'save');
  answer = '169.254.169.254';
  const atSend = await resolveOutboundUrl('https://rebind.example.com/x', lookup);
  assert.equal(!atSend.ok && atSend.error, 'private_address', 'send');
});

// ── the pinned transport, against a local plain-HTTP server (http.request seam) ─────────────

let server: http.Server;
let port = 0;
const seen: Array<{ host: string | undefined; path: string | undefined; body: string }> = [];

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ host: req.headers.host, path: req.url, body });
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' });
        res.end();
      } else if (req.url === '/big') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('x'.repeat(200 * 1024));
      } else if (req.url === '/slow') {
        setTimeout(() => res.end('late'), 500);
      } else if (req.url === '/429') {
        res.writeHead(429, { 'Retry-After': '30' });
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"external_id":"abc"}');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(() => new Promise<void>((r) => server.close(() => r())));

const transport = (o: { timeoutMs?: number } = {}) => pinnedTransport({ requestImpl: http.request, port, ...o });
const req = (path: string) => ({
  url: new URL(`https://unresolvable-host.invalid${path}`),
  address: '127.0.0.1', // the "validated" address — the hostname itself is never resolved
  family: 4 as const,
  headers: { 'Content-Type': 'application/json' },
  body: '{"hello":"world"}',
});

test('transport connects to the PINNED address, never resolving the hostname itself; Host header is the hostname', async () => {
  const r = await transport()(req('/ok'));
  assert.equal(r.kind, 'response');
  assert.equal(r.kind === 'response' && r.status, 200);
  const last = seen[seen.length - 1];
  assert.equal(last.host, `unresolvable-host.invalid:${port}`);
  assert.equal(last.body, '{"hello":"world"}');
});

test('transport never follows a redirect (3xx is returned as-is)', async () => {
  const before = seen.length;
  const r = await transport()(req('/redirect'));
  assert.equal(r.kind === 'response' && r.status, 302);
  assert.equal(seen.length, before + 1, 'only the one request was made');
});

test('transport caps the body read at 64 KB and times out', async () => {
  const big = await transport()(req('/big'));
  assert.equal(big.kind === 'response' && big.body.length, 64 * 1024);
  const slow = await transport({ timeoutMs: 100 })(req('/slow'));
  assert.equal(slow.kind, 'error');
  assert.equal(slow.kind === 'error' && slow.error, 'timeout');
  const r429 = await transport()(req('/429'));
  assert.equal(r429.kind === 'response' && r429.retryAfter, '30');
});

test('transport reports a connection error', async () => {
  const r = await pinnedTransport({ requestImpl: http.request, port: 1 })(req('/x'));
  assert.equal(r.kind, 'error');
  assert.equal(r.kind === 'error' && r.error, 'connection');
});
