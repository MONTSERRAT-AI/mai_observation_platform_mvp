import {periodRange,type OccupancyGranularity,type Period} from './occupancyView';
import {occupancyDayShift,occupancyRangeLabel,type OccupancyChartBucket} from './occupancyResults';
import type {RawBucket} from './occupancyView';

export type OccupancyLevel='months'|'weeks'|'week'|'day';
const LEVELS:Record<string,OccupancyLevel>={meses:'months',semanas:'weeks',semana:'week',dia:'day'};
const GRAN:Record<OccupancyLevel,OccupancyGranularity>={months:'year',weeks:'month',week:'week',day:'day'};
export function isOccupancyDay(day:unknown):day is string {
  if(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day))return false;
  const date=new Date(day+'T12:00:00Z');
  return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===day;
}
export function isOccupancyMonth(month:unknown):month is string {
  return typeof month==='string'&&/^\d{4}-(0[1-9]|1[0-2])$/.test(month)&&isOccupancyDay(month+'-01');
}
/** Month context clips a boundary week; every child keeps the parent's calendar scope. */
export function resolveOccupancyNavigation(params:{vista?:string;g?:string;d?:string;month?:string},today:string):{level:OccupancyLevel;period:Period;contextMonth?:string} {
  // data-2 / D2: the screen opens on the calendar month (vista=semanas), like every results screen.
  const level=LEVELS[params.vista??'']??(params.g==='dia'?'day':params.g==='semana'?'week':params.g==='ano'?'months':'weeks');
  const anchor=isOccupancyDay(params.d)?params.d:today;
  const base=periodRange(GRAN[level],anchor);
  let contextMonth=level==='weeks'?anchor.slice(0,7):level==='months'?undefined:isOccupancyMonth(params.month)?params.month:undefined;
  let period=base;
  if((level==='week'||level==='day')&&contextMonth){
    const month=periodRange('month',contextMonth+'-01');
    const from=base.from>month.from?base.from:month.from,to=base.to<month.to?base.to:month.to;
    if(from<=to)period={...base,from,to,anchor:anchor<from?from:anchor>to?to:anchor};else contextMonth=undefined;
  }
  return{level,period,...(contextMonth?{contextMonth}:{})};
}
export function occupancyYearMonthStarts(anchor:string):string[] {
  return Array.from({length:12},(_,i)=>anchor.slice(0,4)+'-'+String(i+1).padStart(2,'0')+'-01');
}
/** A single cached day is not evidence that a whole month/year is calculated. */
export function occupancyHasMissingDays(raw:RawBucket[],staffIds:string[],from:string,to:string):boolean {
  const ids=new Set(staffIds);
  if(!ids.size)return false;
  const known=new Set(raw.filter(r=>ids.has(r.staff_id)&&r.bucket>=from&&r.bucket<=to).map(r=>r.staff_id+':'+r.bucket));
  const days=Math.round((Date.parse(to+'T12:00:00Z')-Date.parse(from+'T12:00:00Z'))/86400000)+1;
  return known.size<days*ids.size;
}
export function occupancyMonthWeekBuckets(raw:RawBucket[],anchor:string):OccupancyChartBucket[] {
  const month=periodRange('month',anchor),out:OccupancyChartBucket[]=[];
  for(let start=periodRange('week',month.from).from;start<=month.to;start=occupancyDayShift(start,7)){
    const end=occupancyDayShift(start,6),from=start<month.from?month.from:start,to=end>month.to?month.to:end;
    const rows=raw.filter(r=>r.bucket>=from&&r.bucket<=to);
    const availableMin=rows.length?rows.reduce((n,r)=>n+r.available_min,0):null,bookedMin=rows.length?rows.reduce((n,r)=>n+r.booked_min,0):null;
    out.push({key:start,from,to,label:occupancyRangeLabel(from,to,false),availableMin,bookedMin,percent:availableMin===null||availableMin<=0||bookedMin===null?null:Math.round(bookedMin/availableMin*100),missing:!rows.length});
  }
  return out;
}
