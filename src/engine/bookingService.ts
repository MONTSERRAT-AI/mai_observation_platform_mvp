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
      && catalog.some(item => contains(value, words(item.name)))) return !offeredService(text, catalog);
  return menuLanguage(value);
}

function menuLanguage(value: string): boolean {
  return /^(?:para )?(?:que|cual) servicio$/.test(value)
    || /\b(?:que|cual) (?:de estos )?servicio (?:quieres|quiere|deseas|desea|prefieres|prefiere|te gustaria|le gustaria|te interesa|le interesa|buscas|necesitas)\b/.test(value)
    || /\bque (?:te |se )?(?:quieres|quiere|deseas|desea|gustaria) (?:hacer|hacerte|realizarte)\b/.test(value)
    || /\b(?:tenemos|ofrecemos|contamos con|manejamos)\b.*\b(?:servicios|corte y barba|corte barba)\b/.test(value);
}

const MOVE = /\b(?:reagend\w*|reprogram\w*|mover|cambiar|cambiame|aplazar)\b/;
const RESET = /\b(?:otra cita|otra reserva|otra vez|nueva cita|nueva reserva|otro servicio|lo de siempre|para otra persona|desde cero|olvidalo|cancel\w*|anular)\b/;
const DONE = /\b(?:agende|reserve|agendad[ao]|reservad[ao]|confirmad[ao]|cancele|cancelad[ao]|reprograme|reprogramad[ao])\b/;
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

type Offer = 'availability' | 'rebook';
export type ServiceChoice =
  | { kind: 'chosen'; name: string; offer?: Offer; justAccepted?: boolean }
  | { kind: 'move' | 'missing' };

export function bookingDayQuestion(name: string): string {
  return '¿Para qué día quieres reservar ' + name + '?';
}

export function rebookingQuestion(name: string): string {
  return '¿Te gustaría reagendar tu ' + name + ' para otro momento?';
}

export function rebookingService(text: string): string | undefined {
  return /^Listo, cancelé tu cita del [^¿?]+\.\s+¿Te gustaría reagendar tu ([^\n¿?]+) para otro momento\?$/u.exec(text)?.[1];
}

// The service can be in the description rather than the question. A price
// inquiry, a menu, or a question about a different topic is not an offer.
function availabilityQuestion(text: string): boolean {
  const q = /^[^?¿]*¿([^?¿]+)\?\s*$/u.exec(text)?.[1];
  if (!q || !text.includes('$') || !/\d+\s*min(?:utos?)?\b/iu.test(text)) return false;
  const question = words(q);
  return /\b(?:disponibilidad|horarios?|cupos?|espacios?|horas? libres)\b/.test(question)
    && /\b(?:revis\w*|mir\w*|busc\w*|consult\w*|muestre|muestro|mostr\w*|ver)\b/.test(question)
    && !/\b(?:no|o|cancel\w*|cambi\w*|reprogram\w*|otro servicio)\b/.test(question);
}

const affirmative = /^(?:si+|sip|dale|listo|bueno|claro|vale|ok(?:ey|ay)?|perfecto|deuna|hagale|ese|esa|porfa)$/;
const qualifier = /^(?:gracias|senor|quiero|para|el|a|las?|por|en|de|este|esta|hoy|manana|pasado|lunes|martes|miercoles|jueves|viernes|sabado|domingo|tarde|noche|mediodia|am|pm|\d{1,4})$/;

export function acceptsOffer(text: string, rebook = false): boolean {
  if (text.length > 140 || /[¿?👎❌✋🚫]/u.test(text)) return false;
  const response = words(text.replace(/👍|✅|👌/gu, ' si '));
  const tokens = (rebook ? response.replace(/^(?:(?:si+ |dale )?(?:quiero )?reagendar|reagendemos)\b/, 'si') : response)
    .replace(/\b([ap]) m\b/g, '$1m').replace(/\bpor favor\b/g, 'porfa').replace(/\bde una\b/g, 'deuna').split(' ');
  // A short yes may include a date. Never accept a different request or a qualification.
  return affirmative.test(tokens[0]) && tokens.every(t => affirmative.test(t) || qualifier.test(t));
}

