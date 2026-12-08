// Перевірка сховища api.php (SQLite) — node tests/php-store-check.js
//
// Піднімає вбудований сервер PHP на тимчасових теках даних і перевіряє те, від
// чого залежить збереженість даних:
//   1. перехід із db.json на SQLite: усе перенесено, db.json лишився копією;
//   2. пошкоджений db.json — помилка, а НЕ порожня база (і файл не чіпаємо);
//   3. одночасні синхронізації не затирають одна одну;
//   4. завеликий пакет — 413 або справді збережено, а не «успіх» без даних;
//   5. щоденна резервна копія у форматі db.json зі станом ДО змін;
//   6. некоректний пакет — відмова, база ціла;
//   7. показання без виду обліку: повтор не дублює, точні копії — в архів.
//
// ARM_PHP — шлях до php (типово «php»), ARM_PHP_INI — його php.ini.
// Без PHP тест пропускається (у CI — падає).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PHP = process.env.ARM_PHP || 'php';
const PHP_INI = process.env.ARM_PHP_INI ? ['-c', process.env.ARM_PHP_INI] : [];
let fail = 0;
const check = (name, ok, extra) => {
  console.log((ok ? '  ok  ' : ' FAIL ') + name + (extra != null && extra !== '' ? (' — ' + extra) : ''));
  if (!ok) fail = 1;
};
const wait = (ms) => new Promise(r => setTimeout(r, ms));

try { execFileSync(PHP, [...PHP_INI, '-r', 'exit(in_array("sqlite", PDO::getAvailableDrivers()) ? 0 : 3);']); }
catch (e) {
  const msg = 'немає php з pdo_sqlite (ARM_PHP / ARM_PHP_INI)';
  if (process.env.CI) { check('PHP доступний', false, msg); process.exit(1); }
  console.log('  --  перевірку сховища PHP пропущено: ' + msg);
  process.exit(0);
}

