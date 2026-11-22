import https from 'node:https';
import type { IncomingMessage, RequestOptions, ClientRequest } from 'node:http';
import type { LookupFunction } from 'node:net';
import { REQUEST_TIMEOUT_MS, RESPONSE_READ_CAP_BYTES } from './constants.js';
import { checkEgress } from '../egress.js';

/**
 * THE outbound HTTP client. One POST, to the IP that urlPolicy validated (PINNED through the socket
 * `lookup` hook — the TLS handshake still verifies the certificate against the HOSTNAME, via SNI),
 * never following redirects (node's http client does not), with a hard 10 s deadline for the whole
 * exchange and the response body read capped at 64 KB (the rest is discarded, not buffered).
 *
 * The dispatcher depends on the `Transport` type only, so tests inject a fake one.
 */

export interface TransportRequest {
  url: URL;
  /** The validated, pinned IP. */
  address: string;
  family: 4 | 6;
  headers: Record<string, string>;
  body: string;
}

export type TransportResult =
  | { kind: 'response'; status: number; retryAfter: string | null; body: string; latencyMs: number }
  | { kind: 'error'; error: 'timeout' | 'connection'; latencyMs: number };

export type Transport = (req: TransportRequest) => Promise<TransportResult>;

export interface PinnedTransportOptions {
  /** Test seam: http.request against a local server. Production = https.request. */
  requestImpl?: (opts: RequestOptions, cb: (res: IncomingMessage) => void) => ClientRequest;
  /** Test seam: connect to this port instead of 443. */
  port?: number;
  timeoutMs?: number;
  readCapBytes?: number;
}

export function pinnedTransport(opts: PinnedTransportOptions = {}): Transport {
  const request = opts.requestImpl ?? https.request;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const cap = opts.readCapBytes ?? RESPONSE_READ_CAP_BYTES;

  return (req) =>
    new Promise<TransportResult>((resolve) => {
      // Backstop for the staging kill switch (dispatch checks first and records the reason).
      if (!checkEgress(req.url, 'outbound_transport', { method: 'POST' })) {
        resolve({ kind: 'error', error: 'connection', latencyMs: 0 });
        return;
      }
      const started = Date.now();
      let settled = false;
      const done = (r: TransportResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      // The socket resolves the hostname through THIS function only → always the pinned address.
      const pinned: LookupFunction = (_host, options, cb) => {
        if ((options as { all?: boolean } | undefined)?.all) {
          (cb as unknown as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [{ address: req.address, family: req.family }]);
        } else {
          cb(null, req.address, req.family);
        }
      };
      const r = request(
        {
          method: 'POST',
          hostname: req.url.hostname,
          port: opts.port ?? 443,
          path: `${req.url.pathname}${req.url.search}`,
          headers: { ...req.headers, 'Content-Length': String(Buffer.byteLength(req.body, 'utf8')) },
          lookup: pinned,
          servername: req.url.hostname,
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          const finish = () =>
            done({
              kind: 'response',
              status: res.statusCode ?? 0,
              retryAfter: typeof res.headers['retry-after'] === 'string' ? res.headers['retry-after'] : null,
              body: Buffer.concat(chunks).toString('utf8'),
              latencyMs: Date.now() - started,
            });
          res.on('data', (chunk: Buffer) => {
            if (size >= cap) return;
            const take = chunk.subarray(0, cap - size);
            chunks.push(take);
            size += take.length;
            if (size >= cap) {
              finish();
              res.destroy();
            }
          });
          res.on('end', finish);
          res.on('error', finish);
          res.on('close', finish);
        },
      );
      const timer = setTimeout(() => {
        done({ kind: 'error', error: 'timeout', latencyMs: Date.now() - started });
        r.destroy(new Error('timeout'));
      }, timeoutMs);
      r.on('error', () => done({ kind: 'error', error: 'connection', latencyMs: Date.now() - started }));
      r.end(req.body);
    });
}
