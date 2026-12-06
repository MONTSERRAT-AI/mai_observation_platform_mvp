import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {resolveOccupancyNavigation,occupancyMonthWeekBuckets,occupancyYearMonthStarts,occupancyHasMissingDays} from '../../web/lib/occupancyNavigation.js';
import {occupancyDailyFromHeatmap,occupancyHoursForDay} from '../../web/lib/occupancyResults.js';
import {periodRange,shiftPeriod} from '../../web/lib/occupancyView.js';
import {makeOccupancyReferenceFixture} from '../../web/lib/occupancyReference.js';

test('each navigation level owns the same range as its summaries; legacy day is a true day',()=>{
  const today='2020-11-19';
  const year=resolveOccupancyNavigation({vista:'meses'},today);
  assert.equal(year.level,'months');assert.equal(year.period.granularity,'year');assert.equal(year.period.from,'2020-01-01');assert.equal(year.period.to,'2020-12-31');
  const month=resolveOccupancyNavigation({vista:'semanas'},today);
  assert.equal(month.period.from,'2020-11-01');assert.equal(month.period.to,'2020-11-30');
  const week=resolveOccupancyNavigation({vista:'semana'},today);
  assert.equal(week.period.from,'2020-11-16');assert.equal(week.period.to,'2020-11-22');
  const day=resolveOccupancyNavigation({g:'dia',d:today},today);
  assert.equal(day.level,'day');assert.equal(day.period.from,today);assert.equal(day.period.to,today);
  assert.equal(resolveOccupancyNavigation({vista:'dia',g:'mes',d:today},today).period.granularity,'day','explicit navigation overrides legacy g');
  assert.equal(resolveOccupancyNavigation({vista:'semanas',d:'2020-12-15',month:'2020-11'},today).contextMonth,'2020-12','monthly summaries and chart ignore a stale parent');
  assert.equal(resolveOccupancyNavigation({vista:'meses',d:today,month:'2019-11'},today).contextMonth,undefined);
});

test('boundary weeks remain inside the selected calendar month; invalid date input fails safely',()=>{
  const today='2020-11-19';
  const boundary=resolveOccupancyNavigation({vista:'semana',d:'2020-10-26',month:'2020-11'},today);
  assert.equal(boundary.period.from,'2020-11-01');assert.equal(boundary.period.to,'2020-11-01');assert.equal(boundary.contextMonth,'2020-11');
  const january=resolveOccupancyNavigation({vista:'semana',d:'2019-12-30',month:'2020-01'},today);
  assert.equal(january.period.anchor,'2020-01-01','an intersecting week anchors its history within the visible year');
  const unbound=resolveOccupancyNavigation({vista:'semana',d:'2020-10-26'},today);
  assert.equal(unbound.period.from,'2020-10-26');
  assert.equal(resolveOccupancyNavigation({vista:'dia',d:'2020-02-30'},today).period.from,today);
  assert.equal(resolveOccupancyNavigation({vista:'dia',d:'2020-11-19',month:'other-client'},today).contextMonth,undefined);
  assert.equal(resolveOccupancyNavigation({vista:'dia',d:'2020-11-19',month:'2020-10'},today).contextMonth,undefined,'stale unrelated month cannot discard the requested date');
  assert.deepEqual(periodRange('year','2020-02-29'),{granularity:'year',anchor:'2020-02-29',from:'2020-01-01',to:'2020-12-31'});
  assert.equal(shiftPeriod('year','2020-02-29',1),'2021-02-28');
  assert.equal(occupancyYearMonthStarts(today).length,12);
});

test('monthly weeks combine minutes and never pull capacity or bookings from the neighbouring month',()=>{
  const raw=[{staff_id:'a',bucket:'2020-10-31',available_min:9999,booked_min:9999},{staff_id:'a',bucket:'2020-11-01',available_min:60,booked_min:60},{staff_id:'a',bucket:'2020-11-02',available_min:60,booked_min:60},{staff_id:'b',bucket:'2020-11-03',available_min:180,booked_min:0},{staff_id:'a',bucket:'2020-12-01',available_min:9999,booked_min:9999}];
  const weeks=occupancyMonthWeekBuckets(raw,'2020-11-15');
  assert.equal(weeks.length,6);assert.equal(weeks[0].from,'2020-11-01');assert.equal(weeks[0].availableMin,60);
  assert.equal(weeks[1].percent,25);assert.equal(weeks[2].missing,true);assert.equal(weeks[2].percent,null);
  assert.equal(weeks.at(-1)?.to,'2020-11-30');
  assert.equal(weeks.reduce((n,w)=>n+(w.availableMin??0),0),300);
});

