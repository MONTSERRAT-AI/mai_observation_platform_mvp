import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {occupancyBusyDays,occupancyBusyHours,occupancyDailyFromHeatmap,occupancyFreeInPeriod,occupancyHistoryBuckets} from '../../web/lib/occupancyResults.js';
import {makeOccupancyReferenceFixture} from '../../web/lib/occupancyReference.js';
import type {OccupancyHeatmap} from '../../src/occupancy/heatmap.js';

const map=():OccupancyHeatmap=>({fromDay:'2020-11-16',toDay:'2020-11-22',grid:Array.from({length:7},()=>Array.from({length:24},()=>({availableMin:0,bookedMin:0})))});

test('daily and busy-hour occupancy weight actual service minutes, rather than averaging percentages',()=>{
  const m=map();
  m.grid[0][10]={availableMin:60,bookedMin:60};
  m.grid[0][11]={availableMin:180,bookedMin:0};
  m.grid[1][10]={availableMin:180,bookedMin:0};
  const daily=occupancyDailyFromHeatmap(m,'2020-11-19');
  assert.equal(daily[0].percent,25,'one fully booked hour in four hours of capacity');
  assert.equal(daily[1].percent,0,'available capacity with no booking is a real zero');
  assert.equal(daily[2].percent,null,'no working hours must not turn into zero occupancy');
  assert.equal(daily[2].missing,false,'a calculated day without hours differs from a missing calculation');
  assert.equal(occupancyBusyHours(m).find(x=>x.hour===10)?.percent,25,'hour denominator includes the capacity of every day');
  assert.equal(occupancyDailyFromHeatmap(null,'2020-11-19')[0].missing,true);
});

test('history keeps absent calculations distinct from real zero and combines minutes within a calendar period',()=>{
  const raw=[{staff_id:'a',bucket:'2020-11-16',available_min:60,booked_min:60},{staff_id:'b',bucket:'2020-11-17',available_min:180,booked_min:0},{staff_id:'a',bucket:'2020-11-23',available_min:60,booked_min:0}];
  const weeks=occupancyHistoryBuckets(raw,['2020-11-09','2020-11-16','2020-11-23'],'week');
  assert.equal(weeks[0].missing,true);assert.equal(weeks[0].percent,null);
  assert.equal(weeks[1].percent,25);assert.equal(weeks[1].availableMin,240);
  assert.equal(weeks[2].percent,0);assert.equal(weeks[2].missing,false);
  const days=occupancyBusyDays(raw,'2020-11-16','2020-11-23');
  assert.equal(days.find(d=>d.label==='Lunes')?.percent,50,'weekday aggregate uses both Mondays and their real capacity');
});

test('calendar fixture preserves daily percentages and keeps next seven days separate from selected period',()=>{
  const v=makeOccupancyReferenceFixture('normal',true);
  assert.deepEqual(v.results?.daily.map(d=>d.percent),[40,43,33,44,0,34,null]);
  assert.deepEqual(v.results?.busyHours.map(h=>[h.hour,h.percent]),[[11,60],[12,52],[10,44],[17,39],[18,38]]);
  assert.equal(v.results?.weeks.length,6);assert.equal(v.results?.months.length,12);
  assert.notEqual(v.period.from,v.results?.nextFrom);assert.notEqual(v.period.to,v.results?.nextTo);
  assert.equal(occupancyFreeInPeriod(v.rows[0]),v.rows[0].availableMin-v.rows[0].bookedMin);
  assert.equal(v.siteTotal?.bookedMin,1925);assert.equal(v.siteTotal?.availableMin,6000);
  assert.ok((v.siteTotal?.attendedMin??0)<(v.siteTotal?.bookedMin??0),'attended is included in booked, never an additional segment');
});

test('fixture never includes money fields without capability and a professional gets only their own row',()=>{
  const publicFixture=makeOccupancyReferenceFixture('normal',false);
  const serialized=JSON.stringify(publicFixture);
  assert.equal(serialized.includes('collectedAmount'),false);assert.equal(serialized.includes('salesPerAvailableHour'),false);
  const professional=makeOccupancyReferenceFixture('partial',false,{isStaff:true,staffId:'my-authorized-staff'});
  assert.equal(professional.rows.length,1);assert.equal(professional.rows[0].staffId,'my-authorized-staff');
  assert.equal(professional.siteTotal,null);assert.equal(professional.heatmapStaffId,'my-authorized-staff');
  assert.equal(professional.results?.state,'partial');assert.equal(professional.results?.isExample,true);
  assert.equal(makeOccupancyReferenceFixture('normal',false,{anchor:'2020-11-16'}).period.from,'2020-11-16','QA explicitly builds the requested synthetic calendar; production never imports it');
});
