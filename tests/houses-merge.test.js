// Юніт-тести зведення ДОВІДНИКА прилад за приладом (автопублікація, server.js).
// Правила мають збігатися з api.php (merge_houses) і клієнтським _mergeBaseHouses.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { mergeHouses, mergeHouseDels, applyHouseDels, emptyDb } = require('../server.js');

const H = (o) => Object.assign({ account: 'П1', meterNo: '100', address: 'вул.Тестова, 1' }, o);

test('новіша правка перемагає, старша — ні', () => {
  const db = emptyDb();
  db.houses = [H({ id: 1, act: '5', upAt: 200 })];
  mergeHouses(db, [H({ id: 7, act: '9', upAt: 100 })]);          // старша — ігнор
  assert.equal(db.houses[0].act, '5');
  mergeHouses(db, [H({ id: 7, act: '8', upAt: 300 })]);          // новіша — бере, id серверний
  assert.equal(db.houses[0].act, '8');
  assert.equal(db.houses[0].id, 1);
  assert.equal(db.houses.length, 1);
});

test('новий прилад додається; id, що зайнятий іншим приладом, — новий', () => {
  const db = emptyDb();
  db.houses = [H({ id: 1 }), H({ id: 2, meterNo: '200' })];
  const st = mergeHouses(db, [H({ id: 2, meterNo: '300', upAt: 50 })]);
  assert.equal(st.added, 1);
  assert.equal(db.houses.length, 3);
  assert.equal(db.houses[2].id, 3);
  assert.equal(db.houses[1].meterNo, '200', 'інший прилад з тим самим id не перезаписано');
});

test('після заміни приладу — зіставлення за № до заміни', () => {
  const db = emptyDb();
  db.houses = [H({ id: 1, meterNo: '100' }), H({ id: 2, meterNo: '101' })];
  mergeHouses(db, [H({ id: 1, meterNo: '900', upAt: 10, meterSwaps: [{ oldNo: '100', newNo: '900' }] })]);
  assert.equal(db.houses.length, 2);
  assert.equal(db.houses[0].meterNo, '900');
  assert.equal(db.houses[1].meterNo, '101');
});

test('прилади, яких немає в пакеті, лишаються', () => {
  const db = emptyDb();
  db.houses = [H({ id: 1 }), H({ id: 2, meterNo: '200' })];
  mergeHouses(db, [H({ id: 1, act: '3', upAt: 5 })]);
  assert.equal(db.houses.length, 2);
});

test('№ лічильника змінили в картці — зіставлення за попереднім ключем, без дубля', () => {
  const db = emptyDb();
  db.houses = [H({ id: 1, account: 'ІГНАТЕНКА6', meterNo: '' }), H({ id: 2, meterNo: '200' })];
  mergeHouses(db, [H({ id: 1, account: 'ІГНАТЕНКА6', meterNo: '6666666', act: '331', upAt: 9, prevKeys: ['ігнатенка6|'] })]);
  assert.equal(db.houses.length, 2);
  assert.equal(db.houses[0].meterNo, '6666666');
  assert.equal(db.houses[0].act, '331');
});

test('видалений прилад прибирається й не повертається злиттям; правлений пізніше — лишається', () => {
  const db = emptyDb();
  db.houses = [H({ id: 1, meterNo: '' , upAt: 10 }), H({ id: 2, meterNo: '6666666', upAt: 10 })];
  mergeHouseDels(db, { 'п1|': 100 });
  assert.equal(applyHouseDels(db), 1);
  assert.deepEqual(db.houses.map(h => h.meterNo), ['6666666']);
  mergeHouses(db, [H({ id: 9, meterNo: '', upAt: 50 })]);        // старий пристрій надсилає дубль
  assert.equal(db.houses.length, 1, 'видалений не повернувся');
  mergeHouses(db, [H({ id: 9, meterNo: '', upAt: 200 })]);       // свідомо створений пізніше
  assert.equal(db.houses.length, 2);
});

test('застаріла копія приладу ДО заміни не додається як новий прилад', () => {
  const { isSwappedOut, dropSwapStale } = require('../server.js');
  const db = emptyDb();
  db.houses = [H({ id: 1, meterNo: '900', upAt: 50, meterSwaps: [{ oldNo: '100', newNo: '900', date: '2026-09-17' }] })];
  mergeHouses(db, [H({ id: 7, meterNo: '100', upAt: 10 })]);           // старий пристрій шле картку зі старим №
  assert.equal(db.houses.length, 1, 'дубль не з’явився');
  assert.equal(db.houses[0].meterNo, '900');
  // вже наявний дубль прибирається
  db.houses.push(H({ id: 2, meterNo: '100', upAt: 5 }));
  assert.equal(isSwappedOut(db.houses, db.houses[1]), true);
  assert.equal(dropSwapStale(db), 1);
  assert.deepEqual(db.houses.map(h => h.meterNo), ['900']);
  // інший прилад того самого особового не чіпаємо
  db.houses.push(H({ id: 3, meterNo: '555', upAt: 5 }));
  assert.equal(dropSwapStale(db), 0);
});

test('стара копія після звичайної зміни № у картці не додається й прибирається', () => {
  const { dropSwapStale } = require('../server.js');
  const db = emptyDb();
  db.houses = [H({ id: 1, account: 'ДАПОСТОЛА6', meterNo: '777', upAt: 50, prevKeys: ['дапостола6|111'] })];
  mergeHouses(db, [H({ id: 9, account: 'ДАПОСТОЛА6', meterNo: '111', upAt: 99 })]);   // застарілий пристрій
  assert.equal(db.houses.length, 1);
  assert.equal(db.houses[0].meterNo, '777');
  db.houses.push(H({ id: 2, account: 'ДАПОСТОЛА6', meterNo: '111', upAt: 5 }));        // дубль, що вже є
  assert.equal(dropSwapStale(db), 1);
  assert.deepEqual(db.houses.map(h => h.meterNo), ['777']);
});

test('застаріла картка, що має запис заміни, але зі старим № — теж дубль', () => {
  const { dropSwapStale } = require('../server.js');
  const sw = { date: '2026-09-10', oldNo: '13751279', newNo: '62550020' };
  const db = emptyDb();
  db.houses = [H({ id: 1, account: 'П556', meterNo: '62550020', upAt: 50, meterSwaps: [sw] }),
               H({ id: 2, account: 'П556', meterNo: '13751279', upAt: 40, meterSwaps: [sw] })];
  assert.equal(dropSwapStale(db), 1);
  assert.deepEqual(db.houses.map(h => h.meterNo), ['62550020']);
  // справжнє повернення на старий прилад (пізніша заміна назад) — не дубль
  db.houses.push(H({ id: 3, account: 'П556', meterNo: '13751279', upAt: 60, meterSwaps: [sw, { date: '2026-11-01', oldNo: '62550020', newNo: '13751279' }] }));
  assert.equal(dropSwapStale(db), 0);
});
