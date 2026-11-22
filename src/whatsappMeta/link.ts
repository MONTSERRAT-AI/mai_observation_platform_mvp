import { actionForPayload, buttonActionDef, NO_ACTION } from '../outbound/buttonActions.js';
import type { OutboundEntity } from '../outbound/registry.js';
import { templateTokens, type BodyParam, type TemplateButtonConfig, type WhatsappTemplate } from '../outbound/whatsapp.js';
import type { MetaTemplateView } from './catalog.js';

/**
 * WA-1 — A TRIGGER'S TEMPLATE vs. META's CURRENT TEMPLATE. PURE (the service loads the rows).
 *
 *  resolveLinkedConfig  on save: the owner's choice (template id + mapping + actions), checked
 *                       against the CURRENT cached snapshot — the server never trusts the browser's
 *                       copy of name/language/texts/buttons: they are rebuilt from the cache.
 *  linkManualTemplate   the manual → linked conversion (Gallery's hand-configured trigger): only
 *                       when it would send EXACTLY the same message — same name + language, same
 *                       positional variables, every typed payload is a registry action at a
 *                       quick-reply index. Otherwise it stays «Configuración manual».
 *  reviewReason         «Necesita revisión»: the linked template is gone, no longer approved, or its
 *                       structure changed since the trigger was configured.
 */

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const phrase: Record<string, string> = {
  PENDING: 'está en revisión en Meta',
  IN_APPEAL: 'está en revisión en Meta',
  REJECTED: 'fue rechazada por Meta',
  PAUSED: 'está pausada en Meta',
  DISABLED: 'está deshabilitada en Meta',
  ARCHIVED: 'está archivada en Meta',
  PENDING_DELETION: 'se está eliminando en Meta',
  DELETED: 'se eliminó en Meta',
};

export const REVIEW = {
  gone: (name: string) => `La plantilla «${name}» ya no existe en Meta.`,
  status: (name: string, status: string) => `La plantilla «${name}» ${phrase[status] ?? 'ya no está aprobada en Meta'}.`,
  changed: (name: string) => `La plantilla «${name}» cambió en Meta (variables o botones). Vuelve a elegirla y revisa los datos.`,
} as const;

/** null = fine. Only for LINKED configs; a manual one is never flagged. */
export function reviewReason(config: WhatsappTemplate, current: MetaTemplateView | null): string | null {
  if (config.source !== 'meta' || !config.template_id) return null;
  if (!current) return REVIEW.gone(config.name);
  if (current.status !== 'APPROVED') return REVIEW.status(config.name, current.status);
  if (current.structure_hash !== config.structure_hash) return REVIEW.changed(config.name);
  return null;
}

/** The stored button list for a template + one action per quick reply (in Meta's order). */
function buttonsFor(view: MetaTemplateView, actions: readonly (string | undefined)[]): TemplateButtonConfig[] {
  let q = 0;
  return view.buttons.map((b) => (b.type === 'QUICK_REPLY' ? { index: b.index, type: b.type, text: b.text, action: actions[q++] } : { index: b.index, type: b.type, text: b.text }));
}

function linkedConfig(view: MetaTemplateView, headerParam: BodyParam | null, bodyParams: BodyParam[], actions: readonly (string | undefined)[]): WhatsappTemplate {
  return {
    source: 'meta',
    template_id: view.id,
    name: view.name,
    language: view.language,
    parameter_format: view.parameter_format,
    structure_hash: view.structure_hash,
    header_text: view.header.kind === 'text' && view.header.text ? view.header.text : null,
    header_param: headerParam,
    body_text: view.body.text,
    body_params: bodyParams,
    buttons: buttonsFor(view, actions),
    quick_reply_payloads: [],
  };
}

/**
 * The config to STORE for the owner's choice, rebuilt from the cached snapshot `view`. `input` is
 * what parseWhatsappTemplate already accepted structurally; its mapping is matched to the view's
 * variables and buttons one by one.
 */
