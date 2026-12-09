/**
 * data-2 — THE metric dictionary, as code (docs/data/metrics.md is its prose). Each metric has one
 * id, one Spanish name (exactly as the screen shows it), one short line that states its universe and
 * date basis under the value, and one definition (the card's info button). Rules enforced by
 * test/unit/metricsDictionary.test.ts:
 *   - two different metrics never share a name (or a line template);
 *   - every screen that shows a metric takes its name, line and definition from here.
 *
 * PURE (no DB, no React) so the server, the client and the tests share it.
 */

export type MetricId =
  // appointments, by APPOINTMENT DATE (what happened in the period)
  | 'citas'
  | 'atendidas'
  | 'no_llegaron'
  | 'sin_cerrar'
  | 'proximas'
  | 'canceladas'
  | 'cobrado_servicios'
  | 'cobrado_productos'
  | 'ticket_promedio'
  | 'ocupacion'
  | 'cobrado_servicios_vendedor'
  | 'ventas_por_hora'
  | 'horas_libres'
  // the automation (bot + booking page)
  | 'reservas_automatizacion'
  | 'valor_automatizacion'
  | 'reservado_despues'
  | 'tiempo_liberado'
  // conversations of the bot, from the messages MAI stores (data-4)
  | 'conversaciones'
  | 'conv_sin_intervencion'
  | 'conv_con_intervencion'
  | 'conv_reserva_bot'
  | 'conv_respondidas_bot'
  | 'turnos_cliente'
  | 'primera_respuesta_bot'
  | 'turnos_persona'
  | 'respuestas_tardias'
  | 'turnos_sin_respuesta'
  | 'turnos_en_curso'
  // sales COHORT (sales that entered in the period, followed until today)
  | 'ventas_entraron'
  | 'conversion_pago'
  | 'ventas_ganadas'
  | 'valor_reservado'
  | 'asistieron_sin_cobro'
  | 'cobrado_cohorte'
  | 'ventas_cita_sin_cerrar';

export type DateBasis = 'appointment' | 'creation' | 'cohort' | 'shift_day' | 'conversation' | 'turn';

export interface PeriodPhrases {
  /** «de noviembre» / «de los últimos 30 días» */
  ofPhrase: string;
  /** «en noviembre» / «en los últimos 30 días» */
  inPhrase: string;
}

export interface MetricDefinition {
  id: MetricId;
  /** The name as the screen shows it. Unique across the dictionary. */
  label: string;
  /** The one short line under the value: universe · date basis (· money source). */
  line: (p: PeriodPhrases) => string;
  /** What the info button says: what is counted, in plain words. */
  counts: string;
  /** What is left out, in plain words. */
  excludes: string;
  universe: string;
  dateBasis: DateBasis;
  money: string;
  screens: string[];
}

const TZ_NOTE = 'Días y meses en la hora local de la sede.';
const TEST_NOTE = 'datos de prueba (anuncio de prueba o contacto «TEST»)';
// data-4: what every conversation metric reads, and what it never reads.
const CONV_SOURCE = 'Sale de los mensajes que MAI guarda de cada conversación del negocio (no de las ejecuciones de n8n).';
const CONV_OUT = `Conversaciones de un flujo asignado a más de un negocio y ${TEST_NOTE}.`;
const TURN_RULE = 'Un turno empieza con un mensaje del cliente que sigue a uno que no es suyo; su respuesta es el primer mensaje del bot o del equipo antes del siguiente turno.';
const WINDOW = '30 minutos';

