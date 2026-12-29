import { PRESENTATION_SILENCE_HOURS } from '../agentProfile/core/v2.js';
import type { ContextMessage } from '../handoff/context.js';

type Message = Pick<ContextMessage, 'sender' | 'text'>;
export type NameEvidence = {
  attendee: 'self' | 'other';
  /** Undefined = no declaration. Null = correction or declaration we cannot verify. */
  declared?: string | null;
  /** An attendee label (e.g. «a nombre de …») by itself does not authorize editing the writer. */
  writerDeclaration?: boolean;
};

/** Use the same conversation break as the assistant. Never use a partial message as evidence. */
export function recentMessages(messages: ContextMessage[], now: Date): Message[] {
  let after = now.getTime();
  let from = messages.length;
  while (from > 0) {
    const message = messages[from - 1];
    const at = Date.parse(message.recorded_at);
    if (!Number.isFinite(at) || message.text_truncated || after - at >= PRESENTATION_SILENCE_HOURS * 3_600_000) break;
    from--;
    after = at;
  }
  return messages.slice(from);
}

const clean = (s: string) => s.normalize('NFC').trim().replace(/\s+/gu, ' ');
// Ignore case, accents and extra spaces, but preserve ñ and the original spelling when booking.
const key = (s: string) => clean(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u0301\u0308]/gu, '').normalize('NFC');
const REPLY = /^(?:si+|sipi?|no+|ok(?:ey|ay)?|dale|listo|claro|bueno|perfecto|gracias|hola|buenas?|buenos|confirmo|correcto|vale|porfa|de acuerdo|yo|por)(?: |$)/u;
const WHEN = /^(?:hoy|mañana|pasado|lunes|martes|miercoles|jueves|viernes|sabado|domingo|a las?|en|para)(?: |$)/u;
const REQUEST = /^(?:corte|barba|quiero|reserva|agendame|agenda|con|sin|un|una|nuev[oa]|cliente|disponible|cualquiera|ninguno|otr[oa]|persona|nombre|mis?|tu|su|me|se|tengo|necesito|pued[oe]|puedes|seria|estoy|como|que|primera|de|del|el|la|es|soy)(?: |$)/u;

function possibleName(text: string): string | null {
  const s = clean(text);
  if (s.length > 256 || !/^\p{L}[\p{L}\p{M}’'-]*(?: \p{L}[\p{L}\p{M}’'-]*){0,7}$/u.test(s)) return null;
  const k = key(s);
  return REPLY.test(k) || WHEN.test(k) || REQUEST.test(k) ? null : s;
}

// Never look for arbitrary substrings: "con Ana" names a barber, not the attendee.
function declaration(text: string): string | null {
  const first = text.split(/[,;.!?¡¿\n]| +\+?\d| +(?:con|para|a las|el|y|quiero|necesito|ag[eé]ndame|res[eé]rvame|porfa|por favor|gracias|mi tel[eé]fono|mi n[uú]mero)\b/iu, 1)[0];
  return possibleName(first);
}

const THIRD = /\b(?:para (?:mi (?:hij[oa]|herman[oa]|abuel[oa]|ti[oa]|padre|madre|papa|mama|novi[oa]|espos[oa]|pareja|amig[oa]|prim[oa]|sobrin[oa]|niñ[oa])|un[ao]? (?:amig[oa]|niñ[oa])|alguien (?:mas|distinto)|otr[oa](?: persona)?)|no es para mi|quien (?:va|asiste) es)\b/u;
// A bare reply is meaningful after a name question or in a burst, not after a random greeting.
const ASKED_NAME = /(?:\bnombre\b|como te llamas|como se llama)/u;
const INTRO = /\b(?:mi nombre(?: es)?|me llamo|soy|me dicen|puedes llamarme|corrijo|nombre correcto(?: es)?|a nombre de|nombre|se llama|su nombre es|quien (?:va|asiste) es)\s*[:=]?\s+/giu;

/** Oldest first. Only the customer can supply a name. A question gives context to a short answer. */
export function nameEvidence(history: Message[], current: string[]): NameEvidence {
  let evidence: NameEvidence = { attendee: 'self' };
  let asked = false;
  function read(text: string, burst: boolean) {
    const normal = key(text);
    const answering = asked;
    asked = false;
    if (THIRD.test(normal)) evidence = { attendee: 'other' };
    else if (evidence.attendee === 'other' && /\b(?:es para mi|para mi mismo|a mi nombre)\b/u.test(normal)) {
      evidence = { attendee: 'self' };
    }
    if (/\b(?:no es mi nombre|ese no es|ese nombre esta mal|no soy)\b/u.test(normal)) evidence.declared = null;
    // A grouped «sí» followed by a separate name still answers the pending question.
    if (answering && /^(?:si+|ok|dale|listo|claro|correcto)[.!]*$/u.test(normal)) {
      asked = true;
      return;
    }
    const intro = [...text.matchAll(INTRO)].at(-1);
    if (intro) {
      const label = key(intro[0]);
      if (/\bno(?: es)?$/u.test(key(text.slice(0, intro.index)))) {
        evidence.declared = null;
        return;
      }
      if (label === 'se llama' || label === 'su nombre es') evidence = { attendee: 'other' };
      if (evidence.attendee === 'other' && /^(soy|me llamo|mi nombre|me dicen)/.test(label)) return;
      const tail = text.slice(intro.index! + intro[0].length);
      if (label === 'soy' && /^(?:nuev[oa]|cliente|de |el que|la que)\b/.test(key(tail))) return;
      evidence.declared = declaration(tail);
      evidence.writerDeclaration = evidence.attendee === 'self' && label !== 'a nombre de' && label !== 'nombre';
    } else if (answering || burst) {
      const reply = text.replace(/^(?:es |sí, |si, )/iu, '');
      const name = answering ? declaration(reply) : possibleName(reply.replace(/[.!]+$/u, ''));
      if (name) {
        evidence.declared = name;
        evidence.writerDeclaration = evidence.attendee === 'self' && answering;
      }
    }
  }
  for (const m of history) {
    if (m.sender === 'user') read(m.text, false);
    else {
      asked = ASKED_NAME.test(key(m.text)) && m.text.includes('?');
      if (asked && /(?:beneficiario|otra persona|para quien|nombre de la persona que va a asistir)/u.test(key(m.text))) {
        evidence = { attendee: 'other' };
      }
    }
  }
  for (const text of current) read(text, current.length > 1);
  return evidence;
}

export function verifiedName(candidate: unknown, evidence: NameEvidence, prior: string | null, thirdParty: boolean): string | null {
  if (typeof candidate !== 'string' || !possibleName(candidate)) return null;
  if (thirdParty && evidence.attendee !== 'other' && evidence.writerDeclaration !== false) return null;
  const source = evidence.declared === undefined && !thirdParty && evidence.attendee === 'self' ? prior : evidence.declared;
  if (!source || !possibleName(source) || key(candidate) !== key(source)) return null;
  return clean(source);
}
