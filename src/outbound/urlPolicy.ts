import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * OUTBOUND URL POLICY (SSRF) — THE one module that decides whether MAI may call a URL.
 *
 * A client owner (not only the agency) types a URL that MAI calls from INSIDE Railway's network,
 * so this is security-critical. It runs at SAVE and again at EVERY SEND (DNS can change), and the
 * transport connects to the exact IP validated here (pinned) so a DNS rebinding between check and
 * connect can never reach an internal host.
 *
 * Shape rules: https only; port 443 only (no explicit other port); no credentials in the URL; no
 * literal IPs (in any notation — WHATWG URL normalises 0x7f.1 / 2130706433 to dotted IPv4, which
 * is then refused); no single-label hosts (they resolve through Railway's private DNS search
 * domains, e.g. `postgres`); no localhost / *.localhost / *.local / *.internal (covers
 * *.railway.internal and metadata.google.internal); ≤ 2048 chars.
 *
 * Address rules: EVERY address the name resolves to must be public — one private answer and the
 * URL is refused (round-robin tricks). Blocked: this-network, loopback, RFC 1918, CGNAT, link-local
 * (incl. 169.254.169.254 cloud metadata), benchmarking, documentation, multicast, reserved,
 * broadcast; IPv6 unspecified/loopback, IPv4-compatible + IPv4-mapped (judged by the embedded
 * IPv4), NAT64, 6to4, Teredo, documentation, ULA (fc00::/7, incl. fd00:ec2::254 metadata), link-
 * and site-local, multicast.
 */

const V4_BLOCKED: ReadonlyArray<[string, number]> = [
  ['0.0.0.0', 8], // this network
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // CGNAT (incl. 100.100.100.200 Alibaba metadata)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (incl. 169.254.169.254 / 169.254.170.2 cloud metadata)
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + 255.255.255.255 broadcast
];

const V6_BLOCKED: ReadonlyArray<[string, number]> = [
  ['::', 96], // unspecified, loopback (::1) and the deprecated IPv4-compatible block
  ['64:ff9b::', 96], // NAT64 well-known
  ['64:ff9b:1::', 48], // NAT64 local-use
  ['100::', 64], // discard-only
  ['2001::', 32], // Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['fc00::', 7], // unique local (incl. fd00:ec2::254 AWS metadata)
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
];

const blocked = new BlockList();
for (const [a, p] of V4_BLOCKED) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of V6_BLOCKED) blocked.addSubnet(a, p, 'ipv6');

/** Expand an IPv6 address to its 8 hextets (handles "::" and a trailing dotted IPv4). null if invalid. */
function ipv6Hextets(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  // Trailing embedded IPv4 (::ffff:1.2.3.4) → two hextets.
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (isIP(tail) !== 4) return null;
    const o = tail.split('.').map(Number);
    s = `${s.slice(0, lastColon + 1)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const all = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  const out = all.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  return out.length === 8 && out.every((n) => Number.isFinite(n)) ? out : null;
}

/** The IPv4 an IPv6 address embeds as IPv4-MAPPED (::ffff:a.b.c.d), else null. */
function mappedIpv4(hextets: number[]): string | null {
  if (hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff) {
    return [hextets[6] >> 8, hextets[6] & 0xff, hextets[7] >> 8, hextets[7] & 0xff].join('.');
  }
  return null;
}

/** Is this address one MAI must never connect to? Unknown / unparsable → blocked (fail closed). */
export function isBlockedAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return blocked.check(ip, 'ipv4');
  if (fam === 6) {
    const h = ipv6Hextets(ip);
    if (!h) return true;
    const v4 = mappedIpv4(h);
    if (v4) return blocked.check(v4, 'ipv4');
    return blocked.check(h.map((x) => x.toString(16)).join(':'), 'ipv6');
  }
  return true;
}

export type UrlPolicyError =
  | 'invalid'
  | 'not_https'
  | 'port'
  | 'credentials'
  | 'ip_literal'
  | 'internal_host'
  | 'too_long'
  | 'dns_failed'
  | 'private_address';

export const URL_POLICY_MESSAGE: Record<UrlPolicyError, string> = {
  invalid: 'La dirección no es una URL válida.',
  not_https: 'La dirección debe empezar por https://.',
  port: 'Solo se admite el puerto 443 (https estándar).',
  credentials: 'La dirección no puede incluir usuario ni contraseña.',
  ip_literal: 'Usa un nombre de dominio, no una dirección IP.',
  internal_host: 'Esa dirección es interna y no se puede usar.',
  too_long: 'La dirección es demasiado larga.',
  dns_failed: 'No pudimos encontrar ese dominio. Revisa la dirección.',
  private_address: 'Ese dominio apunta a una dirección interna o privada y no se puede usar.',
};

export type ShapeResult = { ok: true; url: URL } | { ok: false; error: UrlPolicyError };

/** Synchronous shape rules (no DNS). */
export function checkUrlShape(raw: unknown): ShapeResult {
  if (typeof raw !== 'string') return { ok: false, error: 'invalid' };
  const trimmed = raw.trim();
  if (trimmed.length > 2048) return { ok: false, error: 'too_long' };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, error: 'invalid' };
  }
  if (url.protocol !== 'https:') return { ok: false, error: 'not_https' };
  // WHATWG URL drops the default port, so anything here is a non-443 port.
  if (url.port !== '') return { ok: false, error: 'port' };
  if (url.username || url.password) return { ok: false, error: 'credentials' };
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host) return { ok: false, error: 'invalid' };
  if (isIP(host) !== 0) return { ok: false, error: 'ip_literal' };
  if (!host.includes('.')) return { ok: false, error: 'internal_host' };
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.home.arpa')
  ) {
    return { ok: false, error: 'internal_host' };
  }
  if (url.href.length > 2048) return { ok: false, error: 'too_long' };
  return { ok: true, url };
}

export type Lookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export const systemLookup: Lookup = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

export type ResolveResult =
  | { ok: true; url: URL; address: string; family: 4 | 6 }
  | { ok: false; error: UrlPolicyError };

/**
 * Shape + DNS: resolve the host, refuse if ANY answer is non-public, and return the address to PIN
 * (the first answer). Used at save and before every send.
 */
export async function resolveOutboundUrl(raw: unknown, lookup: Lookup = systemLookup): Promise<ResolveResult> {
  const shape = checkUrlShape(raw);
  if (!shape.ok) return shape;
  const host = shape.url.hostname.replace(/\.$/, '');
  let answers: Array<{ address: string; family: number }>;
  try {
    answers = await lookup(host);
  } catch {
    return { ok: false, error: 'dns_failed' };
  }
  if (!answers || answers.length === 0) return { ok: false, error: 'dns_failed' };
  if (answers.some((a) => isBlockedAddress(a.address))) return { ok: false, error: 'private_address' };
  const first = answers[0];
  const family = isIP(first.address);
  if (family !== 4 && family !== 6) return { ok: false, error: 'private_address' };
  return { ok: true, url: shape.url, address: first.address, family };
}
