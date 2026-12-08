// Юніт-тести: показання без виду обліку (wt) і точні копії (node --test tests/).
// Тека даних — тимчасова: dedupeCopies пише архів прибраного.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test } = require('node:test');
const assert = require('node:assert');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'arm-dedupe-'));
process.env.ARM_DATA_DIR = DATA;
const { mergeReadings, dedupeCopies, keyOf, emptyDb } = require('../server.js');

const base = { account: 'П403', date: '2026-07-06', isControl: false, cur: 2500, prev: 2399, src: 'field', by: 'Робітник', at: 1783342735923 };

test('ключ: показання без wt = kom (як у застосунку)', () => {
  assert.equal(keyOf(base), keyOf({ ...base, wt: 'kom', meterNo: '' }));
  assert.notEqual(keyOf(base), keyOf({ ...base, wt: 'rozp' }));
});

test('повтор показання без wt з «kom» не додає копію', () => {
  const db = emptyDb();
  db.readings.push({ ...base, id: 1, srvAt: 5 });
  const st = mergeReadings(db, [{ ...base, wt: 'kom', meterNo: '', id: 7 }]);
  assert.equal(st.added, 0);
  assert.equal(db.readings.length, 1);
});

test('dedupeCopies: точна копія прибирається й іде в архів, різні значення лишаються', () => {
  const db = emptyDb();
  db.readings.push({ ...base, id: 1, srvAt: 5 }, { ...base, id: 9, srvAt: 8, wt: 'kom', meterNo: '', synced: true },
    { ...base, date: '2026-07-08', id: 2 }, { ...base, date: '2026-07-08', id: 3, wt: 'kom', cur: 2600 });
  assert.equal(dedupeCopies(db), 1);
  assert.equal(db.readings.length, 3);
  assert.equal(db.readings[0].id, 1, 'лишається перший (оригінал)');
  assert.deepEqual(db.readings.filter(r => r.date === '2026-07-08').map(r => r.cur).sort(), [2500, 2600]);
  const arch = fs.readdirSync(path.join(DATA, 'backup')).filter(f => f.startsWith('dedupe-'));
  assert.equal(arch.length, 1);
  const j = JSON.parse(fs.readFileSync(path.join(DATA, 'backup', arch[0]), 'utf8'));
  assert.equal(j[0].removed.length, 1);
  assert.equal(j[0].removed[0].id, 9);
  assert.equal(dedupeCopies(db), 0, 'вдруге нічого');
});

test('dedupeCopies: різне фото чи автор — не копія', () => {
  const db = emptyDb();
  db.readings.push({ ...base, photo: 'a.jpg' }, { ...base, wt: 'kom', photo: 'b.jpg' }, { ...base, by: 'Інший', wt: 'kom' });
  assert.equal(dedupeCopies(db), 0);
  assert.equal(db.readings.length, 3);
});

test.after(() => { try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e) {} });