const D: MetricDefinition[] = [
  {
    id: 'citas',
    label: 'Citas',
    line: (p) => `Citas ${p.ofPhrase} · todas las fuentes, sin canceladas`,
    counts: 'Citas con fecha en el periodo, de cualquier fuente (bot, página, agenda, sin cita previa): atendidas + no llegaron + sin cerrar + próximas.',
    excludes: `Canceladas y ${TEST_NOTE}. ${TZ_NOTE}`,
    universe: 'appointments.status ≠ cancelled, todas las fuentes',
    dateBasis: 'appointment',
    money: '—',
    screens: ['Ventas'],
  },
  {
    id: 'atendidas',
    label: 'Atendidas',
    line: (p) => `Citas ${p.ofPhrase} marcadas como atendidas`,
    counts: 'Citas con fecha en el periodo marcadas como completadas.',
    excludes: `Las que siguen sin cerrar y ${TEST_NOTE}.`,
    universe: "appointments.status = 'completed'",
    dateBasis: 'appointment',
    money: '—',
    screens: ['Ventas', 'Valor de la automatización', 'Ocupación (en minutos)', 'Rendimiento', 'Mi día'],
  },
  {
    id: 'no_llegaron',
    label: 'No llegaron',
    line: (p) => `Citas ${p.ofPhrase} marcadas como inasistencia`,
    counts: 'Citas con fecha en el periodo marcadas como «no llegó».',
    excludes: TEST_NOTE + '.',
    universe: "appointments.status = 'no_show'",
    dateBasis: 'appointment',
    money: '—',
    screens: ['Ventas', 'Valor de la automatización', 'Ocupación (en minutos)'],
  },
  {
    id: 'sin_cerrar',
    label: 'Sin cerrar',
    line: (p) => `Citas ${p.ofPhrase} que ya pasaron y nadie cerró`,
    counts: 'Citas agendadas o confirmadas cuya hora de fin ya pasó: nadie las marcó como atendidas ni como inasistencia. No son próximas ni valor reservado. Nunca se cierran solas.',
    excludes: `Canceladas y ${TEST_NOTE}. Su precio de lista solo se muestra como referencia, nunca como cobrado.`,
    universe: "appointments.status IN ('scheduled','confirmed') AND service_end_at ≤ ahora",
    dateBasis: 'appointment',
    money: 'precio de lista (price_snapshot), solo como referencia',
    screens: ['Ventas', 'Valor de la automatización', 'Agenda', 'Pipeline'],
  },
  {
    id: 'proximas',
    label: 'Próximas',
    line: (p) => `Citas ${p.ofPhrase} que todavía no ocurren`,
    counts: 'Citas agendadas o confirmadas que aún no terminan.',
    excludes: `Canceladas, sin cerrar y ${TEST_NOTE}.`,
    universe: "appointments.status IN ('scheduled','confirmed') AND service_end_at > ahora",
    dateBasis: 'appointment',
    money: '—',
    screens: ['Ventas', 'Valor de la automatización', 'Mi día'],
  },
  {
    id: 'canceladas',
    label: 'Canceladas',
    line: (p) => `Citas ${p.ofPhrase} canceladas`,
    counts: 'Citas con fecha en el periodo que se cancelaron. Se muestran aparte: nunca están dentro de «Citas».',
    excludes: TEST_NOTE + '.',
    universe: "appointments.status = 'cancelled'",
    dateBasis: 'appointment',
    money: '—',
    screens: ['Ventas', 'Valor de la automatización'],
  },
  {
    id: 'cobrado_servicios',
    label: 'Cobrado en servicios',
    line: (p) => `Citas ${p.ofPhrase} · cobrado registrado, sin productos`,
    counts: 'Lo cobrado por los servicios de las citas con fecha en el periodo (líneas de servicio de los cobros registrados), atribuido al profesional de la cita. Es dinero cobrado, no precio de lista.',
    excludes: `Cobros anulados, productos (van aparte) y ${TEST_NOTE}. ${TZ_NOTE}`,
    universe: 'líneas de servicio de pagos registrados de las citas del periodo',
    dateBasis: 'appointment',
    money: "payment_lines.line_total (kind = 'service') de pagos con status = 'recorded'",
    screens: ['Ventas', 'Rendimiento', 'Mi día'],
  },
  {
    id: 'cobrado_productos',
    label: 'Cobrado en productos',
    line: (p) => `Citas ${p.ofPhrase} · productos cobrados`,
    counts: 'Lo cobrado por productos en los cobros de las citas con fecha en el periodo, por producto y por quien lo vendió.',
    excludes: `Cobros anulados y ${TEST_NOTE}.`,
    universe: 'líneas de producto de pagos registrados de las citas del periodo',
    dateBasis: 'appointment',
    money: "payment_lines.line_total (kind = 'product') de pagos registrados",
    screens: ['Ventas'],
  },
  {
    id: 'ticket_promedio',
    label: 'Ticket promedio',
    line: (p) => `Cobrado en servicios ÷ citas cobradas ${p.ofPhrase}`,
    counts: 'Cobrado en servicios dividido entre las citas que tuvieron un cobro de servicio (no entre todas las atendidas).',
    excludes: 'Productos y citas sin cobro.',
    universe: 'citas del periodo con una línea de servicio cobrada',
    dateBasis: 'appointment',
    money: 'cobrado en servicios',
    screens: ['Ventas', 'Rendimiento'],
  },
  {
    id: 'ocupacion',
    label: 'Ocupación',
    line: (p) => `Minutos con citas ÷ minutos de horario ${p.ofPhrase}`,
    counts: 'Minutos de servicio de las citas agendadas, confirmadas, sin cerrar, atendidas o con inasistencia, dentro del horario de cada profesional, divididos entre los minutos de horario.',
    excludes: `Canceladas, tiempos de preparación y ${TEST_NOTE}.`,
    universe: 'turnos de profesionales que reciben reservas × citas no canceladas',
    dateBasis: 'shift_day',
    money: '—',
    screens: ['Ocupación', 'Rendimiento'],
  },
  {
    id: 'cobrado_servicios_vendedor',
    label: 'Cobrado en servicios por quien cobró',
    line: (p) => `Citas ${p.ofPhrase} · cobrado registrado, por quien vendió`,
    counts: 'Lo cobrado por servicios de las citas con fecha en el periodo, atribuido a quien registró la venta de cada línea. El total de la sede es el mismo «Cobrado en servicios» de Ventas.',
    excludes: `Cobros anulados, productos y ${TEST_NOTE}.`,
    universe: 'líneas de servicio de pagos registrados de las citas del periodo, por payment_lines.staff_id',
    dateBasis: 'appointment',
    money: "payment_lines.line_total (kind = 'service') de pagos registrados",
    screens: ['Ocupación'],
  },
  {
    id: 'ventas_por_hora',
    label: 'Cobrado por hora de horario',
    line: (p) => `Cobrado en servicios ÷ horas de horario ${p.ofPhrase}`,
    counts: 'Cobrado en servicios por quien cobró, dividido entre las horas de horario del periodo.',
    excludes: 'Productos.',
    universe: 'cobrado en servicios por quien cobró ÷ horas de horario',
    dateBasis: 'shift_day',
    money: 'cobrado en servicios',
    screens: ['Ocupación'],
  },
  {
    id: 'horas_libres',
    label: 'Horas libres próximos 7 días',
    line: () => 'Horario sin citas desde ahora hasta el final del séptimo día',
    counts: 'El horario de cada profesional desde este momento hasta el final del sexto día después de hoy que ninguna cita ocupa (el tiempo de servicio de las citas agendadas, confirmadas, atendidas o con inasistencia). Es lo que todavía se puede reservar esta semana.',
    excludes: `Canceladas (liberan su tiempo), el tiempo ya pasado de hoy, tiempos de preparación y ${TEST_NOTE}.`,
    universe: 'turnos de profesionales que reciben reservas − minutos de servicio de citas no canceladas',
    dateBasis: 'shift_day',
    money: '—',
    screens: ['Ocupación'],
  },
  {
    id: 'reservas_automatizacion',
    label: 'Reservas creadas por automatización',
    line: (p) => `Reservas creadas por el bot o la página ${p.inPhrase}`,
    counts: 'Citas que el bot de WhatsApp o la página de reservas crearon en el periodo (por fecha de creación), con cualquier resultado posterior. Las canceladas se cuentan y se indican aparte.',
    excludes: `Citas creadas por el equipo, reprogramaciones de citas existentes y ${TEST_NOTE}.`,
    universe: "appointments.origin del bot (n8n o bot) o public, todos los estados",
    dateBasis: 'creation',
    money: '—',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'valor_automatizacion',
    label: 'Valor generado por la automatización',
    line: (p) => `Citas ${p.ofPhrase} del bot y la página · cobrado registrado`,
    counts: 'Lo cobrado (servicios y productos) en las citas con fecha en el periodo que creó el bot o la página. Igual que Ventas: por fecha de la cita, con dinero cobrado. Antes de que empezara el registro de cobros se usa el precio de lista, marcado como «estimado».',
    excludes: `Cobros anulados, citas creadas por el equipo, valor de citas futuras y ${TEST_NOTE}.`,
    universe: "citas con origin del bot (n8n o bot) o public y fecha en el periodo",
    dateBasis: 'appointment',
    money: "payments.total de pagos registrados; antes del inicio del seguimiento de cobros, price_snapshot marcado «estimado»",
    screens: ['Valor de la automatización'],
  },
  {
    id: 'reservado_despues',
    label: 'Reservado para después',
    line: (p) => `Reservas creadas ${p.inPhrase} con fecha futura · precio de lista`,
    counts: 'Precio de lista de las reservas que el bot o la página crearon en el periodo y que todavía no ocurren. No es dinero cobrado y nunca se suma al valor generado.',
    excludes: `Canceladas, sin cerrar, ya atendidas y ${TEST_NOTE}.`,
    universe: "reservas creadas por automatización en el periodo, agendadas o confirmadas, que aún no terminan",
    dateBasis: 'creation',
    money: 'precio de lista (price_snapshot)',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'tiempo_liberado',
    label: 'Tiempo liberado estimado',
    line: (p) => `Estimado con supuestos del negocio ${p.ofPhrase}`,
    counts: 'Minutos que el equipo habría dedicado a las reservas hechas en la página, según supuestos confirmados por el negocio. Las conversaciones del bot todavía no suman a esta estimación.',
    excludes: 'Conversaciones del bot, gestiones del bot y ejecuciones técnicas. No es una reducción de nómina.',
    universe: 'reservas de la página (origin public) × minutos confirmados',
    dateBasis: 'creation',
    money: 'minutos × costo por hora confirmado (estimado)',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'conversaciones',
    label: 'Conversaciones',
    line: (p) => `Conversaciones con mensajes del cliente o reserva del bot ${p.inPhrase}`,
    counts: `Conversaciones en las que el cliente abrió al menos un turno en el periodo, o a las que el bot ligó una reserva creada en el periodo. Cada conversación cuenta una vez. ${CONV_SOURCE}`,
    excludes: CONV_OUT,
    universe: 'conversaciones del negocio (dueño por src/conversations/owner.ts) con un turno que empieza en el periodo o una cita del bot (origin n8n o bot) creada en él y ligada a ellas',
    dateBasis: 'conversation',
    money: '—',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'conv_sin_intervencion',
    label: 'Sin intervención humana',
    line: (p) => `Conversaciones ${p.ofPhrase} sin mensajes ni paso al equipo`,
    counts: `Conversaciones del periodo en las que nadie del equipo escribió ni se pasó la conversación a una persona. Con o sin reserva. ${CONV_SOURCE}`,
    excludes: `Las que ya estaban con el equipo al empezar el periodo y ${CONV_OUT.charAt(0).toLowerCase()}${CONV_OUT.slice(1)}`,
    universe: 'conversaciones del periodo sin mensaje del equipo, sin transición a pending/human en el periodo y que no estaban fuera del bot al empezarlo',
    dateBasis: 'conversation',
    money: '—',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'conv_con_intervencion',
    label: 'Con intervención del equipo',
    line: (p) => `Conversaciones ${p.ofPhrase} con mensaje o paso al equipo`,
    counts: `Conversaciones del periodo en las que el equipo escribió, se pasaron a una persona, o ya estaban con el equipo al empezar el periodo. ${CONV_SOURCE}`,
    excludes: CONV_OUT,
    universe: "conversaciones del periodo con un mensaje human_agent, una transición a pending/human en el periodo, o modo ≠ bot al empezarlo",
    dateBasis: 'conversation',
    money: '—',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'conv_reserva_bot',
    label: 'Con reserva del bot',
    line: (p) => `Conversaciones ${p.ofPhrase} con una cita creada por el bot`,
    counts: `Conversaciones del periodo ligadas a una cita que el bot creó en el periodo (cualquier estado). Se cruzan con la intervención: una conversación puede tener reserva del bot y también intervención del equipo. ${CONV_SOURCE}`,
    excludes: `Citas de la página o del equipo, citas de prueba y ${CONV_OUT.charAt(0).toLowerCase()}${CONV_OUT.slice(1)}`,
    universe: "conversaciones del periodo con appointments.source_conversation_id y origin del bot (n8n o bot) creada en el periodo",
    dateBasis: 'conversation',
    money: '—',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'conv_respondidas_bot',
    label: 'Respondidas por el bot',
    line: (p) => `Conversaciones ${p.ofPhrase} sin reserva ni equipo, bot en cada turno`,
    counts: `Conversaciones del periodo sin reserva del bot ni intervención del equipo en las que el bot respondió primero, dentro de ${WINDOW}, todos los turnos. «Respondida» no significa «resuelta». ${CONV_SOURCE}`,
    excludes: `Conversaciones con algún turno en curso, sin respuesta o con respuesta tardía, y ${CONV_OUT.charAt(0).toLowerCase()}${CONV_OUT.slice(1)}`,
    universe: 'conversaciones sin intervención ni cita del bot cuyos turnos del periodo son todos «bot»',
    dateBasis: 'conversation',
    money: '—',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'turnos_cliente',
    label: 'Turnos del cliente',
    line: (p) => `Mensajes del cliente que abrieron un turno ${p.inPhrase}`,
    counts: `${TURN_RULE} Cuenta los turnos que empiezan en el periodo. ${CONV_SOURCE}`,
    excludes: `Mensajes seguidos del mismo cliente (son el mismo turno) y ${CONV_OUT.charAt(0).toLowerCase()}${CONV_OUT.slice(1)}`,
    universe: "handoff_messages sender = 'user' cuyo mensaje anterior en la conversación no es del cliente",
    dateBasis: 'turn',
    money: '—',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'primera_respuesta_bot',
    label: 'Primera respuesta del bot',
    line: (p) => `Mediana de los turnos ${p.ofPhrase} que el bot respondió primero`,
    counts: `Tiempo entre el mensaje del cliente que abre el turno y la primera respuesta, en los turnos que el bot respondió primero dentro de ${WINDOW}: la mediana, y el tiempo en que se respondieron 9 de cada 10. ${CONV_SOURCE}`,
    excludes: `Turnos que respondió primero el equipo, tardíos, sin respuesta o en curso. Sin turnos del bot no hay mediana (nunca 0).`,
    universe: "turnos del periodo cuya primera respuesta es del bot, antes de 30 minutos",
    dateBasis: 'turn',
    money: '—',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'turnos_persona',
    label: 'Respondidos por una persona',
    line: (p) => `Turnos ${p.ofPhrase} que el equipo respondió primero, en 30 min`,
    counts: `Turnos del periodo cuya primera respuesta, dentro de ${WINDOW}, fue de una persona del equipo. ${CONV_SOURCE}`,
    excludes: CONV_OUT,
    universe: "turnos del periodo cuya primera respuesta es human_agent, antes de 30 minutos",
    dateBasis: 'turn',
    money: '—',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'respuestas_tardias',
    label: 'Respuestas tardías',
    line: (p) => `Turnos ${p.ofPhrase} respondidos después de 30 min`,
    counts: `Turnos del periodo cuya primera respuesta (del bot o del equipo) llegó después de ${WINDOW}. ${CONV_SOURCE}`,
    excludes: CONV_OUT,
    universe: 'turnos del periodo con primera respuesta ≥ 30 minutos después',
    dateBasis: 'turn',
    money: '—',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'turnos_sin_respuesta',
    label: 'Turnos sin respuesta',
    line: (p) => `Turnos ${p.ofPhrase} sin ninguna respuesta guardada`,
    counts: `Turnos del periodo sin ningún mensaje del bot ni del equipo antes del siguiente turno, cuyos ${WINDOW} ya pasaron. Solo dice que MAI no guardó una respuesta. ${CONV_SOURCE}`,
    excludes: `Turnos cuya ventana de ${WINDOW} sigue abierta (en curso) y ${CONV_OUT.charAt(0).toLowerCase()}${CONV_OUT.slice(1)}`,
    universe: 'turnos del periodo sin respuesta y con la ventana vencida',
    dateBasis: 'turn',
    money: '—',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'turnos_en_curso',
    label: 'Turnos en curso',
    line: (p) => `Turnos ${p.ofPhrase} con la ventana de 30 min aún abierta`,
    counts: `Turnos que empezaron hace menos de ${WINDOW} y todavía no tienen respuesta: aún no se pueden medir. ${CONV_SOURCE}`,
    excludes: CONV_OUT,
    universe: 'turnos sin respuesta cuya ventana termina después de ahora',
    dateBasis: 'turn',
    money: '—',
    screens: ['Valor de la automatización'],
  },
  {
    id: 'ventas_entraron',
    label: 'Ventas que entraron',
    line: (p) => `Ventas que entraron ${p.inPhrase} · resultado hasta hoy`,
    counts: 'Ventas (oportunidades) que empezaron en el periodo, seguidas hasta hoy aunque avancen en otro mes. Son ventas, no personas: un cliente que vuelve puede abrir otra.',
    excludes: TEST_NOTE + '.',
    universe: 'opportunities con COALESCE(lead_at, created_at) en el periodo',
    dateBasis: 'cohort',
    money: '—',
    screens: ['Pipeline', 'Campañas'],
  },
  {
    id: 'conversion_pago',
    label: 'Llegaron a pago',
    line: (p) => `De las ventas que entraron ${p.inPhrase} · hasta hoy`,
    counts: 'Porcentaje de las ventas que entraron en el periodo que ya tienen un pago registrado, aunque el pago sea de otro mes.',
    excludes: TEST_NOTE + '.',
    universe: 'cohorte con paid_at ÷ ventas que entraron',
    dateBasis: 'cohort',
    money: '—',
    screens: ['Pipeline', 'Campañas'],
  },
  {
    id: 'ventas_ganadas',
    label: 'Ganadas (asistieron)',
    line: (p) => `Ventas que entraron ${p.inPhrase} y asistieron`,
    counts: 'Ventas de la cohorte cuyo cliente asistió a la cita. Ganada significa que asistió, no que pagó.',
    excludes: TEST_NOTE + '.',
    universe: "cohorte con status = 'won'",
    dateBasis: 'cohort',
    money: '—',
    screens: ['Pipeline'],
  },
  {
    id: 'valor_reservado',
    label: 'Valor reservado',
    line: (p) => `Ventas que entraron ${p.inPhrase} con cita próxima · precio de lista`,
    counts: 'Precio de lista de la cita próxima de las ventas en Reservó. No es dinero cobrado.',
    excludes: `Citas sin cerrar (se cuentan aparte), canceladas y ${TEST_NOTE}.`,
    universe: 'cohorte en Reservó cuya última cita no cancelada todavía no termina',
    dateBasis: 'cohort',
    money: 'precio de lista (price_snapshot)',
    screens: ['Pipeline'],
  },
  {
    id: 'asistieron_sin_cobro',
    label: 'Asistieron sin cobro',
    line: (p) => `Ventas que entraron ${p.inPhrase} en Asistió · precio de lista`,
    counts: 'Precio de lista de las citas atendidas, dentro del registro de cobros, que todavía no tienen cobro. No demuestra una deuda.',
    excludes: `Citas anteriores al inicio del registro de cobros y ${TEST_NOTE}.`,
    universe: 'cohorte en Asistió sin pago registrado',
    dateBasis: 'cohort',
    money: 'precio de lista (price_snapshot)',
    screens: ['Pipeline'],
  },
  {
    id: 'cobrado_cohorte',
    label: 'Cobrado de las ventas que entraron',
    line: (p) => `Ventas que entraron ${p.inPhrase} · cobrado hasta hoy, con productos`,
    counts: 'Todo lo cobrado (servicios y productos) en las citas de las ventas que entraron en el periodo, aunque la cita o el pago sean de otro mes. No es el cobrado del mes: ese está en Ventas.',
    excludes: `Cobros anulados y ${TEST_NOTE}.`,
    universe: 'pagos registrados de todas las citas de la cohorte',
    dateBasis: 'cohort',
    money: 'payments.total de pagos registrados (incluye productos)',
    screens: ['Pipeline', 'Campañas'],
  },
  {
    id: 'ventas_cita_sin_cerrar',
    label: 'Con cita sin cerrar',
    line: (p) => `Ventas que entraron ${p.inPhrase} en Reservó con la cita ya pasada`,
    counts: 'Ventas en Reservó cuya cita ya pasó y nadie cerró. Siguen en Reservó, pero su precio sale del valor reservado.',
    excludes: TEST_NOTE + '.',
    universe: 'cohorte en Reservó cuya última cita no cancelada está sin cerrar',
    dateBasis: 'cohort',
    money: 'precio de lista, aparte',
    screens: ['Pipeline'],
  },
];

