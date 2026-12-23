const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const Q = require('./queries');

const PORT = 6001;
const DATA_DIR = path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const LOG_FILE = path.join(DATA_DIR, 'audit.log'); // 1 บรรทัด = 1 รายการ (JSON)

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const DEFAULT_FORMULA = {
  opdStandard: 0.3, // ค่ามาตรฐาน OPD (ชม./ราย)
  hoursPerShift: 7, // ชั่วโมงทำงานต่อคนต่อเวร
  erWeights: [4.18, 4, 1.14, 0.78, 0.78], // ประเภท 1-5
  erCaseW: { cpr: 6, refer: 4, ems: 4, observe: 1.2 }, // ค่าน้ำหนักประเภทผู้ป่วย ER เพิ่มเติม (ตกลงกับ ER แล้ว)
  erStaffHours: { rn: 7, emt: 7, staff: 3.5 }, // ชม.ต่อคนของเจ้าหน้าที่ ER: RN/Paramedic, EMT, PN (key staff = PN)
  erStaffSet: ['rn', 'emt', 'staff'], // เจ้าหน้าที่ที่นำมาคิด B ของ ER
};

function readJson(file, def) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return def;
  }
}
function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

const getConfig = () => readJson(CONFIG_FILE, {});
// ค่าที่ตั้งไว้และ Log เก็บในฐานข้อมูล ใช้ร่วมกันทุกเครื่อง (ดู shared-store.js)
const shared = require('./shared-store')({ db, getConfig, storeFile: STORE_FILE, logFile: LOG_FILE });
const saveStore = (s) => shared.save(s);
const KIDNEY_WEIGHTS = { extra: 4, hd: 3, capd: 1.4, kser: 0.5, etc: 0.35, rn: 7, pn: 3.5, na: 0, wc: 0 };
const KIDNEY_FIELD = { extra: 'Extra', hd: 'HD', capd: 'CAPD', kser: 'K Ser.', etc: 'etc.', rn: 'RN', pn: 'PN', na: 'NA', wc: 'WC' };
function getStore() {
  const s = shared.get();
  s.formula = { ...DEFAULT_FORMULA, ...(s.formula || {}) };
  s.formula.erCaseW = { ...DEFAULT_FORMULA.erCaseW, ...(s.formula.erCaseW || {}) };
  s.formula.erStaffHours = { ...DEFAULT_FORMULA.erStaffHours, ...(s.formula.erStaffHours || {}) };
  if (!Array.isArray(s.formula.erStaffSet)) s.formula.erStaffSet = [...DEFAULT_FORMULA.erStaffSet];
  delete s.formula.erStaffBase; // แบบเก่า (เลือกได้อย่างเดียว) แทนด้วย erStaffSet
  delete s.formula.erCaseWeights; // แบบเก่า (ค่าเริ่มต้น 0) แทนด้วย erCaseW
  s.staff = s.staff || {};
  s.staff.opd = s.staff.opd || {};
  s.staff.er = s.staff.er || {};
  s.erRooms = Array.isArray(s.erRooms) ? s.erRooms : []; // [{depcode, name}] ห้องฉุกเฉิน
  s.opdNoProdRooms = Array.isArray(s.opdNoProdRooms) ? s.opdNoProdRooms : []; // [{depcode, name}] ห้องที่ไม่คิด Productivity (OPD)
  // หน่วยโรคไต (OPD): ห้องที่เลือก + ตัวคูณ — จำนวนเคส/เจ้าหน้าที่กรอกเองต่อช่วงวัน เก็บใน staff.opd[key].__kidney
  const k = s.opdKidney || {};
  s.opdKidney = { depcode: typeof k.depcode === 'string' ? k.depcode : '', name: String(k.name || ''), weights: { ...KIDNEY_WEIGHTS, ...(k.weights || {}) } };
  return s;
}

const app = express();
app.use(express.json());
app.use(
  session({
    secret: crypto.randomBytes(32).toString('hex'),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, maxAge: 12 * 60 * 60 * 1000 },
  })
);

