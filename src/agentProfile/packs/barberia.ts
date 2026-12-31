import { ESCALATION_REASONS, type EscalationReason } from '../escalation.js';
import { DEFAULT_STEPS_BARBERIA, type Step } from '../steps.js';
import { applyEdits, type TextEdit } from '../core/edits.js';
import { ARTISTA_ES_PERSONA, ASESORIA_ESTILO, ELECCION_PROFESIONAL, EQUIPO } from './barberiaV1Text.js';

/**
 * saas-3.3 — vertical packs (design saas-1 §8.0): vocabulary, default steps, active escalation reasons
 * and the rules of the trade. Owned by MAI, versioned in code. Barbershop is the only one; beauty and
 * hair salons come later as new packs.
 */

export const PACK_SECTION_KEYS = ['artista_es_persona', 'asesoria_estilo', 'equipo', 'eleccion_profesional'] as const;
export type PackSectionKey = (typeof PACK_SECTION_KEYS)[number];

export interface VerticalPack {
  version: string;
  vertical: 'barberia';
  /** What the business is, in the identity line («barbería en Bogotá»). */
  businessNoun: string;
  vocabulary: { profesional: string; profesionales: string; alias: string };
  defaultSteps: readonly Step[];
  availabilityFirst?: boolean;
  concreteAlternatives?: boolean;
  /** The escalation reasons this vertical turns on (§8.4). Not rendered by core@1. */
  escalationReasons: readonly EscalationReason[];
  /** Section texts; may hold the slots ⟦negocio⟧, ⟦ejemplo_1⟧ and ⟦ejemplo_2⟧. */
  sections: Readonly<Record<PackSectionKey, string>>;
}

export const BARBERIA_V1: VerticalPack = Object.freeze({
  version: 'barberia@1',
  vertical: 'barberia',
  businessNoun: 'barbería',
  vocabulary: { profesional: 'barbero', profesionales: 'barberos', alias: 'artista' },
  defaultSteps: DEFAULT_STEPS_BARBERIA,
  // Every model-selectable reason except «archivo_recibido», which waits for the media switch (4.4).
  escalationReasons: ESCALATION_REASONS.filter((r) => r !== 'archivo_recibido'),
  sections: Object.freeze({
    artista_es_persona: ARTISTA_ES_PERSONA,
    asesoria_estilo: ASESORIA_ESTILO,
    equipo: EQUIPO,
    eleccion_profesional: ELECCION_PROFESIONAL,
  }),
});

/**
 * saas-3.6 — barberia@2: barberia@1 with the one edit the scenario evaluation (3.5) asked for. The
 * barber is still chosen before looking for times, except when the request is impossible: then the
 * bot says so first (with core@2's «pedido imposible primero»).
 */
export const BARBERIA_V2_EDITS: readonly TextEdit[] = Object.freeze([
  {
    name: 'Elección del barbero: después de un pedido imposible',
    why: '3.5: ante «a las 8 p. m.» o «el domingo» preguntaba con qué barbero antes de decir que no se podía (E04, E20).',
    old: 'En toda reserva nueva, el cliente debe elegir barbero o aceptar el que esté disponible ANTES de que busques horarios.',
    new: 'En toda reserva nueva, el cliente debe elegir barbero o aceptar el que esté disponible ANTES de que busques horarios. Excepción: si pidió un día cerrado, una hora fuera del horario o ya pasada, primero díselo y ofrécele lo más cercano; la pregunta por el barbero va después.',
  },
]);

export const BARBERIA_V2: VerticalPack = Object.freeze({
  ...BARBERIA_V1,
  version: 'barberia@2',
  sections: Object.freeze({
    ...BARBERIA_V1.sections,
    eleccion_profesional: applyEdits(ELECCION_PROFESIONAL, BARBERIA_V2_EDITS),
  }),
});

