import { BARBERIA_V1 } from './packs/barberia.js';
import type { ProfilePayload } from './schema.js';
import { DEFAULT_STEPS_BARBERIA } from './steps.js';

/**
 * saas-3.4c — the configuration of MAI's TEST client in staging (operator decision, 2026-12-11: its
 * own test data, not Gallery's). Built against core@1 + barberia@1 like Gallery v1, so the prompt has
 * the same structure and rules; only the business's own values differ, and every one of them is
 * fictional and says so. Published in staging by `npm run saas:engine-test-client`
 * (src/saas/engineTestClient.ts), never in production.
 *
 * The example staff names are the two test barbers that script creates.
 */
export const TEST_CLIENT_STAFF = ['Tomás', 'Andrés'] as const;

export const TEST_CLIENT_V1_PAYLOAD: ProfilePayload = Object.freeze({
  schema_version: 1,
  vertical: 'barberia',
  assistant_name: 'Mai',
  greeting: '¡Hola! Soy Mai, de la barbería de prueba de MAI. ¿En qué te puedo ayudar?',
  address_form: 'tu',
  emoji_policy: 'despedida_tras_reserva',
  steps: DEFAULT_STEPS_BARBERIA.map((s) => ({ ...s })),
  escalation_reasons_enabled: [...BARBERIA_V1.escalationReasons],
  about: {
    cancelacion: 'Se puede cancelar o cambiar la cita sin costo hasta 2 horas antes.',
    abono: null,
    parqueadero: null,
    llegadas_tarde: null,
    sin_cita: null,
    ninos: null,
    concepto: 'Barbería de prueba de MAI: sirve para probar el asistente en staging. No es un negocio real y las citas no se atienden.',
    enlaces: [],
    otros: [
      { tema: 'Servicio a domicilio', respuesta: 'No lo agenda el asistente: pasa la conversación a una persona del equipo.' },
    ],
  },
  legacy_overrides: {
    slogan: 'la barbería de prueba de MAI',
    ciudad: 'Bogotá',
    direccion_sede: 'Calle de Prueba #1-23, Bogotá (dirección ficticia)',
    ejemplos_profesionales: [...TEST_CLIENT_STAFF],
    ejemplo_profesional_herramienta: TEST_CLIENT_STAFF[0],
  },
}) as ProfilePayload;

/** The test services: name, minutes, price (COP). Fictional. */
export const TEST_CLIENT_SERVICES: ReadonlyArray<{ name: string; durationMin: number; price: number }> = Object.freeze([
  { name: 'Corte clásico', durationMin: 45, price: 35000 },
  { name: 'Arreglo de barba', durationMin: 30, price: 25000 },
  { name: 'Corte + barba', durationMin: 75, price: 55000 },
]);

/**
 * saas-3.6 — the test client moves to core@2 + barberia@2 (operator decision, 2026-12-13); Gallery v1
 * stays on core@1. Same values as v1, with the two options core@2 adds stated explicitly (operator
 * 2026-12-14): address form «siempre tú», and no confirmation before booking or rescheduling.
 */
export const TEST_CLIENT_VERSIONS = Object.freeze({ core: 'core@2', pack: 'barberia@2' });
export const TEST_CLIENT_V2_PAYLOAD: ProfilePayload = Object.freeze({ ...TEST_CLIENT_V1_PAYLOAD, address_form: 'tu', confirm_before_booking: false }) as ProfilePayload;
