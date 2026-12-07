import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import { config } from './config.js';

/**
 * Symmetric encryption for client secrets (e.g. n8n API keys, WhatsApp tokens) using AES-256-GCM.
 * The 32-byte key comes from config.ENCRYPTION_KEY (64 hex chars, already validated). Each
 * ciphertext carries its own random IV and auth tag. Two formats:
 *
 *     legacy (unversioned):  base64(iv) : base64(authTag) : base64(ciphertext)
 *     versioned (saas-2.4):  k<version> : base64(iv) : base64(authTag) : base64(ciphertext)
 *
 * ── Key version (design saas-1 §4.4) ─────────────────────────────────────────────────────────
 * The versioned format names the key that sealed it, so the server key can be rotated later:
 *   - ENCRYPTION_KEY is the CURRENT key; its version is ENCRYPTION_KEY_VERSION (default 1).
 *   - ENCRYPTION_KEYS_PREVIOUS (optional) lists retired keys as "version:hex,version:hex" so
 *     values sealed with them still open after a rotation.
 *   - A legacy (unversioned) value was sealed before versions existed, i.e. with key version 1.
 * Today nothing is rotated: one key, version 1, and every existing value keeps decrypting.
 *
 * `encrypt()` still writes the LEGACY format on purpose: a value written by this code must stay
 * readable by the previous deploy (rollback, or an old instance overlapping a deploy). Callers that
 * are new in saas-2.4 (the WhatsApp connection token) use `encryptVersioned()`, which nothing older
 * ever reads. Flipping `encrypt()` to the versioned format is a later, separate step.
 */

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // 96-bit nonce, recommended for GCM
const VERSION_RE = /^k([1-9]\d{0,3})$/;

interface Keyring {
  current: number;
  keys: ReadonlyMap<number, Buffer>;
}

/** Builds the keyring from the environment. Exported for tests; throws on a malformed setting. */
export function buildKeyring(env: { ENCRYPTION_KEY: string; ENCRYPTION_KEY_VERSION?: string; ENCRYPTION_KEYS_PREVIOUS?: string }): Keyring {
  const current = env.ENCRYPTION_KEY_VERSION?.trim() ? Number(env.ENCRYPTION_KEY_VERSION.trim()) : 1;
  if (!Number.isInteger(current) || current < 1 || current > 9999) throw new Error('ENCRYPTION_KEY_VERSION must be an integer between 1 and 9999');
  if (!/^[0-9a-fA-F]{64}$/.test(env.ENCRYPTION_KEY)) throw new Error('ENCRYPTION_KEY must be a 64-character hex string');
  const keys = new Map<number, Buffer>([[current, Buffer.from(env.ENCRYPTION_KEY, 'hex')]]);
  for (const entry of (env.ENCRYPTION_KEYS_PREVIOUS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^([1-9]\d{0,3}):([0-9a-fA-F]{64})$/.exec(entry);
    // Never echo the entry: it holds key material.
    if (!m) throw new Error('ENCRYPTION_KEYS_PREVIOUS must be "version:64-hex" entries separated by commas');
    const v = Number(m[1]);
    if (keys.has(v)) throw new Error('ENCRYPTION_KEYS_PREVIOUS repeats a key version');
    keys.set(v, Buffer.from(m[2], 'hex'));
  }
  return { current, keys };
}

const KEYRING = buildKeyring({
  ENCRYPTION_KEY: config.ENCRYPTION_KEY,
  ENCRYPTION_KEY_VERSION: process.env.ENCRYPTION_KEY_VERSION,
  ENCRYPTION_KEYS_PREVIOUS: process.env.ENCRYPTION_KEYS_PREVIOUS,
});

function seal(key: Buffer, plaintext: string): string[] {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), ciphertext.toString('base64')];
}

/** Legacy format, sealed with the key of version 1 (see the header for why it stays). */
export function encrypt(plaintext: string, keyring: Keyring = KEYRING): string {
  const key = keyring.keys.get(1);
  if (!key) throw new Error('encrypt: the legacy format needs key version 1; use encryptVersioned');
  return seal(key, plaintext).join(':');
}

/** Versioned format, sealed with the CURRENT key. */
export function encryptVersioned(plaintext: string, keyring: Keyring = KEYRING): string {
  return [`k${keyring.current}`, ...seal(keyring.keys.get(keyring.current)!, plaintext)].join(':');
}

/** The key version a stored value was sealed with (legacy = 1), or null if it is not a ciphertext. */
export function ciphertextKeyVersion(payload: string): number | null {
  const parts = payload.split(':');
  if (parts.length === 3) return 1;
  if (parts.length === 4) {
    const m = VERSION_RE.exec(parts[0]);
    return m ? Number(m[1]) : null;
  }
  return null;
}

/** The version `encryptVersioned` writes today. */
export function currentKeyVersion(keyring: Keyring = KEYRING): number {
  return keyring.current;
}

export function decrypt(payload: string, keyring: Keyring = KEYRING): string {
  const parts = payload.split(':');
  let version: number;
  let body: string[];
  if (parts.length === 3) {
    version = 1;
    body = parts;
  } else if (parts.length === 4 && VERSION_RE.test(parts[0])) {
    version = Number(VERSION_RE.exec(parts[0])![1]);
    body = parts.slice(1);
  } else {
    throw new Error('decrypt: malformed ciphertext (expected "iv:authTag:ciphertext" or "k<version>:iv:authTag:ciphertext")');
  }
  const key = keyring.keys.get(version);
  if (!key) throw new Error(`decrypt: no key configured for key version ${version}`);
  const [ivB64, tagB64, dataB64] = body;
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64')); // throws on tampering / wrong key during final()
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
}