export function resolveLinkedConfig(input: WhatsappTemplate, view: MetaTemplateView | null, entity: OutboundEntity): Result<WhatsappTemplate> {
  if (!view) return { ok: false, error: 'Esa plantilla ya no está en tu cuenta de Meta. Actualiza la lista y elige otra.' };
  if (!view.usable) return { ok: false, error: `No se puede usar «${view.name}»: ${view.reason}` };
  if (input.structure_hash !== view.structure_hash) return { ok: false, error: `La plantilla «${view.name}» cambió en Meta. Vuelve a elegirla y revisa los datos.` };
  const named = view.parameter_format === 'NAMED';

  // Header variable.
  const hv = view.header.kind === 'text' ? view.header.variable : null;
  let headerParam: BodyParam | null = null;
  if (hv) {
    if (!input.header_param) return { ok: false, error: 'Elige un dato para la variable del encabezado.' };
    headerParam = { index: 1, field: input.header_param.field, fallback: input.header_param.fallback, ...(named ? { name: hv.index } : {}) };
  }

  // Body variables, in the view's order.
  const vars = view.body.variables;
  if (input.body_params.length !== vars.length) {
    return { ok: false, error: `La plantilla tiene ${vars.length} variable(s) y hay ${input.body_params.length} configurada(s). Elige un dato para cada una.` };
  }
  const bodyParams: BodyParam[] = [];
  for (let i = 0; i < vars.length; i += 1) {
    const p = input.body_params[i];
    if (named ? p.name !== vars[i].index : String(p.index) !== vars[i].index) {
      return { ok: false, error: `Configura las variables en el orden de la plantilla ({{${vars[i].index}}}).` };
    }
    bodyParams.push({ index: i + 1, field: p.field, fallback: p.fallback, ...(named ? { name: vars[i].index } : {}) });
  }

  // One action per quick-reply button, in Meta's order.
  const want = view.buttons.filter((b) => b.type === 'QUICK_REPLY');
  const got = (input.buttons ?? []).filter((b) => b.type === 'QUICK_REPLY');
  if (got.length !== want.length || (input.buttons ?? []).length !== view.buttons.length) {
    return { ok: false, error: `La plantilla tiene ${want.length} botón(es) de respuesta rápida; elige una acción para cada uno.` };
  }
  const actions: string[] = [];
  for (let i = 0; i < want.length; i += 1) {
    if (got[i].index !== want[i].index) return { ok: false, error: 'Los botones no están en el orden de la plantilla. Vuelve a elegirla.' };
    const a = buttonActionDef(got[i].action);
    if (!a) return { ok: false, error: `Elige qué hace el botón «${want[i].text}».` };
    if (!a.entities.includes(entity)) return { ok: false, error: `«${a.label}» no está disponible para este aviso.` };
    actions.push(a.key);
  }
  return { ok: true, value: linkedConfig(view, headerParam, bodyParams, actions) };
}

/** Manual (hooks-3) config → linked, when a usable template with the SAME name + language would
 *  produce exactly the same message. */
export function linkManualTemplate(
  manual: WhatsappTemplate,
  templates: readonly MetaTemplateView[],
  entity: OutboundEntity,
): { ok: true; value: WhatsappTemplate; view: MetaTemplateView } | { ok: false; reason: string } {
  if (manual.source === 'meta') return { ok: false, reason: 'already_linked' };
  const view = templates.find((t) => t.name === manual.name && t.language === manual.language);
  if (!view) return { ok: false, reason: 'no_template' };
  if (!view.usable) return { ok: false, reason: 'not_usable' };
  if (view.parameter_format !== 'POSITIONAL') return { ok: false, reason: 'named_params' };
  if (view.header.kind === 'text' && view.header.variable) return { ok: false, reason: 'header_variable' };
  // Same variables: the manual {{n}} mapping, one for one.
  const vars = view.body.variables.map((v) => v.index);
  if (vars.length !== manual.body_params.length || vars.some((v, i) => v !== String(manual.body_params[i].index))) return { ok: false, reason: 'variables_differ' };
  if (templateTokens(manual.body_text).length !== vars.length) return { ok: false, reason: 'variables_differ' };
  // Every typed payload i was sent at button index i: it must be a quick reply there, and a known action.
  const actions = new Map<number, string>();
  for (let i = 0; i < manual.quick_reply_payloads.length; i += 1) {
    const b = view.buttons[i];
    if (!b || b.type !== 'QUICK_REPLY') return { ok: false, reason: 'buttons_differ' };
    const a = actionForPayload(manual.quick_reply_payloads[i]);
    if (!a || !a.entities.includes(entity)) return { ok: false, reason: 'payload_not_in_registry' };
    actions.set(i, a.key);
  }
  // Quick replies the manual config sent nothing for were already «Sin acción».
  const qr = view.buttons.filter((b) => b.type === 'QUICK_REPLY').map((b) => actions.get(b.index) ?? NO_ACTION);
  const body = manual.body_params.map((p, i) => ({ index: i + 1, field: p.field, fallback: p.fallback }));
  return { ok: true, value: linkedConfig(view, null, body, qr), view };
}
