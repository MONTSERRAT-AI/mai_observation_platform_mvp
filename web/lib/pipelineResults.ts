import type { PipelineSnapshot, OpportunityStage } from '@worker/db/repositories/pipeline.js';
import { BOARD_STAGES, type BoardCard, type CohortStep } from './pipelineBoard';
import { originKindLabel } from './originDisplay';
import { resolvePeriod, type Period } from './pipelinePeriod';

export type PipelineResultsState = 'normal' | 'empty' | 'partial' | 'error' | 'loading';
export interface PipelineResultsData {
  state: PipelineResultsState;
  reference: boolean;
  canMoney: boolean;
  timeZone?: string;
  unavailable?: boolean;
  calculatedAt: string;
  periodDescription: string;
  periodNoun: string;
  periodShort: string;
  observationDescription: string;
  stalled: { count: number | null; unknown: number };
  origins: Array<{ name: string; opened: number; paid: number; color: string }>;
  /** No current production source persists advertising spend. Never imply this is saved. */
  advertising: { spend: number; opened: number; paid: number } | null;
}
export const PIPELINE_COLORS = ['#5F6B78', '#1F7F96', '#5B4FC4', '#B5532A', '#1E7A4F'];
export const REACHED_LABEL: Record<OpportunityStage, string> = { lead: 'Iniciaron', qualified: 'Calificaron', booked: 'Reservaron', attended: 'Asistieron', paid: 'Llegaron a pago' };
export function pipelinePercent(value: number, base: number): number | null {
  return base > 0 ? Math.round(value / base * 100) : null;
}
export function advertisingCosts(spend: number, opened: number, paid: number) {
  return { perOpened: opened > 0 ? spend / opened : null, perPaid: paid > 0 ? spend / paid : null };
}
export function buildPipelineResults(period: Period, summary: PipelineSnapshot, now: Date, tz: string): PipelineResultsData {
  const date = (value: Date, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('es-CO', { timeZone: tz, ...opts }).format(value).replace(/\./g, '');
  const from = period.fromIso ? new Date(period.fromIso) : null;
  const to = period.toIso ? new Date(new Date(period.toIso).getTime() - 1) : null;
  const noun = from && to && date(from, { month: 'long', year: 'numeric' }) === date(to, { month: 'long', year: 'numeric' }) ? date(from, { month: 'long' }) : period.label.toLowerCase();
  return {
    state: summary.total === 0 ? 'empty' : summary.money && summary.untrackedAttended ? 'partial' : 'normal', reference: false, canMoney: summary.money !== null, timeZone: tz, calculatedAt: now.toISOString(),
    periodDescription: from && to ? `Leads iniciados del ${date(from, { day: 'numeric', month: 'short' })} al ${date(to, { day: 'numeric', month: 'short', year: 'numeric' })}` : from ? `Leads iniciados desde el ${date(from, { day: 'numeric', month: 'short', year: 'numeric' })}` : 'Todos los leads iniciados',
    periodNoun: noun, periodShort: period.label,
    observationDescription: `resultados observados hasta hoy, ${date(now, { day: 'numeric', month: 'short' })}`,
    stalled: summary.stalled ?? { count: null, unknown: 0 },
    origins: (summary.origins ?? []).map((o, i) => ({ name: originKindLabel(o.kind), opened: o.opened, paid: o.paid, color: ['#25A35A', '#3D7CC0', '#E08A5B', '#6E62D0', '#5F6B78'][i % 5] })),
    advertising: null,
  };
}

/** Failure is not a successfully calculated zero and is not a saved calculation. */
export function unavailablePipelineResults(period: Period, canMoney: boolean): PipelineResultsData {
  return { state: 'error', reference: false, canMoney, unavailable: true, calculatedAt: '', periodDescription: `Leads del periodo seleccionado: ${period.label}`, periodNoun: period.label.toLowerCase(), periodShort: period.label, observationDescription: 'cálculo no disponible', stalled: { count: null, unknown: 0 }, origins: [], advertising: null };
}

/** Fixed local-only review data, adapted to the SAME component contract as production. */
export function makePipelineReferenceFixture(canMoney: boolean, state: PipelineResultsState = 'normal') {
  const reached = [321, 129, 123, 95, 56], current = [12, 5, 11, 39, 56];
  const steps: CohortStep[] = BOARD_STAGES.map((s, i) => ({ stage: s.key, label: s.label, reached: reached[i], convPct: i ? pipelinePercent(reached[i], reached[i - 1]) : null }));
  const summary: PipelineSnapshot = { total: 321, open: 67, won: 56, lost: 198, current: { lead: 12, qualified: 5, booked: 11, attended: 39, paid: 56 }, tabs: { all: 123, reply: 14, waiting: 3, lost: 198 }, losses: { precio: 0, horario: 0, no_respondio: 198, no_asistio: 0, otro: 0 }, money: canMoney ? { booked: 790000, attended: 0, paid: 4465000 } : null, stalled: { count: 6, unknown: 0 } };
  const names = ['Laura Gómez', 'Mateo Ríos', 'Sara Peña', 'Juan Ospina', 'Valentina Cruz', 'Andrés Mejía', 'Camila Torres', 'Diego Rojas', 'Paula Vega', 'Felipe Duarte', 'Natalia León', 'Simón Ruiz', 'Daniela Mora', 'Tomás Herrera', 'Isabel Castaño', 'Julián Pardo', 'Lucía Arango', 'Emilio Salas'];
  const snippets = ['¿Cuánto vale el corte?', 'Corte · quiere el próximo miércoles', 'Corte · jue 20 nov, 11:00', 'Corte · atendido el 14 nov', 'Corte con barba · pago registrado'];
  const cards: BoardCard[] = [];
  let index = 0;
  BOARD_STAGES.forEach((stage, n) => {
    for (let i = 0; i < current[n]; i++) {
      const name = names[index % names.length], response = n === 0 && i < 10 || n === 1 && i < 4;
      cards.push({ id: `reference-sale-${index++}`, contactId: 'reference-contact', conversationId: response ? 'reference-conversation' : null, stage: stage.key, status: stage.key === 'paid' ? 'won' : 'open', name, originChip: { label: 'WhatsApp', tone: '' }, originDetail: null, adName: null, isTestAd: false, stageSince: '2026-11-14T16:00:00Z', lastMessageAt: '2026-10-29T13:40:00Z', spokeLast: response ? 'customer' : 'business', lostReason: null, lostNote: null, closedAt: null, paidAmount: canMoney && n === 4 ? '60000' : null, paidMethod: null, lastMessageText: snippets[n], qualService: n === 1 ? 'Corte' : null, qualTimeframe: n === 1 ? 'el próximo miércoles' : null, qualifiedBy: null, apptStartAt: n >= 2 ? '2026-11-20T16:00:00Z' : null, apptStatus: n === 2 ? 'scheduled' : n > 2 ? 'completed' : null, apptTz: 'America/Bogota', apptListAmount: canMoney && n >= 2 ? '60000' : null, stale: null, avatar: name.split(' ').map(x => x[0]).join(''), nameMuted: false, apptId: n >= 2 ? 'reference-appointment' : null, apptService: n >= 2 ? 'Corte' : null, apptStaffName: null, hasPayment: n === 4, paymentTracked: true });
    }
  });
  // Reference order starts with the fourteen conversations awaiting a person.
  cards.sort((a, b) => Number(b.spokeLast === 'customer') - Number(a.spokeLast === 'customer'));
  const results: PipelineResultsData = { state, reference: true, canMoney, calculatedAt: '2026-11-19T13:40:00Z', periodDescription: 'Leads iniciados del 1 al 31 oct 2026', periodNoun: 'octubre', periodShort: 'Oct 2026', observationDescription: 'resultados observados hasta hoy, 19 nov', stalled: { count: 6, unknown: 0 }, origins: [{ name: 'WhatsApp directo', opened: 180, paid: 38, color: '#25A35A' }, { name: 'Página de reservas', opened: 45, paid: 8, color: '#3D7CC0' }, { name: 'Anuncios', opened: 96, paid: 10, color: '#E08A5B' }], advertising: canMoney ? { spend: 300000, opened: 96, paid: 10 } : null };
  const period = resolvePeriod({ period: '2026-10' }, new Date('2026-11-19T13:40:00Z'), 'America/Bogota');
  return { cards, summary, cohort: { steps, size: 321, lost: 198, topLoss: null }, results, period, periodMonths: [{ key: '2026-10', label: 'Octubre 2026', group: 'month' as const }, { key: '2026-11', label: 'Noviembre 2026', group: 'month' as const }], pagination: { page: 1, pageSize: 10, total: 123 } };
}
