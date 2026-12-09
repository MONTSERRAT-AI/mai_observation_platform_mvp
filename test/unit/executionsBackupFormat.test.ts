import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { DecryptStream, EncryptStream, MAGIC, keyFingerprint, objectFolder, parseKey, quoteIdent } from '../../src/saas/executionsBackup.js';

/** saas-2.9 — the encrypted copy's format: round trip, and every way it must refuse. */

async function collect(src: Readable, ...t: NodeJS.ReadWriteStream[]): Promise<Buffer> {
  const out: Buffer[] = [];
  await pipeline(src, ...(t as [NodeJS.ReadWriteStream]), async function (s: AsyncIterable<Buffer>) {
    for await (const c of s) out.push(c);
  });
  return Buffer.concat(out);
}

const chunks = (buf: Buffer, size: number) => Readable.from(Array.from({ length: Math.ceil(buf.length / size) }, (_, i) => buf.subarray(i * size, (i + 1) * size)));

test('encrypt → decrypt round trip, whatever the chunking', async () => {
  const key = randomBytes(32);
  const plain = Buffer.from(Array.from({ length: 3000 }, (_, i) => `{"n":${i},"t":"línea\\n ${'x'.repeat(i % 50)}"}\n`).join(''));
  const enc = await collect(chunks(plain, 777), new EncryptStream(key));
  assert.ok(enc.subarray(0, MAGIC.length).equals(MAGIC));
  assert.ok(!enc.includes(Buffer.from('línea')), 'ciphertext carries no plaintext');
  for (const size of [1, 5, 16, 28, 29, 4096]) {
    assert.ok((await collect(chunks(enc, size), new DecryptStream(key))).equals(plain), `chunk size ${size}`);
  }
  // Empty table → still a valid, authenticated copy.
  const empty = await collect(Readable.from([]), new EncryptStream(key));
  assert.equal((await collect(Readable.from([empty]), new DecryptStream(key))).length, 0);
});

test('a wrong key, one altered byte, a truncated file or a foreign file are all refused', async () => {
  const key = randomBytes(32);
  const enc = await collect(Readable.from([Buffer.from('{"a":1}\n'.repeat(100))]), new EncryptStream(key));
  await assert.rejects(collect(Readable.from([enc]), new DecryptStream(randomBytes(32))), /failed authentication/);
  const flipped = Buffer.from(enc);
  flipped[40] ^= 0x01;
  await assert.rejects(collect(Readable.from([flipped]), new DecryptStream(key)), /failed authentication/);
  await assert.rejects(collect(Readable.from([enc.subarray(0, enc.length - 5)]), new DecryptStream(key)), /authentication|truncated/);
  await assert.rejects(collect(Readable.from([enc.subarray(0, 10)]), new DecryptStream(key)), /truncated|header/);
  await assert.rejects(collect(Readable.from([Buffer.from('PK\x03\x04 a zip file, not ours....')]), new DecryptStream(key)), /bad header/);
});

test('the key must be 64 hex chars; errors and the fingerprint never reveal it', () => {
  const hex = randomBytes(32).toString('hex');
  assert.equal(parseKey(hex).length, 32);
  for (const bad of [undefined, '', 'abc', hex.slice(0, 63), hex + '0', 'z'.repeat(64)]) {
    assert.throws(() => parseKey(bad), (e: Error) => /64 hex/.test(e.message) && !(bad && bad.length > 3 && e.message.includes(bad)));
  }
  const fp = keyFingerprint(parseKey(hex));
  assert.match(fp, /^[0-9a-f]{8}$/);
  assert.ok(!hex.includes(fp), 'the fingerprint is not a slice of the key');
});

test('object folder is unguessable (128-bit random) and table names are strict', () => {
  const f = objectFolder('private/executions-backup/production/', new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 678)), Buffer.alloc(16, 0xab));
  assert.equal(f, `private/executions-backup/production/20260102T030405Z-${'ab'.repeat(16)}`);
  assert.notEqual(objectFolder('p', new Date()), objectFolder('p', new Date()));
  assert.equal(quoteIdent('executions_restored'), '"executions_restored"');
  for (const bad of ['Executions', 'a;drop table x', 'x"y', '', '1abc']) assert.throws(() => quoteIdent(bad));
});
