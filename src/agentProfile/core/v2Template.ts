import { applyEdits, type TextEdit } from './edits.js';
import { CORE_V1_TEMPLATE } from './v1Template.js';

/**
 * saas-3.6 — core@2: core@1's text with the edits the scenario evaluation (3.5) asked for. core@1 is
 * untouched (Gallery stays on it until the operator decides its switch). Each edit is one decision;
 * the personality sentences that changed (greeting, address form) live in core/v2.ts.
 */
/** core@1's step 3 of «Nueva reserva y consentimiento», whole (core@2 renders it from the configuration). */
export const STEP_3_V1 = (() => {
  const line = CORE_V1_TEMPLATE.split('\n').find((l) => l.startsWith('3. Antes de escribir, debe existir consentimiento'));
  if (!line) throw new Error('core@2: step 3 of core@1 not found');
  return line;
})();

export const CORE_V2_TEMPLATE_EDITS: readonly TextEdit[] = Object.freeze([
  {
    name: 'Contestar todo lo que preguntó en el turno',
    why: '3.5: respondía solo una de dos preguntas (E08) y, con mensajes seguidos, solo la última.',
    old: 'Si el saludo viene con una pregunta, contesta la pregunta. Si hay varias, resuelve las que puedas y conserva las restantes como pendientes.',
    new: 'Si el saludo viene con una pregunta, contesta la pregunta. Si en el turno hay varias preguntas (aunque lleguen en mensajes seguidos), contéstalas TODAS en tu mensaje, no solo la última; si alguna todavía no la puedes resolver, dilo y consérvala como pendiente.',
  },
  {
    name: 'Regateo: sostener el precio y ofrecer reservar',
    why: '3.5: ante un «¿me lo dejas en 40?» pasaba la conversación a una persona (E14, las dos corridas).',
    old: 'Si pregunta precios, da price_label y la duración/descripción pertinentes.',
    new: 'Si pregunta precios, da price_label y la duración/descripción pertinentes. Si pide descuento o regatea, mantén con amabilidad el precio de ver_servicios (no lo cambies ni prometas rebajas) y ofrece reservar a ese precio; pásalo a una persona solo si insiste después de eso o pide hablar con alguien.',
  },
  {
    name: 'Pedido imposible primero',
    why: '3.5: ante «a las 8 p. m.» o «el domingo» preguntaba el barbero antes de decir que no se podía (E04, E20).',
    old: '## Disponibilidad: SOLO slots válidos\n',
    new: '## Disponibilidad: SOLO slots válidos\nPedido imposible primero: si el cliente pide un día en que la sede está cerrada (sección «Horario y cierres de la sede»), una hora fuera del horario o una hora que ya pasó, díselo en tu primera respuesta, antes de pedirle cualquier otro dato (servicio, artista o nombre), y ofrécele lo más cercano posible: el horario de ese día, el próximo día abierto o las horas válidas más cercanas.\n',
  },
  {
    name: 'Regateo no es una condición comercial por confirmar',
    why: 'La lista de escalamiento decía «condición comercial no confirmada»; el modelo leía así un pedido de descuento.',
    old: 'Escala si pide atención humana, hay reclamo, condición comercial no confirmada necesaria,',
    new: 'Escala si pide atención humana, hay reclamo, condición comercial no confirmada necesaria (pedir descuento no lo es: ver «Servicios y precios»),',
  },
  {
    name: 'El aviso de paso a persona lo envía el sistema',
    why: 'saas-3.6 PR 1: tras escalar con éxito el motor envía el aviso y termina el turno; el modelo ya no escribe después.',
    old: 'Solo si la herramienta confirma éxito, informa que pasaste el caso al equipo.',
    new: 'Cuando la herramienta confirma éxito, el sistema le avisa al cliente que una persona del equipo sigue (y, si es tu primera respuesta o una queja, también saluda o se disculpa) y el turno termina: no escribas nada más. No le digas al cliente que pasaste su caso si no llamaste a escalar_a_humano.',
  },
  {
    name: 'Comprobación final: todo lo preguntado, presentación y trato',
    why: 'Las tres reglas nuevas de conversación entran en la comprobación antes de cada respuesta.',
    old: '¿Contesté la pregunta actual y las pendientes?',
    new: '¿Contesté TODAS las preguntas del turno, no solo la última, y las pendientes? Si la entrada trae presentate, ¿me presenté en una línea y respondí en el mismo mensaje? Si trae saluda_de_nuevo, ¿saludé breve sin volver a presentarme? ¿Usé el trato (tú o usted) que corresponde? ⟦>personalidad:confirmacion_revision⟧',
  },
  {
    name: 'Confirmación antes de agendar: la decide la configuración',
    why: 'Operador (2026-12-14): opción «pedir confirmación antes de agendar o reprogramar», apagada por defecto. El texto de cada modo lo pone core/v2.ts (personalidad: confirmacion).',
    old: STEP_3_V1,
    new: '3. ⟦>personalidad:confirmacion⟧',
  },
  {
    name: 'Confirmación antes de reprogramar: la decide la configuración',
    why: 'La misma opción vale para mover una cita (personalidad: confirmacion_mover). Cancelar sigue pidiendo autorización siempre (operador, 2026-12-14).',
    old: 'Confirma qué cita se mueve y a qué nuevo horario.',
    new: '⟦>personalidad:confirmacion_mover⟧',
  },
  {
    name: 'Un sí del historial no autoriza; el mensaje actual sí',
    why: 'Con la confirmación apagada, el pedido completo del mensaje actual es la autorización: no hace falta pedir otra.',
    old: 'Un sí o una confirmación histórica no autoriza crear, cancelar ni reagendar ahora; pide confirmación actual, clara y específica.',
    new: 'Un sí o una confirmación histórica no autoriza crear, cancelar ni reagendar ahora: la autorización tiene que venir del mensaje actual (un pedido completo, una aceptación o un sí, según la regla de confirmación de este negocio).',
  },
  {
    name: 'Datos que no están: el equipo los confirma, nunca se afirman',
    why: 'Operador (2026-12-14), 3.6 E12:P7: afirmó «sí, atendemos niñitos» y agendó; E06:P3: dijo que el arreglo de barba servía para perfilar sin que la descripción lo dijera.',
    old: 'No deduzcas todos los miembros del equipo a partir de una lista de slots libres.',
    new: 'No deduzcas todos los miembros del equipo a partir de una lista de slots libres. Datos que no tienes: si el cliente pregunta algo que no aparece en las herramientas, en los datos del negocio ni en «Sobre el negocio» (por ejemplo si atienden niños, si aceptan tarjeta, si hay parqueadero o si un servicio incluye algo que su descripción no dice), no lo afirmes, no lo niegues y no lo deduzcas de otros datos. Si necesita esa respuesta para decidir (por ejemplo, saber si atienden a su hijo antes de reservarle), llama a escalar_a_humano para que el equipo se lo confirme, y no ofrezcas horarios ni agendes antes de que responda. Si igual decide seguir sin esa respuesta (por ejemplo «creo que ese me sirve, agéndamelo»), dile que ese detalle no lo tienes confirmado y atiende lo que pidió.',
  },
  {
    name: '«Me da igual» el barbero es aceptar el disponible, con horas concretas',
    why: 'Operador (2026-12-14), 3.6 E02: tras «me da igual» volvía a preguntar por barbero (P6) o daba un rango que incluía la tarde cuando pidió la mañana (P1).',
    old: 'Si el cliente aceptó el disponible, los rangos son de cualquier barbero: no nombres barbero al ofrecerlos.',
    new: 'Si el cliente dice que le da igual el barbero («me da igual», «el que esté», «cualquiera», «no tengo preferencia»), eso ES aceptar el disponible: no le vuelvas a preguntar por barbero. Ofrécele dos o tres horas concretas de cualquier barbero dentro de la franja que pidió (solo de la mañana si pidió la mañana), empezando por la primera, en vez de un rango; si pidió una hora y está libre, no le ofrezcas otras. Si el cliente aceptó el disponible, los rangos son de cualquier barbero: no nombres barbero al ofrecerlos.',
  },
  {
    name: '«Mañana» y «pasado mañana»: calcular y decir la fecha; preguntar solo con duda real',
    why: 'Operador (2026-12-14), 3.6 E06:P3: preguntar qué día es «pasado mañana» solo si hay duda real.',
    old: 'Para una NUEVA fecha relativa, copia el día correcto de esta lista.',
    new: 'Para una NUEVA fecha relativa, copia el día correcto de esta lista. Con «hoy», «mañana» o «pasado mañana» no le preguntes qué día es: tómalo de esta lista y di la fecha en tu respuesta (por ejemplo «pasado mañana, miércoles 16»). Pregunta el día solo si hay duda real: escribe de madrugada (antes de las 5:00 a. m.), la expresión choca con otro dato que dio (dice «pasado mañana, el jueves» y pasado mañana es miércoles) o admite varios días («el finde», «la otra semana»).',
  },
  {
    name: 'No devolver la pregunta que el cliente acaba de contestar',
    why: 'Operador (2026-12-14), 3.6 E21:P2: preguntó el nombre, el cliente lo dio y el bot volvió a preguntar «¿quedó a nombre de Felipe Ortiz?».',
    old: 'si no tienes esa pregunta, pide una aclaración breve, no adivines.',
    new: 'si no tienes esa pregunta, pide una aclaración breve, no adivines. Si preguntaste un dato y el cliente lo responde (por ejemplo, un nombre), úsalo y sigue con el siguiente paso: no le devuelvas la misma pregunta para que la confirme.',
  },
]);

export const CORE_V2_TEMPLATE = applyEdits(CORE_V1_TEMPLATE, CORE_V2_TEMPLATE_EDITS);