test('one cached day per professional cannot pass as complete calendar coverage',()=>{
  const raw=[{staff_id:'a',bucket:'2020-11-01',available_min:60,booked_min:30},{staff_id:'b',bucket:'2020-11-01',available_min:0,booked_min:0}];
  assert.equal(occupancyHasMissingDays(raw,['a','b'],'2020-11-01','2020-11-02'),true);
  assert.equal(occupancyHasMissingDays(raw,['a','b'],'2020-11-01','2020-11-01'),false,'a calculated closed day counts as known');
  assert.equal(occupancyHasMissingDays(raw,['a','b','c'],'2020-11-01','2020-11-01'),true);
  assert.equal(occupancyHasMissingDays(raw,[],'2020-11-01','2020-11-02'),false);
});

test('day detail uses only the selected date, with out-of-month days disabled rather than labelled closed',()=>{
  const map={fromDay:'2020-11-01',toDay:'2020-11-01',grid:Array.from({length:7},()=>Array.from({length:24},()=>({availableMin:0,bookedMin:0})))};
  map.grid[6][10]={availableMin:60,bookedMin:30};map.grid[0][10]={availableMin:1000,bookedMin:1000};
  const day=occupancyHoursForDay(map,'2020-11-01');assert.equal(day[10].percent,50);assert.equal(day[11].percent,null);
  assert.equal(occupancyHoursForDay(null,'2020-11-01')[10].missing,true);
  const days=occupancyDailyFromHeatmap(map,'2020-11-01','2020-11-01');
  assert.equal(days[0].inScope,false);assert.equal(days[0].availableMin,null);assert.equal(days[0].missing,false);
  assert.equal(days[6].percent,50);assert.equal(days[6].inScope,true);
});

test('local calendar fixture remains coherent down to a day and never exposes money to count-only roles',()=>{
  const base=makeOccupancyReferenceFixture('normal',false);
  const anchor=base.today,monthKey=anchor.slice(0,7);
  const year=makeOccupancyReferenceFixture('normal',false,{vista:'meses',anchor});
  const month=makeOccupancyReferenceFixture('normal',false,{vista:'semanas',anchor});
  const day=makeOccupancyReferenceFixture('normal',false,{vista:'dia',anchor,month:monthKey});
  assert.equal(year.results?.months.reduce((n,m)=>n+(m.availableMin??0),0),year.siteTotal?.availableMin);
  assert.equal(month.results?.weeks.reduce((n,m)=>n+(m.bookedMin??0),0),month.siteTotal?.bookedMin);
  assert.equal(day.results?.hourly?.reduce((n,h)=>n+(h.bookedMin??0),0),day.siteTotal?.bookedMin);
  assert.notEqual(day.siteTotal?.availableMin,base.siteTotal?.availableMin);
  assert.equal(day.rows[0].freeMin,base.rows[0].freeMin,'next seven days stays independent of selected date');
  const otherYear=makeOccupancyReferenceFixture('normal',false,{vista:'meses',anchor:'2020-11-19'});
  assert.equal(otherYear.rows[0].freeMin,base.rows[0].freeMin,'next seven days stays independent of selected year');
  const january=makeOccupancyReferenceFixture('normal',false,{vista:'semana',anchor:'2019-12-30',month:'2020-01'});
  assert.equal(january.results?.state,'normal');
  assert.equal(january.results?.daily.reduce((n,d)=>n+(d.bookedMin??0),0),january.siteTotal?.bookedMin);
  const yearEnd=makeOccupancyReferenceFixture('normal',false,{vista:'semana',anchor:'2020-12-31'});
  assert.equal(yearEnd.results?.daily.reduce((n,d)=>n+(d.bookedMin??0),0),yearEnd.siteTotal?.bookedMin);
  assert.equal(JSON.stringify(year).includes('collectedAmount'),false);
});

test('data-2 / D2: with no params the screen opens on the whole calendar month of today, like every results screen',()=>{
  const today='2020-03-18';
  const r=resolveOccupancyNavigation({},today);
  assert.equal(r.level,'weeks');assert.equal(r.period.from,'2020-03-01');assert.equal(r.period.to,'2020-03-31');assert.equal(r.contextMonth,'2020-03');
  assert.equal(resolveOccupancyNavigation({g:'semana'},today).level,'week','the legacy week param still opens a week');
});