export function acceptedOffer(request: ServiceRequest): 'now' | 'earlier' | undefined {
  if (request.reminderChange) return;
  const { history, current } = request;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.sender === 'user') continue;
    if (m.sender !== 'bot') return;
    const rebook = !!rebookingService(m.text);
    if (rebook || availabilityQuestion(m.text)) {
      const next = history[i + 1];
      if (!next && acceptsOffer(current, rebook)) return 'now';
      if (next?.sender === 'user' && acceptsOffer(next.text, rebook)) return 'earlier';
      return;
    }
    if (DONE.test(words(m.text)) || offersServices(m.text)) return;
  }
}

function offeredService(text: string, catalog: Service[]): { name: string; offer: Offer } | undefined {
  const rebook = rebookingService(text);
  if (rebook) {
    const matches = catalog.filter(s => words(s.name) === words(rebook));
    return matches.length === 1 ? { name: matches[0].name, offer: 'rebook' } : undefined;
  }
  if (!availabilityQuestion(text)) return;
  const value = words(text);
  if (menuLanguage(value)) return;
  const hits = catalog.filter(s => contains(value, words(s.name)));
  const matches = hits.filter(s => !hits.some(t => words(t.name) !== words(s.name) && contains(words(t.name), words(s.name))));
  if (matches.length !== 1) return;
  const s = matches[0];
  // A second alternative (including a shorter version of a combo) is ambiguous.
  const rest = (' ' + value + ' ').replaceAll(' ' + words(s.name) + ' ', ' ');
  if (/\b(?:o|versus|otro servicio)\b/.test(value) || hits.some(t => contains(rest, words(t.name)))
      || /\b(?:corte|barba)\b/.test(rest)) return;
  // Require the current price and duration of this site's exact service.
  const prices = text.match(/\$\s*[\d.,]*\d/g) ?? [];
  const durations = [...text.matchAll(/(\d+)\s*min(?:utos?)?\b/giu)];
  if (prices.length !== 1 || prices[0].replace(/\s/g, '') !== s.price_label ||
      durations.length !== 1 || Number(durations[0][1]) !== s.duration_min) return;
  return { name: s.name, offer: 'availability' };
}

/** Only the customer supplies a selection. Recent history is already cut at
 * long silences and truncated messages. A bot's menu is never consent. */
export function serviceChoice(request: ServiceRequest, names: string[], catalog: Service[] = []): ServiceChoice {
  if (request.reminderChange) return { kind: 'move' };
  const options = phrases(names);
  const missing = { kind: 'missing' } as const;
  let result: ServiceChoice = missing;
  let pending: ReturnType<typeof offeredService>;
  function read(text: string, current = false) {
    const offer = pending;
    pending = undefined;
    if (offer && acceptsOffer(text, offer.offer === 'rebook')) {
      result = { kind: 'chosen', ...offer, justAccepted: current };
      return;
    }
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
    if (result.kind !== 'chosen' || result.name !== match.name) result = { kind: 'chosen', name: match.name };
  }
  for (const m of request.history) {
    if (m.sender === 'user') read(m.text);
    else {
      pending = m.sender === 'bot' && catalog.length ? offeredService(m.text, catalog) : undefined;
      if (pending || availabilityQuestion(m.text) || m.sender !== 'bot' || DONE.test(words(m.text)) || offersServices(m.text)) result = missing;
    }
  }
  if (pending && acceptsOffer(request.current, pending.offer === 'rebook')) read(request.current, true);
  else {
    pending = undefined;
    for (const line of request.current.split('\n')) read(line, true);
  }
  return result;
}
