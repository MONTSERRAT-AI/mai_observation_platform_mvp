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
  // the automation (bot + booking page)
  | 'reservas_automatizacion'
  | 'valor_automatizacion'
  | 'reservado_despues'
  | 'tiempo_liberado'
  // sales COHORT (sales that entered in the period, followed until today)
  | 'ventas_entraron'
  | 'conversion_pago'
  | 'ventas_ganadas'
  | 'valor_reservado'
  | 'asistieron_sin_cobro'
  | 'cobrado_cohorte'
  | 'ventas_cita_sin_cerrar';

export type DateBasis = 'appointment' | 'creation' | 'cohort' | 'shift_day';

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
    screens: ['Ventas', 'Valor de la automatización', 'Ocupación (en minutos)'],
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
    screens: ['Ventas', 'Valor de la automatización'],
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
    screens: ['Ventas'],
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
    screens: ['Ventas'],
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
    screens: ['Ocupación'],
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
    id: 'reservas_automatizacion',
    label: 'Reservas creadas por automatización',
    line: (p) => `Reservas creadas por el bot o la página ${p.inPhrase}`,
    counts: 'Citas que el bot de WhatsApp o la página de reservas crearon en el periodo (por fecha de creación), con cualquier resultado posterior. Las canceladas se cuentan y se indican aparte.',
    excludes: `Citas creadas por el equipo, reprogramaciones de citas existentes y ${TEST_NOTE}.`,
    universe: "appointments.origin IN ('n8n','public'), todos los estados",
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
    universe: "citas con origin IN ('n8n','public') y fecha en el periodo",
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
    counts: 'Minutos que el equipo habría dedicado a reservas de la página y, con conversaciones verificadas, a conversaciones atendidas solo por el bot, según supuestos confirmados por el negocio.',
    excludes: 'Conversaciones con intervención del equipo, gestiones del bot y ejecuciones técnicas. No es una reducción de nómina.',
    universe: 'reservas de la página + conversaciones del bot con evidencia',
    dateBasis: 'creation',
    money: 'minutos × costo por hora confirmado (estimado)',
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
