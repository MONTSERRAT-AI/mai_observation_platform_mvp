"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ModuleSurface } from "@/components/ui/module/ModuleSurface";
import { OVERLAY_SCRIM, useTrappedPanel } from "@/components/ui/Overlay";
import { METRICS, type MetricId } from "@worker/metrics/dictionary.js";
import { MetricInfo } from "@/components/ui/MetricInfo";
import { CompareTag } from "@/components/ui/CompareTag";
import { comparePoints } from "@/lib/comparison";

/** The money each Pipeline step shows, as a dictionary metric (its name, info and definition).
 *  fase-1 D: only Pagó keeps one — «Valor reservado» and «Asistieron sin cobro» (list prices that
 *  read $0 almost always) left the summary. */
const STAGE_MONEY_METRIC: Record<'paid', MetricId> = { paid: 'cobrado_cohorte' };
import { FILTER_BUTTON, FilterBar, FilterSelect, PeriodFilter, ResultsHeader } from "@/components/ui/FilterBar";
import { PipelineFicha } from "./PipelineFicha";
import { PipelineBoard } from "./PipelineBoard";
import type { PipelineColumnScope } from "@/lib/pipelineColumnScope";
import { priceLabelCOP } from "@/lib/money";
import { ORIGIN_GROUPS } from "@/lib/originDisplay";
import { appendReplyDraft, draftKey } from "@/lib/inboxDrafts";
import { BOARD_STAGES, LOST_REASON_LABEL, LOST_REASONS, STAGE_LABEL, apptWhenLine, agoShort, saleTagOf, type SaleTag, pipelineNextAction, reminderText, qualificationLineOf, originLineOf, originTitleOf, type BoardCard, type CohortStep } from "@/lib/pipelineBoard";
import { markOpportunityLostAction, qualifyOpportunityAction, reopenOpportunityAction, unqualifyOpportunityAction } from "@/lib/pipelineActions";
import { confirmAppointmentAction } from "@/lib/schedulingActions";
import type { Period, PeriodOption } from "@/lib/pipelinePeriod";
import type { PipelineSnapshot, PipelineTab } from "@worker/db/repositories/pipeline.js";
import "./pipeline.css";
interface Filters {
  origin: string;
  campaign: string;
  ad: string;
  status: string;
  q: string;
  stage: string;
  tab: PipelineTab;
  loss: string;
}
interface Props {
  clientId: string;
  cards: BoardCard[];
  initialCard: BoardCard | null;
  summary: PipelineSnapshot;
  /** pipeline-board-2 §1: the resolved scope every board column loads under. */
  boardScope: PipelineColumnScope;
  /** Each board column's total under that scope (the header count). */
  columnTotals: Record<BoardCard['stage'], number>;
  pagination: {
    page: number;
    pageSize: number;
    total: number;
  };
  period: Period;
  periodMonths: PeriodOption[];
  /** The business timezone (the period's custom-range form uses it for «today»). */
  timezone: string;
  cohort: {
    steps: CohortStep[];
    size: number;
    lost: number;
    /** D2: the same cohort in the comparison window (null for «Todo»). */
    compare?: { label: string; size: number; paid: number } | null;
  };
  reopenWindowDays: number;
  /** ux-3 C: the viewer holds pipeline.edit. Without it no card or drawer offers Calificar /
   *  Marcar perdida / Reabrir (and the actions refuse server-side regardless). */
  canEdit: boolean;
  /** pipeline-board-2 §4: the CURRENT lost rules, for «¿Cuándo se pierde una venta?». The settings
   *  link is only for a viewer who can change them (agency); everyone else is told who can. */
  lostRules: { autoLostAfterHours: number; settingsHref: string | null };
  campaigns: Array<{
    id: string;
    name: string;
  }>;
  ads: Array<{
    id: string;
    label: string;
    campaignId: string | null;
  }>;
  filters: Filters;
}
const INPUT = "pc-input";
const GHOST = "pc-button";
const MODAL_BTN = "pc-button pc-primary";
const TABS: Array<{
  key: PipelineTab;
  label: string;
}> = [{ key: 'all', label: 'Abiertas y ganadas' }, { key: 'reply', label: 'Por responder' }, { key: 'waiting', label: 'Esperando al cliente' }, { key: 'lost', label: 'Perdidas' }];
/** Existing browser preferences survive the compact layout and server rendering. */
function makePref(key: string, fallback: string) {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read() {
      try { return localStorage.getItem(key) ?? fallback; }
      catch { return fallback; }
    },
    server: () => fallback,
    write(value: string) {
      try { localStorage.setItem(key, value); } catch { /* restricted storage */ }
      listeners.forEach(listener => listener());
    },
  };
}
const viewPref = makePref('mai.pipelineView', 'list');
// data-2 / D2: the default is this calendar month. A new key, so a «Todo» stored under the old
// default (it used to be written whenever no period was chosen) does not override D2.
const periodPref = makePref('mai.pipelinePeriod.v2', 'this_month');
/** fase-1 D — a sale's tag: amber «Sin cerrar», neutral «Próxima · …», red «No asistió». */
function SaleTagChip({ tag }: { tag: SaleTag }) {
  return <span className={`pc-tag pc-tag-${tag.tone}`} data-sale-tag={tag.tone} title={tag.text}>{tag.tone !== 'neutral' ? <i aria-hidden /> : null}<span>{tag.text}</span></span>;
}