// ---------- บันทึก Log การใช้งาน ----------
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].replace('::ffff:', '');
}
function audit(req, action, detail = '', changes = []) {
  const u = req.session.user || {};
  const entry = {
    time: new Date().toISOString(),
    username: u.username || '',
    name: u.name || '',
    ip: clientIp(req),
    action,
    detail,
    changes,
  };
  shared.log(entry);
}
const ACTION_NAME = {
  login: 'เข้าสู่ระบบ',
  login_failed: 'เข้าสู่ระบบไม่สำเร็จ',
  logout: 'ออกจากระบบ',
  config_save: 'บันทึกการตั้งค่าการเชื่อมต่อ',
  formula_save: 'แก้ไขสูตร',
  opd_staff_save: 'บันทึกจำนวนเจ้าหน้าที่ OPD',
  opd_staff_clear: 'เคลียร์จำนวนเจ้าหน้าที่ OPD',
  er_staff_save: 'บันทึกจำนวนเจ้าหน้าที่ ER',
  er_staff_clear: 'เคลียร์จำนวนเจ้าหน้าที่ ER',
  er_rooms_save: 'ตั้งค่าห้องฉุกเฉิน',
  opd_noprod_save: 'ตั้งค่าห้องที่ไม่คิด Productivity OPD',
  opd_kidney_save: 'ตั้งค่าหน่วยโรคไต OPD',
};
const OPD_FIELD = { rn: 'RN', pn: 'PN/TN', aid: 'AID', gen: 'ทั่วไป' };
const KIDNEY_KEY = '__kidney'; // staff.opd[key].__kidney = { extra, hd, capd, kser, etc, rn, pn, na, wc }
const noKidney = (o) => { const c = { ...(o || {}) }; delete c[KIDNEY_KEY]; return c; };
const ER_FIELD = { rn: 'RN/Paramedic', emt: 'EMT', staff: 'PN' };
const ER_SHIFT = { 3: 'ดึก', 1: 'เช้า', 2: 'บ่าย' };
const v2s = (v) => (v === '' || v == null ? '-' : String(v));

// เปรียบเทียบค่าเก่า/ใหม่ คืนรายการที่เปลี่ยน
function diffStaff(oldObj = {}, newObj = {}, fields, labelOf) {
  const out = [];
  const keys = new Set([...Object.keys(oldObj || {}), ...Object.keys(newObj || {})]);
  for (const k of keys) {
    for (const f of Object.keys(fields)) {
      const a = v2s((oldObj[k] || {})[f]);
      const b = v2s((newObj[k] || {})[f]);
      if (a !== b) out.push({ item: labelOf(k), field: fields[f], from: a, to: b });
    }
  }
  return out;
}

function auth(req, res, next) {
  if (req.session.user) return next();
  res.status(401).json({ error: 'กรุณาเข้าสู่ระบบ' });
}

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const isMonth = (s) => /^\d{4}-\d{2}$/.test(s || '');
const errMsg = (e) => e.message || String(e);

// ทุก API หลังเข้าสู่ระบบ: อ่านค่าล่าสุดจากฐานก่อน และรอบันทึกลงฐานเสร็จก่อนตอบกลับ
app.use('/api', shared.middleware(errMsg));

// ---------- ตั้งค่าการเชื่อมต่อ ----------
function pickConn(body, old = {}) {
  return {
    type: body.type === 'postgresql' ? 'postgresql' : 'mysql',
    host: String(body.host || '').trim(),
    port: String(body.port || '').trim(),
    database: String(body.database || '').trim(),
    user: String(body.user || '').trim(),
    // ถ้าไม่กรอกรหัสผ่าน ให้ใช้รหัสเดิมที่บันทึกไว้
    password: body.password ? String(body.password) : old.password || '',
  };
}

app.get('/api/config', (req, res) => {
  const c = getConfig();
  res.json({
    type: c.type || 'mysql',
    host: c.host || '',
    port: c.port || '',
    database: c.database || '',
    user: c.user || '',
    hasPassword: !!c.password,
  });
});

