"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { OVERLAY_SCRIM, useTrappedPanel } from "@/components/ui/Overlay";
import { PeriodControl } from "@/components/ui/PeriodControl";
import { OpportunityDrawer } from "./OpportunityDrawer";
import { ORIGIN_GROUPS } from "@/lib/originDisplay";
import { appendReplyDraft, draftKey } from "@/lib/inboxDrafts";
import { BOARD_STAGES, LOST_REASON_LABEL, LOST_REASONS, STAGE_LABEL, apptWhenLine, agoShort, pipelineNextAction, reminderText, qualificationLineOf, originLineOf, type BoardCard, type CohortStep } from "@/lib/pipelineBoard";
import { markOpportunityLostAction, qualifyOpportunityAction, reopenOpportunityAction, unqualifyOpportunityAction } from "@/lib/pipelineActions";
import { confirmAppointmentAction } from "@/lib/schedulingActions";
import type { Period, PeriodOption } from "@/lib/pipelinePeriod";
import type { PipelineSnapshot, PipelineTab } from "@worker/db/repositories/pipeline.js";
import { PipelineResultsOverview } from "./PipelineResultsOverview";
import { buildPipelineResults, type PipelineResultsData } from "@/lib/pipelineResults";
import "./pipeline.css";
import "./pipeline-results.css";
interface Filters {
  origin: string;
  campaign: string;
  ad: string;
  status: string;
  q: string;
  stage: string;
  tab: PipelineTab;
  loss: string;
  stalled?: boolean;
}
export interface PipelinePanelProps {
  results?: PipelineResultsData;
  clientId: string;
  cards: BoardCard[];
  initialCard: BoardCard | null;
  summary: PipelineSnapshot | null;
  pagination: {
    page: number;
    pageSize: number;
    total: number;
  } | null;
  period: Period;
  periodMonths: PeriodOption[];
  cohort: {
    steps: CohortStep[];
    size: number;
    lost: number;
  } | null;
  reopenWindowDays: number;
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
const periodPref = makePref('mai.pipelinePeriod', 'all');
export function PipelinePanel({ clientId, cards, initialCard, summary: suppliedSummary, pagination: suppliedPagination, period, periodMonths, cohort: suppliedCohort, reopenWindowDays, campaigns, ads, filters, results: suppliedResults }: PipelinePanelProps) {
  // Null server data means the read failed; these local shells are never presented as results.
  const summary = suppliedSummary ?? { total:0, open:0, won:0, lost:0, current:{lead:0,qualified:0,booked:0,attended:0,paid:0}, tabs:{all:0,reply:0,waiting:0,lost:0}, losses:{precio:0,horario:0,no_respondio:0,no_asistio:0,otro:0}, money:null };
  const pagination = suppliedPagination ?? {page:1,pageSize:10,total:0};
  const cohort = suppliedCohort ?? {steps:[],size:0,lost:0};
  const router = useRouter(), pathname = usePathname(), searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<BoardCard | null>(initialCard);
  const [modal, setModal] = useState<{
    kind: 'qualify' | 'lost';
    card: BoardCard;
  } | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false), [helpOpen, setHelpOpen] = useState(false), [searchOpen, setSearchOpen] = useState(Boolean(filters.q));
  const view = useSyncExternalStore(viewPref.subscribe, viewPref.read, viewPref.server);
  const results = suppliedResults ?? buildPipelineResults(period, summary, new Date(), 'America/Bogota');
  const now = results.calculatedAt ? new Date(results.calculatedAt) : new Date();
  const go = (patch: Record<string, string | null>) => {
    if ('period' in patch)
      periodPref.write(patch.period || 'all');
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
    if (!searchParams.has('period') && saved !== 'all' && saved !== 'custom')
      go({ period: saved });
    // A shared URL's explicit period always wins. Restore only on the first visit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const run = (fn: () => Promise<{
    ok: boolean;
    error?: string;
  }>) => {
    setError(null);
    if (results.reference) { setError('Los datos de prueba no realizan cambios ni envían mensajes.'); return; }
    startTransition(async () => {
      try {
        const result = await fn();
        if (!result.ok)
          setError(result.error ?? 'No se pudo completar la acción.');
        else {
          setModal(null);
          setSelected(null);
          router.refresh();
        }
      }
      catch {
        setError('No se pudo confirmar el resultado. Revisa el lead antes de repetir la acción.');
      }
    });
  };
  const closeDetail = () => { setSelected(null); if (searchParams.has('opp'))
    go({ opp: null, page: String(pagination.page) }); };
  const action = (card: BoardCard) => {
    if (results.reference) { setSelected(card); return; }
    switch (pipelineNextAction(card, now)) {
      case 'respond':
      case 'write':
        router.push(`/clients/${clientId}/inbox?c=${card.conversationId}`);
        break;
      case 'qualify':
        setModal({ kind: 'qualify', card });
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
  const localFilters = Boolean(filters.q || filters.stage || filters.status || filters.loss || filters.tab !== 'all' || filters.stalled);
  const chips: Array<{
    label: string;
    patch: Record<string, string | null>;
  }> = [
    ...(filters.origin ? [{ label: `Origen: ${ORIGIN_GROUPS.find(g => g.key === filters.origin)?.label ?? filters.origin}`, patch: { origin: null, campaign: null, ad: null } }] : []),
    ...(filters.campaign ? [{ label: `Campaña: ${campaigns.find(c => c.id === filters.campaign)?.name ?? ''}`, patch: { campaign: null, ad: null } }] : []),
    ...(filters.ad ? [{ label: `Anuncio: ${ads.find(a => a.id === filters.ad)?.label ?? ''}`, patch: { ad: null } }] : []),
    ...(filters.stalled ? [{ label: 'Estancados', patch: { stalled: null } }] : []),
    ...(filters.stage ? [{ label: `Etapa: ${STAGE_LABEL[filters.stage as BoardCard['stage']]}`, patch: { stage: null } }] : []),
    ...(filters.status ? [{ label: `Estado: ${filters.status === 'open' ? 'Abiertos' : filters.status === 'won' ? 'Ganados' : 'Perdidos'}`, patch: { status: null } }] : []),
    ...(filters.q ? [{ label: `Búsqueda: ${filters.q}`, patch: { q: null } }] : []),
    ...(filters.loss ? [{ label: `Motivo: ${LOST_REASON_LABEL[filters.loss as keyof typeof LOST_REASON_LABEL]}`, patch: { loss: null } }] : []),
  ];
  const rangeStart = pagination.total ? (pagination.page - 1) * pagination.pageSize + 1 : 0, rangeEnd = Math.min(pagination.page * pagination.pageSize, pagination.total);
  const chooseStage = (stage: string, stalled = false) => {
    viewPref.write('list');
    go({ stage: stage || null, stalled: stalled ? '1' : null, tab: null, status: null, loss: null });
  };
  const renderSale = (card: BoardCard, board = false) => {
    const kind = pipelineNextAction(card, now), label = results.reference ? card.spokeLast === 'customer' ? 'Responder' : ({lead:'Responder',qualified:'Agendar',booked:'Ver cita',attended:'Ver lead',paid:'Ver lead'}[card.stage]) : { respond: 'Responder', qualify: 'Calificar', schedule: 'Agendar', write: 'Escribir', confirm: 'Confirmar', remind: 'Recordar', collect: 'Cobrar', detail: 'Ver lead' }[kind];
    const response = card.spokeLast === 'customer' && ['lead', 'qualified'].includes(card.stage);
    const context = results.reference ? card.stage === 'lead' ? `“${card.lastMessageText}”` : card.lastMessageText : card.stage === 'lead' ? card.lastMessageText ? `“${card.lastMessageText}”` : 'Sin mensajes registrados' : card.stage === 'qualified' ? qualificationLineOf(card) ?? 'Sin datos de calificación' : apptWhenLine(card, now) ?? (card.stage === 'paid' ? 'Pago registrado' : 'Asistencia registrada');
    return <article key={card.id} className={`pr-sale pc-sale ${board ? 'pr-sale-card' : ''}`}>
      <span className="pr-avatar" aria-hidden>{card.avatar}</span><div className="pr-sale-content"><div><button type="button" className="pr-name" onClick={() => setSelected(card)}>{card.name}</button><span className="pr-sale-stage">{STAGE_LABEL[card.stage]}</span></div><p>{context}</p>{response ? <span className="pr-attention">Espera respuesta{card.lastMessageAt ? ` · ${agoShort(card.lastMessageAt, now)}` : ''}</span> : null}{!results.reference && card.stage === 'attended' && !card.paymentTracked ? <span className="pr-caption">Histórica · fuera del seguimiento de cobros</span> : null}{!results.reference ? <span className="pr-sale-origin">{originLineOf(card)}</span> : null}</div><button type="button" className={`pr-button ${response ? 'pr-primary' : ''}`} disabled={pending} aria-label={`${label}: ${card.name}`} onClick={() => action(card)}>{label}</button>
    </article>;
  };
  const title = results.unavailable ? 'Leads del periodo seleccionado' : filters.stalled ? `${pagination.total} leads estancados` : filters.stage ? `${pagination.total} leads en ${STAGE_LABEL[filters.stage as BoardCard['stage']]}` : filters.tab === 'lost' ? `${pagination.total} leads perdidos` : filters.tab !== 'all' ? `${pagination.total} leads en esta vista` : `${summary.tabs.all} leads abiertos o ganados`;
  const ready = !['empty', 'loading'].includes(results.state);
  return <div className="pipeline-results rs-surface" aria-busy={pending}>
  <div className="pr-surface pc-surface">
    <header className="pr-header"><div className="pr-heading"><h1>Pipeline</h1><div className="pr-meta"><span className="pr-meta-period">{results.periodDescription}</span><span className="pr-meta-separator" aria-hidden>·</span><span>{results.observationDescription}</span><span className="pr-meta-separator" aria-hidden>·</span><span>{results.unavailable ? 'Actualización no disponible' : <>Actualizado {results.reference ? 'hoy, 08:40 (ejemplo)' : new Intl.DateTimeFormat('es-CO', { timeZone: results.timeZone ?? 'America/Bogota', hour: '2-digit', minute: '2-digit' }).format(now)}</>}</span></div></div><div className="pr-global"><div className="pr-global-controls"><div className="pr-period"><PeriodControl period={period} months={periodMonths} triggerLabel={results.periodShort} label="Periodo de leads iniciados" onPeriod={(key, from, to) => go({ period: key === 'all' ? null : key, from: from ?? null, to: to ?? null })}/></div><div className="pr-origin-control"><label><span>Origen: {ORIGIN_GROUPS.find(g => g.key === filters.origin)?.label ?? 'Todos'}</span><span aria-hidden>⌄</span><select aria-label="Origen" value={filters.origin} onChange={e => go({ origin: e.target.value, campaign: null, ad: null })}><option value="">Todos</option>{ORIGIN_GROUPS.map(g => <option key={g.key} value={g.key}>{g.label}</option>)}</select></label></div></div><p>Periodo y filtro afectan a toda la pantalla.</p></div></header>
    {results.state === 'error' ? <div className="pr-banner pr-banner-error" role="status"><div>{results.unavailable ? <><b>No pudimos cargar este cálculo.</b> La consulta falló. No hay un cálculo guardado disponible; los datos no se pueden confirmar.</> : <><b>No pudimos actualizar.</b> Ves el último cálculo guardado ({results.reference ? 'hoy, 08:40 · fecha de ejemplo' : now.toLocaleString('es-CO')}). Puede haber cambiado.</>}</div><button type="button" className="pr-button" onClick={() => router.refresh()}>Reintentar</button></div> : results.state === 'partial' ? <div className="pr-banner pr-banner-partial" role="status"><div><b>Datos incompletos.</b> Algunas asistencias anteriores al seguimiento de cobros no tienen registro de pago; los importes de esas etapas son parciales.</div></div> : null}
    {results.state === 'loading' ? <div className="pr-card pr-loading" role="status"><div className="pr-skeleton"/><div className="pr-skeleton"/><p>Calculando con los datos del periodo…</p></div> : results.state === 'empty' ? <div className="pr-card pr-empty"><h2>No entraron leads en {results.periodShort.toLowerCase()}</h2><p>Con estos filtros no hay leads iniciados en el periodo. El cálculo terminó: el resultado es cero, no un error.</p><button type="button" className="pr-button" onClick={() => go({ period: null, origin: null, campaign: null, ad: null })}>Volver al periodo inicial</button></div> : <PipelineResultsOverview cohort={cohort} summary={summary} results={results} stage={filters.stage} stalled={filters.stalled} onStage={chooseStage}/>}
    {ready && results.unavailable ? <section className="pr-card pr-sales"><h2>Leads del periodo seleccionado</h2><p className="pr-incomplete">No pudimos cargar los leads. Vuelve a intentar la consulta; no se modificó ningún lead.</p><button type="button" className="pr-button" onClick={() => router.refresh()}>Reintentar consulta</button></section> : ready ? <section className="pr-card pr-sales" aria-label="Leads para gestionar">
      <div className="pr-sales-header"><h2>{title}</h2><div className="pr-sales-tools"><button type="button" className="pr-icon-button" onClick={() => setFiltersOpen(true)} aria-label="Más filtros de Pipeline"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden><path d="M3 7h8m5 0h5M3 17h3m5 0h10M11 4v6M6 14v6"/></svg></button><button type="button" className="pr-icon-button" aria-expanded={searchOpen} onClick={() => setSearchOpen(!searchOpen)} aria-label="Buscar leads"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg></button><div className="pr-segment" role="group" aria-label="Presentación de leads">{['list', 'board'].map(v => <button key={v} type="button" aria-pressed={view === v} onClick={() => viewPref.write(v)}>{v === 'list' ? 'Lista' : 'Tablero'}</button>)}</div></div></div>
      <div className="pr-list-filters" role="group" aria-label="Filtrar lista"><button type="button" aria-pressed={Boolean(filters.stalled)} disabled={results.stalled.count === null} onClick={() => chooseStage('', true)}>Estancados <span>{results.stalled.count ?? '—'}</span></button><button type="button" aria-pressed={!filters.stage && !filters.stalled && filters.tab === 'all'} onClick={() => chooseStage('')}>Todos <span>{summary.tabs.all}</span></button>{BOARD_STAGES.map(s => <button type="button" key={s.key} aria-pressed={!filters.stalled && filters.stage === s.key} onClick={() => chooseStage(s.key)}>{s.label} <span>{summary.current[s.key]}</span></button>)}</div>
      <p className="pr-caption">Estos filtros cambian solo la lista; los gráficos de arriba siguen mostrando todo el periodo.</p>
      {searchOpen ? <form key={filters.q} className="pr-search" onSubmit={e => { e.preventDefault(); const form = new FormData(e.currentTarget); go({ q: String(form.get('q') ?? '').trim() }); }}><input type="search" name="q" defaultValue={filters.q} placeholder="Nombre, teléfono o usuario" aria-label="Buscar leads por contacto"/><button type="submit" className="pr-button">Buscar</button></form> : null}
      {chips.length ? <div className="pr-active-filters" aria-label="Filtros activos">{chips.map(c => <button type="button" key={c.label} onClick={() => go(c.patch)} aria-label={`Quitar ${c.label}`}>{c.label} <span aria-hidden>×</span></button>)}</div> : null}
      {filters.tab === 'lost' && summary.lost > 0 ? <div className="pr-active-filters" aria-label="Motivos de pérdida">{LOST_REASONS.map(reason => <button type="button" aria-pressed={filters.loss === reason} key={reason} onClick={() => go({ loss: filters.loss === reason ? null : reason })}>{LOST_REASON_LABEL[reason]} · {summary.losses[reason]}</button>)}</div> : null}
      {error ? <p role="alert" className="pc-error">{error}</p> : null}
      {cards.length === 0 ? <div className="pr-empty"><h2>{summary.total === 0 ? 'No hay leads iniciados en este ámbito' : filters.q ? 'Sin coincidencias para esta búsqueda' : 'Sin leads en esta vista'}</h2><p>{summary.total === 0 ? 'Prueba otro periodo u origen.' : `${summary.total} leads en el resumen. Ajusta los filtros del listado para ver otros leads.`}</p>{localFilters ? <button className="pr-button" onClick={() => go({ stage: null, stalled: null, q: null, status: null, tab: null, loss: null })}>Ver todos los leads del periodo</button> : null}</div> : <><div className={`pr-list ${view === 'board' ? 'pr-list-mobile-only' : ''}`}>{cards.map(c => renderSale(c))}</div>{view === 'board' ? <div className="pr-board pc-board" aria-label="Tablero de los leads de esta página">{BOARD_STAGES.map(s => <section key={s.key}><h3>{s.label}<span>{summary.current[s.key]} ahora</span></h3>{cards.filter(c => c.stage === s.key).slice(0, 3).map(c => renderSale(c, true))}<button type="button" className="pr-button" onClick={() => chooseStage(s.key)}>Ver los {summary.current[s.key]}</button></section>)}</div> : null}</>}
      <footer className="pr-pagination"><span>{rangeStart}–{rangeEnd} de {pagination.total} leads</span><div><button type="button" className="pr-button" disabled={pending || pagination.page <= 1} onClick={() => go({ page: String(pagination.page - 1) })}>Anterior</button><span>Página {pagination.page} de {Math.ceil(pagination.total / pagination.pageSize) || 1}</span><button type="button" className="pr-button" disabled={pending || rangeEnd >= pagination.total} onClick={() => go({ page: String(pagination.page + 1) })}>Siguiente</button></div></footer>
    </section> : null}
  </div>
  {filtersOpen ? <ModalShell title="Filtros de Pipeline" onClose={() => setFiltersOpen(false)}><p className="text-xs text-muted">Origen, campaña y anuncio afectan el resumen y los leads. Estado solo afecta el listado.</p><Select label="Origen" value={filters.origin} onChange={value => go({ origin: value, campaign: null, ad: null })} options={[{ value: '', label: 'Todos los orígenes' }, ...ORIGIN_GROUPS.map(g => ({ value: g.key, label: g.label }))]}/>{filters.origin === 'anuncio' ? <><Select label="Campaña" value={filters.campaign} onChange={campaign => go({ campaign, ad: null })} options={[{ value: '', label: 'Todas las campañas' }, ...campaigns.map(c => ({ value: c.id, label: c.name }))]}/>{filters.campaign ? <Select label="Anuncio" value={filters.ad} onChange={ad => go({ ad })} options={[{ value: '', label: 'Todos los anuncios' }, ...ads.filter(a => a.campaignId === filters.campaign).map(a => ({ value: a.id, label: a.label }))]}/> : null}</> : null}<Select label="Estado del listado" value={filters.status} onChange={status => go({ status, tab: status === 'lost' ? 'lost' : filters.tab === 'lost' ? 'all' : filters.tab })} options={[{ value: '', label: 'Todos los estados de la vista' }, { value: 'open', label: 'Abiertos' }, { value: 'won', label: 'Ganados' }, { value: 'lost', label: 'Perdidos' }]}/><button className="pc-button pc-primary" onClick={() => setFiltersOpen(false)}>Ver resultados</button></ModalShell> : null}
  {helpOpen ? <ModalShell title="Cómo leer estos datos" onClose={() => setHelpOpen(false)}><p>La conversión cuenta leads iniciados en el periodo que llegaron a pago hasta hoy. Son leads, no personas únicas; el pago pudo registrarse después del periodo.</p><p>“Aquí ahora” muestra la etapa actual de los leads no perdidos. “Llegaron” cuenta el recorrido acumulado, incluidos leads después perdidos. Los porcentajes comparan cada paso con el anterior.</p><p>Valor reservado: precio de la cita vinculada. Sin cobro registrado: citas asistidas dentro del seguimiento de cobros. Las históricas pueden contar sin aportar importe. Estos valores no demuestran una deuda.</p><button className="pc-button pc-primary" onClick={() => setHelpOpen(false)}>Entendido</button></ModalShell> : null}
  {selected ? <OpportunityDrawer key={selected.id} clientId={clientId} card={selected} now={now} pending={pending} reopenWindowDays={reopenWindowDays} trapActive={!modal} showMoney={results.canMoney} onClose={closeDetail} onQualify={() => setModal({ kind: 'qualify', card: selected })} onUnqualify={() => run(() => unqualifyOpportunityAction(clientId, selected.id))} onLose={() => setModal({ kind: 'lost', card: selected })} onReopen={() => run(() => reopenOpportunityAction(clientId, selected.id))}/> : null}
  {modal?.kind === 'qualify' ? <QualifyModal card={modal.card} pending={pending} onClose={() => setModal(null)} onSubmit={(service, timeframe) => run(() => qualifyOpportunityAction(clientId, modal.card.id, { service, timeframe }))}/> : null}
  {modal?.kind === 'lost' ? <LostModal card={modal.card} pending={pending} onClose={() => setModal(null)} onSubmit={(reason, note) => run(() => markOpportunityLostAction(clientId, modal.card.id, { reason, note }))}/> : null}
  </div>;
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
  return (<ModalShell title={`Marcar perdido — ${card.name}`} onClose={onClose}>
   <label className="flex flex-col gap-1 text-xs font-medium text-foreground">Motivo
    <select value={reason} onChange={(e) => setReason(e.target.value)} className={`${INPUT} w-full`}>{LOST_REASONS.map((r) => <option key={r} value={r}>{LOST_REASON_LABEL[r]}</option>)}</select>
   </label>
   <label className="flex flex-col gap-1 text-xs font-medium text-foreground">Nota {needsNote ? <span className="text-danger">(obligatoria)</span> : <span className="font-normal text-faint">(opcional)</span>}
    <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} className="w-full resize-y rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-foreground outline-none focus:border-foreground"/>
   </label>
   <div className="flex justify-end gap-2 pt-1">
    <button type="button" className={GHOST} onClick={onClose}>Cancelar</button>
    <button type="button" className={MODAL_BTN} disabled={pending || (needsNote && !note.trim())} onClick={() => onSubmit(reason, note.trim())}>Marcar perdido</button>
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
