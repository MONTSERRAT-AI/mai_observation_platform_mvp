import { logger } from '../logger.js';
import { raiseAlertSafely } from '../alerts/store.js';

/**
 * saas-2.5 — what the native entry could NOT register, made visible. Every case is one structured
 * log line `{ event: 'native_entry', signal, … }` plus a per-process counter (resets on restart),
 * so the 2.7 watcher (and anyone reading Railway logs) can count them. Never message content, names
 * or customer phone numbers: only Meta's ids of the BUSINESS assets (phone number id, WABA id), our
 * account id and the reason.
 *
 * saas-2.7: payloads for an UNKNOWN number are also counted in `ops_alerts` (one open alert per
 * phone-number id, installation-wide); the on-call email goes out only past
 * UNKNOWN_ACCOUNT_ALERT_THRESHOLD payloads, and the alert closes itself after a quiet day. The other
 * signals stay in logs and counters. Unknown accounts still get 200 so Meta does not retry them for
 * 7 days.
 */
export const NATIVE_ENTRY_SIGNALS = [
  'unknown_account', // no connection has this phone number id + WABA
  'account_not_ready', // a connection exists but is not set up to receive (no token, never verified, disconnected)
  'inbox_disabled', // the client's Inbox module is off
  'namespace_not_owned', // the connection's thread namespace is not owned by its client (config error → 503)
  'rejected_item', // an item that can never be valid (no id, no sender, a future timestamp, a refused ref)
  'update_original_not_found', // an edit/deletion of a message MAI never registered
  'identity_changed', // saas-B: a customer's BSUID changed; the new one joined the contact holding the old one
  'identity_change_unmatched', // saas-B: a BSUID change for an id no single contact holds (nothing to attach)
  'meta_notice', // saas-ES: a message from Meta's own official account — kept as a notice on the connection, never a customer
  'unhandled_field', // a change field this entry does not handle (templates, …)
  'invalid_signature', // a POST whose signature did not verify (403)
  'processing_failed', // an internal failure; the payload is answered 503 so Meta retries
] as const;
export type NativeEntrySignal = typeof NATIVE_ENTRY_SIGNALS[number];

// One counter set per process, even when the module is loaded twice (Next bundles + the worker alias).
const KEY = Symbol.for('mai.nativeEntry.counters');
const shared = globalThis as unknown as Record<symbol, Record<NativeEntrySignal, number> | undefined>;
const counts = (shared[KEY] ??= Object.fromEntries(NATIVE_ENTRY_SIGNALS.map((s) => [s, 0])) as Record<NativeEntrySignal, number>);

export interface NativeEntryContext {
  phoneNumberId?: string;
  wabaId?: string;
  accountId?: string;
  /** message | status | update | field name. */
  item?: string;
  /** A fixed reason code (never free provider text or content). */
  reason?: string;
}

const WARN: ReadonlySet<NativeEntrySignal> = new Set(['unknown_account', 'namespace_not_owned', 'processing_failed']);

export function recordNativeEntry(signal: NativeEntrySignal, context: NativeEntryContext = {}): void {
  counts[signal] = (counts[signal] ?? 0) + 1;
  const line = { event: 'native_entry', signal, ...context };
  if (WARN.has(signal)) logger.warn(line, `native entry: ${signal}`);
  else logger.info(line, `native entry: ${signal}`);
}

export function getNativeEntryCounters(): Readonly<Record<NativeEntrySignal, number>> {
  return { ...counts };
}

/** Payloads for one unknown number before the on-call list is emailed (the alert counts from 1). */
export const UNKNOWN_ACCOUNT_ALERT_THRESHOLD = 10;

/** `unknown_account` + its alert. Never throws (the alert is best-effort). */
export async function recordUnknownAccount(context: NativeEntryContext): Promise<void> {
  recordNativeEntry('unknown_account', context);
  const phone = context.phoneNumberId && /^\d{1,80}$/.test(context.phoneNumberId) ? context.phoneNumberId : 'sin-numero';
  await raiseAlertSafely({
    kind: 'unknown_account',
    subjectRef: phone,
    detail: { wabaId: context.wabaId && /^\d{1,80}$/.test(context.wabaId) ? context.wabaId : null, item: context.item ?? null },
    notifyThreshold: UNKNOWN_ACCOUNT_ALERT_THRESHOLD,
  });
}