app.post('/api/config/test', async (req, res) => {
  const cfg = pickConn(req.body, getConfig());
  try {
    await db.test(cfg);
    res.json({ ok: true, message: 'เชื่อมต่อฐานข้อมูลสำเร็จ' });
  } catch (e) {
    res.status(400).json({ ok: false, error: 'เชื่อมต่อไม่สำเร็จ: ' + errMsg(e) });
  }
});

app.post('/api/config', (req, res) => {
  const cfg = pickConn(req.body, getConfig());
  if (!cfg.host || !cfg.database) return res.status(400).json({ error: 'กรุณากรอก IP Server และ Database' });
  const old = getConfig();
  writeJson(CONFIG_FILE, cfg);
  const changes = ['type', 'host', 'port', 'database', 'user']
    .filter((k) => String(old[k] || '') !== cfg[k])
    .map((k) => ({ item: 'การเชื่อมต่อ', field: k, from: v2s(old[k]), to: v2s(cfg[k]) }));
  if (old.password !== cfg.password) changes.push({ item: 'การเชื่อมต่อ', field: 'password', from: '***', to: '*** (เปลี่ยนใหม่)' });
  audit(req, 'config_save', `${cfg.type} ${cfg.host}:${cfg.port}/${cfg.database}`, changes);
  res.json({ ok: true });
});

// ---------- Login ----------
app.post('/api/login', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!username || !password) return res.status(400).json({ error: 'กรุณากรอก Username และ Password' });
  try {
    const rows = await db.query(getConfig(), Q.login, [username]);
    const md5 = crypto.createHash('md5').update(password, 'utf8').digest('hex').toLowerCase();
    const u = rows.find((r) => String(r.officer_login_password_md5 || '').trim().toLowerCase() === md5);
    if (!u) {
      audit(req, 'login_failed', `Username: ${username}`);
      return res.status(401).json({ error: 'Username หรือ Password ไม่ถูกต้อง' });
    }
    req.session.user = { username, name: u.officer_name || username };
    audit(req, 'login');
    res.json({ ok: true, user: req.session.user });
  } catch (e) {
    res.status(500).json({ error: 'ไม่สามารถตรวจสอบผู้ใช้ได้: ' + errMsg(e) });
  }
});

app.post('/api/logout', (req, res) => {
  if (req.session.user) audit(req, 'logout');
  req.session.destroy(() => res.json({ ok: true }));
});
app.get('/api/me', auth, (req, res) => res.json(req.session.user));

// ---------- สูตร ----------
app.get('/api/formula', auth, (req, res) => res.json(getStore().formula));
app.post('/api/formula', auth, (req, res) => {
  const s = getStore();
  const b = req.body || {};
  const num = (v, d) => (isFinite(parseFloat(v)) ? parseFloat(v) : d);
  const oldF = s.formula;
  // ค่าน้ำหนัก / ชม. แบบ object: >= 0 ทศนิยม 2 ตำแหน่ง
  const obj2 = (def, inp, cur) => Object.fromEntries(Object.keys(def).map((k) => [k, Math.max(0, Math.round(num((inp || {})[k], cur[k]) * 100) / 100)]));
  s.formula = {
    opdStandard: num(b.opdStandard, s.formula.opdStandard),
    hoursPerShift: num(b.hoursPerShift, s.formula.hoursPerShift),
    erWeights: [0, 1, 2, 3, 4].map((i) => num((b.erWeights || [])[i], s.formula.erWeights[i])),
    erCaseW: obj2(DEFAULT_FORMULA.erCaseW, b.erCaseW, s.formula.erCaseW),
    erStaffHours: obj2(DEFAULT_FORMULA.erStaffHours, b.erStaffHours, s.formula.erStaffHours),
    erStaffSet: Array.isArray(b.erStaffSet) ? DEFAULT_FORMULA.erStaffSet.filter((k) => b.erStaffSet.includes(k)) : s.formula.erStaffSet,
  };
  saveStore(s);
  const FN = { opdStandard: 'ค่ามาตรฐาน OPD', hoursPerShift: 'ชั่วโมงทำงานต่อคน', erWeights: 'ค่าน้ำหนัก ER', erCaseW: 'ค่าน้ำหนัก ER (CPR/Refer/EMS/Observe)', erStaffHours: 'ชม.ต่อคน ER (RN/Paramedic, EMT, PN)', erStaffSet: 'เจ้าหน้าที่ที่คิด B ของ ER' };
  const changes = Object.keys(FN)
    .filter((k) => JSON.stringify(oldF[k]) !== JSON.stringify(s.formula[k]))
    .map((k) => ({ item: 'สูตร', field: FN[k], from: typeof oldF[k] === 'object' && !Array.isArray(oldF[k]) ? JSON.stringify(oldF[k]) : String(oldF[k]), to: typeof s.formula[k] === 'object' && !Array.isArray(s.formula[k]) ? JSON.stringify(s.formula[k]) : String(s.formula[k]) }));
  if (changes.length) audit(req, 'formula_save', '', changes);
  res.json(s.formula);
});

