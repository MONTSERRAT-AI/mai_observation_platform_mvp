import { logger } from '../logger.js';

/**
 * saas-ES (staging only, in practice): the signup stopped because the chosen number is not in
 * STAGING_META_PHONE_ALLOW — before any call to Meta, so nothing else records which number it was.
 * MAI staff read the ids here (Web's logs), add the number to the allow list (Web, Worker, Engine)
 * and the owner repeats the signup with the same account and number.
 *
 * The only log line of the signup flow, kept in its own file so the session layer (signup.ts) and
 * the orchestrator stay log-free by contract. It takes ids only — re-checked here as digits / a
 * UUID, none of them a secret — and can never receive the code, the state or a token.
 */
const ID_RE = /^\d{1,80}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function noteStagingBlocked(clientId: string, wabaId: string, phoneNumberId: string): void {
  if (!ID_RE.test(wabaId) || !UUID_RE.test(clientId)) return;
  if (!ID_RE.test(phoneNumberId)) {
    // saas-ES 3b: Meta's Business-app (coexistence) event may carry only the account.
    logger.warn({ event: 'signup_staging_blocked', clientId, wabaId, phoneNumberId: null },
      'signup blocked in staging and Meta did not name the number: read its id for this account in WhatsApp Manager, add it to STAGING_META_PHONE_ALLOW (Web, Worker, Engine) and repeat the signup');
    return;
  }
  logger.warn({ event: 'signup_staging_blocked', clientId, wabaId, phoneNumberId },
    'signup blocked in staging: add this phone number id to STAGING_META_PHONE_ALLOW (Web, Worker, Engine) and repeat the signup');
}
