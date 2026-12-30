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
 * saas-ES PR 3b: coexistence («Conectar el WhatsApp Business que ya uso») opens the same window with
 * `featureType: 'whatsapp_business_app_onboarding'` (Meta's v4 switch). Meta then ends with
 * `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING`, whose data may carry only `waba_id` (Meta's own example),
 * so the number can be missing: the server reads it from the account. The browser never decides which
 * path it is: it reports what Meta said, and the server checks it against the path the owner chose
 * and against Meta (src/connections/signupFinish.ts). v5's `messaging_account_ids` is not read: MAI
 * launches v4 explicitly, so the new-number path never offers the app.
 *
 * Session logging (required by Meta for coexistence): CANCEL's `current_step` and ERROR's
 * `error_code` + `session_id` are kept, as short codes, for the session row.
 */

/** The only origins whose messages are read (Meta's two web hosts). */
export const SIGNUP_MESSAGE_ORIGINS = ['https://www.facebook.com', 'https://web.facebook.com'] as const;

/** Embedded Signup v4 launch extras: explicit version, session info v3, no `featureType` (new number). */
export const SIGNUP_EXTRAS_V4 = Object.freeze({ version: 'v4', setup: {}, sessionInfoVersion: '3' });
/** The same, with Meta's switch for the WhatsApp Business app path (coexistence). */
export const SIGNUP_EXTRAS_V4_COEXISTENCE = Object.freeze({ ...SIGNUP_EXTRAS_V4, featureType: 'whatsapp_business_app_onboarding' });

export type SignupPathChoice = 'new_number' | 'coexistence';
export const extrasFor = (path: SignupPathChoice) => (path === 'coexistence' ? SIGNUP_EXTRAS_V4_COEXISTENCE : SIGNUP_EXTRAS_V4);

export type SignupEvent =
  /** `businessApp`: Meta said this is a WhatsApp Business app number (its own event, or is_on_biz_app). */
  | { kind: 'finish'; wabaId: string; phoneNumberId: string | null; businessApp: boolean; event: 'FINISH' | 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' }
  | { kind: 'cancel'; step: string | null }
  | { kind: 'error'; message: string | null; code: string | null; sessionId: string | null };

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
  const code = (v: unknown, re: RegExp) => (typeof v === 'string' || typeof v === 'number') && re.test(String(v)) ? String(v) : null;
  const ids = (requirePhone: boolean) => {
    const wabaId = typeof d.waba_id === 'string' && ID_RE.test(d.waba_id) ? d.waba_id : null;
    const phone = typeof d.phone_number_id === 'string' && ID_RE.test(d.phone_number_id) ? d.phone_number_id : null;
    if (!wabaId || (requirePhone && !phone) || wabaId === phone) return null;
    return { wabaId, phoneNumberId: phone };
  };
  switch (data.event) {
    case 'FINISH': {
      const v = ids(true);
      return v ? { kind: 'finish', ...v, businessApp: d.is_on_biz_app === true, event: 'FINISH' } : { kind: 'error', message: null, code: null, sessionId: null };
    }
    case 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING': {
      const v = ids(false);
      return v ? { kind: 'finish', ...v, businessApp: true, event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' } : { kind: 'error', message: null, code: null, sessionId: null };
    }
    case 'FINISH_ONLY_WABA':
      // The person created an account but no number. Nothing MAI can connect.
      return { kind: 'error', message: null, code: null, sessionId: null };
    case 'CANCEL':
      return { kind: 'cancel', step: code(d.current_step, /^[A-Za-z0-9_.-]{1,80}$/) };
    case 'ERROR':
      return { kind: 'error', message: short(d.error_message), code: code(d.error_code, /^[A-Za-z0-9_.-]{1,40}$/), sessionId: code(d.session_id, /^[A-Za-z0-9_.:-]{1,120}$/) };
    default:
      return null;
  }
}
