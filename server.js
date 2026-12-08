#!/usr/bin/env node
/*
 * АРМ Теплооблік — власний сервер бригадного збору (Фаза B).
 * Роздає сам додаток (index.html, support.js, vendor/) і надає простий API
 * синхронізації. Без зовнішніх залежностей — лише вбудовані модулі Node.
 *
 * Запуск:   node server.js           (порт 8083 за замовчуванням)
 *           PORT=9000 node server.js
 *
 * Дані зберігаються у файлі  arm-data/db.json  поряд із сервером.
 * (Тека arm-data/ у .gitignore — реальна база з персональними даними НЕ
 *  потрапляє в репозиторій.)
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = parseInt(process.env.PORT || '8083', 10);
// ARM_DATA_DIR — інша тека даних (тести синхронізації піднімають сервер на тимчасовій)
const DATA_DIR = process.env.ARM_DATA_DIR ? path.resolve(process.env.ARM_DATA_DIR) : path.join(ROOT, 'arm-data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const PHOTOS_DIR = path.join(DATA_DIR, 'photos'); // фото винесені з db.json в окремі файли
const crypto = require('crypto');
const MAX_BODY = 64 * 1024 * 1024; // 64 МБ (показання з фото)

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.map': 'application/json',
  '.webmanifest': 'application/manifest+json' };

// ---------- сховище ----------
function emptyDb(){ return { houses: [], boilers: [], readings: [], assignments: {}, assignmentsAt: {}, contacts: {}, routes: {}, closedAt: 0, periodKey: '', periodAt: 0, purgeBefore: '', purgeAt: 0, deletes: {}, swaps: {}, houseDels: {}, fopMarks: {}, devices: {}, baseSig: '', savedAt: 0, baseAt: 0 }; }
// Розподіл зводиться по КЛЮЧАХ із мітками часу (як contacts/routes), а не цілою
// мапою — інакше два старших/адміни затирають правки одне одного (розподіл «блимає»).
// Міграція: наявним призначенням без мітки даємо базову «1» (живуть, але програють
// будь-якій свіжій правці). Порожній виконавець у assignments — тумбстоун.
function ensureAsgStamps(db){
  if (!db.assignmentsAt || typeof db.assignmentsAt !== 'object') db.assignmentsAt = {};
  for (const k in (db.assignments || {})) if (!db.assignmentsAt[k]) db.assignmentsAt[k] = 1;
}
function mergeAssignments(db, incAssign, incAt){
  ensureAsgStamps(db);
  if (!incAt || typeof incAt !== 'object') return;   // без міток (старий клієнт) — не чіпаємо, щоб не затер
  incAssign = incAssign || {};
  for (const k in incAt) {
    const iAt = Number(incAt[k]) || 0;
    if (iAt >= (Number(db.assignmentsAt[k]) || 0)) {
      const w = incAssign[k] || '';
      if (w) db.assignments[k] = w; else delete db.assignments[k];
      db.assignmentsAt[k] = iAt;
    }
  }
}
// Спільні мапи бригади «будинок → запис із міткою часу»: contacts (контактна
// особа; одна адреса — один контакт для ХВ і ГВ) та routes (домовленості про
// день/час). Будь-хто виправляє в полі — решта бачать після синхронізації.
// Правила зведення: новіший at перемагає (паралельні правки не затирають одна
// одну); «порожній» запис — це ТУМБСТОУН видалення, він ЗБЕРІГАЄТЬСЯ і теж
// розповсюджується (якщо запис просто стерти, інші пристрої повернуть його назад).
function mergeStampedMap(target, incoming, fields){
  const out = target || {};
  if (!incoming || typeof incoming !== 'object') return out;
  for (const k in incoming) {
    if (!Object.prototype.hasOwnProperty.call(incoming, k)) continue;
    const inc = incoming[k]; if (!inc || typeof inc !== 'object') continue;
    const ex = out[k];
    if (!ex || (Number(inc.at) || 0) >= (Number(ex.at) || 0)) {
      const rec = { at: Number(inc.at) || Date.now() };
      fields.forEach(f => { rec[f] = String(inc[f] == null ? '' : inc[f]); });
      out[k] = rec;
    }
  }
  return out;
}
function mergeContacts(db, incoming){ db.contacts = mergeStampedMap(db.contacts, incoming, ['name', 'phone']); }
function mergeRoutes(db, incoming){ db.routes = mergeStampedMap(db.routes, incoming, ['mode', 'date', 'time', 'note']); }
// Файлу ще немає — порожня база. Файл Є, але не читається / пошкоджений —
// ПОМИЛКА, а не порожня база: інакше наступний же запис затер би всі дані
// порожнечею (лишився б тільки денний бекап).
function loadDb(){
  let raw;
  try { raw = fs.readFileSync(DB_FILE, 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return emptyDb(); throw new Error('не вдалося прочитати базу: ' + e.message); }
  let db;
  try { db = JSON.parse(raw); } catch (e) { throw new Error('файл бази пошкоджено (arm-data/db.json) — відновіть із arm-data/backup/'); }
  if (!db || typeof db !== 'object' || !Array.isArray(db.readings) || !Array.isArray(db.houses)) throw new Error('файл бази має невідомий формат');
  return db;
}
// Щоденна резервна копія db.json (перша зміна за день робить знімок ПОПЕРЕДНЬОГО
// стану). Захищає історію показань від збою диска чи помилкового POST. Тримаємо
// 30 днів, старші чистяться самі. Тека: arm-data/backup/db-РРРР-ММ-ДД.json
// ---------- тека даних: створення + самозахист від прямого доступу ----------
// Node сам блокує /arm-data/ (див. serveStatic), але ті самі файли часто лежать
// під Apache (api.php). Кореневий .htaccess закриває теку лише за наявності
// mod_rewrite / mod_alias, тож кладемо ЩЕ ОДИН .htaccess у саму теку: правило
// «Require all denied» діє через mod_authz_core, який в Apache 2.4 є завжди.
// Інакше повна база з персональними даними (зокрема бекапи arm-data/backup/
// db-РРРР-ММ-ДД.json) качається за прямим URL.
const DATA_HTACCESS = [
  '# Тека даних АРМ Теплооблік: db.json, users.json, config.json (ключ API),',
  '# бекапи та фото. Створюється сервером автоматично — не редагуйте.',
  '# Прямий доступ через веб заборонено: дані віддаються ЛИШЕ через api.php',
  '# (з ключем бригади) або server.js.',
  '<IfModule mod_authz_core.c>',   // Apache 2.4
  '  Require all denied',
  '</IfModule>',
  '<IfModule !mod_authz_core.c>',  // Apache 2.2
  '  Order allow,deny',
  '  Deny from all',
  '</IfModule>',
  ''
].join('\n');
function ensureDataDir(){
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const f = path.join(DATA_DIR, '.htaccess');
  // best-effort і самолікування: якщо теку створили руками (як радить README),
  // захист доїде з першим же записом
  try { if (!fs.existsSync(f)) fs.writeFileSync(f, DATA_HTACCESS); } catch (e) {}
}
function backupDb(){
  try {
    if (!fs.existsSync(DB_FILE)) return;
    const dir = path.join(DATA_DIR, 'backup');
    ensureDataDir();
    fs.mkdirSync(dir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    const file = path.join(dir, 'db-' + today + '.json');
    if (fs.existsSync(file)) return;                       // сьогоднішня вже є
    fs.copyFileSync(DB_FILE, file);
    const keep = Date.now() - 30 * 24 * 3600 * 1000;
    fs.readdirSync(dir).forEach(f => {
      const m = f.match(/^db-(\d{4}-\d{2}-\d{2})\.json$/);
      if (m && new Date(m[1] + 'T00:00:00Z').getTime() < keep) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} }
    });
  } catch (e) { /* бекап — best-effort, роботу не блокує */ }
}
function saveDb(db){
  ensureDataDir();
  backupDb();
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE); // атомарна заміна
}
function loadUsers(){ try { const j = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); return Array.isArray(j.users) ? j.users : []; } catch (e) { return []; } }
function saveUsers(users){
  ensureDataDir();
  const tmp = USERS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, users: users }, null, 2));
  fs.renameSync(tmp, USERS_FILE);
}