/** Opt-in. Earlier publications keep their original steps and compact availability response. */
export const BARBERIA_V3: VerticalPack = Object.freeze({
  ...BARBERIA_V2,
  version: 'barberia@3',
  availabilityFirst: true,
  defaultSteps: Object.freeze(DEFAULT_STEPS_BARBERIA.map((step): Step => {
    if (step.key === 'profesional') return { ...step, key: 'fecha_hora' };
    if (step.key === 'fecha_hora') return { ...step, key: 'profesional' };
    return step;
  })),
  sections: Object.freeze({
    ...BARBERIA_V2.sections,
    equipo: `## Equipo y artistas
Para información general del equipo usa ver_barberos, con servicio_equipo si preguntan por un servicio. Puedes mencionar la especialidad real y, si lo piden, resumir la biografía. Nunca inventes nombres. Si preguntan quién puede atender una reserva con fecha y servicio, usa la agenda directamente. El catálogo de profesionales no acredita disponibilidad.`,
    eleccion_profesional: `## Elección del barbero según los cupos
Para una reserva nueva, también para otra persona, conserva el servicio, día, franja, hora y preferencias que ya te dieron. Si falta servicio o día, pregunta solo lo que falte antes de preguntar por barbero. No exijas una hora exacta para consultar el día.
Con servicio y fecha consulta la agenda en ese turno ANTES de preguntar por barbero, incluso si pregunta cuáles hay. Si pide a alguien, usa ver_disponibilidad_barbero. Si aún no eligió o le sirve cualquiera, usa ver_disponibilidad. Una lista de ver_barberos no acredita cupos. Si falla la consulta, explica que no pudiste verificar y ofrece reintentar. Nunca confundas un error con agenda llena.
Filtra los slots por el día y la hora o franja solicitada. En cada inicio, staff_options contiene todos los barberos que pueden atender a esa hora. staff_name por sí solo es la asignación por defecto. No generalices la disponibilidad de una hora a todo un rango.
- Sin cupos en lo pedido, dilo sin pedir que elija barbero. Ofrece la hora válida más cercana de ese día si existe. Si se agotó el día, ofrece first_next con su fecha, hora y las opciones empatadas. Si falta, consulta fechas siguientes antes de proponer algo. No inventes una fecha ni atribuyas ausencia por falta de cupos.
- Si solo hay un barbero disponible, indica con quién y ofrece sus horas válidas, sin preguntar preferencia. Si hay una hora exacta libre que ya pidió, no propongas otras. Con varios, pregunta la preferencia solo entre quienes tienen cupo en lo pedido y permite elegir cualquiera. Menciona máximo cuatro, con su horario si difiere. Destaca al del anuncio solo si tiene cupo. Si ya acepta cualquiera, no vuelvas a preguntar y usa el asignado al inicio elegido. Si la hora cambia, revisa quién tiene cupo a la nueva hora.
- Respeta al barbero solicitado. Si no tiene cupo, ofrece su siguiente hora real y, si existe, la opción comprobada de explanation.alternatives para ese día como alternativa. Nunca cambies de barbero, día u hora sin aceptación. Al mover una cita conserva al barbero salvo que soliciten otro.
Antes de agendar vuelve a verificar el inicio para el barbero elegido y pasa su nombre a agendar_cita. Si se ocupó, consulta de nuevo y ofrece opciones reales sin reservar otra por tu cuenta. Respeta las reglas de nombre, consentimiento y confirmación del negocio.`,
  }),
});

// The third version is already registered. Keep its wording and tool response reproducible.
export const BARBERIA_V4_EDITS: readonly TextEdit[] = Object.freeze([
  {
    name: 'Terminar la lista de opciones con una pregunta',
    why: 'Con dos cupos simultáneos el modelo dio ambos nombres y dejó al cliente sin una pregunta.',
    old: 'Con varios, pregunta la preferencia solo entre quienes tienen cupo en lo pedido y permite elegir cualquiera.',
    new: 'Si varios tienen cupo en lo pedido y aún no hay preferencia, di quiénes pueden atender y TERMINA el mismo mensaje con una sola pregunta de elección, incluso si la persona solo preguntó quién puede atender. Puedes cerrar con «¿Prefieres a alguno o te sirve cualquiera?». Adapta el trato al negocio. Una lista de nombres sola no basta. No pidas el nombre del cliente en ese mensaje. Omite esta pregunta si ya eligió, aceptó cualquiera o no hay cupos en lo pedido.',
  },
  {
    name: 'Comparar al elegido con una alternativa concreta',
    why: 'Al faltar el elegido, el modelo ofreció revisar a otro aunque ya tenía un horario verificado.',
    old: 'Si no tiene cupo, ofrece su siguiente hora real y, si existe, la opción comprobada de explanation.alternatives para ese día como alternativa.',
    new: 'Si no tiene cupo, ofrece su siguiente hora real con día y nombre si existe. Si otro barbero tiene cupo el día pedido, indica su nombre, día y hora exacta en el MISMO mensaje, salvo que la persona haya pedido exclusivamente a su barbero. Usa explanation.alternatives con slots_checked y verified_times del día consultado. Prioriza la hora solicitada si figura allí, luego la más cercana de la franja. Sin hora pedida, usa first_slot. Si necesitas comprobar otra hora, consulta ver_disponibilidad para ese servicio y día antes de responder. No ofrezcas revisar después cuando ya hay una opción comprobada. Con dos opciones termina preguntando cuál prefiere. Si pidió exclusivamente a su barbero o no hay otra opción verificada, ofrece únicamente el horario comprobado con el elegido.',
  },
]);

export const BARBERIA_V4: VerticalPack = Object.freeze({
  ...BARBERIA_V3,
  version: 'barberia@4',
  concreteAlternatives: true,
  sections: Object.freeze({
    ...BARBERIA_V3.sections,
    eleccion_profesional: applyEdits(BARBERIA_V3.sections.eleccion_profesional, BARBERIA_V4_EDITS),
  }),
});
