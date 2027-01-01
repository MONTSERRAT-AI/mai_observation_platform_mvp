import { cloudHost } from '../../n8n/cloudHost.js';
import { randomBytes, createHash } from 'node:crypto';
import { query, firstRowOrThrow } from '../client.js';
import {
  ALL_CAPABILITIES,
  LEGACY_CAPABILITIES,
  isCapability,
  tokenHasCapability,
  type Capability,
} from '../../capabilities.js';

/**
 * H-1a repository for handoff tokens — per-connection MACHINE credentials that
 * n8n uses to call the handoff API (H-1b). The raw token is credential-like and
 * is NEVER stored: only its SHA-256 hash (for lookup) and an 8-char display
 * prefix are persisted. issueToken returns the raw token exactly once. Every
 * function is tenant-scoped.
 *
 * The capability vocabulary (ALL_CAPABILITIES / Capability / LEGACY_CAPABILITIES / isCapability /
 * tokenHasCapability) now lives in ../../capabilities.ts — a dependency-free module the client can
 * also import — and is re-exported here so every existing `from handoffTokens.js` importer is unchanged.
 */
export { ALL_CAPABILITIES, LEGACY_CAPABILITIES, isCapability, tokenHasCapability };
export type { Capability };

export interface HandoffTokenRow {
  id: string;
  tenant_id: string;
  n8n_connection_id: string;
  token_hash: string;
  token_prefix: string;
  /** Deny-by-default capability grants (C-5). */
  capabilities: string[];
  created_at: Date;
  revoked_at: Date | null;
  last_used_at: Date | null;
}

export interface IssuedToken {
  /** The stored row (hash + prefix; no raw token). */
  row: HandoffTokenRow;
  /** The RAW token — returned once for the caller to show; never persisted. */
  rawToken: string;
}

/** SHA-256 hex of a raw token, for storage + lookup. High-entropy input, so a
 * fast one-way hash (not a slow KDF) is the right lookup key. */
export function hashHandoffToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

/**
 * Mint a token for a connection: "hk_" + 32 crypto-random bytes (base64url). The
 * connection must belong to the tenant (the EXISTS guard scopes it), else this
 * throws. Stores only the hash + prefix; returns the raw token to show once.
 */
export async function issueToken(
  tenantId: string,
  n8nConnectionId: string,
  capabilities: Capability[],
): Promise<IssuedToken> {
  const rawToken = `hk_${randomBytes(32).toString('base64url')}`;
  const tokenHash = hashHandoffToken(rawToken);
  const tokenPrefix = rawToken.slice(0, 8);
  // Store a de-duped, vocabulary-validated set (never trust the caller's shape).
  const caps = [...new Set(capabilities.filter(isCapability))];

  const r = await query<HandoffTokenRow>(
    `INSERT INTO handoff_tokens (tenant_id, n8n_connection_id, token_hash, token_prefix, capabilities)
     SELECT $1, $2, $3, $4, $5::text[]
      WHERE EXISTS (SELECT 1 FROM n8n_connections WHERE id = $2 AND tenant_id = $1)
     RETURNING *`,
    [tenantId, n8nConnectionId, tokenHash, tokenPrefix, caps],
  );
  if (!r.rows[0]) {
    throw new Error(`issueToken: connection ${n8nConnectionId} not found for tenant`);
  }
  return { row: r.rows[0], rawToken };
}

/**
 * Replace a token's capabilities (C-5). Narrowing takes effect on the NEXT request —
 * there is no cached authority. Tenant-scoped; only an ACTIVE (non-revoked) token is
 * editable. Returns the updated row or null (not found / revoked / not this tenant).
 */
export async function updateTokenCapabilities(
  tenantId: string,
  tokenId: string,
  capabilities: Capability[],
): Promise<HandoffTokenRow | null> {
  const caps = [...new Set(capabilities.filter(isCapability))];
  const r = await query<HandoffTokenRow>(
    `UPDATE handoff_tokens SET capabilities = $3::text[]
      WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL
     RETURNING *`,
    [tokenId, tenantId, caps],
  );
  return r.rows[0] ?? null;
}

/**
 * Resolve a presented token by its hash — returns the row (with tenant_id +
 * n8n_connection_id) only if it exists AND is not revoked; otherwise null.
 * The caller hashes the raw token via hashHandoffToken().
 */
export async function findActiveByHash(tokenHash: string): Promise<HandoffTokenRow | null> {
  // A retired Cloud instance cannot write via MAI's old machine API.
  // Keep the token record unchanged and never include the URL in the result.
  const r = await query<HandoffTokenRow & { inactive_url: string | null }>(
    `SELECT h.*, CASE WHEN NOT n.is_active THEN n.n8n_base_url END AS inactive_url
       FROM handoff_tokens h JOIN n8n_connections n ON n.tenant_id=h.tenant_id AND n.id=h.n8n_connection_id
      WHERE h.token_hash=$1 AND h.revoked_at IS NULL`,
    [tokenHash],
  );
  if (!r.rows[0]) return null;
  const { inactive_url, ...token } = r.rows[0];
  return inactive_url && cloudHost(inactive_url) ? null : token;
}

/** Revoke a token (tenant-scoped). Returns true iff an active token was revoked. */
export async function revokeToken(tenantId: string, tokenId: string): Promise<boolean> {
  const r = await query(
    `UPDATE handoff_tokens SET revoked_at = now()
      WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL`,
    [tokenId, tenantId],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Stamp last_used_at (best-effort telemetry on each authenticated call). Fire-and-
 * forget: never throws, so a failed stamp can't break the request it belongs to.
 */
export async function touchLastUsed(id: string): Promise<void> {
  try {
    await query(`UPDATE handoff_tokens SET last_used_at = now() WHERE id = $1`, [id]);
  } catch {
    /* best-effort — ignore */
  }
}

/** List a tenant's tokens (RBAC-3-style management surfaces later). No raw token
 * exists to leak; the hash is included only for internal use. */
export async function listTokensForTenant(tenantId: string): Promise<HandoffTokenRow[]> {
  const r = await query<HandoffTokenRow>(
    `SELECT * FROM handoff_tokens WHERE tenant_id = $1 ORDER BY created_at DESC`,
    [tenantId],
  );
  return r.rows;
}

/** A connection's tokens (tenant-scoped), newest first — for the token UI. */
export async function listTokensForConnection(
  tenantId: string,
  n8nConnectionId: string,
): Promise<HandoffTokenRow[]> {
  const r = await query<HandoffTokenRow>(
    `SELECT * FROM handoff_tokens
      WHERE tenant_id = $1 AND n8n_connection_id = $2
      ORDER BY created_at DESC`,
    [tenantId, n8nConnectionId],
  );
  return r.rows;
}
