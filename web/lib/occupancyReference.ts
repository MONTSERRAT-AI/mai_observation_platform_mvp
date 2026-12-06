import type { OccupancyView } from './occupancyData';
import { periodRange,weekdayMon0, type OccupancyRow,type RawBucket } from './occupancyView';
import { occupancyBusyDays,occupancyBusyHours, occupancyDailyFromHeatmap,occupancyHoursForDay,occupancyHistoryBuckets,occupancyDayShift,type OccupancyResultState } from './occupancyResults';
import {resolveOccupancyNavigation,occupancyMonthWeekBuckets,occupancyYearMonthStarts} from './occupancyNavigation';
import type { OccupancyHeatmap } from '@worker/occupancy/heatmap.js';

// Explicit QA calendar, patterned after the reference's daily percentages.
// Only the server's local QA gate may select these examples.
const MAP: Record<string, Array<number[] | null>> = {
  all:[[0,4,4,0,4,0,4,0,0,0],[4,2,1,0,4,0,0,2,3,2],[1,3,2,2,0,0,0,4,2,0],[4,4,4,0,0,0,0,2,2,2],[0,0,0,0,0,0,0,0,0,0],[2,2,2,0,0,2,0,2,3,2],null],
  a:[[0,4,4,0,4,0,4,0,0,0],[4,3,2,0,4,0,0,3,4,3],[2,4,3,3,0,0,0,4,3,0],[4,4,4,0,0,0,0,3,3,3],[0,0,0,0,0,0,0,0,0,0],[3,3,3,0,0,3,0,3,4,3],null],
  b:[[0,2,2,0,2,0,2,0,0,0],[2,1,0,0,2,0,0,1,1,1],[0,1,1,1,0,0,0,2,1,0],[2,2,2,0,0,0,0,1,1,1],[0,0,0,0,0,0,0,0,0,0],[1,1,1,0,0,1,0,1,1,1],null],
};
const LEVEL=[0,20,45,70,100];
function exampleCells(staff:'a'|'b',day:string) {
  return Array.from({length:24},(_,hour)=>{
    const level=MAP.all[weekdayMon0(day)]?.[hour-10];
    if(level===undefined)return{availableMin:0,bookedMin:0};
    const total=LEVEL[level],a=Math.min(51,Math.round(total*.65));
    return{availableMin:staff==='a'?51:49,bookedMin:staff==='a'?a:total-a};
  });
}
/** Coherent synthetic calendar for drill-down: children sum to the selected parent.
 * This remains behind the existing local QA guard, never a production data source. */