// ---------- OPD ----------
// key สำหรับเก็บจำนวนเจ้าหน้าที่: วันเดียว = 'YYYY-MM-DD', ช่วงวันที่ = 'YYYY-MM-DD~YYYY-MM-DD'
const opdKey = (from, to) => (from === to ? from : `${from}~${to}`);
const isOpdKey = (k) => /^\d{4}-\d{2}-\d{2}(~\d{4}-\d{2}-\d{2})?$/.test(k || '');

app.get('/api/opd', auth, async (req, res) => {
  const from = req.query.from;
  const to = req.query.to || from;
  if (!isDate(from) || !isDate(to)) return res.status(400).json({ error: 'วันที่ไม่ถูกต้อง' });
  if (from > to) return res.status(400).json({ error: 'วันที่เริ่มต้นต้องไม่มากกว่าวันที่สิ้นสุด' });
  const key = opdKey(from, to);
  try {
    const rows = await db.query(getConfig(), Q.opd, [from, to, from, to]);
    const s = getStore();
    // ตัดห้องฉุกเฉิน (ที่ตั้งค่าในหน้า ER) และห้องที่ไม่คิด Productivity ออกจาก OPD
    // ห้องที่เลือกเป็นหน่วยโรคไต ก็ตัดออกด้วย (ใช้จำนวนที่กรอกในตารางหน่วยโรคไตแทน)
    const cutCodes = new Set([...s.erRooms, ...s.opdNoProdRooms].map((r) => r.depcode));
    if (s.opdKidney.depcode) cutCodes.add(s.opdKidney.depcode);
    const map = {};
    let mainOnly = 0; // visit ที่ไม่มีข้อมูลจุดที่บันทึก นับจาก main_dep แทน
    for (const r of rows) {
      const code = r.depcode == null ? '' : String(r.depcode);
      if (cutCodes.has(code)) continue;
      if (r.src === 'main') mainOnly += Number(r.cnt) || 0;
      const d = (map[code] = map[code] || { depcode: code, depname: r.depname || '(ไม่ระบุห้อง)', total: 0 });
      d.total += Number(r.cnt) || 0;
    }
    res.json({
      from,
      to,
      key,
      departments: Object.values(map).sort((a, b) => b.total - a.total),
      staff: s.staff.opd[key] || {},
      formula: s.formula,
      excludedRooms: s.erRooms,
      noProdRooms: s.opdNoProdRooms,
      kidney: s.opdKidney,
      mainOnly,
    });
  } catch (e) {
    res.status(500).json({ error: 'ดึงข้อมูลไม่สำเร็จ: ' + errMsg(e) });
  }
});

const opdKeyText = (key) => 'วันที่ ' + key.replace('~', ' ถึง ');

app.post('/api/opd/staff', auth, (req, res) => {
  const { key, staff, names = {} } = req.body || {};
  if (!isOpdKey(key)) return res.status(400).json({ error: 'วันที่ไม่ถูกต้อง' });
  const s = getStore();
  const old = s.staff.opd[key] || {};
  s.staff.opd[key] = staff || {};
  saveStore(s);
  const changes = diffStaff(noKidney(old), noKidney(s.staff.opd[key]), OPD_FIELD, (k) => names[k] || k || '(ไม่ระบุห้อง)')
    .concat(diffStaff({ k: old[KIDNEY_KEY] }, { k: s.staff.opd[key][KIDNEY_KEY] }, KIDNEY_FIELD, () => 'หน่วยโรคไต'));
  if (changes.length) audit(req, 'opd_staff_save', opdKeyText(key), changes);
  res.json({ ok: true, changed: changes.length });
});