const KEY = 'k'.repeat(32);
// окремий сервер PHP на свою теку даних; extraIni — додаткові -d параметри
async function server(dataDir, extraIni) {
  const port = 8900 + Math.floor(Math.random() * 90);
  fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(path.join(dataDir, 'config.json'))) fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ brigadeKey: KEY }));
  const env = Object.assign({}, process.env, { ARM_DATA_DIR: dataDir });
  if (process.platform !== 'win32') env.PHP_CLI_SERVER_WORKERS = '4';   // справжня паралельність
  const args = [...PHP_INI, ...(extraIni || []).flatMap(x => ['-d', x]), '-S', '127.0.0.1:' + port, '-t', ROOT];
  const p = spawn(PHP, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; p.stdout.on('data', b => { log += b; }); p.stderr.on('data', b => { log += b; });
  for (let i = 0; i < 50 && !/started|http:\/\//i.test(log); i++) await wait(100);
  const base = 'http://127.0.0.1:' + port + '/api.php';
  const api = async (route, body, headers) => {
    const r = await fetch(base + route, body === undefined ? { headers: { 'X-Brigade-Key': KEY } }
      : { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', 'X-Brigade-Key': KEY }, headers || {}), body: typeof body === 'string' ? body : JSON.stringify(body) });
    let j = null; try { j = await r.json(); } catch (e) {}
    return { status: r.status, j };
  };
  return { api, stop: () => p.kill(), log: () => log };
}
const rd = (acc, date, cur, by) => ({ account: acc, wt: 'kom', meterNo: 'M-' + acc, date, cur, prev: 0, src: 'field', by: by || 'Тест', at: Date.now() });
const hs = (acc, id) => ({ id, account: acc, meterNo: 'M-' + acc, address: 'вул. Тестова, ' + id, code: 'Т' + id });

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arm-php-'));
  try {
    // ---------- 1. перенесення db.json → SQLite ----------
    const d1 = path.join(tmp, 'migrate');
    fs.mkdirSync(d1);
    const old = { houses: [hs('А1', 1), hs('А2', 2)], boilers: ['К1'], readings: [rd('А1', '2026-10-01', 10), rd('А1', '2026-11-01', 20), rd('А2', '2026-11-01', 5)],
      assignments: { 'К1': 'Робітник' }, assignmentsAt: { 'К1': 5 }, contacts: {}, routes: {}, closedAt: 0, deletes: {}, baseSig: 'sig1', savedAt: 1, baseAt: 7 };
    fs.writeFileSync(path.join(d1, 'db.json'), JSON.stringify(old));
    const S1 = await server(d1);
    const b1 = await S1.api('/base');
    const s1 = await S1.api('/sync', { since: 0, readings: [] });
    const left = fs.readdirSync(d1);
    check('перенесення: прилади й розподіл з db.json', b1.status === 200 && b1.j.houses.length === 2 && b1.j.assignments['К1'] === 'Робітник' && b1.j.baseSig === 'sig1', JSON.stringify(b1.j && b1.j.houses.length));
    check('перенесення: усі показання', s1.status === 200 && s1.j.readings.length === 3 && s1.j.keys.length === 3, s1.status + ' ' + (s1.j && s1.j.readings.length));
    check('службове поле __row назовні не йде', !JSON.stringify(b1.j).includes('__row') && !JSON.stringify(s1.j).includes('__row'));
    check('db.json не видалено, а перейменовано (копія лишилась)', left.includes('db.sqlite') && !left.includes('db.json') && left.some(f => /^db\.json\.imported-/.test(f)), left.join(', '));
    // повторний запуск не імпортує вдруге (і не дублює)
    const s1b = await S1.api('/sync', { since: 0, readings: [] });
    check('повторний запит — без дублів', s1b.j.readings.length === 3, String(s1b.j.readings.length));

    // ---------- 5. резервна копія дня — стан ДО змін, формат db.json ----------
    const add = await S1.api('/sync', { since: 0, by: 'Тест', readings: [rd('А2', '2026-12-01', 9)] });
    const bdir = path.join(d1, 'backup');
    const bfiles = fs.existsSync(bdir) ? fs.readdirSync(bdir) : [];
    let bk = null; try { bk = JSON.parse(fs.readFileSync(path.join(bdir, bfiles[0]), 'utf8')); } catch (e) {}
    check('нове показання збережено', add.status === 200 && add.j.keys.length === 4 && add.j.stats.added === 1, add.status + ' ' + JSON.stringify(add.j && add.j.stats));
    check('резервна копія дня у форматі db.json, стан ДО змін', bfiles.length === 1 && bk && bk.readings.length === 3 && bk.houses.length === 2 && bk.baseSig === 'sig1',
      bfiles.join() + ' ' + (bk ? bk.readings.length : 'не читається'));

    // ---------- 3. одночасні синхронізації ----------
    const N = 24;
    const res = await Promise.all(Array.from({ length: N }, (_, i) => S1.api('/sync', { since: 0, by: 'П' + i, readings: [rd('А1', '2026-12-' + String(i + 1).padStart(2, '0') + 'x', 100 + i)] })));
    const fin = await S1.api('/sync', { since: 0, readings: [] });
    check('одночасні синхронізації: усі прийняті', res.every(r => r.status === 200), res.map(r => r.status).join(','));
    check('одночасні синхронізації: жодне показання не загубилось', fin.j.keys.length === 4 + N, String(fin.j.keys.length));
    S1.stop();

    // ---------- 6. некоректний пакет — відмова, база ціла ----------
    // (одинокий сурогат UTF-16 — такий JSON PHP не розбирає)
    const S1c = await server(d1);
    const before = (await S1c.api('/sync', { since: 0, readings: [] })).j.keys.length;
    const bad = await S1c.api('/sync', '{"since":0,"by":"x","readings":[{"account":"А1","wt":"kom","meterNo":"M-А1","date":"2026-12-31","cur":1,"note":"\\ud800"}]}');
    const after = await S1c.api('/sync', { since: 0, readings: [] });
    check('некоректний пакет: помилка, а не «успіх»', bad.status >= 400, String(bad.status));
    check('некоректний пакет: база ціла, нічого не втрачено', after.status === 200 && after.j.keys.length === before, before + ' → ' + (after.j && after.j.keys.length));
    S1c.stop();

    // ---------- 7. показання без виду обліку (wt) і їхні копії ----------
    // Стара версія сервера писала в ключ порожній wt, а застосунок — «kom»:
    // показання вважалось відсутнім, телефон надсилав його знову, і на сервері
    // з'являлась друга копія. Тепер: повтор не додає копію; точні копії
    // прибираються (з архівом), а записи з РІЗНИМИ значеннями лишаються всі.
    const d7 = path.join(tmp, 'nowt');
    fs.mkdirSync(d7);
    const base7 = { account: 'Б1', date: '2026-07-06', time: '', isControl: false, cur: 2500, prev: 2399, voda: 326000, src: 'field', by: 'Робітник', at: 1783342735923 };
    const other7 = { account: 'Б2', date: '2026-07-08', isControl: false, cur: 100, prev: 90, src: 'field', by: 'Робітник', at: 1783509325198 };
    fs.writeFileSync(path.join(d7, 'db.json'), JSON.stringify({ houses: [hs('Б1', 1), hs('Б2', 2)], readings: [
      Object.assign({ id: 1, synced: true, srvAt: 10 }, base7),                                   // оригінал без wt
      Object.assign({ id: 9, synced: true, srvAt: 20, wt: 'kom', meterNo: '' }, base7),           // точна копія
      Object.assign({ id: 2, synced: true, srvAt: 10 }, other7),                                  // без wt
      Object.assign({ id: 5, synced: true, srvAt: 20, wt: 'kom', meterNo: '' }, other7, { cur: 105 }) // ІНШЕ значення
    ], deletes: {}, baseSig: 's7' }));
    const S7 = await server(d7);
    const r7 = await S7.api('/sync', { since: 0, by: 'Тест', readings: [Object.assign({ wt: 'kom', meterNo: '' }, base7)] });
    const ks7 = r7.j && r7.j.keys || [];
    check('без wt: повтор із «kom» не додає копію', r7.status === 200 && r7.j.stats.added === 0, JSON.stringify(r7.j && r7.j.stats));
    check('без wt: ключ сервера — з «kom», як у застосунку', ks7.includes('б1|2026-07-06|kom||'), ks7.join(' '));
    check('точна копія прибрана, записи з різними значеннями лишились', ks7.length === 3
      && r7.j.readings.filter(r => r.account === 'Б2').map(r => r.cur).sort().join() === '100,105', ks7.length + ' ' + JSON.stringify(r7.j.readings.map(r => r.account + ':' + r.cur)));
    const arch7 = path.join(d7, 'backup'), af7 = fs.existsSync(arch7) ? fs.readdirSync(arch7).filter(x => x.startsWith('dedupe-')) : [];
    let aj7 = null; try { aj7 = JSON.parse(fs.readFileSync(path.join(arch7, af7[0]), 'utf8')); } catch (e) {}
    check('прибрана копія збережена в архіві backup/dedupe-…', af7.length === 1 && aj7 && aj7[0].removed.length === 1 && aj7[0].removed[0].cur === 2500 && !JSON.stringify(aj7).includes('__row'),
      af7.join() + ' ' + (aj7 ? JSON.stringify(aj7[0].removed.map(r => r.account)) : 'немає'));
    const r7b = await S7.api('/sync', { since: 0, readings: [] });
    check('повторна синхронізація: нічого більше не прибирається', r7b.j.keys.length === 3 && JSON.parse(fs.readFileSync(path.join(arch7, af7[0]), 'utf8')).length === 1);
    S7.stop();

    // ---------- 8. мітка серверного запису лише зростає ----------
    // Годинник сервера «відстав» (корекція часу): останні мітки — у майбутньому.
    // Нове показання мусить отримати БІЛЬШУ мітку, інакше телефон, що питає
    // «новіше за мою останню», його ніколи не отримає.
    const d8 = path.join(tmp, 'clock');
    fs.mkdirSync(d8);
    const future = Date.now() + 365 * 24 * 3600 * 1000;
    fs.writeFileSync(path.join(d8, 'db.json'), JSON.stringify({ houses: [hs('В1', 1)],
      readings: [Object.assign(rd('В1', '2026-11-01', 10), { srvAt: future })], deletes: {}, baseSig: 's8' }));
    const S8 = await server(d8);
    const p8 = await S8.api('/sync', { since: future, by: 'Тест', readings: [rd('В1', '2026-12-01', 20)] });
    const q8 = await S8.api('/sync', { since: future, readings: [] });
    check('годинник позаду: нове показання дістає більшу мітку', p8.status === 200 && p8.j.maxSrvAt > future
      && q8.j.readings.some(r => r.cur === 20), p8.j && (p8.j.maxSrvAt - future) + ' ' + JSON.stringify(q8.j && q8.j.readings.map(r => r.cur)));
    const p8b = await S8.api('/sync', { since: 0, by: 'Тест', readings: [rd('В1', '2026-12-02', 30), rd('В1', '2026-12-03', 31)] });
    check('мітки не повторюються між запитами', p8b.j.maxSrvAt > p8.j.maxSrvAt, p8.j.maxSrvAt + ' → ' + p8b.j.maxSrvAt);
    S8.stop();

    // ---------- 2. пошкоджений db.json ----------
    const d2 = path.join(tmp, 'corrupt');
    fs.mkdirSync(d2);
    fs.writeFileSync(path.join(d2, 'db.json'), '{"houses":[{"id":1');   // обрізаний файл
    const S2 = await server(d2);
    const c1 = await S2.api('/sync', { since: 0, by: 'x', readings: [rd('А1', '2026-12-01', 1)] });
    check('пошкоджений db.json: помилка, а не порожня база', c1.status === 500, String(c1.status));
    check('пошкоджений db.json не перезаписано', fs.readFileSync(path.join(d2, 'db.json'), 'utf8') === '{"houses":[{"id":1');
    S2.stop();

    // ---------- 4. завеликий пакет ----------
    const d4 = path.join(tmp, 'big');
    const S4 = await server(d4, ['post_max_size=4K']);
    const big = await S4.api('/sync', { since: 0, by: 'x', readings: [Object.assign(rd('А1', '2026-12-01', 1), { photos: ['data:image/jpeg;base64,' + 'A'.repeat(20000)] })] });
    // Залежно від версії PHP тіло понад post_max_size або відкидається (тоді
    // має бути 413 і нічого не збережено), або все ж читається (тоді показання
    // мусить реально лежати в базі). Неприпустимо одне: «успіх» без даних —
    // тобто валідна JSON-відповідь ok, а в базі порожньо.
    const small = await S4.api('/sync', { since: 0, readings: [] });
    const saved = small.j && small.j.keys ? small.j.keys.length : -1;
    const claimedOk = big.status === 200 && big.j && big.j.ok;
    check('завеликий пакет: немає «успіху» без збереження', !(claimedOk && saved === 0) && (big.status === 413 ? saved === 0 : saved === 1),
      'статус ' + big.status + (big.j ? '' : ' (не JSON)') + ', у базі ' + saved);
    check('після завеликого пакета сервер працює', small.status === 200, String(small.status));
    S4.stop();
  } catch (e) {
    check('сценарій виконано без винятків', false, String(e && e.stack || e).split('\n').slice(0, 3).join(' | '));
  }
  await wait(300);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail);
})();
