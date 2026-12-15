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