// ---------- фото: винесення data:URL у файли (щоб db.json не роздувався) ----------
function storePhoto(dataUrl){
  if (typeof dataUrl !== 'string' || dataUrl.indexOf('data:') !== 0) return dataUrl; // вже посилання
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return dataUrl;
  let bin;
  try { bin = Buffer.from(dataUrl.slice(comma + 1), 'base64'); } catch (e) { return dataUrl; }
  if (!bin || !bin.length) return dataUrl;
  const id = 'p_' + crypto.createHash('sha1').update(bin).digest('hex');
  ensureDataDir();
  fs.mkdirSync(PHOTOS_DIR, { recursive: true });
  const file = path.join(PHOTOS_DIR, id + '.jpg');
  if (!fs.existsSync(file)) fs.writeFileSync(file, bin);
  return 'srv:' + id;
}
function externalizePhotos(rec){
  if (!Array.isArray(rec.photos)) return;
  rec.photos = rec.photos.map(storePhoto);
}

// ---------- OCR-контроль: розпізнавання показника з фото хмарною моделлю ----------
const https = require('https');
const OCR_PROMPT = 'На фото — дисплей лічильника теплової енергії. Розпізнай головне числове показання (наростаюче значення на табло). Поверни ЛИШЕ це число: цифри, десятковий роздільник — крапка, без пробілів, одиниць та будь-якого іншого тексту. Якщо число не читається — поверни одне слово: null';
function ocrConfig(){
  let key = process.env.ARM_ANTHROPIC_KEY || process.env.ANTHROPIC_API_KEY || '';
  let model = process.env.ARM_OCR_MODEL || '';
  let base = process.env.ARM_ANTHROPIC_URL || '';
  try {
    const c = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8'));
    if (!key && c.anthropicKey) key = c.anthropicKey;
    if (!model && c.ocrModel) model = c.ocrModel;
    if (!base && c.anthropicUrl) base = c.anthropicUrl;
  } catch (e) {}
  return { key, model: model || 'claude-opus-4-8', base: (base || 'https://api.anthropic.com').replace(/\/+$/, '') };
}
// ---------- ключ бригади (захист API на публічному хостингу) ----------
// Сервер тепер дивиться в інтернет, тож «довіри локальної мережі» замало:
// без захисту будь-хто міг скачати користувачів (і за секунди підібрати
// 4-значні PIN), витягти адреси/телефони з бази або залити фейкові показання.
// Ключ генерується один раз у arm-data/config.json ("brigadeKey") — старший
// вводить його на кожному телефоні (розділ «Виконавець»). Клієнт шле його
// заголовком X-Brigade-Key. Ключ 128-бітний — перебір неможливий, тож
// додаткові rate-limit'и не потрібні.
// Без ключа лишаються: /api/ping (перевірка живості) і /api/photo/<sha1>
// (адреса фото сама є 160-бітним секретом-перепусткою).
let _brigadeKey = null;
function brigadeKey(){
  if (_brigadeKey) return _brigadeKey;
  const cfgFile = path.join(DATA_DIR, 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) || {}; } catch (e) {}
  if (!cfg.brigadeKey) {
    cfg.brigadeKey = crypto.randomBytes(16).toString('hex');
    try {
      ensureDataDir();
      fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
      console.log('Згенеровано ключ бригади (введіть його на пристроях у «Виконавець»): ' + cfg.brigadeKey);
    } catch (e) { console.error('Не вдалося зберегти ключ бригади: ' + e.message); }
  }
  _brigadeKey = String(cfg.brigadeKey);
  return _brigadeKey;
}
function keyOk(req){
  return String(req.headers['x-brigade-key'] || '') === brigadeKey();
}