// เคลียร์จำนวนเจ้าหน้าที่ OPD ของช่วงวันที่ที่เลือก (บันทึกค่าเดิมไว้ใน log)
app.post('/api/opd/staff/clear', auth, (req, res) => {
  const { key, names = {} } = req.body || {};
  if (!isOpdKey(key)) return res.status(400).json({ error: 'วันที่ไม่ถูกต้อง' });
  const s = getStore();
  const old = s.staff.opd[key] || {};
  delete s.staff.opd[key];
  saveStore(s);
  const changes = diffStaff(noKidney(old), {}, OPD_FIELD, (k) => names[k] || k || '(ไม่ระบุห้อง)')
    .concat(diffStaff({ k: old[KIDNEY_KEY] }, {}, KIDNEY_FIELD, () => 'หน่วยโรคไต'));
  audit(req, 'opd_staff_clear', opdKeyText(key), changes);
  res.json({ ok: true });
});

// ---------- ห้องที่ไม่คิด Productivity (OPD) ----------
app.get('/api/opd/noprod', auth, (req, res) => res.json(getStore().opdNoProdRooms));

app.post('/api/opd/noprod', auth, (req, res) => {
  const list = req.body && req.body.rooms;
  if (!Array.isArray(list)) return res.status(400).json({ error: 'ข้อมูลห้องไม่ถูกต้อง' });
  const rooms = [];
  for (const r of list) {
    // depcode ว่าง = ผู้ป่วยที่ไม่ระบุห้อง (เลือกไม่คิดได้เช่นกัน)
    if (!r || typeof r.depcode !== 'string' || rooms.some((x) => x.depcode === r.depcode)) continue;
    rooms.push({ depcode: r.depcode, name: String(r.name || '') });
  }
  const s = getStore();
  const label = (r) => (r.depcode ? `${r.name} (${r.depcode})` : r.name);
  const old = s.opdNoProdRooms;
  const added = rooms.filter((r) => !old.some((x) => x.depcode === r.depcode));
  const removed = old.filter((r) => !rooms.some((x) => x.depcode === r.depcode));
  s.opdNoProdRooms = rooms;
  saveStore(s);
  const changes = [
    ...added.map((r) => ({ item: label(r), field: 'Productivity', from: 'คิด', to: 'ไม่คิด' })),
    ...removed.map((r) => ({ item: label(r), field: 'Productivity', from: 'ไม่คิด', to: 'คิด' })),
  ];
  if (changes.length) audit(req, 'opd_noprod_save', '', changes);
  res.json(rooms);
});

// ---------- หน่วยโรคไต (OPD): ห้องที่เลือก + ตัวคูณ ----------
app.post('/api/opd/kidney', auth, (req, res) => {
  const b = req.body || {};
  const s = getStore();
  const old = s.opdKidney;
  const weights = {};
  for (const f of Object.keys(KIDNEY_WEIGHTS)) {
    const v = b.weights ? Number(b.weights[f]) : NaN;
    weights[f] = isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : old.weights[f];
  }
  const depcode = typeof b.depcode === 'string' ? b.depcode : old.depcode;
  s.opdKidney = { depcode, name: depcode ? String(b.name || '') : '', weights };
  saveStore(s);
  const changes = [];
  if (old.depcode !== depcode) changes.push({ item: 'หน่วยโรคไต', field: 'ห้อง', from: old.depcode ? `${old.name} (${old.depcode})` : '-', to: depcode ? `${s.opdKidney.name} (${depcode})` : '-' });
  for (const f of Object.keys(KIDNEY_WEIGHTS)) {
    if (old.weights[f] !== weights[f]) changes.push({ item: 'หน่วยโรคไต', field: 'ตัวคูณ ' + KIDNEY_FIELD[f], from: String(old.weights[f]), to: String(weights[f]) });
  }
  if (changes.length) audit(req, 'opd_kidney_save', '', changes);
  res.json(s.opdKidney);
});

