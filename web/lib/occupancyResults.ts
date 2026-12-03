import { MESES, rangeLabel as sharedRangeLabel } from '@worker/metrics/period.js';
import { occupancyPct, periodRange, weekdayMon0, type OccupancyRow, type RawBucket } from './occupancyView';
import type { OccupancyHeatmap } from '@worker/occupancy/heatmap.js';

export type OccupancyResultState = 'normal' | 'empty' | 'partial' | 'error' | 'loading';
export interface OccupancyChartBucket { key: string; label: string; availableMin: number | null; bookedMin: number | null; percent: number | null; missing?: boolean; from?:string; to?:string; inScope?:boolean }
export interface OccupancyResultsData {
  level?: import('./occupancyNavigation').OccupancyLevel;
  contextMonth?:string;
  hourly?: Array<{hour:number;availableMin:number|null;bookedMin:number|null;percent:number|null;missing?:boolean}>;
  state: OccupancyResultState;
  timezone: string;
  calculatedAt: string | null;
  calculatedLabel?: string;
  daily: OccupancyChartBucket[];
  weeks: OccupancyChartBucket[];
  months: OccupancyChartBucket[];
  weekBusyDays: OccupancyChartBucket[];
  monthBusyDays: OccupancyChartBucket[];
  busyHours: Array<{ hour: number; percent: number; availableMin: number; bookedMin: number }>;
  missingStaffIds: string[];
  nextMissingStaffIds?: string[];
  notes: string[];
  nextFrom: string;
  nextTo: string;
  isExample?: boolean;
  /** data-2 / D2: month level only — the shared resolver's comparison («Nov 2026 vs Oct 2026») and
   * the previous month's «Ocupación» (null = no saved calculation then, never 0 %). */
  compare?: { line: string; label: string; percent: number | null };
}
const MONTHS = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
export const OCC_DAYS = ['Lun','Mar','Mié','Jue','Vie','Sáb','Dom'];
export const OCC_DAY_NAMES = ['Lunes','Martes','Miércoles','Jueves','Viernes','Sábado','Domingo'];
export function occupancyDayShift(day: string, n: number): string {
  const [y,m,d] = day.split('-').map(Number);
  const date = new Date(Date.UTC(y,m-1,d+n,12));
  return date.getUTCFullYear()+'-'+String(date.getUTCMonth()+1).padStart(2,'0')+'-'+String(date.getUTCDate()).padStart(2,'0');
}
export function occupancyShortDay(day: string): string { const [,m,d]=day.split('-').map(Number); return d+' '+MONTHS[m-1]; }
export function occupancyRangeLabel(from: string, to: string, year = true): string {
  const [y,m,d]=from.split('-').map(Number),[,m2,d2]=to.split('-').map(Number);
  if(from===to)return d+' '+MONTHS[m-1]+(year?' '+y:'');
  return d+(m===m2?'':' '+MONTHS[m-1])+' – '+d2+' '+MONTHS[m2-1]+(year?' '+to.slice(0,4):'');
}
export function occupancyHeatColor(percent: number | null): string {
  return percent===null?'var(--occ-hatch)':percent===0?'var(--kFFFFFF,#FFFFFF)':percent<=25?'var(--occ-heat1,#DDF1E6)':percent<=50?'var(--occ-heat2,#A8DDBF)':percent<=75?'var(--occ-heat3,#5DBE85)':'var(--occ-green,#1E8E5A)';
}
export function occupancyDailyFromHeatmap(map: OccupancyHeatmap | null, from: string, to?:string): OccupancyChartBucket[] {
  const monday=periodRange('week',from).from;
  return OCC_DAYS.map((label,i)=>{
    const row=map?.grid[i];
    const availableMin=row?.reduce((n,c)=>n+c.availableMin,0)??null;
    const bookedMin=row?.reduce((n,c)=>n+c.bookedMin,0)??null;
    const key=occupancyDayShift(monday,i),inScope=to===undefined||(key>=from&&key<=to);
    return {key,label,availableMin:inScope?availableMin:null,bookedMin:inScope?bookedMin:null,percent:!inScope||availableMin===null||bookedMin===null?null:occupancyPct(bookedMin,availableMin),missing:inScope&&!row,...(to!==undefined?{inScope}:{}),from:key,to:key};
  });
}
/** A day map contains only that date. Never average its hours with other weekdays. */
export function occupancyHoursForDay(map:OccupancyHeatmap|null,day:string):NonNullable<OccupancyResultsData['hourly']> {
  const row=map?.grid[weekdayMon0(day)];
  return Array.from({length:24},(_,hour)=>{
    const c=row?.[hour];
    return{hour,availableMin:c?.availableMin??null,bookedMin:c?.bookedMin??null,percent:c?occupancyPct(c.bookedMin,c.availableMin):null,missing:!c};
  });
}
export function occupancyBusyHours(map: OccupancyHeatmap | null): OccupancyResultsData['busyHours'] {
  if(!map)return [];
  return Array.from({length:24},(_,hour)=>{
    const availableMin=map.grid.reduce((n,r)=>n+(r[hour]?.availableMin??0),0);
    const bookedMin=map.grid.reduce((n,r)=>n+(r[hour]?.bookedMin??0),0);
    return {hour,availableMin,bookedMin,percent:occupancyPct(bookedMin,availableMin)};
  }).filter((x):x is {hour:number;availableMin:number;bookedMin:number;percent:number}=>x.percent!==null)
    .sort((a,b)=>b.percent-a.percent||a.hour-b.hour).slice(0,5);
}
export function occupancyHistoryBuckets(raw: RawBucket[], starts: string[], granularity: 'week'|'month'): OccupancyChartBucket[] {
  const buckets=new Map<string,{availableMin:number;bookedMin:number}>();
  for(const row of raw){
    const key=periodRange(granularity,row.bucket).from;
    const current=buckets.get(key)??{availableMin:0,bookedMin:0};
    current.availableMin+=row.available_min;current.bookedMin+=row.booked_min;buckets.set(key,current);
  }
  return starts.map(key=>{const b=buckets.get(key);return {key,label:granularity==='week'?'Sem '+occupancyShortDay(key):MONTHS[Number(key.slice(5,7))-1],availableMin:b?.availableMin??null,bookedMin:b?.bookedMin??null,percent:b?occupancyPct(b.bookedMin,b.availableMin):null,missing:!b};});
}
export function occupancyBusyDays(raw: RawBucket[], from: string, to: string): OccupancyChartBucket[] {
  const days=new Map<number,{availableMin:number;bookedMin:number}>();
  for(const r of raw){if(r.bucket<from||r.bucket>to)continue;const day=weekdayMon0(r.bucket),v=days.get(day)??{availableMin:0,bookedMin:0};v.availableMin+=r.available_min;v.bookedMin+=r.booked_min;days.set(day,v);}
  return [...days].map(([day,r])=>({key:String(day),label:OCC_DAY_NAMES[day],...r,percent:occupancyPct(r.bookedMin,r.availableMin)})).filter(x=>x.percent!==null).sort((a,b)=>(b.percent??0)-(a.percent??0)||Number(a.key)-Number(b.key));
}
export function occupancyFreeInPeriod(row: OccupancyRow): number { return Math.max(0,row.availableMin-row.bookedMin); }

/** data-2 PR D — the dictionary line's phrases for the level Ocupación shows («de noviembre», «de
 *  2026», «del 16 – 22 nov 2026»), the same wording the shared period resolver uses for months. */
export function occupancyPhrases(level: 'months' | 'weeks' | 'week' | 'day', from: string, to: string, today: string): { ofPhrase: string; inPhrase: string } {
  const year = from.slice(0, 4);
  if (level === 'months') return { ofPhrase: `de ${year}`, inPhrase: `en ${year}` };
  if (level === 'weeks') {
    const month = MESES[Number(from.slice(5, 7)) - 1] + (year === today.slice(0, 4) ? '' : ` de ${year}`);
    return { ofPhrase: `de ${month}`, inPhrase: `en ${month}` };
  }
  const range = sharedRangeLabel(from, level === 'day' ? from : to);
  return { ofPhrase: `del ${range}`, inPhrase: level === 'day' ? `el ${range}` : `del ${range}` };
}