export const METRICS: Readonly<Record<MetricId, MetricDefinition>> = Object.freeze(
  Object.fromEntries(D.map((m) => [m.id, m])) as Record<MetricId, MetricDefinition>,
);
export const METRIC_LIST: readonly MetricDefinition[] = D;

export function metric(id: MetricId): MetricDefinition {
  return METRICS[id];
}

/** «Fecha que usa» in the info button: which date puts a row in the period, in plain words. */
export const DATE_BASIS_TEXT: Readonly<Record<DateBasis, string>> = Object.freeze({
  appointment: 'La fecha de la cita, en la hora local de la sede.',
  creation: 'El día en que se creó la reserva, en la hora local de la sede.',
  cohort: 'El día en que entró la venta; su resultado se sigue hasta hoy.',
  shift_day: 'El día del horario de cada profesional, en la hora local de la sede.',
  conversation: 'El primer turno del cliente en el periodo (o la reserva del bot, si no hubo turno), en la hora local de la sede.',
  turn: 'La hora del mensaje del cliente que abre el turno, en la hora local de la sede.',
});

/** The one short line under a value: universe · date basis, for the screen's period. */
export function metricLine(id: MetricId, p: PeriodPhrases): string {
  return METRICS[id].line(p);
}

/** The info-button text of a metric: what it counts, what it leaves out, and which date it uses. */
export function metricHelp(id: MetricId): { title: string; counts: string; excludes: string; dateBasis: string } {
  const m = METRICS[id];
  return { title: m.label, counts: m.counts, excludes: m.excludes, dateBasis: DATE_BASIS_TEXT[m.dateBasis] };
}