// ---------- ER ----------
function lastDay(month) {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
}
function addMonth(month, n) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function addDay(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  const x = new Date(Date.UTC(y, m - 1, d + n));
  return x.toISOString().slice(0, 10);
}
const isYear = (s) => /^\d{4}$/.test(s || '');
const isFyKey = (s) => /^FY\d{4}$/.test(s || ''); // key ปีงบประมาณ เช่น FY2026 = ต.ค. 2025 - ก.ย. 2026
const isErKey = (k) => isDate(k) || isMonth(k) || isFyKey(k);
const MAX_PERIODS = { day: 400, month: 120, year: 30 };

// mode=day&from=YYYY-MM-DD&to=YYYY-MM-DD   → แถวละ 1 วัน
// mode=month&from=YYYY-MM&to=YYYY-MM       → แถวละ 1 เดือน
// mode=year&from=YYYY&to=YYYY (ปีงบประมาณ ค.ศ.) → แถวละ 1 ปีงบประมาณ (ต.ค. - ก.ย.)
app.get('/api/er', auth, async (req, res) => {
  const { mode } = req.query;
  const from0 = req.query.from;
  const to0 = req.query.to || from0;
  const periods = []; // [{key, from, to}]
  const valid = { day: isDate, month: isMonth, year: isYear }[mode];
  if (!valid || !valid(from0) || !valid(to0)) return res.status(400).json({ error: 'ช่วงเวลาไม่ถูกต้อง' });
  if (from0 > to0) return res.status(400).json({ error: 'ช่วงเริ่มต้นต้องไม่มากกว่าช่วงสิ้นสุด' });
  const max = MAX_PERIODS[mode];
  if (mode === 'day') {
    for (let d = from0; d <= to0 && periods.length <= max; d = addDay(d, 1)) periods.push({ key: d, from: d, to: d });
  } else if (mode === 'month') {
    for (let m = from0; m <= to0 && periods.length <= max; m = addMonth(m, 1)) periods.push({ key: m, from: `${m}-01`, to: lastDay(m) });
  } else {
    for (let y = Number(from0); y <= Number(to0) && periods.length <= max; y++) {
      periods.push({ key: `FY${y}`, from: `${y - 1}-10-01`, to: `${y}-09-30` });
    }
  }
  if (periods.length > max) return res.status(400).json({ error: `เลือกช่วงได้ไม่เกิน ${max} ${{ day: 'วัน', month: 'เดือน', year: 'ปี' }[mode]}` });

  try {
    const from = periods[0].from;
    const to = periods[periods.length - 1].to;
    const s = getStore();
    const rooms = s.erRooms.map((r) => r.depcode);
    // นับเฉพาะผู้ป่วยในห้องฉุกเฉินที่ตั้งค่าไว้เท่านั้น (ยังไม่ตั้งค่าห้อง = ไม่นับ)
    const rows = rooms.length ? await db.query(getConfig(), Q.erByRooms(rooms.length), [from, to, ...rooms]) : [];
    // Observe = มีการสั่งสังเกตอาการ และสังเกตอาการ (เวลาส่ง → เวลาออก) >= 6 ชม.
    const obsRows = rooms.length ? await db.query(getConfig(), Q.erObserve(rooms.length), [from, to, ...rooms]).catch(() => []) : [];
    const pad = (n) => String(n).padStart(2, '0');
    const dPart = (v) => (v instanceof Date ? `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}` : String(v || '').slice(0, 10));
    const tPart = (v) => (v instanceof Date ? `${pad(v.getHours())}:${pad(v.getMinutes())}:${pad(v.getSeconds())}` : String(v || '').slice(0, 8));
    const at = (d, t) => (d && t ? new Date(`${dPart(d)}T${tPart(t)}`).getTime() : NaN);
    const observed = new Set(obsRows.filter((o) => at(o.leave_date, o.leave_time) - at(o.send_date, o.send_time) >= 6 * 3600 * 1000).map((o) => String(o.vn)));
    const result = periods.map((p) => ({
      key: p.key,
      from: p.from,
      to: p.to,
      shifts: [3, 1, 2].map((sh) => ({ shift: sh, total: 0, types: [0, 0, 0, 0, 0], cases: { cpr: 0, refer: 0, observe: 0, ems: 0 } })),
      staff: s.staff.er[p.key] || {},
    }));
    for (const r of rows) {
      const d = String(r.vstdate).slice(0, 10);
      const p = result.find((x, i) => d >= periods[i].from && d <= periods[i].to);
      if (!p) continue;
      const sh = p.shifts.find((x) => x.shift === Number(r.shift));
      sh.total += 1;
      const cpr = Number(r.cpr) === 1;
      if (cpr) sh.cases.cpr += 1; // CPR: นับเป็นเคส CPR อย่างเดียว ไม่นับใน 5 ระดับ
      else {
        const t = parseInt(r.etype, 10);
        if (t >= 1 && t <= 5) sh.types[t - 1] += 1;
      }
      if (Number(r.refer) === 1) sh.cases.refer += 1; // นับทั้ง Refer และ 5 ระดับ
      if (Number(r.ems) === 1) sh.cases.ems += 1; // นับทั้ง EMS และ 5 ระดับ
      if (observed.has(String(r.vn))) sh.cases.observe += 1; // สั่งสังเกตอาการ >= 6 ชม. นับทั้ง Observe และ 5 ระดับ
    }
    res.json({ mode, from: from0, to: to0, periods: result, formula: s.formula, rooms: s.erRooms });
  } catch (e) {
    res.status(500).json({ error: 'ดึงข้อมูลไม่สำเร็จ: ' + errMsg(e) });
  }
});

