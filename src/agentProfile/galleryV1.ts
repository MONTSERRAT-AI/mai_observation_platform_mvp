import { BARBERIA_V1 } from './packs/barberia.js';
import type { ProfilePayload } from './schema.js';
import { DEFAULT_STEPS_BARBERIA } from './steps.js';

/**
 * saas-3.3 — «Gallery v1»: Gallery's first configuration. Built against core@1 + barberia@1, it makes
 * the assembled prompt reproduce what Gallery's n8n bot reads today (the golden test proves it).
 * Nothing is improved or rewritten; the prompt contradictions of decision D6 wait for version 2.
 *
 *  - Personality: the values in today's prompt (Nick, the greeting, «tú», the 😊 only after booking,
 *    today's step order).
 *  - «Sobre el negocio»: the knowledge base is removed by decision; its few real facts come here
 *    (concept, motto, Instagram, the single site), taken from the fragments the knowledge-base tool
 *    returned in production. Every other topic of that document was an unfilled «[CONFIRMAR]», so it
 *    stays empty and the bot keeps saying the team confirms it, as today. Home service escalates.
 *  - Legacy texts: the fixed texts of today with no data behind them (see schema.ts).
 */
export const GALLERY_V1_PAYLOAD: ProfilePayload = Object.freeze({
  schema_version: 1,
  vertical: 'barberia',
  assistant_name: 'Nick',
  greeting: '¡Hola! Soy Nick, de Gallery. ¿En qué te puedo ayudar?',
  address_form: 'tu',
  emoji_policy: 'despedida_tras_reserva',
  steps: DEFAULT_STEPS_BARBERIA.map((s) => ({ ...s })),
  escalation_reasons_enabled: [...BARBERIA_V1.escalationReasons],
  about: {
    cancelacion: null,
    abono: null,
    parqueadero: null,
    llegadas_tarde: null,
    sin_cita: null,
    ninos: null,
    concepto:
      'Gallery es una barbería en Bogotá concebida como una galería de arte: el corte de cabello y el arreglo de barba son una expresión de arte y creatividad, y cada cliente es tratado como un creador. El lema de la marca es «La casa de los creadores».',
    enlaces: [{ etiqueta: 'Instagram', url: 'https://www.instagram.com/thisisgallery_/' }],
    otros: [
      { tema: 'Sedes', respuesta: 'Una única sede, en la Calle 77a #13-19, barrio El Espartillal, Chapinero, Bogotá.' },
      { tema: 'Servicio a domicilio', respuesta: 'No lo agenda el asistente: pasa la conversación a una persona del equipo.' },
    ],
  },
  legacy_overrides: {
    slogan: 'La casa de los creadores',
    ciudad: 'Bogotá',
    direccion_sede: 'Calle 77a #13-19, El Espartillal, Chapinero, Bogotá',
    ejemplos_profesionales: ['Falla', 'Fede'],
    ejemplo_profesional_herramienta: 'Padre G',
  },
}) as ProfilePayload;
