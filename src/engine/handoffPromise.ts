/**
 * saas-3.6 — «A PROMISE MUST MATCH AN ACTION». Does the bot's reply tell the customer that their case
 * is being passed to a person (or that a person will write, attend, confirm)? When it does and the
 * turn did not escalate, the engine escalates for it (src/engine/engineAgent.ts), or raises an alert
 * when it cannot — the customer must never wait for a person nobody told.
 *
 * Statements only: a question («¿quieres que te pase con alguien?»), an offer («puedo pedirle al
 * equipo…», «si prefieres…») or a negation («no pude pasar tu caso») is not a promise. Pure, no I/O.
 * Found in the 3.5 evaluation (E13:P1, run 1): «Te paso el caso para que te ayuden.» with no escalation.
 */

const fold = (t: string) => t.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

const PERSON = String.raw`(?:una persona|alguien|el equipo|nuestro equipo|un asesor|una asesora|un companero|una companera|un humano|el encargado|la encargada|el personal)`;
const OBJ = String.raw`(?:te|le|lo|la|los|las)`;
const PASS_VERB = String.raw`(?:paso|pase|pasare|pasamos|pasaremos|estoy pasando|voy a pasar|vamos a pasar|comunico|comunique|comunicare|voy a comunicar|transfiero|transferi|transferire|voy a transferir|conecto|conecte|conectare|voy a conectar|derivo|derive|derivare|voy a derivar|remito|remiti)`;
const CASE_VERB = String.raw`(?:paso|pase|pasare|pasamos|voy a pasar|vamos a pasar|dejo|deje|escalo|escale|voy a escalar|remito|remiti|envio|envie|traslado|traslade|derivo|derive)`;
const CASE = String.raw`(?:tu|su|el|este|esta|la)\s+(?:caso|solicitud|consulta|mensaje|pregunta|reclamo|queja|peticion|pedido|conversacion|chat)`;
const SOMEONE = String.raw`(?:una persona|alguien|un asesor|una asesora|un companero|una companera|un humano|el encargado|la encargada)`;
const TEAM_ACT = String.raw`(?:escribir|escribira|escribe|contactar|contactara|contacta|responder|respondera|responde|confirmar|confirmara|confirma|continuar|continuara|continua|comunicar|comunicara)`;
const ACT = String.raw`(?:escribir|escribira|escribe|contactar|contactara|contacta|atender|atendera|atiende|responder|respondera|responde|ayudar|ayudara|ayuda|confirmar|confirmara|confirma|continuar|continuara|continua|comunicar|comunicara|seguir|seguira|sigue)`;

const PROMISES: readonly RegExp[] = [
  // «te paso con una persona», «le comunico con el equipo»
  new RegExp(String.raw`\b${OBJ}\s+${PASS_VERB}\s+(?:\w+\s+){0,3}?(?:con|a)\s+${PERSON}`),
  // «te paso el caso», «le pasé tu solicitud al equipo»
  new RegExp(String.raw`\b(?:${OBJ}\s+)?${CASE_VERB}\s+${CASE}\b`),
  // «una persona del equipo te va a escribir» (any act: escribir, atender, ayudar…)
  new RegExp(String.raw`\b${SOMEONE}(?:\s+del equipo)?\s+(?:${OBJ}\s+)?(?:lo\s+)?(?:va a |van a |podra |)${ACT}\b`),
  // «el equipo te confirma» (only acts a person does after a handoff: «el equipo te atenderá» is the visit)
  new RegExp(String.raw`\b(?:el|nuestro) equipo\s+(?:${OBJ}\s+)?(?:lo\s+)?(?:va a |van a |podra |)${TEAM_ACT}\b`),
];

/** An offer, a condition or a negation: the sentence promises nothing. */
const NOT_A_PROMISE = /\b(?:no|puedo|podria|podemos|podriamos|quieres|quiere|prefieres|prefiere|deseas|desea|gustaria|si)\b/;

/** The sentences of the reply that are statements (questions dropped). */
function statements(text: string): string[] {
  return fold(text)
    .split(/(?<=[.!?\n])/u)
    .map((s) => s.trim().replace(/^(?:si|claro|listo|perfecto|entiendo|vale|ok)\b[,!.]?\s*/u, ''))
    .filter((s) => s && !s.includes('¿') && !s.endsWith('?'));
}

export function promisesHandoff(text: string): boolean {
  return statements(text).some((s) => !NOT_A_PROMISE.test(s) && PROMISES.some((re) => re.test(s)));
}
