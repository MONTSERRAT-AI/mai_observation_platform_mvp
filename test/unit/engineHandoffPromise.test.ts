import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { promisesHandoff } from '../../src/engine/handoffPromise.js';
import { DEFAULT_HANDOFF_NOTICE_TU } from '../../src/agentProfile/core/v1.js';

/** saas-3.6 — «a promise must match an action»: which replies say a person continues. Synthetic texts. */

test('promises: the 3.5 evaluation case (E13:P1) and the usual ways of saying it', () => {
  for (const t of [
    '¡Hola! El servicio a domicilio lo gestiona directamente una persona del equipo. Te paso el caso para que te ayuden.',
    DEFAULT_HANDOFF_NOTICE_TU,
    'Sí, te paso con una persona del equipo.',
    'Entiendo tu molestia. Una persona del equipo te va a escribir.',
    'Listo, el equipo te confirma por aquí.',
    'Voy a pasar tu solicitud al equipo.',
    'Te comunico con un asesor.',
  ]) assert.equal(promisesHandoff(t), true, t);
});

test('not promises: offers, questions, negations and ordinary answers', () => {
  for (const t of [
    'El catálogo no especifica si el arreglo de barba incluye perfilado. Puedo pedirle al equipo que te lo confirme, o si quieres puedo agendarte el arreglo de barba.',
    '¿Quieres que te pase con una persona del equipo?',
    'No pude pasar tu caso al equipo en este momento.',
    'Si prefieres, te paso con alguien.',
    'Te paso los horarios: 9:00 a. m. y 10:00 a. m.',
    'Tomás te atiende el jueves a las 4:00 p. m.',
    'El equipo de barberos atiende de lunes a sábado.',
    'Te esperamos el jueves. El equipo te atenderá con gusto.',
    'Listo, quedó agendada tu cita.',
  ]) assert.equal(promisesHandoff(t), false, t);
});