export function makeOccupancyReferenceFixture(state:OccupancyResultState,canMoney:boolean, options:{staffId?:string;isStaff?:boolean;anchor?:string;siteId?:string;vista?:string;g?:string;month?:string}={}):OccupancyView {
  // The reference is a synthetic WEEK calendar: it asks for the week explicitly (the screen's own
  // default is the calendar month since data-2 / D2).
  const vista=options.vista??(options.g?undefined:'semana');
  const today='2026-11-19',navigation=resolveOccupancyNavigation({vista,g:options.g,d:options.anchor,month:options.month},today),{period}=navigation;
  const people=options.isStaff?[{id:options.staffId??'a',name:'Martín',source:'a' as const}]:[{id:'a',name:'Martín',source:'a' as const},{id:'b',name:'Lucas',source:'b' as const}];
  const year=periodRange('year',period.anchor),raw:RawBucket[]=[];
  const calendarFrom=period.from<year.from?period.from:year.from,calendarTo=period.to>year.to?period.to:year.to;
  for(let day=calendarFrom;day<=calendarTo;day=occupancyDayShift(day,1))for(const p of people){
    const cells=exampleCells(p.source,day);
    raw.push({staff_id:p.id,bucket:day,available_min:cells.reduce((n,c)=>n+c.availableMin,0),booked_min:cells.reduce((n,c)=>n+c.bookedMin,0)});
  }
  const rowFor=(id:string,name:string):OccupancyRow=>{
    const selected=raw.filter(r=>r.staff_id===id&&r.bucket>=period.from&&r.bucket<=period.to);
    const source=people.find(p=>p.id===id)!.source;
    const future=Array.from({length:7},(_,i)=>exampleCells(source,occupancyDayShift(today,i))).flat();
    const availableMin=selected.reduce((n,r)=>n+r.available_min,0),bookedMin=selected.reduce((n,r)=>n+r.booked_min,0),attendedMin=Math.round(bookedMin*.4);
    return{staffId:id,name,availableMin,bookedMin,attendedMin,reservadaPct:availableMin?Math.round(bookedMin/availableMin*100):null,atendidaPct:availableMin?Math.round(attendedMin/availableMin*100):null,freeMin:future.reduce((n,r)=>n+Math.max(0,r.availableMin-r.bookedMin),0),noShowMin:Math.round(bookedMin*.05),outsideHoursMin:0,trend:[],...(canMoney?{collectedAmount:String(attendedMin*1000),salesPerAvailableHour:availableMin?Math.round(attendedMin*1000/(availableMin/60)):null}:{})};
  };
  const rows=people.map(p=>rowFor(p.id,p.name));
  const aggregate=(key:'availableMin'|'bookedMin'|'attendedMin'|'freeMin'|'noShowMin')=>rows.reduce((n,r)=>n+r[key],0);
  const availableMin=aggregate('availableMin'),bookedMin=aggregate('bookedMin'),attendedMin=aggregate('attendedMin');
  const siteTotal:OccupancyRow={staffId:'__site__',name:'Toda la sede',availableMin,bookedMin,attendedMin,freeMin:aggregate('freeMin'),noShowMin:aggregate('noShowMin'),outsideHoursMin:0,trend:[],reservadaPct:availableMin?Math.round(bookedMin/availableMin*100):null,atendidaPct:availableMin?Math.round(attendedMin/availableMin*100):null,...(canMoney?{collectedAmount:String(attendedMin*1000)}:{})};
  const heatmapStaffId=options.isStaff?rows[0].staffId:people.some(p=>p.id===options.staffId)?options.staffId!:null;
  const focused=people.filter(p=>!heatmapStaffId||p.id===heatmapStaffId),focusedRaw=raw.filter(r=>focused.some(p=>p.id===r.staff_id));
  const heatmap:OccupancyHeatmap={fromDay:period.from,toDay:period.to,grid:Array.from({length:7},()=>Array.from({length:24},()=>({availableMin:0,bookedMin:0})))};
  for(let day=period.from;day<=period.to;day=occupancyDayShift(day,1))for(const p of focused)exampleCells(p.source,day).forEach((c,h)=>{heatmap.grid[weekdayMon0(day)][h].availableMin+=c.availableMin;heatmap.grid[weekdayMon0(day)][h].bookedMin+=c.bookedMin;});
  const monthAnchor=(navigation.contextMonth??period.anchor.slice(0,7))+'-01',month=periodRange('month',monthAnchor);
  const weeks=occupancyMonthWeekBuckets(focusedRaw,monthAnchor),months=occupancyHistoryBuckets(focusedRaw,occupancyYearMonthStarts(period.anchor),'month');
  return {
    granularity:period.granularity,period,today,canMoney,isStaff:!!options.isStaff,
    sites:[{id:options.siteId??'reference-site',name:'Gallery (ejemplo)'}],selectedSiteId:options.siteId??'reference-site',
    rows,siteTotal:options.isStaff?null:siteTotal,trendStarts:weeks.map(w=>w.key),heatmap,heatmapStaffId,
    results:{state:state==='normal'&&availableMin===0?'empty':state,level:navigation.level,contextMonth:navigation.contextMonth,timezone:'America/Bogota',calculatedAt:'2026-11-19T13:40:00Z',calculatedLabel:'Actualizado hoy, 08:40 (ejemplo)',
      daily:occupancyDailyFromHeatmap(heatmap,period.from,period.to),weeks,months,...(navigation.level==='day'?{hourly:occupancyHoursForDay(heatmap,period.from)}:{}),weekBusyDays:occupancyBusyDays(focusedRaw,month.from,month.to),monthBusyDays:occupancyBusyDays(focusedRaw,year.from,year.to),
      busyHours:occupancyBusyHours(heatmap),missingStaffIds:[],notes:state==='partial'?['Falta el horario de un profesional en dos días; esos días no cuentan en el porcentaje.']:[],
      nextFrom:'2026-11-19',nextTo:'2026-11-25',isExample:true},
  };
}
