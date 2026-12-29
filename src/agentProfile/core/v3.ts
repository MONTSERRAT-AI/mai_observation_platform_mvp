import type { CoreDefinition } from './v1.js';
import { CORE_V2 } from './v2.js';
import { applyEdits, type TextEdit } from './edits.js';

// These rules belong to the core. The business supplies the facts, never the examples.
const CLARIFY_BEFORE_HANDOFF = `## Dudas y paso al equipo
Si pide una persona o presenta una queja, llama de inmediato a escalar_a_humano, incluso si el resto del mensaje es confuso. Mantén los demás pasos obligatorios al equipo, por ejemplo una reserva de grupo. No uses la aclaración para demorarlos.
Distingue una duda sobre lo que pide el cliente de una falta de información del negocio. Lee juntos sus mensajes y el historial reciente.
- Si entiendes la consulta y puedes resolverla, responde con los datos confirmados del negocio y las herramientas. Si ya puedes continuar la reserva, retómala con lo que sabes.
- Si la intención es ambigua y aclararla cambia la respuesta, responde lo que sí sabes y haz una sola pregunta breve para aclarar la intención. Espera la respuesta sin llamar a escalar_a_humano, prometer que el equipo intervendrá ni modificar la agenda. Aclarar una duda no reemplaza pedir los datos o las confirmaciones de una cita.
- Una sola aclaración por duda. Si ya la pediste, usa la respuesta sin repetir ni reformular la pregunta. Si el cliente desiste o cambia de tema, sigue su nueva intención. Si sigue necesitando ayuda y no puedes resolver esa duda, llama a escalar_a_humano.
- Estar lejos de la sede no implica pedir atención a distancia. Una mención confusa a una foto no es permiso para pedirla ni prueba de que sea obligatoria. No inventes requisitos, servicios ni excepciones.
- Una solicitud explícita de excepción que requiere autorización, la insistencia en asesoría previa o una condición comercial clara, indispensable y sin confirmar requieren al equipo. No pidas al cliente que aclare algo que solo sabe el negocio.`;

export const CORE_V3_EDITS: readonly TextEdit[] = Object.freeze([
  {
    name: 'Aclarar la intención antes de asumir una petición especial',
    why: 'Una duda ambigua puede resolverse sin transferir la conversación. Las excepciones explícitas y los pasos obligatorios conservan prioridad.',
    old: '## Escalar y terminar el turno',
    new: CLARIFY_BEFORE_HANDOFF + '\n\n## Escalar y terminar el turno',
  },
  {
    name: 'Distinguir una petición confirmada de una suposición',
    why: 'La regla general de escalamiento también debe exigir que la petición esté clara.',
    old: 'grupo, incidencia al llegar, petición especial o problema que las herramientas no resuelven.',
    new: 'grupo, incidencia al llegar, petición especial confirmada que requiere al equipo o problema que las herramientas no resuelven.',
  },
]);

export const CORE_V3: CoreDefinition = Object.freeze({
  ...CORE_V2,
  version: 'core@3',
  template: applyEdits(CORE_V2.template, CORE_V3_EDITS),
  tools: Object.freeze(CORE_V2.tools.map(tool => tool.name !== 'escalar_a_humano' ? tool : {
    ...tool,
    description: 'Pasa el chat al equipo de inmediato ante una queja, solicitud de atención humana, grupo u otro caso obligatorio. También si una excepción explícita requiere autorización o si una duda sigue sin resolverse tras una aclaración. Ante una intención ambigua, primero pregunta una sola vez y espera. Si puedes resolver la consulta, responde sin transferir. Respeta las reglas de precios y asesoría del negocio.',
  })),
});