function ocrParseNumber(t){
  const m = String(t == null ? "" : t).match(/-?\d[\d \u00a0]*(?:[.,]\d+)?/);
  if (!m) return null;
  const v = parseFloat(m[0].replace(/[ \u00a0]/g, '').replace(',', '.'));
  return isNaN(v) ? null : v;
}
function anthropicCall(cfg, b64){
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ model: cfg.model, max_tokens: 64, messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } },
      { type: 'text', text: OCR_PROMPT } ] }] });
    let u; try { u = new URL(cfg.base + '/v1/messages'); } catch(e){ return reject(new Error('некоректний ARM_ANTHROPIC_URL')); }
    const lib = u.protocol === 'http:' ? http : https;
    const rq = lib.request(u, { method: 'POST', headers: { 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01',
      'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, r => {
      let d = ''; r.on('data', c => d += c); r.on('end', () => resolve({ code: r.statusCode, body: d }));
    });
    rq.on('error', reject); rq.setTimeout(45000, () => rq.destroy(new Error('таймаут запиту до моделі')));
    rq.write(payload); rq.end();
  });
}

// ---------- зведення показань (дзеркалить клієнтський _mergeReadings) ----------
// нормалізація ключа має ТОЧНО збігатися з клієнтським _normAddr (та api.php),
// інакше ключ показання (тумбстоуна) на сервері не збіжиться з клієнтським і
// видалення не рознесеться. Клієнт стискає внутрішні пробіли — робимо так само.
const norm = s => String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' ');
// wt (тип води) у ключі — щоб ХВ і ГВ одного особового рахунку за одну дату не
// злипались в одне показання (інакше історія одного з приладів втрачається).
// № лічильника — ОБОВ'ЯЗКОВА частина ключа: у будинку буває два прилади з
// ОДНАКОВИМ особовим і типом води; без нього друге показання затирало перше.
function keyOf(r){ return legacyKeyOf(r) + '|' + norm(r.meterNo); }
// старі показання без виду обліку = комерційний (kom), як і в застосунку (інакше
// застосунок не впізнавав їх, надсилав повторно з «kom», і з'являлась друга копія)
function legacyKeyOf(r){ return norm(r.account) + '|' + (r.date || '') + '|' + (r.wt || 'kom') + '|' + (r.isControl ? 'k' : ''); }
// ТОЧНІ КОПІЇ одного показання (та сама адреса й УСІ значення, різняться лише
// службові поля) — лишаємо першу, решту прибираємо; прибране — у
// arm-data/backup/dedupe-ДАТА.json. Хоч одне значення різниться — лишаються всі.
function readingCanon(r){
  const c = Object.assign({}, r);
  ['id', 'srvAt', 'synced', 'houseId', 'srvId'].forEach(f => { delete c[f]; });
  if (!c.wt) c.wt = 'kom';
  if (c.meterNo === '' || c.meterNo == null) delete c.meterNo;
  return JSON.stringify(Object.keys(c).sort().reduce((o, k) => { o[k] = c[k]; return o; }, {}));
}
function dedupeCopies(db){
  const cnt = {};
  db.readings.forEach(r => { const k = keyOf(r); cnt[k] = (cnt[k] || 0) + 1; });
  const seen = {}, kept = [], gone = [];
  db.readings.forEach(r => {
    const k = keyOf(r);
    if (cnt[k] < 2) { kept.push(r); return; }
    const c = readingCanon(r);
    if (!seen[k]) seen[k] = new Set();
    if (seen[k].has(c)) { gone.push(r); return; }
    seen[k].add(c); kept.push(r);
  });
  if (!gone.length) return 0;
  // спершу копія прибраного на диск; не вдалося — виняток, база не змінюється
  const dir = path.join(DATA_DIR, 'backup'); ensureDataDir(); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'dedupe-' + new Date().toISOString().slice(0, 10) + '.json');
  let old = []; try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
  if (!Array.isArray(old)) old = [];
  old.push({ at: new Date().toISOString(), removed: gone });
  const tmp = file + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(old)); fs.renameSync(tmp, file);
  db.readings = kept;
  return gone.length;
}
// Мітка серверного запису (srvAt) — СТРОГО зростає від запису до запису, навіть
// якщо годинник сервера відскочив назад або два записи в одну мілісекунду
// (телефони довантажують «новіше за мою останню мітку»). Як srv_stamp в api.php.
function srvStamp(db){
  let n = Date.now();
  const floor = maxSrvAt(db);
  if (n <= floor) n = floor + 1;
  db.srvSeq = n;
  return n;
}
function mergeReadings(db, incoming){
  let now = null;                       // мітка — лише якщо справді щось записуємо
  const stamp = () => (now !== null ? now : (now = srvStamp(db)));
  const index = {}, legacyIndex = {};
  db.readings.forEach(r => { index[keyOf(r)] = r; const lk = legacyKeyOf(r); if (!legacyIndex[lk]) legacyIndex[lk] = r; });
  let added = 0, updated = 0, conflicts = 0, skipped = 0;
  (incoming || []).forEach(inc => {
    if (!inc || !inc.account) { skipped++; return; }
    const rec = Object.assign({}, inc); delete rec.houseId; delete rec.srvAt; // srvAt/houseId — серверні/локальні
    rec.synced = true;
    externalizePhotos(rec); // base64 → файли, у db.json лише посилання
    const k = keyOf(rec);
    // запис, збережений ДО появи № у ключі, підхоплюємо за старим ключем і
    // «всиновлюємо» (доповнюємо номером) — інакше вийшов би дубль тієї самої дати
    let ex = index[k];
    if (!ex && rec.meterNo) {
      const cand = legacyIndex[legacyKeyOf(rec)];
      if (cand && !cand.meterNo) ex = cand;
    }
    if (!ex) { rec.srvAt = stamp(); db.readings.push(rec); index[k] = rec; added++; }
    else {
      const differ = ex.cur !== rec.cur || ex.prev !== rec.prev;
      if ((rec.at || 0) > (ex.at || 0)) { Object.keys(rec).forEach(kk => { ex[kk] = rec[kk]; }); ex.srvAt = stamp(); updated++; if (differ) conflicts++; }
      else if (differ) conflicts++;
    }
  });
  return { added, updated, conflicts, skipped };
}
// ОЧИЩЕННЯ ПОПЕРЕДНІХ ПЕРІОДІВ — бригадна мітка «до періоду X станом на час T»
// (одна пара значень замість тумбстоуна на кожне показання). Прибирає показання
// з періодом < X, створені до T; внесене в старий період ПІЗНІШЕ — лишається.
// Правила ТОЧНО як у клієнта (_applyPurge) та api.php.
function periodOf(r){ const p = String((r && r.period) || ''); return /^\d{4}-\d{2}$/.test(p) ? p : String((r && r.date) || '').slice(0, 7); }
function mergePurge(db, body){
  const at = Number(body && body.purgeAt) || 0;
  const key = String((body && body.purgeBefore) || '');
  if (at > (Number(db.purgeAt) || 0) && (key === '' || /^\d{4}-\d{2}$/.test(key))) { db.purgeBefore = key; db.purgeAt = at; }
}
function applyPurge(db){
  const key = String(db.purgeBefore || '');
  if (!/^\d{4}-\d{2}$/.test(key)) return 0;
  const lim = Number(db.purgeAt) || 0, before = db.readings.length;
  db.readings = db.readings.filter(r => !(periodOf(r) < key && (Number(r.at) || 0) <= lim));
  return before - db.readings.length;
}
// Зведення ДОВІДНИКА прилад за приладом (автопублікація з пристроїв старших):
// ключ — особовий + № лічильника; після заміни приладу — за номером до заміни.
// Новіша правка (upAt) перемагає, прилади, яких у пакеті нема, лишаються —
// тож два старших не затирають довідник одне одного.
function houseKey(h){ return norm(h && h.account) + '|' + norm(h && h.meterNo); }
function mergeHouses(db, incoming){
  if (!Array.isArray(db.houses)) db.houses = [];
  const byKey = new Map(), byId = new Set(); let maxId = 0;
  db.houses.forEach((h, i) => { byKey.set(houseKey(h), i); byId.add(String(h.id)); maxId = Math.max(maxId, Number(h.id) || 0); });
  let added = 0, updated = 0;
  const dels = db.houseDels || {};
  (incoming || []).forEach(inc => {
    if (!inc || typeof inc !== 'object') return;
    const dAt = Number(dels[houseDelKey(inc)]) || 0;
    if (dAt && dAt >= (Number(inc.upAt) || 0)) return;   // прилад видалили — не повертаємо
    let i = byKey.get(houseKey(inc));
    if (i === undefined) {                       // № / особовий змінили в картці: попередні ключі
      const pk = Array.isArray(inc.prevKeys) ? inc.prevKeys : [];
      for (let j = pk.length - 1; j >= 0 && i === undefined; j--) { const x = byKey.get(pk[j]); if (x !== undefined) i = x; }
    }
    if (i === undefined) {                       // прилад замінили: на сервері ще старий №
      const olds = (Array.isArray(inc.meterSwaps) ? inc.meterSwaps : []).map(w => norm(w && w.oldNo));
      i = db.houses.findIndex(h => norm(h.account) === norm(inc.account) && olds.includes(norm(h.meterNo)));
      if (i < 0) i = undefined;
    }
    // ЗАСТАРІЛА копія приладу ДО заміни (з пристрою, що про заміну ще не знає):
    // на сервері цей № уже замінено — не додаємо як новий прилад (інакше дубль)
    if (i === undefined && isSwappedOut(db.houses, inc)) return;
    if (i !== undefined) {
      const ex = db.houses[i];
      if ((Number(inc.upAt) || 0) >= (Number(ex.upAt) || 0)) { db.houses[i] = Object.assign({}, inc, { id: ex.id }); byKey.set(houseKey(db.houses[i]), i); updated++; }
    } else {
      const rec = Object.assign({}, inc);
      if (byId.has(String(rec.id))) rec.id = ++maxId; else maxId = Math.max(maxId, Number(rec.id) || 0);
      db.houses.push(rec); byKey.set(houseKey(rec), db.houses.length - 1); byId.add(String(rec.id)); added++;
    }
  });
  return { added, updated };
}
// Прилад x — стара копія (до заміни) приладу y того самого особового: № x є
// «старим №» у заміні y, а сам x цієї заміни не має.
// Те саме після звичайної зміни № у картці: ключ x («особовий|№») є серед
// попередніх ключів (prevKeys) іншого приладу y, а сам x ключа y не знає.
function isSwappedOut(houses, x){
  const no = norm(x && x.meterNo); if (!no) return false;
  const kx = houseKey(x);
  return (houses || []).some(y => y !== x && norm(y.account) === norm(x.account) && norm(y.meterNo) !== no
    && ((Array.isArray(y.meterSwaps) ? y.meterSwaps : []).some(w => norm(w && w.oldNo) === no)
        || (Array.isArray(y.prevKeys) && y.prevKeys.includes(kx)))
    && !(Array.isArray(x.meterSwaps) ? x.meterSwaps : []).some(w => norm(w && w.oldNo) === norm(y.meterNo) && norm(w && w.newNo) === no)
    && !(Array.isArray(x.prevKeys) && x.prevKeys.includes(houseKey(y))));
}
// прибрати вже створені такі дублі (показання на сервері з приладами не зв'язані)
function dropSwapStale(db){
  if (!Array.isArray(db.houses)) return 0;
  const before = db.houses.length;
  db.houses = db.houses.filter(x => !isSwappedOut(db.houses, x));
  return before - db.houses.length;
}
// ВИДАЛЕННЯ ПРИЛАДІВ — бригадні тумбстоуни: ключ приладу → час. Прилад, правлений
// ПІСЛЯ видалення (upAt новіший), лишається. Ключ — як у клієнта (_houseDelKey).
function houseDelKey(h){ const k = houseKey(h); return k !== '|' ? k : ('@' + norm(h && h.address) + '#' + (h && h.id)); }
function mergeHouseDels(db, inc){
  if (!db.houseDels || typeof db.houseDels !== 'object') db.houseDels = {};
  if (inc && typeof inc === 'object') for (const k in inc) { const at = Number(inc[k]) || 0; if (at > (Number(db.houseDels[k]) || 0)) db.houseDels[k] = at; }
}
function applyHouseDels(db){
  const d = db.houseDels || {}; if (!Object.keys(d).length || !Array.isArray(db.houses)) return 0;
  const before = db.houses.length;
  db.houses = db.houses.filter(h => { const at = Number(d[houseDelKey(h)]) || 0; return !(at && at >= (Number(h.upAt) || 0)); });
  return before - db.houses.length;
}
function baseStats(db){ const hs = db.houses || []; return { baseN: hs.length, baseActs: hs.filter(h => String((h && h.act) || '').trim()).length }; }
// найбільша мітка сервера: з показань і з лічильника записів (видалення
// найсвіжішого показання не «відкочує» мітку назад)
function maxSrvAt(db){ let m = Number(db.srvSeq) || 0; db.readings.forEach(r => { if ((r.srvAt || 0) > m) m = r.srvAt; }); return m; }

