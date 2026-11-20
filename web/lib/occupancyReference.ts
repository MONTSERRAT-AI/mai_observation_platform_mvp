import type { OccupancyView } from './occupancyData';
import { periodRange, type OccupancyRow } from './occupancyView';
import { occupancyBusyHours, occupancyDailyFromHeatmap, type OccupancyChartBucket, type OccupancyResultState } from './occupancyResults';
import type { OccupancyHeatmap } from '@worker/occupancy/heatmap.js';

// Exact, explicitly marked reference data. Only the server's local QA gate may
// select this fixture; the live loader never imports or uses these examples.
const MAP: Record<string, Array<number[] | null>> = {
  all:[[0,4,4,0,4,0,4,0,0,0],[4,2,1,0,4,0,0,2,3,2],[1,3,2,2,0,0,0,4,2,0],[4,4,4,0,0,0,0,2,2,2],[0,0,0,0,0,0,0,0,0,0],[2,2,2,0,0,2,0,2,3,2],null],
  a:[[0,4,4,0,4,0,4,0,0,0],[4,3,2,0,4,0,0,3,4,3],[2,4,3,3,0,0,0,4,3,0],[4,4,4,0,0,0,0,3,3,3],[0,0,0,0,0,0,0,0,0,0],[3,3,3,0,0,3,0,3,4,3],null],
  b:[[0,2,2,0,2,0,2,0,0,0],[2,1,0,0,2,0,0,1,1,1],[0,1,1,1,0,0,0,2,1,0],[2,2,2,0,0,0,0,1,1,1],[0,0,0,0,0,0,0,0,0,0],[1,1,1,0,0,1,0,1,1,1],null],
};
const LEVEL=[0,20,45,70,100];
function referenceHeatmap(key:string):OccupancyHeatmap {
  return {fromDay:'2026-11-16',toDay:'2026-11-22',grid:MAP[key].map(row=>Array.from({length:24},(_,h)=>{
    const v=row?.[h-10];return {availableMin:v===undefined?0:60,bookedMin:v===undefined?0:LEVEL[v]*.6};
  }))};
}
function bucket(key:string,label:string,percent:number):OccupancyChartBucket{return {key,label,percent,availableMin:100,bookedMin:percent};}
export function makeOccupancyReferenceFixture(state:OccupancyResultState,canMoney:boolean, options:{staffId?:string;isStaff?:boolean;anchor?:string;siteId?:string}={}):OccupancyView {
  const row=(staffId:string,name:string,availableMin:number,bookedMin:number,attendedMin:number,reservadaPct:number,atendidaPct:number,freeMin:number,collectedAmount:string):OccupancyRow=>({
    staffId,name,availableMin,bookedMin,attendedMin,reservadaPct,atendidaPct,freeMin,noShowMin:50,outsideHoursMin:0,trend:[],
    ...(canMoney?{collectedAmount,salesPerAvailableHour:Math.round(Number(collectedAmount)/(availableMin/60))}:{}),
  });
  const allRows=[row('a','Martín',2820,1140,420,41,14,2625,'500000'),row('b','Lucas',2700,420,300,15,10,3275,'355000')];
  const rows=options.isStaff?[{...allRows[0],staffId:options.staffId??'a'}]:allRows;
  const siteTotal=row('__site__','Toda la sede',5520,1560,660,28,12,5900,'855000');siteTotal.noShowMin=100;
  const heatmapStaffId=options.isStaff?rows[0].staffId:options.staffId==='a'||options.staffId==='b'?options.staffId:null;
  const heatmap=referenceHeatmap(heatmapStaffId==='b'?'b':heatmapStaffId?'a':'all');
  const weekKeys=['2026-10-05','2026-10-12','2026-10-19','2026-10-26','2026-11-02','2026-11-09','2026-11-16'];
  const weeks=[24,31,27,35,22,30,28].map((v,i)=>bucket(weekKeys[i],'Sem '+['5 oct','12 oct','19 oct','26 oct','2 nov','9 nov','16 nov'][i],v));
  const months=[25,29,31,27,30,28].map((v,i)=>bucket('2026-'+String(i+6).padStart(2,'0')+'-01',['Jun','Jul','Ago','Sep','Oct','Nov*'][i],v));
  const busyDays=[['Martes',42],['Jueves',41],['Lunes',38],['Sábado',33],['Miércoles',31],['Viernes',12]].map(([n,v],i)=>bucket(String(i),String(n),Number(v)));
  const period=periodRange('week',options.anchor??'2026-11-19');
  const outOfExample=period.from!=='2026-11-16';
  return {
    granularity:'week',period,today:'2026-11-19',canMoney,isStaff:!!options.isStaff,
    sites:[{id:options.siteId??'reference-site',name:'Gallery (ejemplo)'}],selectedSiteId:options.siteId??'reference-site',
    rows,siteTotal:options.isStaff?null:siteTotal,trendStarts:weekKeys,heatmap,heatmapStaffId,
    results:{state:outOfExample?'empty':state,timezone:'America/Bogota',calculatedAt:'2026-11-19T13:40:00Z',calculatedLabel:'Actualizado hoy, 08:40 (ejemplo)',
      daily:occupancyDailyFromHeatmap(heatmap,'2026-11-16'),weeks,months,weekBusyDays:busyDays,monthBusyDays:busyDays,
      busyHours:occupancyBusyHours(heatmap),missingStaffIds:[],notes:state==='partial'?['Falta el horario de un profesional en dos días; esos días no cuentan en el porcentaje.']:[],
      nextFrom:'2026-11-19',nextTo:'2026-11-25',isExample:true},
  };
}
