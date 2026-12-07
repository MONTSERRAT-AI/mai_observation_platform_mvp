/**
 * saas-2.5 stop point D — the per-number webhook override for MAI's TEST number only, pointing it at
 * the STAGING entry (design saas-1 §5.2 / §5.5). Run through scripts/saas/test-number-override.sh.
 *
 *   check   (default) GET only: prints the state of the test number, Gallery's numbers and the app
 *           subscription.
 *   apply   one POST /{TEST_PHONE} with webhook_configuration.override_callback_uri = staging entry.
 *   remove  one POST /{TEST_PHONE} with an empty override_callback_uri (Meta's way to remove it).
 *
 * WHY THE GUARDS LOOK LIKE THIS: the token of MAI's system user reaches EVERY WhatsApp account shared
 * with the app — including Gallery's (verified 2026-12-07: it can read Gallery's number). The token's
 * permissions do not protect Gallery. What does: (1) the number written is a constant, never input;
 * (2) the script refuses unless it runs with the staging env and the staging connection IS that
 * number; (3) it reads everything before and after and reports any change to Gallery's numbers or
 * to the app subscription. It never POSTs to /{app}/subscriptions or /{waba}/subscribed_apps.
 *
 * Output: HTTP codes, booleans and URL kinds (staging / production / n8n / none). Never a token, the
 * app secret, the verify token or a full URL.
 */
export const TEST_PHONE = '1079483095237963';
export const TEST_ACCOUNT_ID = '240892c8-5cdb-46d2-93a7-48f18a692d84';
export const GALLERY_PHONES = ['1329841990217604', '1307564932444168'] as const;
export const STAGING_HOST = 'web-service-staging-2462ccf2.up.railway.app';
export const STAGING_CALLBACK = `https://${STAGING_HOST}/api/inbox-channels/meta`;

export type OverrideMode = 'check' | 'apply' | 'remove';
export type UrlKind = 'staging' | 'production' | 'n8n' | 'other' | 'none' | 'unparseable';

export function urlKind(u: unknown): UrlKind {
  if (typeof u !== 'string' || !u) return 'none';
  try {
    const h = new URL(u).hostname;
    if (h === STAGING_HOST) return 'staging';
    if (/(^|\.)montserratai\.com\.co$/.test(h)) return 'production';
    if (/n8n/.test(h)) return 'n8n';
    return 'other';
  } catch { return 'unparseable'; }
}

export function overrideBody(mode: 'apply' | 'remove', verifyToken: string): { webhook_configuration: Record<string, string> } {
  return mode === 'apply'
    ? { webhook_configuration: { override_callback_uri: STAGING_CALLBACK, verify_token: verifyToken } }
    : { webhook_configuration: { override_callback_uri: '' } };
}

interface NumberState { phone: UrlKind; waba: UrlKind; app: UrlKind; readable: boolean }
export interface Snapshot {
  numbers: Record<string, NumberState>;
  appSubscription: { active: boolean | null; url: UrlKind; fields: string[] };
}

/** True when nothing but the test number changed between the two snapshots. */
export function othersUntouched(before: Snapshot, after: Snapshot): boolean {
  return GALLERY_PHONES.every((id) => JSON.stringify(before.numbers[id]) === JSON.stringify(after.numbers[id]))
    && JSON.stringify(before.appSubscription) === JSON.stringify(after.appSubscription);
}

export interface OverrideDeps {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  /** The staging test connection: its Meta phone number id and its decrypted token. */
  loadAccount: () => Promise<{ externalAccountId: string; accessToken: string }>;
  log: (line: string) => void;
}

export interface OverrideResult {
  refused?: string;
  before?: Snapshot;
  post?: { status: number; ok: boolean; errorCode: number | null };
  after?: Snapshot;
  verify?: { testNumberOverride: UrlKind; asExpected: boolean; othersUntouched: boolean };
}

export async function runTestNumberOverride(mode: OverrideMode, deps: OverrideDeps): Promise<OverrideResult> {
  const { env, log } = deps;
  if (env.MAI_ENV !== 'staging') return refuse('not the staging environment (MAI_ENV must be staging)');
  if (!env.META_WEBHOOK_VERIFY_TOKEN || !env.META_APP_ID || !env.META_APP_SECRET) return refuse('the staging Meta configuration is incomplete');
  const account = await deps.loadAccount();
  if (account.externalAccountId !== TEST_PHONE) return refuse('the staging test connection is not the test number');
  const token = account.accessToken, appToken = `${env.META_APP_ID}|${env.META_APP_SECRET}`;
  const version = /^v\d+\.\d+$/.test(env.META_GRAPH_VERSION ?? '') ? env.META_GRAPH_VERSION! : 'v25.0';
  const graph = (path: string) => `https://graph.facebook.com/${version}/${path}`;
  const get = async (path: string, bearer: string): Promise<Record<string, any> | null> => {
    const r = await deps.fetch(graph(path), { headers: { Authorization: `Bearer ${bearer}` } });
    return r.ok ? ((await r.json()) as Record<string, any>) : null;
  };

  async function snapshot(label: string): Promise<Snapshot> {
    const numbers: Record<string, NumberState> = {};
    for (const id of [TEST_PHONE, ...GALLERY_PHONES]) {
      const body = await get(`${id}?fields=webhook_configuration`, token);
      const wc = (body?.webhook_configuration ?? {}) as Record<string, unknown>;
      numbers[id] = { phone: urlKind(wc.phone_number), waba: urlKind(wc.whatsapp_business_account), app: urlKind(wc.application), readable: body !== null };
    }
    const subs = ((await get(`${env.META_APP_ID}/subscriptions`, appToken))?.data ?? []) as Array<Record<string, any>>;
    const sub = subs.find((s) => s.object === 'whatsapp_business_account') ?? {};
    const snap: Snapshot = {
      numbers,
      appSubscription: { active: typeof sub.active === 'boolean' ? sub.active : null, url: urlKind(sub.callback_url), fields: ((sub.fields ?? []) as Array<{ name: string }>).map((f) => f.name).sort() },
    };
    log(`${label} ${JSON.stringify(snap)}`);
    return snap;
  }

  const before = await snapshot('before');
  if (mode === 'check') return { before };

  // The single write. The path is the TEST_PHONE constant; nothing else is ever POSTed.
  const r = await deps.fetch(graph(TEST_PHONE), {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(overrideBody(mode, env.META_WEBHOOK_VERIFY_TOKEN)),
  });
  const reply = (await r.json().catch(() => ({}))) as Record<string, any>;
  const post = { status: r.status, ok: r.ok && reply.success !== false, errorCode: typeof reply.error?.code === 'number' ? reply.error.code : null };
  log(`${mode} POST ${JSON.stringify(post)}`);

  const after = await snapshot('after');
  const expected: UrlKind = mode === 'apply' ? 'staging' : 'none';
  const verify = { testNumberOverride: after.numbers[TEST_PHONE].phone, asExpected: after.numbers[TEST_PHONE].phone === expected, othersUntouched: othersUntouched(before, after) };
  log(`verify ${JSON.stringify(verify)}`);
  return { before, post, after, verify };

  function refuse(reason: string): OverrideResult {
    log(`REFUSED, nothing sent: ${reason}`);
    return { refused: reason };
  }
}