// ---------- HTTP ----------
function sendJson(res, code, obj){
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req){
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('занадто великий запит')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new Error('некоректний JSON')); } });
    req.on('error', reject);
  });
}

async function handleApi(req, res, url){
  const p = url.pathname;
  // GET /api/ping — перевірка наявності сервера (єдиний маршрут без ключа,
  // фото — окремо нижче: їх адреса сама є секретом)
  if (p === '/api/ping' && req.method === 'GET') return sendJson(res, 200, { ok: true, ts: Date.now() });
  if (!keyOk(req) && !(p.indexOf('/api/photo/') === 0 && req.method === 'GET'))
    return sendJson(res, 403, { error: 'потрібен ключ бригади', needKey: true });

  // GET /api/users — спільний список користувачів (клієнт перевіряє PIN локально,
  // тож вхід працює й офлайн з кешованого списку)
  if (p === '/api/users' && req.method === 'GET') return sendJson(res, 200, { users: loadUsers() });
  // POST /api/users — оновити список (адмін керує; довіра на рівні локальної мережі).
  // Захист від випадкового стирання: не приймаємо порожній список, якщо був непорожній.
  if (p === '/api/users' && req.method === 'POST') {
    const body = await readBody(req);
    const incoming = Array.isArray(body.users) ? body.users : null;
    if (!incoming) return sendJson(res, 400, { error: 'очікується { users: [...] }' });
    if (incoming.length === 0 && loadUsers().length > 0) return sendJson(res, 409, { error: 'відмова: спроба стерти всіх користувачів' });
    saveUsers(incoming);
    return sendJson(res, 200, { ok: true, count: incoming.length });
  }

  // GET /api/photo/<id> — віддати винесене фото
  if (p.indexOf('/api/photo/') === 0 && req.method === 'GET') {
    const id = p.slice('/api/photo/'.length);
    if (!/^p_[a-f0-9]{40}$/.test(id)) return sendJson(res, 400, { error: 'некоректний id' });
    const file = path.join(PHOTOS_DIR, id + '.jpg');
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404); return res.end('404'); }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable' });
      fs.createReadStream(file).pipe(res);
    });
    return;
  }

  // GET /api/ocr — чи налаштоване розпізнавання
  if (p === '/api/ocr' && req.method === 'GET') { const c = ocrConfig(); return sendJson(res, 200, { configured: !!c.key, model: c.model }); }
  // POST /api/ocr — розпізнати показник з фото (для звірки старшим)
  if (p === '/api/ocr' && req.method === 'POST') {
    const cfg = ocrConfig();
    if (!cfg.key) return sendJson(res, 501, { error: 'OCR не налаштовано: додайте ключ у arm-data/config.json ({"anthropicKey":"sk-..."})' });
    const body = await readBody(req);
    let b64 = null;
    if (body.dataUrl && String(body.dataUrl).indexOf('data:') === 0) { const c = String(body.dataUrl).indexOf(','); b64 = c === -1 ? null : String(body.dataUrl).slice(c + 1); }
    else if (body.id) { const id = String(body.id).replace(/^srv:/, ''); if (!/^p_[a-f0-9]{40}$/.test(id)) return sendJson(res, 400, { error: 'некоректний id фото' });
      const f = path.join(PHOTOS_DIR, id + '.jpg'); if (!fs.existsSync(f)) return sendJson(res, 404, { error: 'фото не знайдено на сервері' }); b64 = fs.readFileSync(f).toString('base64'); }
    if (!b64) return sendJson(res, 400, { error: 'немає фото для розпізнавання' });
    try {
      const { code, body: raw } = await anthropicCall(cfg, b64);
      let j = {}; try { j = JSON.parse(raw); } catch (e) {}
      if (code !== 200) return sendJson(res, 502, { error: 'модель: ' + ((j.error && j.error.message) || ('HTTP ' + code)) });
      let text = ''; (j.content || []).forEach(b => { if (b.type === 'text') text += b.text; });
      return sendJson(res, 200, { value: ocrParseNumber(text), raw: text.trim(), model: cfg.model });
    } catch (err) { return sendJson(res, 502, { error: 'запит до моделі не вдався: ' + (err && err.message || err) }); }
  }

  // GET /api/base — довідник для завантаження робітником (без показань)
  if (p === '/api/base' && req.method === 'GET') {
    const db = loadDb();
    ensureAsgStamps(db);
    return sendJson(res, 200, { hasBase: db.houses.length > 0, houses: db.houses, boilers: db.boilers,
      assignments: db.assignments, assignmentsAt: db.assignmentsAt || {}, contacts: db.contacts || {}, routes: db.routes || {}, baseSig: db.baseSig, savedAt: db.savedAt,
      baseAt: db.baseAt || (db.houses.length ? 1 : 0), readingsN: db.readings.length });
  }
  // POST /api/base — старший публікує довідник (показання й розподіл зберігаються)
  if (p === '/api/base' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.houses || !body.houses.length) return sendJson(res, 400, { error: 'порожня база' });
    const db = loadDb();
    // mode 'merge' — автопублікація: зводимо прилад за приладом; інакше (кнопка
    // «Опублікувати базу») — як і раніше, повна заміна довідника
    if (body.mode === 'merge') {
      mergeHouses(db, body.houses);
      (body.boilers || []).forEach(b => { if (b && !(db.boilers || []).includes(b)) db.boilers = (db.boilers || []).concat([b]); });
      if (body.baseSig) db.baseSig = body.baseSig;
    } else { db.houses = body.houses; db.boilers = body.boilers || []; db.baseSig = body.baseSig || ''; }
    mergeHouseDels(db, body.houseDels); applyHouseDels(db);
    dropSwapStale(db);
    // мітка версії ДОВІДНИКА: пристрої бригади бачать її в /sync і самі
    // доливають нові прилади й правки паспорта, не чіпаючи своїх показань
    db.baseAt = Date.now();
    // базові (архівні/імпортовані) показання — щоб робітник, який завантажить
    // базу, одразу бачив попередню історію (ідемпотентно, без дублювання)
    let baseAdded = 0;
    if (Array.isArray(body.readings) && body.readings.length) baseAdded = mergeReadings(db, body.readings).added;
    // повторна публікація старої бази не повертає вже очищені періоди
    mergePurge(db, body); applyPurge(db);
    mergeContacts(db, body.contacts);
    mergeRoutes(db, body.routes);
    db.savedAt = Date.now();
    saveDb(db);
    return sendJson(res, 200, { ok: true, houses: db.houses.length, readings: db.readings.length, baseAdded, contacts: db.contacts || {}, routes: db.routes || {}, baseAt: db.baseAt });
  }
  // POST /api/sync — push черги + опційно розподіл; повертає ЛИШЕ показання,
  // змінені після body.since (інкрементально — щоб автосинхронізація не тягала
  // всі фото щоразу), а також розподіл.
  if (p === '/api/sync' && req.method === 'POST') {
    const body = await readBody(req);
    const db = loadDb();
    const warnBase = body.baseSig && db.baseSig && body.baseSig !== db.baseSig;
    const stats = mergeReadings(db, body.readings || []);
    mergeAssignments(db, body.assignments, body.assignmentsAt);
    // «закриття місяця» — бригадна мітка часу; перемагає новіша
    if (body.closedAt) db.closedAt = Math.max(Number(db.closedAt) || 0, Number(body.closedAt) || 0);
    // відкритий звітний період — бригадний; перемагає новіша мітка
    if (Number(body.periodAt) > (Number(db.periodAt) || 0) && /^\d{4}-\d{2}$/.test(String(body.periodKey || ''))) {
      db.periodKey = String(body.periodKey); db.periodAt = Number(body.periodAt);
    }
    // очищення попередніх періодів — бригадне; новіша мітка перемагає
    mergePurge(db, body); applyPurge(db);
    // видалені прилади — бригадні
    mergeHouseDels(db, body.houseDels); applyHouseDels(db);
    if (dropSwapStale(db)) db.baseAt = Date.now();   // дублі після заміни — прибрати в усіх
    // ТУМБСТОУНИ видалення: злити мітки (новіша перемагає) і прибрати показання
    if (!db.deletes || typeof db.deletes !== 'object') db.deletes = {};
    if (body.deletes && typeof body.deletes === 'object') {
      Object.keys(body.deletes).forEach(k => { const at = Number(body.deletes[k]) || 0; if (at > (Number(db.deletes[k]) || 0)) db.deletes[k] = at; });
    }
    if (Object.keys(db.deletes).length) {
      db.readings = db.readings.filter(r => { const at = Number(db.deletes[keyOf(r)]) || 0; return !(at && at >= (r.at || r.srvAt || 0)); });
    }
    dedupeCopies(db);
    // заміни приладів — бригадні; на кожен ключ перемагає новіша мітка
    if (!db.swaps || typeof db.swaps !== 'object') db.swaps = {};
    if (body.swaps && typeof body.swaps === 'object') {
      for (const k in body.swaps) {
        const inc = body.swaps[k]; if (!inc || typeof inc !== 'object') continue;
        const ex = db.swaps[k];
        if (!ex || (Number(inc.at) || 0) > (Number(ex.at) || 0)) db.swaps[k] = inc;
      }
    }
    // версія застосунку на пристрої кожного користувача — щоб старший бачив, хто ще не оновився
    if (!db.devices || typeof db.devices !== 'object') db.devices = {};
    if (body.by) db.devices[String(body.by).slice(0, 80)] = { ver: String(body.appVer || '').slice(0, 40), at: Date.now() };
    // мітки оператора ФОП «заведено в 1С» — на кожен ключ перемагає новіша
    if (!db.fopMarks || typeof db.fopMarks !== 'object') db.fopMarks = {};
    if (body.fopMarks && typeof body.fopMarks === 'object') {
      for (const k in body.fopMarks) {
        const inc = body.fopMarks[k]; if (!inc || typeof inc !== 'object') continue;
        const ex = db.fopMarks[k];
        if (!ex || (Number(inc.at) || 0) > (Number(ex.at) || 0)) db.fopMarks[k] = inc;
      }
    }
    mergeContacts(db, body.contacts);
    mergeRoutes(db, body.routes);
    db.savedAt = Date.now();
    saveDb(db);
    const since = Number(body.since) || 0;
    const out = since > 0 ? db.readings.filter(r => (r.srvAt || 0) > since) : db.readings;
    // keys — ПОВНИЙ набір ключів усіх показань на сервері (сервер = єдине джерело
    // правди). Клієнт звіряє свої польові показання: чого тут нема (видалили
    // будь-де) — прибирає й у себе. Легкий (лише ключі), тож іде щоразу навіть при
    // інкрементальному since; так видалення «зникає в усіх» без крихких тумбстоунів.
    return sendJson(res, 200, { ok: true, warnBase: !!warnBase, stats,
      readings: out, keys: db.readings.map(keyOf), maxSrvAt: maxSrvAt(db), assignments: db.assignments, assignmentsAt: db.assignmentsAt || {}, contacts: db.contacts || {}, routes: db.routes || {}, baseSig: db.baseSig,
      closedAt: db.closedAt || 0, periodKey: db.periodKey || '', periodAt: db.periodAt || 0, swaps: db.swaps || {},
      purgeBefore: db.purgeBefore || '', purgeAt: db.purgeAt || 0, baseAt: db.baseAt || (db.houses.length ? 1 : 0), ...baseStats(db),
      deletes: db.deletes || {}, houseDels: db.houseDels || {}, fopMarks: db.fopMarks || {}, devices: db.devices || {}, hasBase: db.houses.length > 0 });
  }
  return sendJson(res, 404, { error: 'невідомий маршрут' });
}

