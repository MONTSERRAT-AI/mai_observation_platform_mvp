/**
 * saas-ES — the browser side of Embedded Signup v4, as PURE functions (no Node, no DB), so the owner's
 * button and the unit tests read Meta's popup events the same way.
 *
 * Meta's popup posts a `WA_EMBEDDED_SIGNUP` message (session info v3 in Embedded Signup v4):
 *   FINISH  → data.waba_id + data.phone_number_id (the account and number the person chose);
 *   CANCEL  → data.current_step (they closed or left the flow);
 *   ERROR   → data.error_message (Meta failed).
 * The OAuth `code` does NOT come in this message: it comes in the FB.login callback. Neither is ever a
 * token, and neither is stored by the browser.
 *
 * Coexistence (connecting the WhatsApp Business app on the phone) is off in this piece (decision 4):
 * a `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING` event, or `is_on_biz_app: true`, is refused, never
 * treated as a finish. v5's `messaging_account_ids` is not read: MAI launches v4 explicitly.
 */

/** The only origins whose messages are read (Meta's two web hosts). */
export const SIGNUP_MESSAGE_ORIGINS = ['https://www.facebook.com', 'https://web.facebook.com'] as const;

/** Embedded Signup v4 launch extras: explicit version, session info v3, no `featureType` (no coexistence). */
export const SIGNUP_EXTRAS_V4 = Object.freeze({ version: 'v4', setup: {}, sessionInfoVersion: '3' });

export type SignupEvent =
  | { kind: 'finish'; wabaId: string; phoneNumberId: string }
  | { kind: 'cancel'; step: string | null }
  | { kind: 'error'; message: string | null }
  | { kind: 'coexistence' };

const ID_RE = /^\d{1,80}$/;
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const short = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null);

/** One popup message → what it means, or null when it is not a valid Embedded Signup message from Meta. */
export function parseSignupEvent(origin: string, raw: unknown): SignupEvent | null {
  if (!(SIGNUP_MESSAGE_ORIGINS as readonly string[]).includes(origin)) return null;
  let data: Record<string, unknown>;
  if (typeof raw === 'string') {
    if (raw.length > 10_000) return null;
    try { data = obj(JSON.parse(raw)); } catch { return null; }
  } else {
    data = obj(raw);
  }
  if (data.type !== 'WA_EMBEDDED_SIGNUP') return null;
  const d = obj(data.data);
  switch (data.event) {
    case 'FINISH': {
      if (d.is_on_biz_app === true) return { kind: 'coexistence' };
      const wabaId = typeof d.waba_id === 'string' ? d.waba_id : null;
      const phoneNumberId = typeof d.phone_number_id === 'string' ? d.phone_number_id : null;
      if (!wabaId || !phoneNumberId || !ID_RE.test(wabaId) || !ID_RE.test(phoneNumberId) || wabaId === phoneNumberId) return { kind: 'error', message: null };
      return { kind: 'finish', wabaId, phoneNumberId };
    }
    case 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING':
    case 'FINISH_ONLY_WABA':
      // The second one: the person created an account but no number. Nothing MAI can connect.
      return data.event === 'FINISH_ONLY_WABA' ? { kind: 'error', message: null } : { kind: 'coexistence' };
    case 'CANCEL':
      return { kind: 'cancel', step: short(d.current_step) };
    case 'ERROR':
      return { kind: 'error', message: short(d.error_message) };
    default:
      return null;
  }
}
