import type { ContextMessage } from '../handoff/context.js';
import { normalizeName } from '../scheduling/nameMatch.js';

export interface ServiceRequest {
  history: Pick<ContextMessage, 'sender' | 'text'>[];
  current: string;
  reminderChange: boolean;
}

export type Service = { name: string; duration_min: number; price_label: string | null };

const messageLimit = 4096; // Same limit as the WhatsApp sender.
const question = '¿Qué servicio quieres reservar?';

export function serviceMenu(services: Service[], reply = '', page = 1): string {
  if (!services.length) return 'No pude verificar los servicios de esta sede. ¿Quieres que lo intente de nuevo?';
  const lines = services.map(s => '* ' + s.name.replace(/\s+/gu, ' ').trim()
    + ' | ' + s.duration_min + ' min | ' + (s.price_label ?? 'Precio por confirmar'));
  // Keep a greeting or introduction, without retaining the model's list.
  const greeting = reply.match(/^(?:¡?hola\b|buen(?:os días|as tardes|as noches)\b)[^¿?\n]*?(?=¿)/iu)?.[0].trim();
  const intro = greeting && !/\b(tenemos|ofrecemos|servicios|precios)\b|\$/iu.test(greeting) ? [greeting, ''] : [];
  const menu = ['Tenemos:', ...lines, '', question].join('\n');
  const greeted = [...intro, menu].join('\n');
  if (greeted.length <= messageLimit) return greeted;
  if (menu.length <= messageLimit) return menu;

  // One reply per turn. Never cut a row or silently drop the rest of a long catalog.
  const pages: string[] = [];
  let body = 'Tenemos:';
  for (const line of lines) {
    const next = pages.length + 2;
    const footer = '\n\nPara ver más, escribe «Servicios página ' + next + '».\n' + question;
    if ((body + '\n' + line + footer).length > messageLimit) {
      pages.push(body + footer);
      body = 'Servicios (página ' + next + '):';
    }
    body += '\n' + line;
  }
  pages.push(body + '\n\n' + question);
  return pages[page - 1] ?? pages[0];
}