function serveStatic(req, res, url){
  const deny = () => { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('403'); };
  let rel;
  // некоректне %-кодування (напр. «/%») — 400, а не виняток, що валив увесь процес
  try { rel = decodeURIComponent(url.pathname); } catch (e) { res.writeHead(400); return res.end('400'); }
  if (rel.indexOf('\0') !== -1) return deny();
  if (rel === '/' || rel === '') rel = '/index.html';
  // захист від виходу за межі теки (роздільник обов'язковий: інакше сусідня
  // тека «<корінь>-копія» теж пройшла б перевірку startsWith)
  const filePath = path.normalize(path.join(ROOT, rel));
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) return deny();
  // тека даних (db.json, users.json, config.json з ключем API, фото з
  // персональними даними) і службові теки (.git тощо) НЕ віддаються напряму.
  // Перевіряємо ВЖЕ нормалізований шлях і без урахування регістру та кінцевих
  // крапок/пробілів: на Windows «/ARM-DATA/», «/arm-data./» чи «\» ведуть у ту саму теку.
  const segs = path.relative(ROOT, filePath).split(/[\\/]+/).map(x => x.toLowerCase().replace(/[. ]+$/, ''));
  if (segs.some(x => x === 'arm-data' || x.startsWith('.'))) return deny();
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404'); }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  // Host не беремо з запиту: дивний заголовок робив new URL винятком і валив процес
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); return res.end('400'); }
  // Застосунок і API живуть на одному походженні — CORS-заголовків свідомо НЕМАЄ
  // (раніше стояло Access-Control-Allow-Origin: *, що дозволяло чужим сайтам
  // звертатись до API з браузера відвідувача).
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch(err => sendJson(res, 500, { error: String(err && err.message || err) }));
    return;
  }
  try { serveStatic(req, res, url); }
  catch (err) { if (!res.headersSent) res.writeHead(500); res.end('500'); }
});
// Остання страховка: одна непередбачена помилка в обробці запиту не повинна
// зупиняти сервер бригади — пишемо в журнал і працюємо далі.
process.on('uncaughtException', (err) => { console.error('Помилка (сервер працює далі):', err && err.stack || err); });

// Запускаємось лише коли файл виконано напряму (node server.js). При require
// (юніт-тести merge-логіки в tests/) сервер не стартує і нічого не пише на диск.
if (require.main === module) {
  server.listen(PORT, () => {
    console.log('АРМ Теплооблік — сервер запущено на http://0.0.0.0:' + PORT + '/');
    console.log('Дані: ' + DB_FILE);
    console.log('Ключ бригади: ' + brigadeKey());
  });
}
module.exports = { mergeReadings, dedupeCopies, srvStamp, maxSrvAt, mergeContacts, mergeRoutes, mergeStampedMap, mergeAssignments, ensureAsgStamps, keyOf, emptyDb, mergePurge, applyPurge, periodOf, mergeHouses, mergeHouseDels, applyHouseDels, dropSwapStale, isSwappedOut };