// ข้อความของ key ER สำหรับ log: วันที่ / เดือน / ปีงบประมาณ
function erKeyText(k) {
  if (isFyKey(k)) return 'ปีงบประมาณ ' + (Number(k.slice(2)) + 543);
  if (isMonth(k)) return 'เดือน ' + k;
  return k.replace('~', ' ถึง ');
}
const erRangeText = (keys) =>
  keys.length ? (keys.length === 1 ? erKeyText(keys[0]) : `${erKeyText(keys[0])} ถึง ${erKeyText(keys[keys.length - 1])}`) : '';

app.post('/api/er/staff', auth, (req, res) => {
  const items = ((req.body && req.body.items) || []).filter((it) => isErKey(it && it.key));
  const s = getStore();
  const changes = [];
  for (const it of items) {
    const old = s.staff.er[it.key] || {};
    s.staff.er[it.key] = it.staff || {};
    changes.push(...diffStaff(old, s.staff.er[it.key], ER_FIELD, (sh) => `${erKeyText(it.key)} เวร${ER_SHIFT[sh] || sh}`));
  }
  saveStore(s);
  if (changes.length) audit(req, 'er_staff_save', erRangeText(items.map((it) => it.key)), changes);
  res.json({ ok: true });
});

// ---------- ตั้งค่าห้องฉุกเฉิน ----------
app.get('/api/departments', auth, async (req, res) => {
  try {
    const rows = await db.query(getConfig(), Q.departments);
    // แสดงเฉพาะห้องที่เปิดใช้งาน (department_active / active = 'Y')
    const activeCol = rows.length ? ['department_active', 'active'].find((c) => c in rows[0]) : null;
    const isActive = (r) => !activeCol || String(r[activeCol] ?? '').trim().toUpperCase() === 'Y';
    res.json(rows.filter(isActive).map((r) => ({ depcode: String(r.depcode), name: r.department || '' })));
  } catch (e) {
    res.status(500).json({ error: 'ดึงรายชื่อห้องตรวจไม่สำเร็จ: ' + errMsg(e) });
  }
});

app.get('/api/er/rooms', auth, (req, res) => res.json(getStore().erRooms));

