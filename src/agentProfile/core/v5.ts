import { applyEdits } from './edits.js';
import type { CoreDefinition } from './v1.js';
import { CORE_V4 } from './v4.js';

const authorization = 'Si el cliente pide cancelar y solo una cita activa suya coincide, cancela esa cita sin pedir otro sí. Si hay duda, pregunta solo qué falta para identificarla. Una elección clara en respuesta a esa pregunta completa la solicitud. Una hora suelta sin solicitud vigente, una consulta, una negativa o un cambio de intención no autorizan cancelar. Si la cita cambió, aclara los datos nuevos. Si ya no aparece activa, informa sin sugerir cancelar otra.';

export const CORE_V5: CoreDefinition = Object.freeze({
  ...CORE_V4,
  version: 'core@5',
  template: applyEdits(CORE_V4.template, [
    {
      name: 'Distinguir la cita por lo que pide el cliente',
      why: 'Puede haber varias citas activas y solo una que coincida.',
      old: 'Si hay varias o ambiguous_match, pregunta cuál. Nunca elijas automáticamente.',
      new: 'Si quedan varias coincidencias o recibes ambiguous_match, pregunta cuál. Nunca adivines.',
    },
    {
      name: 'Confirmar solo ante una cancelación ambigua',
      why: 'Pedir otro sí después de que el cliente eligió la cita puede impedir completar la cancelación.',
      old: 'Cancelar: confirma la cita concreta y espera autorización explícita.',
      new: 'Cancelar: ' + authorization,
    },
  ]),
  tools: Object.freeze(CORE_V4.tools.map(tool => {
    if (tool.name === 'ver_mis_citas') return { ...tool, description: applyEdits(tool.description, [{
      name: 'Consultar antes de resolver',
      why: 'La consulta puede identificar una cita sin otra pregunta.',
      old: 'Para cancelar o mover, identifica la cita por su día y hora ACTUALES y confirma la acción específica con el cliente. Si hay varias, pregunta cuál.',
      new: 'Para cancelar o mover, identifica la cita por su día y hora ACTUALES. Para mover sigue la configuración del negocio. ' + authorization,
    }]) };
    if (tool.name === 'cancelar_cita') return { ...tool, description: applyEdits(tool.description, [{
      name: 'Cancelar con autorización inequívoca',
      why: 'Ni una segunda confirmación ni una propuesta de cancelar otra cita son necesarias.',
      old: 'Si hay varias citas o ambiguous_match, pregunta cuál; no elijas ni inventes parámetros. Si appointment_not_found, aclara usando las citas activas devueltas.',
      new: authorization,
    }]) };
    return tool;
  })),
});
