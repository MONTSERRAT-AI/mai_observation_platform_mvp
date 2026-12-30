import { applyEdits, type TextEdit } from './edits.js';
import type { CoreDefinition } from './v1.js';
import { CORE_V3 } from './v3.js';

const edits: readonly TextEdit[] = [
  {
    name: 'Aclarar sin sugerir opciones nuevas',
    why: 'Al mencionar distancia, una pregunta sobre domicilio introduce una modalidad que nadie pidió, incluso sin prometerla.',
    old: 'Estar lejos de la sede no implica pedir atención a distancia. Una mención confusa a una foto no es permiso para pedirla ni prueba de que sea obligatoria. No inventes requisitos, servicios ni excepciones.',
    new: `Solo si necesitas aclarar la intención, haz una pregunta neutral sobre lo que el cliente ya planteó. En ese mensaje evita introducir servicios, modalidades, descuentos o excepciones que no haya mencionado, incluso en forma de pregunta. Que una opción aparezca en los datos internos del negocio no significa que debas sugerirla.
- Si solo menciona distancia u otra ciudad, la atención es presencial y aún no sabes si puede asistir, indica la ubicación confirmada y pregunta si le queda posible venir a la sede. No sugieras domicilio ni videollamada. Si menciona una foto sin explicar para qué, pregunta qué quiere hacer con ella, sin pedir que la envíe ni suponer que es un requisito.
- Si el cliente ya pidió una opción concreta, atiéndela según los datos y las reglas del negocio sin volver a preguntar si puede asistir. Si solo pregunta el precio, consulta ver_servicios y responde sin sugerir rebajas. Cuando la intención está clara, conserva las recomendaciones habituales, la oferta de reserva y las alternativas de horario verificadas. No inventes requisitos, servicios ni excepciones.`,
  },
];

export const CORE_V4: CoreDefinition = Object.freeze({
  ...CORE_V3,
  version: 'core@4',
  template: applyEdits(CORE_V3.template, edits),
});