app.post('/api/er/rooms', auth, (req, res) => {
  const list = Array.isArray(req.body && req.body.rooms) ? req.body.rooms : [];
  const rooms = [];
  for (const r of list) {
    const depcode = String((r && r.depcode) || '').trim();
    if (depcode && !rooms.some((x) => x.depcode === depcode)) rooms.push({ depcode, name: String(r.name || '') });
  }
  const s = getStore();
  const label = (arr) => arr.map((r) => `${r.name} (${r.depcode})`).join(', ') || '(ไม่กำหนด)';
  const old = s.erRooms;
  s.erRooms = rooms;
  saveStore(s);
  if (label(old) !== label(rooms)) {
    audit(req, 'er_rooms_save', '', [{ item: 'ห้องฉุกเฉิน', field: 'รหัสห้อง', from: label(old), to: label(rooms) }]);
  }
  res.json(rooms);
});

// เคลียร์จำนวนเจ้าหน้าที่ ER ของช่วงวันที่ที่เลือก (บันทึกค่าเดิมไว้ใน log)
app.post('/api/er/staff/clear', auth, (req, res) => {
  const keys = ((req.body && req.body.keys) || []).filter(isErKey);
  if (!keys.length) return res.status(400).json({ error: 'วันที่ไม่ถูกต้อง' });
  const s = getStore();
  const changes = [];
  for (const k of keys) {
    changes.push(...diffStaff(s.staff.er[k] || {}, {}, ER_FIELD, (sh) => `${erKeyText(k)} เวร${ER_SHIFT[sh] || sh}`));
    delete s.staff.er[k];
  }
  saveStore(s);
  audit(req, 'er_staff_clear', erRangeText(keys), changes);
  res.json({ ok: true });
});

// ---------- วิสัญญี (แยกไว้ใน anes.js) ----------
require('./anes')(app, {
  auth, audit, db, getConfig, getStore, diffStaff,
  saveStore,
  keyText: erKeyText, rangeText: erRangeText, isKey: isErKey, actionName: ACTION_NAME,
});

// ---------- ผ่าตัด (แยกไว้ใน or.js) ----------
require('./or')(app, {
  auth, audit, db, getConfig, getStore, diffStaff,
  saveStore,
  keyText: erKeyText, rangeText: erRangeText, isKey: isErKey, actionName: ACTION_NAME,
});

// ---------- ดู Log ----------
// from/to = YYYY-MM-DD (เวลาไทย), q = ค้นหาชื่อผู้ใช้/รายละเอียด
app.get('/api/logs', auth, async (req, res) => {
  const { from, to, q } = req.query;
  let entries;
  try {
    entries = await shared.readLogs(from, to); // ใหม่สุดก่อน
  } catch (e) {
    return res.status(500).json({ error: 'อ่าน Log จากฐานข้อมูลไม่สำเร็จ: ' + errMsg(e) });
  }
  const thDay = (iso) => new Date(new Date(iso).getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const kw = String(q || '').trim().toLowerCase();
  const out = [];
  for (let i = 0; i < entries.length && out.length < 2000; i++) {
    const e = entries[i];
    const d = thDay(e.time);
    if (isDate(from) && d < from) continue;
    if (isDate(to) && d > to) continue;
    e.actionName = ACTION_NAME[e.action] || e.action;
    if (kw && !JSON.stringify(e).toLowerCase().includes(kw)) continue;
    out.push(e);
  }
  res.json(out);
});

// ---------- หน้าเว็บ ----------
const PUB = path.join(__dirname, 'public');
const protectedPages = ['/home.html', '/opd.html', '/er.html', '/anes.html', '/or.html', '/log.html'];
app.use((req, res, next) => {
  if (protectedPages.includes(req.path) && !req.session.user) return res.redirect('/');
  next();
});
app.get('/', (req, res) => res.sendFile(path.join(PUB, req.session.user ? 'home.html' : 'index.html')));
// ไม่ให้เบราว์เซอร์ใช้ไฟล์เก่าจาก cache (ให้ตรวจสอบไฟล์ใหม่ทุกครั้ง)
app.use(express.static(PUB, { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));

app.listen(PORT, () => console.log(`Productivity OPD/ER พร้อมใช้งานที่ http://localhost:${PORT}`));