export function PipelinePanel({ clientId, cards, initialCard, summary, boardScope, columnTotals, pagination, period, periodMonths, timezone, cohort, reopenWindowDays, canEdit, lostRules, campaigns, ads, filters }: Props) {
  const router = useRouter(), pathname = usePathname(), searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<BoardCard | null>(initialCard);
  const [modal, setModal] = useState<{
    kind: 'qualify' | 'lost';
    card: BoardCard;
  } | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false), [lostHelpOpen, setLostHelpOpen] = useState(false), [searchOpen, setSearchOpen] = useState(Boolean(filters.q));
  const view = useSyncExternalStore(viewPref.subscribe, viewPref.read, viewPref.server);
  // A completed action changes what the columns hold → they reload from their first 20.
  const [boardReload, setBoardReload] = useState(0);
  const now = new Date();
  const go = (patch: Record<string, string | null>) => {
    if ('period' in patch)
      periodPref.write(patch.period || 'this_month');
    const params = new URLSearchParams(searchParams.toString());
    if (!('page' in patch))
      params.delete('page');
    for (const [key, value] of Object.entries(patch)) {
      if (value)
        params.set(key, value);
      else
        params.delete(key);
    }
    startTransition(() => router.replace(`${pathname}${params.size ? '?' + params : ''}`, { scroll: false }));
  };
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current)
      return;
    restored.current = true;
    const saved = periodPref.read();
    if (!searchParams.has('period') && saved !== 'this_month' && saved !== 'custom')
      go({ period: saved });
    // A shared URL's explicit period always wins. Restore only on the first visit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const run = (fn: () => Promise<{
    ok: boolean;
    error?: string;
  }>) => {
    setError(null);
    startTransition(async () => {
      try {
        const result = await fn();
        if (!result.ok)
          setError(result.error ?? 'No se pudo completar la acción.');
        else {
          setModal(null);
          setSelected(null);
          setBoardReload(n => n + 1);
          router.refresh();
        }
      }
      catch {
        setError('No se pudo confirmar el resultado. Revisa la venta antes de repetir la acción.');
      }
    });
  };
  const closeDetail = () => { setSelected(null); if (searchParams.has('opp'))
    go({ opp: null, page: String(pagination.page) }); };
  const action = (card: BoardCard) => {
    switch (pipelineNextAction(card, now)) {
      case 'respond':
      case 'write':
        router.push(`/clients/${clientId}/inbox?c=${card.conversationId}`);
        break;
      case 'qualify':
        // Only a viewer with pipeline.edit qualifies; anyone else opens the sale.
        if (canEdit) setModal({ kind: 'qualify', card });
        else setSelected(card);
        break;
      case 'schedule':
        router.push(`/clients/${clientId}/scheduling/agenda?book=${card.contactId}`);
        break;
      case 'confirm':
        if (card.apptId)
          run(() => confirmAppointmentAction(clientId, card.apptId!));
        break;
      case 'remind':
        if (card.conversationId) {
          appendReplyDraft(draftKey(clientId, card.conversationId), reminderText(card, now), `appointment:${card.apptId ?? card.id}`);
          router.push(`/clients/${clientId}/inbox?c=${card.conversationId}`);
        }
        break;
      case 'collect':
        router.push(`/clients/${clientId}/scheduling/agenda?appt=${card.apptId}&return=${card.contactId}`);
        break;
      default: setSelected(card);
    }
  };
  const setTab = (tab: PipelineTab) => go({ tab: tab === 'all' ? null : tab, stage: null, status: null, loss: null });
  const paid = cohort.steps.find(s => s.stage === 'paid')?.reached ?? 0;
  const rate = cohort.size ? Math.round(100 * paid / cohort.size) : null;
  // Per-card amounts are about ONE sale; the summary figures are the dictionary's cohort metrics
  // (docs/data/metrics.md §2.3), named with the period they belong to.
  const labels = { booked: 'Precio de la cita', attended: 'Sin cobro registrado', paid: 'Cobrado registrado' };
  const summaryLabels = { paid: `${METRICS.cobrado_cohorte.label} ${period.inPhrase}` };
  // fase-1 D: the big rate and ONLY its comparison («▲ 4 pts vs oct»); every figure behind it lives
  // in its ⓘ (the dictionary line, the counts, the previous period, «hasta hoy»).
  const prev = cohort.compare, prevRate = prev && prev.size ? Math.round(100 * prev.paid / prev.size) : null;
  const rateCompare = prev ? comparePoints(rate, prevRate, period, `${prev.paid} de ${prev.size}${prevRate !== null ? ` · ${prevRate} %` : ''}`) : null;
  const conversionDetail = <>
    <span className="block">{paid} de {cohort.size} ventas que entraron</span>
    {prev ? <span className="block" data-cohort-compare>{prev.label}: {prev.paid} de {prev.size}{prevRate !== null ? ` · ${prevRate} %` : ''}</span> : null}
    <span className="block">{summary.open} abiertas · {summary.won} ganadas · {summary.lost} perdidas</span>
    <span className="mt-1.5 block">Hasta hoy: cuenta el pago aunque se haya registrado después del periodo. Son ventas, no personas únicas.</span>
    <span className="mt-1.5 block">Barras: la etapa actual de las ventas no perdidas. «Llegaron»: el recorrido acumulado, incluidas las que se perdieron después; esas cifras no se suman.</span>
  </>;
  // The choices only the «más filtros» sheet holds (origin has its own control in the bar).
  const moreFilters = [filters.campaign, filters.ad, filters.status].filter(Boolean).length;
  const localFilters = Boolean(filters.q || filters.stage || filters.status || filters.loss || filters.tab !== 'all');
  const chips: Array<{
    label: string;
    patch: Record<string, string | null>;
  }> = [
    ...(filters.origin ? [{ label: `Origen: ${ORIGIN_GROUPS.find(g => g.key === filters.origin)?.label ?? filters.origin}`, patch: { origin: null, campaign: null, ad: null } }] : []),
    ...(filters.campaign ? [{ label: `Campaña: ${campaigns.find(c => c.id === filters.campaign)?.name ?? ''}`, patch: { campaign: null, ad: null } }] : []),
    ...(filters.ad ? [{ label: `Anuncio: ${ads.find(a => a.id === filters.ad)?.label ?? ''}`, patch: { ad: null } }] : []),
    ...(filters.stage ? [{ label: `Etapa: ${STAGE_LABEL[filters.stage as BoardCard['stage']]}`, patch: { stage: null } }] : []),
    ...(filters.status ? [{ label: `Estado: ${filters.status === 'open' ? 'Abiertas' : filters.status === 'won' ? 'Ganadas' : 'Perdidas'}`, patch: { status: null } }] : []),
    ...(filters.q ? [{ label: `Búsqueda: ${filters.q}`, patch: { q: null } }] : []),
    ...(filters.loss ? [{ label: `Motivo: ${LOST_REASON_LABEL[filters.loss as keyof typeof LOST_REASON_LABEL]}`, patch: { loss: null } }] : []),
  ];
  // §4: in Perdidas a paid sale cannot be lost, so Pagó shows only when something is actually there.
  const boardStages = filters.tab === 'lost' && !columnTotals.paid ? BOARD_STAGES.filter(s => s.key !== 'paid') : BOARD_STAGES;
  const rangeStart = pagination.total ? (pagination.page - 1) * pagination.pageSize + 1 : 0, rangeEnd = Math.min(pagination.page * pagination.pageSize, pagination.total);
  const stageOptions = [{ value: '', label: `Todas las etapas · ${summary.tabs[filters.tab]}` }, ...BOARD_STAGES.map(s => ({ value: s.key, label: `${s.label} · ${summary.current[s.key]} aquí ahora` }))];
  const renderSale = (card: BoardCard, board = false) => {
    // Without pipeline.edit, «Calificar» is not this viewer's next action: the card opens the sale.
    const next = pipelineNextAction(card, now);
    const kind = next === 'qualify' && !canEdit ? 'detail' : next, label = { respond: 'Responder', qualify: 'Calificar', schedule: 'Agendar', write: 'Escribir', confirm: 'Confirmar', remind: 'Recordar', collect: 'Cobrar', detail: 'Ver venta' }[kind];
    const amount = card.stage === 'paid' ? card.paidAmount : card.stage === 'booked' || (card.stage === 'attended' && card.paymentTracked && !card.hasPayment) ? card.apptListAmount : null;
    // fase-1 D: a Reservó card ahead says its day in its tag; the line then says what and whether confirmed.
    const tag = saleTagOf(card, now);
    const context = card.stage === 'lead' ? card.lastMessageText ? `“${card.lastMessageText}”` : 'Sin mensajes registrados' : card.stage === 'qualified' ? qualificationLineOf(card) ?? 'Sin datos de calificación' : tag?.tone === 'neutral' ? `${card.apptService?.trim() || 'Cita'} · ${card.apptStatus === 'confirmed' ? 'Confirmada' : 'Sin confirmar'}` : apptWhenLine(card, now) ?? (card.stage === 'paid' ? 'Pago registrado' : 'Asistencia registrada');
    const attention = card.spokeLast === 'customer' && card.status === 'open' && ['lead', 'qualified'].includes(card.stage);
    // The wait time is its own part so the compact card can keep it visible when the text shortens.
    const waitTail = card.status !== 'lost' && (card.stage === 'lead' || card.stage === 'qualified') && card.lastMessageAt ? ` · ${agoShort(card.lastMessageAt, now)}` : '';
    const statusHead = card.status === 'lost' ? `Perdida · ${card.lostReason ? LOST_REASON_LABEL[card.lostReason] : 'Sin motivo'}` : card.stage === 'lead' || card.stage === 'qualified' ? card.spokeLast === 'customer' ? 'Espera tu respuesta' : card.lastMessageAt ? 'Esperando al cliente' : 'Sin conversación reciente' : card.stage === 'booked' ? card.apptUnclosed ? 'Cita sin cerrar' : card.apptStatus === 'confirmed' ? 'Cita confirmada' : new Date(card.apptStartAt ?? 0) <= now ? 'Revisar el estado de la cita' : 'Sin confirmar' : card.stage === 'attended' ? !card.paymentTracked ? 'Histórica · fuera del seguimiento de cobros' : card.hasPayment ? 'Pago registrado' : 'Revisar registro de cobro' : card.paidMethod ?? 'Pago registrado';
    const status = statusHead + waitTail;
    if (board) {
      // pipeline-board-2 §3 — the compact board card: same information in three tight lines.
      // The whole card opens the drawer; the action button keeps its own action.
      const amountLabel = labels[card.stage as keyof typeof labels];
      return <article key={card.id} className={`pc-sale-card pc-card ${selected?.id === card.id ? 'pc-selected' : ''}`} aria-current={selected?.id === card.id || undefined} onClick={e => { if (!(e.target as HTMLElement).closest('button, a')) setSelected(card); }}>
     <div className="pc-card-top"><span className="pc-avatar" aria-hidden>{card.avatar}</span><button type="button" className="pc-name" title={card.name} onClick={() => setSelected(card)}>{card.name}</button><span className={`pc-origin ${card.originChip.tone}`} title={originTitleOf(card)}>{originLineOf(card)}</span></div>
     <div className="pc-card-context"><p title={context}>{context}</p>{amount !== null ? <strong className={card.stage === 'paid' ? 'pc-collected' : ''} title={amountLabel} aria-label={`${amountLabel}: ${priceLabelCOP(amount)}`}>{priceLabelCOP(amount)}</strong> : null}</div>
     <div className="pc-card-foot">{tag ? <SaleTagChip tag={tag} /> : <span className={attention ? 'pc-attention' : ''} title={status}><span>{statusHead}</span>{waitTail ? <span>{waitTail}</span> : null}</span>}<button type="button" className={`pc-button ${kind === 'respond' ? 'pc-primary' : ''}`} disabled={pending} aria-label={`${label}: ${card.name}`} onClick={() => action(card)}>{label}</button></div>
    </article>;
    }
    return <article key={card.id} className={`pc-sale ${amount === null ? 'pc-no-amount' : ''} ${selected?.id === card.id ? 'pc-selected' : ''}`} aria-current={selected?.id === card.id || undefined}>
   <div className="pc-contact"><span className="pc-avatar" aria-hidden>{card.avatar}</span><div><button type="button" className="pc-name" onClick={() => setSelected(card)}>{card.name}</button><p>{originLineOf(card)}</p></div></div>
   <span className="pc-sale-stage">{STAGE_LABEL[card.stage]}</span>
   <div className="pc-context"><p>{context}</p>
    {tag ? <SaleTagChip tag={tag} /> : <span className={attention ? 'pc-attention' : ''}>{status}</span>}
   </div>
   <div className={`pc-money ${card.stage === 'paid' ? 'pc-collected' : ''}`}>{amount !== null ? <><strong>{priceLabelCOP(amount)}</strong><span>{labels[card.stage as keyof typeof labels]}</span></> : <span aria-label="Importe no disponible">—</span>}</div>
   <div className="pc-action"><button type="button" className={`pc-button ${kind === 'respond' ? 'pc-primary' : ''}`} disabled={pending} aria-label={`${label}: ${card.name}`} onClick={() => action(card)}>{label}</button></div>
  </article>;
  };
  // ux-4 A: the board and the sale ficha share ONE row. The ficha is docked beside the board
  // (FichaDock, inset on the canvas), never over it: the board shrinks and scrolls horizontally
  // inside its own area, and closing the ficha gives it the full width back.
  return <ModuleSurface label="Pipeline">
  <div className="flex min-h-0 min-w-0 flex-1" data-pipeline-row>
  <div className="pipeline-compact min-h-0 min-w-0 flex flex-1 flex-col bg-surface">
  <div className="pc-surface">
   <div className="pc-header"><ResultsHeader title="Pipeline" filters={<FilterBar>
    <PeriodFilter period={period} months={periodMonths} allowAll tz={timezone} label="Periodo en que entraron las ventas" onPeriod={(key, from, to) => go({ period: key === 'this_month' ? null : key, from: from ?? null, to: to ?? null })}/>
    <FilterSelect label="Origen" className="max-md:hidden" value={filters.origin} onChange={value => go({ origin: value || null, campaign: null, ad: null })} options={[{ value: '', label: 'Todos los orígenes' }, ...ORIGIN_GROUPS.map(g => ({ value: g.key, label: g.label }))]}/>
    <button type="button" className={`${FILTER_BUTTON} ${moreFilters ? 'border-foreground' : ''}`} onClick={() => setFiltersOpen(true)} aria-label={moreFilters ? `Más filtros de Pipeline: ${moreFilters} activos` : 'Más filtros de Pipeline'}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden><path d="M3 7h8m5 0h5M3 17h3m5 0h10M11 4v6M6 14v6"/></svg>{moreFilters ? <span aria-hidden className="tabular-nums">{moreFilters}</span> : null}</button>
   </FilterBar>}/></div>
   <section className="pc-overview" aria-label="Resumen de las ventas que entraron en el periodo">
    <div className="pc-conversion" data-kpi="conversion_pago"><div><strong>{rate === null ? '—' : `${rate}%`}</strong><span className="pc-conversion-label">{METRICS.conversion_pago.label.toLocaleLowerCase('es')}<MetricInfo id="conversion_pago" period={period.key !== 'all' ? period : undefined} detail={conversionDetail} className="pc-metric-info" /></span></div>{rateCompare ? <CompareTag view={rateCompare} className="pc-conversion-compare" /> : null}<button type="button" className="pc-mobile-queue pc-attention" onClick={() => setTab('reply')}>{summary.tabs.reply} por responder</button></div>
    <div className="pc-stage-grid" role="group" aria-label="Filtrar ventas por etapa actual">{cohort.steps.map(step => <div className="pc-stage-cell" key={step.stage}><button type="button" className="pc-stage" aria-label={`${step.label}: ${summary.current[step.stage]} aquí ahora; ${step.reached} ${step.stage === 'lead' ? 'iniciaron' : 'llegaron hasta aquí'}. Filtrar ventas`} aria-pressed={filters.stage === step.stage} onClick={() => go({ stage: filters.stage === step.stage ? null : step.stage })}>
     <div className="pc-stage-title"><strong>{step.label}</strong><span>{step.convPct === null ? step.stage === 'lead' ? 'Inicio' : 'Sin base previa' : `${step.convPct}% del paso anterior`}</span></div>
     <p><b>{summary.current[step.stage]}</b><span>{step.stage === 'paid' ? 'con pago registrado' : 'aquí ahora'}</span></p><span>{step.reached} {step.stage === 'lead' ? 'iniciaron' : 'llegaron hasta aquí'}</span>
    </button>
     {step.stage === 'booked' && summary.unclosedBooked > 0 ? <div className="pc-stage-unclosed" data-unclosed-booked><SaleTagChip tag={{ tone: 'warn', text: `${summary.unclosedBooked} sin cerrar` }} /><MetricInfo id="ventas_cita_sin_cerrar" detail={summary.money ? `${priceLabelCOP(summary.money.unclosed)} en precio de lista de esas citas, aparte de lo cobrado.` : undefined} className="pc-metric-info" /></div> : null}
     {summary.money && step.stage === 'paid' ? <div className={`pc-stage-money ${step.stage === 'paid' ? 'pc-collected' : ''}`} data-kpi={STAGE_MONEY_METRIC[step.stage as keyof typeof summaryLabels]}><strong>{priceLabelCOP(summary.money[step.stage as keyof typeof summaryLabels])}</strong><span className="pc-stage-money-label"><span>{summaryLabels[step.stage as keyof typeof summaryLabels]}</span><MetricInfo id={STAGE_MONEY_METRIC[step.stage as keyof typeof summaryLabels]} className="pc-metric-info" /></span></div> : null}
     <div className="pc-track" aria-hidden><span style={{ width: `${cohort.size ? 100 * summary.current[step.stage] / cohort.size : 0}%` }}/></div>
    </div>)}</div>
    <div className="pc-mobile-stage"><Select label="Etapa actual · filtra las ventas de abajo" value={filters.stage} onChange={stage => go({ stage })} options={stageOptions}/><p>{filters.stage ? `${summary.current[filters.stage as BoardCard['stage']]} aquí ahora · ${cohort.steps.find(s => s.stage === filters.stage)?.reached ?? 0} llegaron hasta aquí` : `${summary.tabs.all} abiertas y ganadas`}</p></div>
   </section>
   <section className="pc-sales" aria-label="Ventas para gestionar" aria-busy={pending}>
    <div className="pc-toolbar"><nav className="pc-tabs" aria-label="Vistas de ventas">{TABS.map(t => <button type="button" key={t.key} aria-pressed={filters.tab === t.key} onClick={() => setTab(t.key)}>{t.key === 'reply' ? <i aria-hidden/> : null}{t.label} · {summary.tabs[t.key]}</button>)}</nav>
     <div className="pc-mobile-view"><Select label="Mostrar ventas" value={filters.tab} onChange={value => setTab(value as PipelineTab)} options={TABS.map(t => ({ value: t.key, label: `${t.label} · ${summary.tabs[t.key]}` }))}/></div>
     <button type="button" className="pc-button pc-search-toggle" aria-expanded={searchOpen} onClick={() => setSearchOpen(!searchOpen)} aria-label="Buscar ventas"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg></button>
     <form key={filters.q} className={`pc-search ${searchOpen ? 'pc-search-open' : ''}`} onSubmit={e => { e.preventDefault(); const form = new FormData(e.currentTarget); go({ q: String(form.get('q') ?? '').trim() }); }}><input type="search" name="q" defaultValue={filters.q} placeholder="Nombre, teléfono o usuario" aria-label="Buscar ventas por contacto" className="pc-input"/><button type="submit" className="pc-button" aria-label="Aplicar búsqueda">Buscar</button></form>
     <div className="pc-view-toggle" role="group" aria-label="Presentación de ventas">{['list', 'board'].map(v => <button key={v} type="button" aria-pressed={view === v} onClick={() => viewPref.write(v)}>{v === 'list' ? 'Lista' : 'Tablero'}</button>)}</div></div>
    <p className="pc-scope">Etapa, estado, vista y búsqueda: solo las ventas de abajo. El resumen conserva el periodo y los filtros de origen.</p>
    {chips.length > 0 ? <div className="pc-chips" aria-label="Filtros activos">{chips.map(c => <button type="button" key={c.label} onClick={() => go(c.patch)} aria-label={`Quitar ${c.label}`}>{c.label} <span aria-hidden>×</span></button>)}</div> : null}
    {filters.tab === 'lost' ? <div className="pc-lost-bar">{summary.lost > 0 ? <div className="pc-chips" aria-label="Motivos de pérdida">{LOST_REASONS.map(reason => <button type="button" aria-pressed={filters.loss === reason} key={reason} onClick={() => go({ loss: filters.loss === reason ? null : reason })}>{LOST_REASON_LABEL[reason]} · {summary.losses[reason]}</button>)}</div> : null}<button type="button" className="pc-help pc-lost-help" onClick={() => setLostHelpOpen(true)}>¿Cuándo se pierde una venta? ⓘ</button></div> : null}
    {error ? <p role="alert" className="pc-error">{error}</p> : null}
    {cards.length === 0 ? <div className="pc-empty"><h2>{summary.total === 0 ? 'No entraron ventas en este ámbito' : filters.q ? 'Sin coincidencias para esta búsqueda' : 'Sin ventas en esta vista'}</h2><p>{summary.total === 0 ? 'Prueba otro periodo u origen.' : `${summary.total} ventas en el resumen. Ajusta los filtros del listado para ver otras ventas.`}</p>{localFilters ? <button className="pc-button" onClick={() => go({ stage: null, q: null, status: null, tab: null, loss: null })}>Ver todas las ventas del periodo</button> : null}</div> : <>
     <div className={`pc-list ${view === 'board' ? 'pc-list-on-mobile' : ''}`}><div className="pc-list-heading"><span>Contacto · origen</span><span>Etapa</span><span>Qué está pasando</span><span>Importe · COP</span><span>Siguiente paso</span></div>{cards.map(c => renderSale(c))}</div>
     {view === 'board' ? <PipelineBoard clientId={clientId} scope={boardScope} stages={boardStages} totals={columnTotals} reloadToken={boardReload} renderCard={c => renderSale(c, true)}/> : null}
    </>}
    <footer className={`pc-pagination ${view === 'board' ? 'pc-pagination-list-only' : ''}`}><span>{rangeStart}–{rangeEnd} de {pagination.total} ventas</span><div><button type="button" className="pc-button" disabled={pending || pagination.page <= 1} onClick={() => go({ page: String(pagination.page - 1) })}>Anterior</button><span>Página {pagination.page} de {Math.ceil(pagination.total / pagination.pageSize) || 1}</span><button type="button" className="pc-button" disabled={pending || rangeEnd >= pagination.total} onClick={() => go({ page: String(pagination.page + 1) })}>Siguiente</button></div></footer>
   </section>
  </div>
  {filtersOpen ? <ModalShell title="Filtros de Pipeline" onClose={() => setFiltersOpen(false)}><p className="text-xs text-muted">Origen, campaña y anuncio afectan el resumen y las ventas. Estado solo afecta el listado.</p><Select label="Origen" value={filters.origin} onChange={value => go({ origin: value, campaign: null, ad: null })} options={[{ value: '', label: 'Todos los orígenes' }, ...ORIGIN_GROUPS.map(g => ({ value: g.key, label: g.label }))]}/>{filters.origin === 'anuncio' ? <><Select label="Campaña" value={filters.campaign} onChange={campaign => go({ campaign, ad: null })} options={[{ value: '', label: 'Todas las campañas' }, ...campaigns.map(c => ({ value: c.id, label: c.name }))]}/>{filters.campaign ? <Select label="Anuncio" value={filters.ad} onChange={ad => go({ ad })} options={[{ value: '', label: 'Todos los anuncios' }, ...ads.filter(a => a.campaignId === filters.campaign).map(a => ({ value: a.id, label: a.label }))]}/> : null}</> : null}<Select label="Estado del listado" value={filters.status} onChange={status => go({ status, tab: status === 'lost' ? 'lost' : filters.tab === 'lost' ? 'all' : filters.tab })} options={[{ value: '', label: 'Todos los estados de la vista' }, { value: 'open', label: 'Abiertas' }, { value: 'won', label: 'Ganadas' }, { value: 'lost', label: 'Perdidas' }]}/><button className="pc-button pc-primary" onClick={() => setFiltersOpen(false)}>Ver resultados</button></ModalShell> : null}
  {lostHelpOpen ? <LostRulesModal rules={lostRules} reopenWindowDays={reopenWindowDays} onClose={() => setLostHelpOpen(false)}/> : null}
  {modal?.kind === 'qualify' ? <QualifyModal card={modal.card} pending={pending} onClose={() => setModal(null)} onSubmit={(service, timeframe) => run(() => qualifyOpportunityAction(clientId, modal.card.id, { service, timeframe }))}/> : null}
  {modal?.kind === 'lost' ? <LostModal card={modal.card} pending={pending} onClose={() => setModal(null)} onSubmit={(reason, note) => run(() => markOpportunityLostAction(clientId, modal.card.id, { reason, note }))}/> : null}
  </div>
  {selected ? <PipelineFicha clientId={clientId} opportunityId={selected.id} name={selected.name} pending={pending} modalOpen={!!modal} onClose={closeDetail} onQualify={() => setModal({ kind: 'qualify', card: selected })} onUnqualify={() => run(() => unqualifyOpportunityAction(clientId, selected.id))} onLose={() => setModal({ kind: 'lost', card: selected })} onReopen={() => run(() => reopenOpportunityAction(clientId, selected.id))}/> : null}
  </div>
 </ModuleSurface>;
}
function ModalShell({ title, children, onClose }: {
  title: string;
  children: React.ReactNode;
  onClose: () => void;
}) {
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);
  const close = useCallback(() => closeRef.current(), []);
  const panelRef = useTrappedPanel({ active: true, onClose: close });
  return (<div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-5">
   <button type="button" aria-label={`Cerrar ${title}`} className={OVERLAY_SCRIM} onClick={close}/>
   <section ref={panelRef} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} className="relative z-50 flex w-full flex-col gap-3 rounded-t-2xl border border-line bg-surface p-4 sm:max-w-md sm:rounded-2xl sm:p-5">
    <h2 className="text-base font-semibold text-foreground">{title}</h2>
    {children}
   </section>
  </div>);
}
/** "72 horas (3 días)" — the real configured value, never a hard-coded one. */
export function hoursLabel(hours: number): string {
  const h = `${hours} ${hours === 1 ? 'hora' : 'horas'}`;
  return hours >= 24 && hours % 24 === 0 ? `${h} (${hours / 24} ${hours === 24 ? 'día' : 'días'})` : h;
}
/** pipeline-board-2 §4 — when a sale is lost, explained from the client's CURRENT settings. */
function LostRulesModal({ rules, reopenWindowDays, onClose }: {
  rules: { autoLostAfterHours: number; settingsHref: string | null };
  reopenWindowDays: number;
  onClose: () => void;
}) {
  return (<ModalShell title="¿Cuándo se pierde una venta?" onClose={onClose}>
   <ul className="pc-lost-rules">
    <li><strong>Sin respuesta del cliente.</strong> Una venta en Lead o Calificado se marca perdida con el motivo «{LOST_REASON_LABEL.no_respondio}» cuando el negocio escribió último y el cliente no contesta en <b>{hoursLabel(rules.autoLostAfterHours)}</b>. Si el cliente escribió último, nunca se pierde sola.</li>
    <li><strong>Inasistencia.</strong> Al marcar una cita como inasistencia en la Agenda, su venta se marca perdida con el motivo «{LOST_REASON_LABEL.no_asistio}» y aparece aquí en Reservó.</li>
    <li><strong>A mano.</strong> Desde la venta, «Marcar perdida» con un motivo: {LOST_REASONS.map(r => LOST_REASON_LABEL[r]).join(', ')}. «{LOST_REASON_LABEL.otro}» pide una nota.</li>
    <li>Si el cliente vuelve a escribir o reserva en los <b>{reopenWindowDays} {reopenWindowDays === 1 ? 'día' : 'días'}</b> siguientes, la misma venta se reabre. Una venta con pago registrado no se pierde.</li>
   </ul>
   <p className="text-xs text-muted">Cada venta perdida aparece en la etapa en la que estaba al perderse.</p>
   <p className="text-xs text-muted">{rules.settingsHref ? <>Las horas y los días se cambian en <a className="underline" href={rules.settingsHref}>Configuración de atribución → Pipeline de ventas</a>.</> : 'Las horas y los días los cambia la agencia en Configuración de atribución → Pipeline de ventas.'}</p>
   <button type="button" className="pc-button pc-primary" onClick={onClose}>Entendido</button>
  </ModalShell>);
}
function QualifyModal({ card, pending, onClose, onSubmit }: {
  card: BoardCard;
  pending: boolean;
  onClose: () => void;
  onSubmit: (service: string, timeframe: string) => void;
}) {
  const [service, setService] = useState("");
  const [timeframe, setTimeframe] = useState("");
  return (<ModalShell title={`Calificar — ${card.name}`} onClose={onClose}>
   <p className="text-xs text-muted">La evidencia: qué servicio quiere y para cuándo.</p>
   <label className="flex flex-col gap-1 text-xs font-medium text-foreground">Servicio de interés<input value={service} onChange={(e) => setService(e.target.value)} placeholder="Ej. Corte + barba" className={`${INPUT} w-full`}/></label>
   <label className="flex flex-col gap-1 text-xs font-medium text-foreground">Plazo<input value={timeframe} onChange={(e) => setTimeframe(e.target.value)} placeholder="Ej. esta semana" className={`${INPUT} w-full`}/></label>
   <div className="flex justify-end gap-2 pt-1">
    <button type="button" className={GHOST} onClick={onClose}>Cancelar</button>
    <button type="button" className={MODAL_BTN} disabled={pending || !service.trim() || !timeframe.trim()} onClick={() => onSubmit(service.trim(), timeframe.trim())}>Calificar</button>
   </div>
  </ModalShell>);
}
function LostModal({ card, pending, onClose, onSubmit }: {
  card: BoardCard;
  pending: boolean;
  onClose: () => void;
  onSubmit: (reason: string, note: string) => void;
}) {
  const [reason, setReason] = useState<string>("no_respondio");
  const [note, setNote] = useState("");
  const needsNote = reason === "otro";
  return (<ModalShell title={`Marcar perdida — ${card.name}`} onClose={onClose}>
   <label className="flex flex-col gap-1 text-xs font-medium text-foreground">Motivo
    <select value={reason} onChange={(e) => setReason(e.target.value)} className={`${INPUT} w-full`}>{LOST_REASONS.map((r) => <option key={r} value={r}>{LOST_REASON_LABEL[r]}</option>)}</select>
   </label>
   <label className="flex flex-col gap-1 text-xs font-medium text-foreground">Nota {needsNote ? <span className="text-danger">(obligatoria)</span> : <span className="font-normal text-faint">(opcional)</span>}
    <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} className="w-full resize-y rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-foreground outline-none focus:border-foreground"/>
   </label>
   <div className="flex justify-end gap-2 pt-1">
    <button type="button" className={GHOST} onClick={onClose}>Cancelar</button>
    <button type="button" className={MODAL_BTN} disabled={pending || (needsNote && !note.trim())} onClick={() => onSubmit(reason, note.trim())}>Marcar perdida</button>
   </div>
  </ModalShell>);
}
function Select({ label, value, onChange, options }: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: Array<{
    value: string;
    label: string;
  }>;
}) {
  return (<label className="pc-select">
   <span>{label}</span>
   <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} className={INPUT}>{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
  </label>);
}
