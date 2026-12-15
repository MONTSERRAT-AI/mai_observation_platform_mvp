import { createHmac } from 'node:crypto';
import { normalizeTemplate, type OfficialTemplate } from './model.js';
import { STAGING_BLOCKED_MESSAGE, checkEgress } from '../egress.js';
import { META_BSUID_UNSUPPORTED } from '../inboxChannels/recipient.js';

export interface TemplateCredentials { accessToken: string; graphVersion: string; wabaId: string; phoneNumberId: string; appSecret?: string }
export type TemplateSendOutcome = { kind: 'sent'; externalMessageId: string } | { kind: 'rejected'; error: string } | { kind: 'unknown'; error: string };
type Fetch = typeof fetch;
function graph(credentials: TemplateCredentials, path: string): URL {
  if (!/^v\d+\.\d+$/.test(credentials.graphVersion) || !/^\d+$/.test(path.split('/')[0])) throw new Error('La configuración de Meta está incompleta.');
  const url = new URL(`https://graph.facebook.com/${credentials.graphVersion}/${path}`);
  if (credentials.appSecret) url.searchParams.set('appsecret_proof', createHmac('sha256', credentials.appSecret).update(credentials.accessToken).digest('hex'));
  return url;
}
const headers = (credentials: TemplateCredentials) => ({ Authorization: `Bearer ${credentials.accessToken}`, 'Content-Type': 'application/json' });
const FIELDS = 'id,name,language,status,category,components,parameter_format';
export async function fetchTemplateCatalog(credentials: TemplateCredentials, transport: Fetch = fetch): Promise<OfficialTemplate[]> {
  const all: OfficialTemplate[] = []; let after: string | null = null;
  const verifiedAt = new Date().toISOString();
  for (let page = 0; page < 100; page++) {
    const url = graph(credentials, `${credentials.wabaId}/message_templates`);
    url.searchParams.set('fields', FIELDS); url.searchParams.set('limit', '100'); if (after) url.searchParams.set('after', after);
    const response = await transport(url, { headers: headers(credentials), signal: AbortSignal.timeout(15_000), cache: 'no-store' });
    if (!response.ok) throw new Error('Meta no permitió actualizar el catálogo. Revisa la conexión y sus permisos.');
    const body = await response.json() as { data?: unknown[]; paging?: { next?: string; cursors?: { after?: string } } };
    if (!Array.isArray(body.data)) throw new Error('Meta devolvió un catálogo que no pudimos leer.');
    for (const raw of body.data) { const normalized = normalizeTemplate(raw, verifiedAt); if (!normalized) throw new Error('Meta devolvió una plantilla que no pudimos leer.'); all.push(normalized); }
    if (!body.paging?.next) return all;
    const cursor = body.paging.cursors?.after;
    if (!cursor || cursor === after) throw new Error('No pudimos obtener el catálogo completo de Meta.');
    after = cursor;
  }
  throw new Error('El catálogo es demasiado grande para actualizarlo completo.');
}
export async function fetchCurrentTemplate(credentials: TemplateCredentials, templateId: string, transport: Fetch = fetch): Promise<OfficialTemplate> {
  const url = graph(credentials, templateId); url.searchParams.set('fields', FIELDS);
  const response = await transport(url, { headers: headers(credentials), signal: AbortSignal.timeout(15_000), cache: 'no-store' });
  if (!response.ok) throw new Error('No pudimos verificar el estado actual de la plantilla en Meta. No se envió ningún mensaje.');
  const template = normalizeTemplate(await response.json(), new Date().toISOString());
  if (!template) throw new Error('No pudimos leer la plantilla actual. No se envió ningún mensaje.');
  return template;
}
/** One POST only. A timeout, invalid success or 5xx may have been accepted upstream. */
export async function sendOfficialTemplate(credentials: TemplateCredentials, payload: Record<string, unknown>, transport: Fetch = fetch): Promise<TemplateSendOutcome> {
  // Staging kill switch (src/egress.ts): a definite "not sent" — never reaches a real customer.
  if (!checkEgress('https://graph.facebook.com/', 'meta_send_template', { method: 'POST' })) return { kind: 'rejected', error: STAGING_BLOCKED_MESSAGE };
  try {
    const response = await transport(graph(credentials, `${credentials.phoneNumberId}/messages`), { method: 'POST', headers: headers(credentials), body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000), cache: 'no-store' });
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 499) {
      // saas-B: Meta refuses some templates (authentication) for a customer known only by a BSUID.
      const err = await response.json().then((b: unknown) => (b as { error?: { code?: unknown } } | null)?.error?.code, () => null);
      if (err === META_BSUID_UNSUPPORTED) return { kind: 'rejected', error: 'Meta no admite esta plantilla para un cliente sin número (BSUID).' };
      return { kind: 'rejected', error: 'Meta rechazó el envío. Revisa los datos, la aprobación de la plantilla y la conexión antes de iniciar otro envío.' };
    }
    if (!response.ok) return { kind: 'unknown', error: 'No pudimos confirmar si Meta recibió la plantilla. Revisa el hilo antes de iniciar otro envío.' };
    const body = await response.json() as { messages?: { id?: unknown }[] };
    const id = body.messages?.[0]?.id;
    return typeof id === 'string' && id ? { kind: 'sent', externalMessageId: id } : { kind: 'unknown', error: 'Meta respondió sin confirmar el mensaje. No se volverá a enviar automáticamente.' };
  } catch { return { kind: 'unknown', error: 'Se perdió la conexión durante el envío. Puede que la plantilla haya llegado; no se volverá a enviar automáticamente.' }; }
}
