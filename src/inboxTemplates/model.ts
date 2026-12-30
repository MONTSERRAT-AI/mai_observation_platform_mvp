/** Client-safe official catalog model. No account secrets or provider calls. */
import { metaRecipient, recipientFields } from '../inboxChannels/recipient.js';
export interface TemplateVariable { key: string; component: 'header' | 'body' | 'button'; index: string; buttonIndex?: number; label: string; example: string; named: boolean }
export interface TemplateButton { type: string; text: string; url?: string; phone_number?: string }
export interface OfficialTemplate {
  id: string; name: string; language: string; category: string; status: string;
  header: string; body: string; footer: string; buttons: TemplateButton[];
  variables: TemplateVariable[]; compatible: boolean; incompatibility: string | null;
  components: Record<string, unknown>[]; verifiedAt: string;
}
export interface TemplateAccount { accountId: string; label: string; address: string | null; state: string }
export interface TemplateCatalog {
  account: TemplateAccount | null; accounts: TemplateAccount[]; templates: OfficialTemplate[];
  verifiedAt: string | null; error: string | null; unavailable: boolean; canSend: boolean; canReply?: boolean;
}
export const TEMPLATE_STATUS: Record<string, string> = { APPROVED: 'Aprobada', PENDING: 'Pendiente', REJECTED: 'Rechazada', PAUSED: 'Pausada', DISABLED: 'Deshabilitada', DELETED: 'Eliminada', ARCHIVED: 'Archivada', IN_APPEAL: 'En revisión' };
export const templateStatusLabel = (status: string): string => TEMPLATE_STATUS[status] ?? 'No disponible';
/** The name people read: Meta's `confirmacion_cita` becomes «Confirmacion cita». The exact
 *  Meta name stays visible only where it is needed to find it in Meta (the detail panel). */
export function templateDisplayName(name: string): string {
  const words = name.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return words ? words.charAt(0).toLocaleUpperCase('es') + words.slice(1) : name;
}
/** `es_CO` → «Español (Colombia)»; an unknown code is shown as it is. */
export function templateLanguageLabel(code: string): string {
  try {
    const label = new Intl.DisplayNames(['es'], { type: 'language' }).of(code.replace('_', '-'));
    return label && label !== code ? label.charAt(0).toLocaleUpperCase('es') + label.slice(1) : code;
  } catch { return code; }
}
export const templateCategoryLabel = (category: string): string => ({ UTILITY: 'Utilidad', MARKETING: 'Marketing', AUTHENTICATION: 'Autenticación' }[category] ?? category);
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => typeof v === 'string' ? v : '';
const tokens = (text: string): string[] => [...new Set([...text.matchAll(/\{\{\s*([a-zA-Z_][a-zA-Z_0-9]*|\d+)\s*\}\}/g)].map(m => m[1]))];
/** jsonb reorders object keys. Compare definitions by content, preserving array order. */
export function sameTemplateDefinition(a: OfficialTemplate, b: OfficialTemplate): boolean {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return a.id === b.id && a.name === b.name && a.language === b.language && a.category === b.category && JSON.stringify(canonical(a.components)) === JSON.stringify(canonical(b.components));
}