const words = (s: string) => normalizeName(s).replace(/\+/g, ' y ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const contains = (s: string, term: string) => !!term && (' ' + s + ' ').includes(' ' + term + ' ');

export function requestedServicePage(text: string): number | undefined {
  const match = /^servicios pagina ([1-9]\d{0,5})$/.exec(words(text));
  return match ? Number(match[1]) : undefined;
}

export function asksForMenu(text: string): boolean {
  const value = words(text);
  return requestedServicePage(value) !== undefined
    || /^(?:servicios|precios|ver servicios)$/.test(value)
    || /\b(?:menu|catalogo|lista de (?:servicios|precios)|todos los servicios|que servicios (?:hay|ofrecen|tienen|manejan)|cuales (?:son )?(?:sus |los )?servicios)\b/.test(value);
}

// A simple service question can come from the model without any tool call.
// Preserve unrelated answers (e.g. price of one specific service, a cancellation or a complaint).
export function offersServices(text: string, catalog: Service[] = []): boolean {
  const value = words(text);
  if (text.split('\n').filter(line => /\|\s*\d+\s*min\s*\|/iu.test(line)).length >= 2) return true;
  if (/^(?:tenemos|ofrecemos|contamos con|manejamos|puedes elegir)\b/.test(value)
      && catalog.some(item => contains(value, words(item.name)))) return true;
  return /^(?:para )?(?:que|cual) servicio$/.test(value)
    || /\b(?:que|cual) (?:de estos )?servicio (?:quieres|quiere|deseas|desea|prefieres|prefiere|te gustaria|le gustaria|te interesa|le interesa|buscas|necesitas)\b/.test(value)
    || /\bque (?:te |se )?(?:quieres|quiere|deseas|desea|gustaria) (?:hacer|hacerte|realizarte)\b/.test(value)
    || /\b(?:tenemos|ofrecemos|contamos con|manejamos)\b.*\b(?:servicios|corte y barba|corte barba)\b/.test(value);
}

const MOVE = /\b(?:reagend\w*|reprogram\w*|mover|cambiar|cambiame|aplazar)\b/;
const RESET = /\b(?:otra cita|otra reserva|otra vez|nueva cita|nueva reserva|otro servicio|lo de siempre|para otra persona|desde cero|olvidalo|cancel\w*|anular)\b/;
const DONE = /\b(?:agende|reserve|agendad[ao]|reservad[ao]|confirmad[ao]|cancelad[ao]|reprogramad[ao])\b/;
const INFO = /\b(?:precio|cuanto cuesta|cuanto vale|incluye|diferencia|cuanto dura|cuanto sale)\b/;
const REJECT = /\b(?:no quiero|no pedi|no (?:he|te he) pedido|no dije|no era|no es|no me hagas|no necesito|no te pedi|no solicite|no me interesa|ya no|en vez de|en lugar de|ese no|no ese|no se cual)\b/;

function phrases(names: string[]) {
  const all = names.map(name => ({ name, key: words(name) })).filter(s => s.key);
  // Only infer a short form if there is one standalone option. Never map
  // a single component to a combo, even if the combo is the only service.
  for (const term of ['corte', 'barba']) {
    const single = all.filter(s => contains(s.key, term) && !/\b(?:y|con)\b/.test(s.key)
      && !contains(s.key, term === 'corte' ? 'barba' : 'corte'));
    if (single.length === 1 && /^(?:corte (?:clasico|de cabello|de pelo)|arreglo de barba)$/.test(single[0].key)) {
      all.push({ name: single[0].name, key: term });
    }
  }
  return all;
}

export type ServiceChoice = { kind: 'chosen'; name: string } | { kind: 'move' | 'missing' };

/** Only the customer supplies a selection. Recent history is already cut at
 * long silences and truncated messages. A bot's menu is never consent. */
export function serviceChoice(request: ServiceRequest, names: string[]): ServiceChoice {
  if (request.reminderChange) return { kind: 'move' };
  const options = phrases(names);
  const missing = { kind: 'missing' } as const;
  let result: ServiceChoice = missing;
  function read(text: string) {
    const value = words(text);
    if (RESET.test(value) || /^(?:hola|buenas|buenos dias|buenas tardes|buenas noches)\b/.test(value)
        || /\b(?:quiero|necesito|busco|quisiera) (?:agendar |reservar )?una cita\b/.test(value)) result = missing;
    if (MOVE.test(value)) result = { kind: 'move' };
    const cancelOnly = /\b(?:cancel\w*|anular)\b/.test(value) && !/\b(?:agendame|reservame|reservar|agendar)\b/.test(value);
    if (cancelOnly || value === 'no' || REJECT.test(value) || INFO.test(value) || asksForMenu(value)
        || /\b(?:no se que|no lo quiero|cambiar (?:de |el )?servicio)\b/.test(value)) {
      result = missing;
      return;
    }
    const hits = options.filter(s => contains(value, s.key));
    // A longer catalog phrase consumes its own components, not a separate alternative.
    const matches = hits.filter(s => !hits.some(other => other.key !== s.key && contains(other.key, s.key)));
    if (!matches.length) {
      if (/\b(?:corte|barba)\b/.test(value)) result = missing;
      return;
    }
    const match = matches[0];
    // e.g. «corte no» and «no, barba» are unsafe to treat as an affirmative selection.
    if (contains(value, match.key + ' no') || contains(value, 'no ' + match.key)) {
      result = missing;
      return;
    }
    if (matches.length !== 1 || /\b(?:o|versus|sin)\b/.test(value)
        || ['corte', 'barba'].some(k => contains(value, k) && !contains(words(match.name), k))) {
      result = missing;
      return;
    }
    result = { kind: 'chosen', name: match.name };
  }
  for (const m of request.history) {
    if (m.sender === 'user') read(m.text);
    else if (m.sender !== 'bot' || DONE.test(words(m.text)) || offersServices(m.text)) result = missing;
  }
  for (const line of request.current.split('\n')) read(line);
  return result;
}
