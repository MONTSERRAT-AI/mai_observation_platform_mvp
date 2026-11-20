"use client";

import { useEffect, useRef, useState, useTransition, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import type { OccupancyView } from '@/lib/occupancyData';
import { occupancyPct, periodRange, shiftPeriod, weekdayMon0, type OccupancyRow } from '@/lib/occupancyView';
import { OCC_DAYS, OCC_DAY_NAMES, occupancyBusyHours, occupancyDailyFromHeatmap, occupancyDayShift, occupancyFreeInPeriod, occupancyHeatColor, occupancyRangeLabel, occupancyShortDay, type OccupancyChartBucket } from '@/lib/occupancyResults';
import { isOccupancyMonth, type OccupancyLevel } from '@/lib/occupancyNavigation';
import { priceLabelCOP } from '@/lib/money';
import { NoSitesState } from './NoSitesState';
import './occupancy.css';

const pct = (value:number|null) => value===null?'—':value+' %';
const LEVEL_PARAM:Record<OccupancyLevel,string>={months:'meses',weeks:'semanas',week:'semana',day:'dia'};
function hours(minutes:number):string {
  const rounded=Math.round(minutes),h=Math.floor(rounded/60),m=rounded%60;
  return h?`${h} h${m?' '+m+' min':''}`:`${m} min`;
}
function monthName(day:string,year=true):string {
  return new Intl.DateTimeFormat('es-CO',{month:'long',...(year?{year:'numeric' as const}:{}),timeZone:'UTC'}).format(new Date(day.slice(0,7)+'-01T12:00:00Z'));
}
function dayName(day:string):string {return OCC_DAY_NAMES[weekdayMon0(day)]+' '+occupancyShortDay(day);}
function shortWeek(from:string,to:string):string {return OCC_DAYS[weekdayMon0(from)]+' '+Number(from.slice(8))+' – '+OCC_DAYS[weekdayMon0(to)].toLocaleLowerCase('es')+' '+occupancyShortDay(to);}
function Chevron({next=false}:{next?:boolean}) {return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={next?'M9 6l6 6-6 6':'M15 6l-6 6 6 6'}/></svg>;}
function Info() {return <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8v.1"/></svg>;}
function Segments({label,children}:{label:string;children:ReactNode}) {return <div className="occ-segments" role="group" aria-label={label}>{children}</div>;}
function Ranking({title,description,rows,foot}:{title:string;description:string;rows:Array<{label:string;percent:number|null}>;foot?:string}) {
  return <div className="occ-ranking"><h3>{title}</h3><p className="occ-small">{description}</p>{rows.length?rows.map((r,i)=><div className="occ-rank-row" key={r.label}><div><span><span className="occ-rank-number">{i+1}</span>{r.label}</span><strong>{pct(r.percent)}</strong></div><span className="occ-rank-track"><span style={{width:Math.min(100,r.percent??0)+'%'}}/></span></div>):<p className="occ-small">Sin cálculos disponibles para este periodo.</p>}{foot&&<p className="occ-caption">{foot}</p>}</div>;
}

/** Every depth queries the selected calendar range. The next seven days remain a separate window. */
export function OccupancyPanel({clientId,canSites=false,view}:{clientId:string;clientName?:string;canSites?:boolean;view:OccupancyView}) {
  const router=useRouter(),pathname=usePathname(),searchParams=useSearchParams();
  const [pending,startTransition]=useTransition();
  const [selectedHour,setSelectedHour]=useState<number|null>(null);
  const [selectedProfessional,setSelectedProfessional]=useState<string|null>(null);
  const [mapFormat,setMapFormat]=useState<'graph'|'table'>('graph');
  const [selectedCell,setSelectedCell]=useState<{day:number;hour:number}|null>(null);
  const rootRef=useRef<HTMLElement>(null),chartTitleRef=useRef<HTMLHeadingElement>(null),focusChart=useRef(false);
  const {period}=view,results=view.results,example=!!results?.isExample;
  const level:OccupancyLevel=results?.level??(view.granularity==='year'?'months':view.granularity==='month'?'weeks':view.granularity==='day'?'day':'week');
  const contextMonth=results?.contextMonth??(isOccupancyMonth(searchParams.get('mes'))?searchParams.get('mes')!:undefined);
  const anchor=period.anchor>=period.from&&period.anchor<=period.to?period.anchor:period.from;
  const focusDay=view.today>=period.from&&view.today<=period.to?view.today:anchor;
  const parentMonth=contextMonth??anchor.slice(0,7);
  const parentWeek=periodRange('week',anchor);
  const monthRange=periodRange('month',parentMonth+'-01');
  const parentWeekFrom=contextMonth&&parentWeek.from<monthRange.from?monthRange.from:parentWeek.from;
  const parentWeekTo=contextMonth&&parentWeek.to>monthRange.to?monthRange.to:parentWeek.to;
  const state=results?.state??(view.rows.length?'normal':'empty');
  const noSites=!view.sites.length;
  const rangeLabel=level==='months'?period.from.slice(0,4):level==='weeks'?monthName(period.from):level==='day'?dayName(period.from)+' '+period.from.slice(0,4):shortWeek(period.from,period.to)+' '+period.to.slice(0,4);
  useEffect(()=>{
    if(focusChart.current){focusChart.current=false;chartTitleRef.current?.focus({preventScroll:true});}
  },[level,period.from,period.to]);
  const nav=(patch:Record<string,string|null>)=>{
    const p=new URLSearchParams(searchParams.toString());
    for(const [k,v] of Object.entries(patch)){if(v===null)p.delete(k);else p.set(k,v);}
    startTransition(()=>router.push(pathname+(p.size?'?'+p.toString():''),{scroll:false}));
  };
  const openLevel=(next:OccupancyLevel,date:string,month?:string)=>{
    setSelectedHour(null);setSelectedCell(null);setSelectedProfessional(null);
    focusChart.current=true;
    if(rootRef.current)rootRef.current.scrollTop=0;
    nav({vista:LEVEL_PARAM[next],g:null,d:date,mes:next==='months'?null:next==='weeks'?date.slice(0,7):month??null});
  };
  const movePeriod=(dir:-1|1)=>{
    const date=level==='week'?occupancyDayShift(dir===1?period.to:period.from,dir):shiftPeriod(level==='months'?'year':level==='weeks'?'month':'day',period.anchor,dir);
    openLevel(level,date,contextMonth?date.slice(0,7):undefined);
  };
  const daily=results?.daily??occupancyDailyFromHeatmap(view.heatmap,period.from);
  const hourly=results?.hourly??[];
  const activeHours=hourly.filter(h=>(h.availableMin??0)>0||(h.bookedMin??0)>0);
  const dayHours=activeHours.length?hourly.filter(h=>h.hour>=activeHours[0].hour&&h.hour<=activeHours[activeHours.length-1].hour):hourly;
  const buckets:OccupancyChartBucket[]=level==='months'?results?.months??[]:level==='weeks'?results?.weeks??[]:level==='week'?daily:dayHours.map(h=>({...h,key:String(h.hour),label:h.hour+':00'}));
  const openBucket=(b:OccupancyChartBucket)=>{
    if(b.inScope===false)return;
    if(level==='months')openLevel('weeks',b.from??b.key,b.key.slice(0,7));
    else if(level==='weeks')openLevel('week',b.from??b.key,parentMonth);
    else if(level==='week')openLevel('day',b.key,contextMonth);
    else {const hour=Number(b.key);setSelectedHour(hour);setSelectedCell({day:weekdayMon0(period.from),hour});}
  };
  const title=level==='months'?'Horario ocupado por mes':level==='weeks'?'Semanas de '+monthName(period.from):level==='week'?'Horario ocupado por día':'Horario ocupado por hora';
  const instruction=level==='months'?'Selecciona un mes para ver sus semanas.':level==='weeks'?'Selecciona una semana para ver sus días.':level==='week'?'Selecciona un día para ver sus horas y profesionales.':'Selecciona una hora para ver el tiempo con citas.';
  const missing=new Set(results?.missingStaffIds??[]),nextMissing=new Set(results?.nextMissingStaffIds??[]);
  const displayedRows=[...(view.siteTotal?[view.siteTotal]:[]),...view.rows];
  const total=view.siteTotal??view.rows[0]??null;
  const selected=displayedRows.find(r=>r.staffId===selectedProfessional);
  const selectedBucket=level==='day'?buckets.find(b=>b.key===String(selectedHour)):null;
  const who=view.heatmapStaffId?view.rows.find(r=>r.staffId===view.heatmapStaffId)?.name??'Profesional':'toda la sede';
  const busyHours=results?.busyHours??occupancyBusyHours(view.heatmap);
  const busyDays=level==='months'?results?.monthBusyDays??[]:results?.weekBusyDays??[];
  const nextFrom=results?.nextFrom??view.today,nextTo=results?.nextTo??occupancyDayShift(view.today,6);
  const freeTotal=view.rows.reduce((n,r)=>n+r.freeMin,0),maxFree=Math.max(...view.rows.map(r=>r.freeMin),1);
  const realHours=view.heatmap?.grid.flatMap(row=>row.map((c,h)=>c.availableMin>0?h:-1).filter(h=>h>=0))??[];
  const firstHour=realHours.length?Math.min(...realHours):10,lastHour=realHours.length?Math.max(...realHours):19;
  const mapHours=Array.from({length:lastHour-firstHour+1},(_,i)=>i+firstHour);
  const mapDate=(di:number)=>occupancyDayShift(periodRange('week',period.from).from,di);
  const aggregateMap=level==='months'||level==='weeks';
  const visibleMapDays=OCC_DAYS.map((_,i)=>i).filter(i=>aggregateMap||(mapDate(i)>=period.from&&mapDate(i)<=period.to));
  const currentCell=selectedCell?view.heatmap?.grid[selectedCell.day]?.[selectedCell.hour]:null;
  const cellPercent=currentCell?occupancyPct(currentCell.bookedMin,currentCell.availableMin):null;
  const pickCell=(day:number,hour:number)=>{setSelectedCell({day,hour});if(level==='day')setSelectedHour(hour);};
  const moveCell=(e:KeyboardEvent<HTMLButtonElement>,day:number,hour:number)=>{
    const dirs:Record<string,[number,number]>={ArrowLeft:[0,-1],ArrowRight:[0,1],ArrowUp:[-1,0],ArrowDown:[1,0]};
    const d=dirs[e.key];if(!d)return;e.preventDefault();
    const row=visibleMapDays[Math.max(0,Math.min(visibleMapDays.length-1,visibleMapDays.indexOf(day)+d[0]))],col=Math.max(firstHour,Math.min(lastHour,hour+d[1]));
    e.currentTarget.closest('[data-occupancy-grid]')?.querySelector<HTMLButtonElement>(`[data-day="${row}"][data-hour="${col}"]`)?.focus();
  };
  const calculatedLabel=results?.calculatedLabel??(results?.calculatedAt?'Calculado '+new Intl.DateTimeFormat('es-CO',{dateStyle:'medium',timeStyle:'short',timeZone:results.timezone}).format(new Date(results.calculatedAt)):'Sin fecha de cálculo disponible');
  const missingRow=(r:OccupancyRow)=>r.staffId==='__site__'?missing.size===view.rows.length&&missing.size>0:missing.has(r.staffId);
  const agendaHref=`/clients/${clientId}/scheduling/agenda?site=${encodeURIComponent(view.selectedSiteId??'')}&date=${level==='day'?period.from:focusDay}&view=day${view.heatmapStaffId?'&staff='+encodeURIComponent(view.heatmapStaffId):''}`;
  const errorTitle=example||results?.calculatedAt?'No pudimos actualizar.':'No pudimos cargar este cálculo.';
  const errorMessage=example?'Ves el último cálculo guardado (hoy, 08:40 · fecha de ejemplo). Puede haber cambiado.':results?.calculatedAt?'Se muestran los cálculos guardados disponibles. La información puede estar desactualizada.':'Los datos que faltan aparecen sin dato. Reintenta para obtener un cálculo del periodo.';

  return <main ref={rootRef} className="occ-results" aria-label="Resultados de ocupación" aria-busy={pending}><div className="occ-content">
    <header className="occ-header"><div className="occ-title"><h1>Ocupación</h1><div className="occ-meta"><strong>{noSites?'Agenda del equipo':rangeLabel}</strong><span className="occ-dot">·</span><span>{view.isStaff?'tu horario':'horario del equipo'}, hora de {results?.timezone==='America/Bogota'||example?'Bogotá':results?.timezone??'la sede'}</span>{state!=='error'&&<><span className="occ-dot">·</span><span>{calculatedLabel}</span></>}</div></div>{view.sites.length>1&&<label className="occ-site">Sede<select value={view.selectedSiteId??''} onChange={e=>nav({site:e.target.value,staff:null})}>{view.sites.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label>}</header>
    {!noSites&&<div className="occ-navigation">
      <nav className="occ-breadcrumb" aria-label="Nivel de ocupación"><ol>{([
        {key:'months',label:'Meses',context:anchor.slice(0,4),date:anchor},
        {key:'weeks',label:'Semanas',context:monthName(parentMonth+'-01'),date:parentMonth+'-01'},
        {key:'week',label:'Semana',context:occupancyRangeLabel(parentWeekFrom,parentWeekTo,false),date:anchor},
        {key:'day',label:'Día',context:dayName(level==='day'?period.from:focusDay),date:level==='day'?period.from:focusDay},
      ] as const).map((item,i)=><li key={item.key}>{i>0&&<span className="occ-crumb-chevron" aria-hidden>›</span>}<button type="button" data-occ-level={item.key} aria-current={level===item.key?'step':undefined} aria-label={item.label+': '+item.context} disabled={pending} onClick={()=>openLevel(item.key,item.date,item.key==='week'||item.key==='day'?contextMonth:undefined)}><strong>{item.label}</strong><span>{item.context}</span></button></li>)}</ol></nav>
      {level!=='months'&&<button className="occ-back" type="button" disabled={pending} onClick={()=>level==='day'?openLevel('week',period.from,contextMonth):level==='week'?openLevel('weeks',parentMonth+'-01'):openLevel('months',period.anchor)}><Chevron/>Volver a {level==='day'?'la semana':level==='week'?'las semanas del mes':'los meses'}</button>}
    </div>}
    {pending&&<p className="occ-refreshing" role="status">Actualizando periodo…</p>}
    {(state==='error'||state==='partial')&&<div className={'occ-banner '+(state==='error'?'occ-error':'occ-partial')} role="status"><Info/><span><strong>{state==='error'?errorTitle:'Datos incompletos.'}</strong> {state==='error'?errorMessage:results?.notes.join(' ')||'Faltan cálculos para parte del periodo; sin dato no significa cero.'}</span>{state==='error'&&<button className="occ-button" onClick={()=>router.refresh()}>Reintentar</button>}</div>}
    {noSites?<section className="occ-card occ-no-sites"><NoSitesState clientId={clientId} canManageSites={canSites} reason="La ocupación se calcula a partir del horario de una sede."/></section>:state==='loading'?<div className="occ-loading" role="status" aria-label="Cargando ocupación"><div>{[0,1,2].map(n=><div key={n}/>)}</div><div/><p>Calculando con los datos del periodo…</p></div>:<>
      <div className="occ-top-grid"><section className="occ-card occ-main-chart" aria-labelledby="occ-chart-title">
        <div className="occ-card-header"><div className="occ-card-title"><h2 id="occ-chart-title" ref={chartTitleRef} tabIndex={-1}>{title}</h2><p>{rangeLabel} · {who}</p></div><div className="occ-chart-controls"><div className="occ-period-row"><div className="occ-period"><button aria-label="Periodo anterior" disabled={pending} onClick={()=>movePeriod(-1)}><Chevron/></button><span aria-live="polite">{rangeLabel}</span><button aria-label="Periodo siguiente" disabled={pending} onClick={()=>movePeriod(1)}><Chevron next/></button></div>{!(view.today>=period.from&&view.today<=period.to)&&<button className="occ-today" disabled={pending} onClick={()=>openLevel(level,view.today,contextMonth?view.today.slice(0,7):undefined)}>Hoy</button>}</div></div></div>
        <p className="occ-chart-explanation">Parte del horario {view.heatmapStaffId?'de '+who:'del equipo'} que tiene citas en cada {level==='months'?'mes':level==='weeks'?'semana':level==='week'?'día':'hora'}. <strong>{instruction}</strong></p>
        {state==='empty'?<div className="occ-empty"><h3>{level==='day'?'No hay horario en este día':'No hay horario en este periodo'}</h3><p>Puede ser un día de cierre. Elige otra fecha o revisa Horarios y ausencias si no era lo esperado.</p><div className="occ-empty-actions"><a className="occ-button" href={`/clients/${clientId}/scheduling/hours`}>Revisar horarios</a><button className="occ-button" onClick={()=>openLevel('week',view.today)}>Esta semana</button></div></div>:<div className="occ-chart-split"><div className="occ-chart-area">
          <div className="occ-chart-scroll"><div className={'occ-chart-canvas '+(buckets.length>8?'occ-chart-wide':'')} style={{'--occ-column-count':buckets.length||7,'--occ-chart-min-width':Math.max(360,buckets.length*48+28)+'px'} as CSSProperties}>
            <div className="occ-columns"><div className="occ-axis">{[100,75,50,25,0].map(n=><span key={n}>{n}</span>)}</div>{buckets.map(b=>{const out=b.inScope===false,noHours=b.percent===null&&!b.missing,active=level==='day'&&String(selectedHour)===b.key;return <button type="button" key={b.key} className={'occ-column '+(out?'occ-out-of-scope':'')} disabled={pending||out} aria-pressed={level==='day'?active:undefined} aria-label={(level==='week'?dayName(b.key):b.label)+': '+(out?'fuera del mes seleccionado':b.missing?'sin cálculo':noHours?'sin horario':pct(b.percent)+' del horario con citas')+(level==='day'?' · ver detalle':' · abrir '+(level==='months'?'semanas':level==='weeks'?'semana':'día'))} onClick={()=>openBucket(b)}><span>{out?'Fuera del mes':b.missing?'Sin dato':noHours?'Sin horario':pct(b.percent)}</span><span className={'occ-column-bar '+(noHours||out?'occ-no-hours':'')+(b.percent===0&&!out?' occ-zero':'')} style={{height:noHours||out?'14px':b.missing?'0':Math.min(100,b.percent??0)+'%',background:active?'var(--occ-dark)':undefined}}/></button>;})}</div>
            <div className="occ-column-labels"><span/>{buckets.map(b=><span key={b.key}>{level==='week'?<><strong>{b.label}</strong><span>{Number(b.key.slice(8))}</span></>:<strong>{b.label}</strong>}</span>)}</div>
          </div></div>
          {selectedBucket&&<div className="occ-selection" aria-live="polite"><strong>{dayName(period.from)} · {selectedHour}:00 a {(selectedHour??0)+1}:00</strong><span>{selectedBucket.missing?'No hay un cálculo disponible para esta hora.':selectedBucket.percent===null?'No hay horario disponible; no equivale a 0 % de ocupación.':hours(selectedBucket.bookedMin??0)+' con citas de '+hours(selectedBucket.availableMin??0)+' de horario · '+pct(selectedBucket.percent)}</span></div>}
          <p className="occ-caption">{example?'Datos de ejemplo. ':''}Rayado = sin horario. {level==='weeks'?'Las semanas que cruzan de mes incluyen sólo los días del mes seleccionado.':level==='week'&&contextMonth?'Se muestran sólo los días que pertenecen a '+monthName(parentMonth+'-01')+'.':level==='day'?'Los minutos suman el horario de los profesionales incluidos.':'Sin dato significa que falta un cálculo; no significa 0 %.'}</p>
          {level==='day'&&<a className="occ-button occ-day-agenda" href={agendaHref}>Abrir este día en Agenda <Chevron next/></a>}
        </div><Ranking title={level==='day'||level==='week'?'Horas con más citas':'Días con más citas'} description={'Porcentaje del horario con citas · '+who} rows={level==='day'||level==='week'?busyHours.map(h=>({label:h.hour+':00 – '+(h.hour+1)+':00',percent:h.percent})):busyDays.map(b=>({label:b.label,percent:b.percent}))} foot={'Del mismo periodo seleccionado'+(example?' (ejemplo).':'.')}/></div>}
      </section>
      <div className="occ-lower-split"><section className="occ-card occ-professionals" aria-labelledby="occ-professional-title">
        {total&&<div className="occ-ring-summary"><div className="occ-ring" role="img" aria-label={total.name+': '+pct(missingRow(total)?null:total.reservadaPct)+' del horario con citas; '+pct(missingRow(total)?null:total.atendidaPct)+' atendido'} style={{background:`conic-gradient(var(--occ-green) 0 ${missingRow(total)?0:Math.min(100,total.reservadaPct??0)}%, var(--occ-track) ${missingRow(total)?0:Math.min(100,total.reservadaPct??0)}% 100%)`}}><div/><div style={{background:`conic-gradient(var(--occ-dark) 0 ${missingRow(total)?0:Math.min(100,total.atendidaPct??0)}%, var(--kF1F2F4) ${missingRow(total)?0:Math.min(100,total.atendidaPct??0)}% 100%)`}}/><div><strong>{pct(missingRow(total)?null:total.reservadaPct)}</strong><span>con citas</span></div></div><div className="occ-ring-legend"><h3>{total.name} · {rangeLabel}</h3><p><span><strong>{missingRow(total)?'—':hours(total.availableMin)}</strong> {view.isStaff?'de tu horario':'de horario del equipo'}</span></p><p><i/><span><strong>{missingRow(total)?'—':hours(total.bookedMin)}</strong> con citas · {pct(missingRow(total)?null:total.reservadaPct)}</span></p><p><i className="occ-dark-dot"/><span><strong>{missingRow(total)?'—':hours(total.attendedMin)}</strong> ya atendido, incluido en las citas</span></p><p><i className="occ-track-dot"/><span><strong className="occ-free-amount">{missingRow(total)?'—':hours(occupancyFreeInPeriod(total))}</strong> de horario sin citas</span></p></div></div>}
        <div className="occ-professional-heading"><h2 id="occ-professional-title">{view.isStaff?'Tu horario':'Por profesional'}</h2><p>{rangeLabel}. {view.siteTotal?'El total de la sede suma los horarios de todos los profesionales.':'Se muestra el horario del profesional.'}</p></div>
        <p className="occ-hours-explainer"><strong>¿Qué es horario sin citas?</strong> Es la suma de los tramos del horario que no tienen servicios agendados en este periodo. Pueden estar repartidos en varios días u horas; no es un hueco continuo ni garantiza que se pueda reservar un servicio.</p>
        <div className="occ-professional-scale"><span/><span>{[0,25,50,75,100].map(n=><span key={n}>{n} %</span>)}</span><span/></div>
        {displayedRows.map(r=><button type="button" className="occ-professional-row" key={r.staffId} aria-pressed={selectedProfessional===r.staffId} aria-label={r.name+': '+(missingRow(r)?'sin cálculo':hours(occupancyFreeInPeriod(r))+' de horario sin citas en '+rangeLabel)+'. Ver detalle'} onClick={()=>setSelectedProfessional(selectedProfessional===r.staffId?null:r.staffId)}><span className="occ-person-name"><strong style={{fontWeight:r.staffId==='__site__'?600:500}}>{r.name}</strong><span>{missingRow(r)?'Sin cálculo':hours(r.attendedMin)+' ya atendido'}</span></span><span className="occ-person-bars"><span><span style={{width:(missingRow(r)?0:Math.min(100,r.reservadaPct??0))+'%'}}/></span><span><span style={{width:(missingRow(r)?0:Math.min(100,r.atendidaPct??0))+'%'}}/></span></span><span className="occ-person-ratio"><strong><span className="occ-person-free-value">{missingRow(r)?'Sin dato':hours(occupancyFreeInPeriod(r))}</span><span className="occ-person-expand" aria-hidden>{selectedProfessional===r.staffId?'▴':'▾'}</span></strong><span className="occ-person-free-label">Horario sin citas</span><small>{missingRow(r)?'Falta cálculo guardado':hours(r.bookedMin)+' con citas de '+hours(r.availableMin)}</small></span></button>)}
        <div className="occ-professional-legend"><span><i/>Con citas</span><span><i/>Horario sin citas</span><span><i/>Ya atendido (incluido en las citas)</span></div>
        {selected&&<div className="occ-professional-detail" aria-live="polite">{[{label:'Horario del periodo',value:missingRow(selected)?'Sin dato':hours(selected.availableMin)},{label:'Tiempo con citas',value:missingRow(selected)?'Sin dato':hours(selected.bookedMin)},{label:'Horario sin citas',value:missingRow(selected)?'Sin dato':hours(occupancyFreeInPeriod(selected))},{label:'Ya atendido',value:missingRow(selected)?'Sin dato':hours(selected.attendedMin),note:'Parte del tiempo con citas'},{label:'Inasistencias',value:missingRow(selected)?'Sin dato':hours(selected.noShowMin),note:'Tiempo de servicio'},...(view.canMoney?[{label:'Servicios cobrados',value:missingRow(selected)?'Sin dato':priceLabelCOP(selected.collectedAmount??'0')}]:[])].map(d=><span key={d.label}><span>{d.label}</span><strong>{d.value}</strong>{d.note&&<small>{d.note}</small>}</span>)}</div>}
        <p className="occ-caption occ-professional-note">El tiempo ya atendido forma parte del tiempo con citas. Una cita futura todavía no aparece como atendida.</p>
      </section><section className="occ-card occ-next" aria-labelledby="occ-next-title"><span className="occ-badge">Otra ventana de tiempo</span><div className="occ-card-title"><h2 id="occ-next-title">Próximos 7 días</h2><p>Del {occupancyRangeLabel(nextFrom,nextTo)} · desde hoy, independiente del periodo seleccionado</p></div><strong className="occ-next-amount">{nextMissing.size===view.rows.length&&nextMissing.size>0?'Sin dato':hours(freeTotal)}</strong><p>de horario sin citas en los próximos siete días</p>{view.rows.map(r=><div className="occ-free-row" key={r.staffId}><div><span>{r.name}</span><strong>{nextMissing.has(r.staffId)?'Sin dato':hours(r.freeMin)}</strong></div><span><span style={{width:(nextMissing.has(r.staffId)?0:Math.min(100,r.freeMin/maxFree*100))+'%'}}/></span></div>)}{nextMissing.size>0&&<p className="occ-caption">Faltan cálculos de {nextMissing.size} profesional(es). No se puede afirmar que el tiempo sin citas sea cero.</p>}<div className="occ-next-note"><Info/><span>Este tiempo puede estar repartido. Para reservar hay que comprobar duración del servicio, márgenes y anticipación en la Agenda.</span></div><a className="occ-button" href={`/clients/${clientId}/scheduling/agenda?site=${encodeURIComponent(view.selectedSiteId??'')}&date=${nextFrom}`}>Abrir calendario</a></section></div></div>
      <section className="occ-card occ-map" aria-labelledby="occ-map-title"><div className="occ-map-header"><div className="occ-card-title"><h2 id="occ-map-title">{aggregateMap?'Patrón por día de la semana':level==='day'?'Horario del día por hora':'Cuándo hay citas'}</h2><p>{rangeLabel} · cada celda es una hora · {who}</p></div><div className="occ-map-controls">{!view.isStaff&&<Segments label="Profesional del gráfico y mapa"><button aria-pressed={!view.heatmapStaffId} onClick={()=>{setSelectedCell(null);nav({staff:null});}}>Sede</button>{view.rows.map(r=><button key={r.staffId} aria-pressed={view.heatmapStaffId===r.staffId} onClick={()=>{setSelectedCell(null);nav({staff:r.staffId});}}>{r.name}</button>)}</Segments>}<Segments label="Formato"><button aria-pressed={mapFormat==='graph'} onClick={()=>setMapFormat('graph')}>Gráfico</button><button aria-pressed={mapFormat==='table'} onClick={()=>setMapFormat('table')}>Tabla</button></Segments></div></div>
        {view.heatmapStaffId&&!view.isStaff&&<p className="occ-caption">Este filtro cambia el gráfico y el mapa. El resumen por profesional conserva toda la sede.</p>}
        {!view.heatmap?<div className="occ-selection">No pudimos calcular el mapa del periodo. Reintenta para consultar los horarios.</div>:mapFormat==='graph'?<div className="occ-map-split"><div className="occ-map-scroll"><div className="occ-map-grid" role="grid" aria-label="Ocupación por día y hora. Usa las flechas para recorrer las celdas" data-occupancy-grid="" style={{'--occ-hour-count':mapHours.length} as CSSProperties}><span role="columnheader" aria-label="Día"/>{mapHours.map(h=><span role="columnheader" className="occ-hour" key={h}>{h}</span>)}{visibleMapDays.map(di=><div className="occ-map-grid-row" role="row" key={di}><span className="occ-map-day" role="rowheader"><strong>{OCC_DAYS[di]}</strong>{!aggregateMap&&<span>{Number(mapDate(di).slice(8))}</span>}</span>{mapHours.map(h=>{const c=view.heatmap!.grid[di][h],p=occupancyPct(c.bookedMin,c.availableMin);return <button type="button" role="gridcell" key={h} data-day={di} data-hour={h} aria-selected={selectedCell?.day===di&&selectedCell.hour===h} aria-label={(aggregateMap?OCC_DAY_NAMES[di]:dayName(mapDate(di)))+', '+h+':00: '+(p===null?'sin horario':pct(p)+' con citas')} style={{background:occupancyHeatColor(p),border:p===0?'1px solid var(--kD5D8DE)':'0'}} onClick={()=>pickCell(di,h)} onFocus={()=>pickCell(di,h)} onKeyDown={e=>moveCell(e,di,h)}/>;})}</div>)}</div></div><div className="occ-map-aside"><div className="occ-map-detail" aria-live="polite">{selectedCell?<><h3>{aggregateMap?OCC_DAY_NAMES[selectedCell.day]:dayName(mapDate(selectedCell.day))} · {selectedCell.hour}:00 a {selectedCell.hour+1}:00</h3><div><strong>{cellPercent===null?'Sin horario':pct(cellPercent)}</strong><span>{cellPercent===null?'no hay horario disponible (no es 0 %)':'del horario de esa hora con citas'}</span></div><p>{who==='toda la sede'?'Toda la sede':who} · {aggregateMap?'suma de los días iguales del periodo':'fecha seleccionada'}{example?' · valor de ejemplo':currentCell?' · '+hours(currentCell.bookedMin)+' de '+hours(currentCell.availableMin):''}</p></>:<p>Selecciona o enfoca una celda para ver el horario y el tiempo con citas.</p>}</div><div className="occ-map-legend"><h3>Parte del horario con citas en esa hora</h3><div>{[{p:null,label:'Sin horario'},{p:0,label:'0 %'},{p:20,label:'1–25 %'},{p:45,label:'26–50 %'},{p:70,label:'51–75 %'},{p:100,label:'76–100 %'}].map(l=><span key={l.label}><i style={{background:occupancyHeatColor(l.p),border:l.p===0?'1px solid var(--kD5D8DE)':'0'}}/>{l.label}</span>)}</div></div><p className="occ-caption">{aggregateMap?'Cada celda suma todos los lunes, martes y demás días iguales del periodo; no representa una fecha individual.':'El mapa corresponde sólo a las fechas del periodo seleccionado.'}</p></div></div>:<div className="occ-map-table" role="table" aria-label="Ocupación por día y hora">{visibleMapDays.map(di=><div role="row" key={di}><strong role="rowheader">{aggregateMap?OCC_DAY_NAMES[di]:dayName(mapDate(di))}</strong><span role="cell">{mapHours.map(h=>{const c=view.heatmap!.grid[di][h],p=occupancyPct(c.bookedMin,c.availableMin);return h+'h '+(p===null?'Sin horario':pct(p));}).join(' · ')}</span></div>)}</div>}
      </section>
    </>}
  </div></main>;
}