export function normalizeTemplate(raw: unknown, verifiedAt: string): OfficialTemplate | null {
  if (!object(raw) || !str(raw.id) || !str(raw.name) || !str(raw.language) || !Array.isArray(raw.components)) return null;
  let header = '', body = '', footer = '', incompatibility: string | null = null;
  const buttons: TemplateButton[] = [], variables: TemplateVariable[] = [];
  const components = raw.components.filter(object);
  const named = raw.parameter_format === 'NAMED';
  const addVariables = (text: string, component: TemplateVariable['component'], example: unknown, buttonIndex?: number) => {
    const values = object(example) ? example : {};
    const list = values[`${component}_text`];
    const exampleValues = Array.isArray(list) ? (Array.isArray(list[0]) ? list[0] : list) : [];
    const namedValues = values[`${component}_text_named_params`];
    tokens(text).forEach((index, i) => {
      const exampleNamed = Array.isArray(namedValues) ? namedValues.find(v => object(v) && v.param_name === index) : null;
      let exampleText = object(exampleNamed) ? str(exampleNamed.example) : str(exampleValues[i]);
      if (component === 'button') {
        const prefix = text.replace(/\{\{\s*1\s*\}\}$/, '');
        if (prefix && exampleText.startsWith(prefix)) exampleText = exampleText.slice(prefix.length);
      }
      const isName = /name|nombre|cliente/i.test(index) || (component === 'body' && new RegExp(`(?:hola|estimad[oa])\\s*\\{\\{\\s*${index}\\s*\\}\\}`, 'i').test(text));
      variables.push({ key: `${component}:${buttonIndex === undefined ? '' : `${buttonIndex}:`}${index}`, component, index, ...(buttonIndex === undefined ? {} : { buttonIndex }), named,
        label: component === 'button' ? `Final del enlace · botón ${buttonIndex! + 1}` : isName ? 'Nombre del cliente' : `${component === 'header' ? 'Encabezado' : 'Mensaje'} · dato ${index}`,
        example: exampleText });
    });
  };
  for (const c of components) {
    const type = str(c.type).toUpperCase();
    if (type === 'HEADER') {
      if (c.format !== 'TEXT') incompatibility = 'Esta plantilla incluye un encabezado multimedia que todavía no se puede completar aquí.';
      header = str(c.text); addVariables(header, 'header', c.example);
    } else if (type === 'BODY') { body = str(c.text); addVariables(body, 'body', c.example); }
    else if (type === 'FOOTER') { footer = str(c.text); if (tokens(footer).length) incompatibility = 'El pie de esta plantilla no es compatible.'; }
    else if (type === 'BUTTONS' && Array.isArray(c.buttons)) {
      c.buttons.forEach((b, index) => {
        if (!object(b)) { incompatibility = 'La plantilla contiene un botón no compatible.'; return; }
        const t = str(b.type).toUpperCase();
        buttons.push({ type: t, text: str(b.text), ...(str(b.url) ? { url: str(b.url) } : {}), ...(str(b.phone_number) ? { phone_number: str(b.phone_number) } : {}) });
        if (!['URL', 'PHONE_NUMBER', 'QUICK_REPLY'].includes(t)) incompatibility = 'Esta plantilla incluye botones que todavía no se pueden enviar aquí.';
        if (t === 'URL') {
          addVariables(str(b.url), 'button', { button_text: b.example }, index);
          const urlTokens = tokens(str(b.url));
          if (urlTokens.length && (urlTokens.length !== 1 || urlTokens[0] !== '1' || !/\{\{\s*1\s*\}\}$/.test(str(b.url)))) incompatibility = 'El enlace variable de esta plantilla no es compatible. Solo se admite un dato al final del enlace.';
        }
      });
    } else incompatibility = 'Esta plantilla contiene un componente que todavía no es compatible.';
  }
  if (!body) incompatibility = 'No se pudo leer el texto de esta plantilla.';
  if (raw.category === 'AUTHENTICATION') incompatibility = 'Las plantillas de autenticación necesitan un flujo específico y no se envían desde Inbox.';
  if (variables.some(v => !v.named && (!/^\d+$/.test(v.index) || Number(v.index) < 1))) incompatibility = 'El formato de los datos de esta plantilla no es compatible.';
  return { id: str(raw.id), name: str(raw.name), language: str(raw.language), category: str(raw.category), status: str(raw.status), header, body, footer, buttons, variables, compatible: !incompatibility, incompatibility, components, verifiedAt };
}

export function templateDisabledReason(template: OfficialTemplate): string | null {
  if (template.status !== 'APPROVED') return `${templateStatusLabel(template.status)} en Meta. Solo se pueden enviar plantillas aprobadas.`;
  return template.incompatibility;
}
export function renderTemplateText(template: OfficialTemplate, values: Record<string, string>, examples = false): string {
  const render = (text: string, component: string, buttonIndex?: number) => text.replace(/\{\{\s*([a-zA-Z_][a-zA-Z_0-9]*|\d+)\s*\}\}/g, (_, index: string) => {
    const key = `${component}:${buttonIndex === undefined ? '' : `${buttonIndex}:`}${index}`;
    const v = template.variables.find(v => v.key === key);
    return values[key]?.trim() || (examples ? v?.example || '…' : `{{${index}}}`);
  });
  return [render(template.header, 'header'), render(template.body, 'body'), template.footer].filter(Boolean).join('\n\n');
}
export function validateTemplateValues(template: OfficialTemplate, values: unknown): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
  if (!object(values)) return { ok: false, error: 'Completa los datos de la plantilla.' };
  const clean: Record<string, string> = {};
  for (const v of template.variables) {
    const value = str(values[v.key]).trim();
    if (!value) return { ok: false, error: 'Falta completar un dato de la plantilla.' };
    if (value.length > 1000 || /[\r\n\t]/.test(value)) return { ok: false, error: 'Cada dato admite hasta 1.000 caracteres, sin saltos de línea ni tabulaciones.' };
    clean[v.key] = value;
  }
  return { ok: true, values: clean };
}
/** saas-B: `recipient` is the thread's address — a phone goes in `to`, a BSUID in `recipient`
 *  (src/inboxChannels/recipient.ts). Throws for anything else (callers check metaRecipient first). */
export function templateMessagePayload(template: OfficialTemplate, values: Record<string, string>, recipient: string): Record<string, unknown> {
  const address = metaRecipient(recipient);
  if (!address) throw new Error('templateMessagePayload: the recipient is neither a phone nor a BSUID');
  const components: Record<string, unknown>[] = [];
  for (const component of ['header', 'body'] as const) {
    const vars = template.variables.filter(v => v.component === component).sort((a, b) => a.named ? 0 : Number(a.index) - Number(b.index));
    if (vars.length) components.push({ type: component, parameters: vars.map(v => ({ type: 'text', text: values[v.key], ...(v.named ? { parameter_name: v.index } : {}) })) });
  }
  for (const v of template.variables.filter(v => v.component === 'button')) components.push({ type: 'button', sub_type: 'url', index: String(v.buttonIndex), parameters: [{ type: 'text', text: values[v.key] }] });
  template.buttons.forEach((button, index) => {
    if (button.type === 'QUICK_REPLY') components.push({ type: 'button', sub_type: 'quick_reply', index: String(index), parameters: [{ type: 'payload', payload: button.text }] });
  });
  return { messaging_product: 'whatsapp', ...recipientFields(address), type: 'template', template: { name: template.name, language: { code: template.language }, ...(components.length ? { components } : {}) } };
}
