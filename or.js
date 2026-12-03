// API ของหน้าผ่าตัด (แยกจาก OPD / ER / วิสัญญี)
// จำแนกประเภทตามเวลาอยู่ในห้องผ่าตัด (เข้าห้อง ถึง ออกห้อง; เข้าไม่เกิน 16:00 ออกเกิน 16:30 คิดถึง 16:30)  Productivity = ชม.รวมผู้ป่วย × 100 / (จำนวนพยาบาล × 7 ชม.)
const DEFAULT_FORMULA = {
  orWeights: [4.3, 8, 12.5, 15.5, 21], // ประเภท 1-5 (ชม./ราย)
  orHours: 7, // ชั่วโมงทำงานในเวร ต่อคน
};
const FIELD = { nurse: 'พยาบาล' };

// ประเภทตามนาที: 0-90 = 1, 91-150 = 2, 151-210 = 3, 211-270 = 4, 271 ขึ้นไป = 5
const MAX_MIN = [90, 150, 210, 270];
function typeOfMinutes(min) {
  const i = MAX_MIN.findIndex((m) => min <= m);
  return i < 0 ? 5 : i + 1;
}

// นับการผ่าตัด (operation_list) เฉพาะเวร "ในเวลา" (operation_time_type_id = 1) ไม่นับที่ยกเลิก (status_id = 9)
// เวลา: เข้าห้องผ่าตัด ถึง ออกห้องผ่าตัด (operation_list.enter_date/enter_time, leave_date/leave_time)
//   ถ้าไม่มีหรือไม่ถูกต้อง ใช้เวลาเริ่ม/สิ้นสุดใน operation_detail (begin_datetime แรก ถึง end_datetime สุดท้าย) แทน
// pending = 1 คือยังไม่ได้ผ่าตัดจริง: สถานะไม่ใช่ กำลังผ่าตัด/เสร็จแล้ว/Recovery Room (2,3,4) และไม่มีเวลาเข้าห้องหรือลงมีด
// วันที่ใช้วันเข้าห้องผ่าตัด ถ้าไม่มีใช้วันเริ่ม วันลงมีด และวันนัดผ่าตัดตามลำดับ
const SQL = `
  SELECT o.vstdate, o.ed, o.et, o.ld, o.lt, o.b, o.e, o.pending, COUNT(*) AS cnt
  FROM (
    SELECT COALESCE(l.enter_date, CAST(d.b AS DATE), CAST(d.inc AS DATE), l.doctor_incision_date, l.operation_date) AS vstdate,
           l.enter_date AS ed, l.enter_time AS et, l.leave_date AS ld, l.leave_time AS lt,
           d.b AS b, d.e AS e,
           CASE WHEN l.status_id IN (2, 3, 4) OR l.enter_date IS NOT NULL
                  OR d.inc IS NOT NULL OR l.doctor_incision_time IS NOT NULL THEN 0 ELSE 1 END AS pending
    FROM operation_list l
    LEFT JOIN (SELECT operation_id, MIN(begin_datetime) AS b, MAX(end_datetime) AS e, MIN(incision_datetime) AS inc
               FROM operation_detail GROUP BY operation_id) d
           ON d.operation_id = l.operation_id
    WHERE (l.status_id IS NULL OR l.status_id <> 9)
      AND l.operation_time_type_id = 1 -- เฉพาะเวร "ในเวลา" (operation_time_type: 1 ในเวลา, 2 นอกเวลา)
  ) o
  WHERE o.vstdate BETWEEN ? AND ?
  GROUP BY o.vstdate, o.ed, o.et, o.ld, o.lt, o.b, o.e, o.pending`;

const toMs = (v) => (v == null ? NaN : v instanceof Date ? v.getTime() : new Date(String(v).replace(' ', 'T')).getTime());
const ymd = (v) => (v instanceof Date ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}` : String(v).slice(0, 10));

// ช่วงเวลา [เข้าห้อง, ออกห้อง] เป็น ms คืน null ถ้าไม่มีเวลาครบหรือออกก่อนเข้า
function spanOf(r) {
  const s1 = r.ed && r.et ? toMs(`${ymd(r.ed)}T${r.et}`) : NaN;
  const e1 = r.lt && (r.ld || r.ed) ? toMs(`${ymd(r.ld || r.ed)}T${r.lt}`) : NaN;
  if (isFinite(s1) && isFinite(e1) && e1 >= s1) return [s1, e1];
  const s2 = toMs(r.b);
  const e2 = toMs(r.e);
  if (isFinite(s2) && isFinite(e2) && e2 >= s2) return [s2, e2];
  return null;
}

// เข้าห้องไม่เกิน 16:00 น. แต่ออกเกิน 16:30 น. → คิดถึง 16:30 น. ของวันที่เข้าห้อง
const IN_LIMIT = 16 * 60; // 16:00
const CUT = [16, 30]; // 16:30

// นาทีจากเข้าห้องถึงออกห้อง (ปัดเศษวินาทีทิ้ง) คืน null ถ้าไม่มีเวลาครบหรือเวลาไม่ถูกต้อง
function minutesOf(r) {
  const sp = spanOf(r);
  if (!sp) return null;
  const [s] = sp;
  let e = sp[1];
  const st = new Date(s);
  if (st.getHours() * 60 + st.getMinutes() <= IN_LIMIT) {
    const cut = new Date(s);
    cut.setHours(CUT[0], CUT[1], 0, 0);
    if (e > cut.getTime()) e = cut.getTime();
  }
  return Math.floor((e - s) / 60000);
}

const VALID = { day: /^\d{4}-\d{2}-\d{2}$/, month: /^\d{4}-\d{2}$/, year: /^\d{4}$/ };
const MAX = { day: 400, month: 120, year: 30 };
const UNIT = { day: 'วัน', month: 'เดือน', year: 'ปี' };

// คืน { periods: [{key, from, to}] } หรือ { error }
function buildPeriods(mode, from, to) {
  const re = VALID[mode];
  if (!re || !re.test(from || '') || !re.test(to || '')) return { error: 'ช่วงเวลาไม่ถูกต้อง' };
  if (from > to) return { error: 'ช่วงเริ่มต้นต้องไม่มากกว่าช่วงสิ้นสุด' };
  const iso = (y, m, d) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
  const [y, m = 1, d = 1] = from.split('-').map(Number);
  const periods = [];
  for (let i = 0; i <= MAX[mode]; i++) {
    let p;
    if (mode === 'day') {
      const k = iso(y, m - 1, d + i);
      p = { key: k, from: k, to: k };
    } else if (mode === 'month') {
      const first = iso(y, m - 1 + i, 1);
      p = { key: first.slice(0, 7), from: first, to: iso(y, m + i, 0) };
    } else {
      // ปีงบประมาณ ค.ศ. เช่น 2026 = ต.ค. 2025 - ก.ย. 2026
      p = { key: `FY${y + i}`, from: `${y + i - 1}-10-01`, to: `${y + i}-09-30` };
    }
    if ((mode === 'year' ? String(y + i) : p.key) > to) return { periods };
    periods.push(p);
  }
  return { error: `เลือกช่วงได้ไม่เกิน ${MAX[mode]} ${UNIT[mode]}` };
}

module.exports = function setupOr(app, { auth, audit, db, getConfig, getStore, saveStore, diffStaff, keyText, rangeText, isKey, actionName }) {
  Object.assign(actionName, {
    or_staff_save: 'บันทึกจำนวนเจ้าหน้าที่ ผ่าตัด',
    or_staff_clear: 'เคลียร์จำนวนเจ้าหน้าที่ ผ่าตัด',
    or_formula_save: 'แก้ไขสูตร ผ่าตัด',
  });
  function store() {
    const s = getStore();
    s.staff.or = s.staff.or || {}; // { key: { nurse } }
    s.orFormula = { ...DEFAULT_FORMULA, ...(s.orFormula || {}) };
    return s;
  }

  // mode=day|month|year เหมือน ER แต่ไม่แยกเวร
  app.get('/api/or', auth, async (req, res) => {
    const { mode, from } = req.query;
    const to = req.query.to || from;
    const { error, periods } = buildPeriods(mode, from, to);
    if (error) return res.status(400).json({ error });
    try {
      const s = store();
      const rows = await db.query(getConfig(), SQL, [periods[0].from, periods[periods.length - 1].to]);
      // noTime = รายที่ไม่มีเวลาเข้า/ออกห้อง หรือเวลาไม่ถูกต้อง (จัดประเภทไม่ได้)
      const result = periods.map((p) => ({ ...p, types: [0, 0, 0, 0, 0], mins: [0, 0, 0, 0, 0], noTime: 0, pending: 0, staff: s.staff.or[p.key] || {} }));
      for (const r of rows) {
        const d = String(r.vstdate).slice(0, 10);
        const p = result.find((x) => d >= x.from && d <= x.to);
        if (!p) continue;
        const n = Number(r.cnt) || 0;
        if (Number(r.pending)) { p.pending += n; continue; }
        const min = minutesOf(r);
        if (min == null) p.noTime += n;
        else { const t = typeOfMinutes(min) - 1; p.types[t] += n; p.mins[t] += min * n; } // mins = นาทีรวมจริง (เข้าห้อง-ออกห้อง ตัดที่ 16:30)
      }
      res.json({ mode, from, to, periods: result, formula: s.orFormula });
    } catch (e) {
      res.status(500).json({ error: 'ดึงข้อมูลไม่สำเร็จ: ' + (e.message || e) });
    }
  });

  app.post('/api/or/staff', auth, (req, res) => {
    const items = ((req.body && req.body.items) || []).filter((it) => isKey(it && it.key));
    const s = store();
    const changes = [];
    for (const it of items) {
      const now = it.staff || {};
      changes.push(...diffStaff({ [it.key]: s.staff.or[it.key] }, { [it.key]: now }, FIELD, keyText));
      s.staff.or[it.key] = now;
    }
    saveStore(s);
    if (changes.length) audit(req, 'or_staff_save', rangeText(items.map((it) => it.key)), changes);
    res.json({ ok: true });
  });

  // เคลียร์จำนวนเจ้าหน้าที่ของช่วงที่เลือก (บันทึกค่าเดิมไว้ใน log)
  app.post('/api/or/staff/clear', auth, (req, res) => {
    const keys = ((req.body && req.body.keys) || []).filter(isKey);
    if (!keys.length) return res.status(400).json({ error: 'วันที่ไม่ถูกต้อง' });
    const s = store();
    const changes = [];
    for (const k of keys) {
      changes.push(...diffStaff({ [k]: s.staff.or[k] }, {}, FIELD, keyText));
      delete s.staff.or[k];
    }
    saveStore(s);
    audit(req, 'or_staff_clear', rangeText(keys), changes);
    res.json({ ok: true });
  });

  app.get('/api/or/formula', auth, (req, res) => res.json(store().orFormula));
  app.post('/api/or/formula', auth, (req, res) => {
    const s = store();
    const b = req.body || {};
    const num = (v, d) => (isFinite(parseFloat(v)) ? parseFloat(v) : d);
    const old = s.orFormula;
    s.orFormula = {
      orWeights: old.orWeights.map((w, i) => num((b.orWeights || [])[i], w)),
      orHours: num(b.orHours, old.orHours),
    };
    saveStore(s);
    const NAME = { orWeights: 'ชม.ต่อราย ประเภท 1-5', orHours: 'ชั่วโมงทำงานในเวร' };
    const changes = Object.keys(NAME)
      .filter((k) => String(old[k]) !== String(s.orFormula[k]))
      .map((k) => ({ item: 'สูตร ผ่าตัด', field: NAME[k], from: String(old[k]), to: String(s.orFormula[k]) }));
    if (changes.length) audit(req, 'or_formula_save', '', changes);
    res.json(s.orFormula);
  });

  // ---------- รายชื่อที่เวลาเข้า/ออกห้องผ่าตัดไม่ครบ และบันทึกเวลาลง HOSxP (เฉพาะช่องที่ว่าง) ----------
  actionName.or_time_save = 'บันทึกเวลาเข้า/ออกห้องผ่าตัด (HOSxP)';

  app.get('/api/or/notime', auth, async (req, res) => {
    const { mode, from } = req.query;
    const to = req.query.to || from;
    const { error, periods } = buildPeriods(mode, from, to);
    if (error) return res.status(400).json({ error });
    try {
      const rows = await db.query(getConfig(), NOTIME_SQL, [periods[0].from, periods[periods.length - 1].to]);
      res.json(rows.map((r) => ({
        id: r.id,
        date: ymd(r.vstdate),
        hn: r.hn || '',
        name: [r.pname, r.fname].filter(Boolean).join('') + (r.lname ? ' ' + r.lname : ''),
        room: r.room_name || '',
        operation: r.operation_name || '',
        enterDate: r.ed ? ymd(r.ed) : '',
        enterTime: r.et ? String(r.et).slice(0, 5) : '',
        leaveDate: r.ld ? ymd(r.ld) : '',
        leaveTime: r.lt ? String(r.lt).slice(0, 5) : '',
        begin: dtText(r.b),
        end: dtText(r.e),
      })));
    } catch (e) {
      res.status(500).json({ error: 'ดึงรายชื่อไม่สำเร็จ: ' + (e.message || e) });
    }
  });

  // body: { id, enterDate, enterTime, leaveDate, leaveTime } เขียนเฉพาะช่องที่ใน HOSxP ยังว่าง (COALESCE) ไม่ทับค่าเดิม
  app.post('/api/or/notime', auth, async (req, res) => {
    const b = req.body || {};
    const id = parseInt(b.id, 10);
    const isD = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
    const isT = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s || '');
    const inp = {
      ed: isD(b.enterDate) ? b.enterDate : null,
      et: isT(b.enterTime) ? b.enterTime + ':00' : null,
      ld: isD(b.leaveDate) ? b.leaveDate : null,
      lt: isT(b.leaveTime) ? b.leaveTime + ':00' : null,
    };
    if (!id) return res.status(400).json({ error: 'รายการไม่ถูกต้อง' });
    if ((b.enterDate && !inp.ed) || (b.enterTime && !inp.et) || (b.leaveDate && !inp.ld) || (b.leaveTime && !inp.lt)) {
      return res.status(400).json({ error: 'วันที่หรือเวลาไม่ถูกต้อง' });
    }
    const cfg = getConfig();
    try {
      const [cur] = await db.query(cfg, `SELECT hn, status_id, enter_date AS ed, enter_time AS et, leave_date AS ld, leave_time AS lt FROM operation_list WHERE operation_id = ?`, [id]);
      if (!cur) return res.status(404).json({ error: 'ไม่พบรายการผ่าตัดนี้' });
      if (Number(cur.status_id) === 9) return res.status(400).json({ error: 'รายการนี้ถูกยกเลิกแล้ว' });
      const old = { ed: cur.ed ? ymd(cur.ed) : null, et: cur.et ? String(cur.et).slice(0, 8) : null, ld: cur.ld ? ymd(cur.ld) : null, lt: cur.lt ? String(cur.lt).slice(0, 8) : null };
      // ค่าหลังบันทึก = ค่าเดิม ถ้าว่างใช้ค่าที่กรอก
      const fin = { ed: old.ed || inp.ed, et: old.et || inp.et, ld: old.ld || inp.ld, lt: old.lt || inp.lt };
      const fill = Object.keys(fin).filter((k) => !old[k] && inp[k]);
      if (!fill.length) return res.status(400).json({ error: 'ไม่มีช่องว่างที่ต้องบันทึก (บันทึกได้เฉพาะช่องที่ยังว่างใน HOSxP)' });
      if ((fill.includes('et') && !fin.ed) || (fill.includes('lt') && !(fin.ld || fin.ed))) {
        return res.status(400).json({ error: 'กรุณากรอกวันที่คู่กับเวลา' });
      }
      if (fin.ed && fin.et && fin.lt) {
        const s = toMs(`${fin.ed}T${fin.et}`);
        const e = toMs(`${fin.ld || fin.ed}T${fin.lt}`);
        if (e < s) return res.status(400).json({ error: 'เวลาออกห้องต้องไม่ก่อนเวลาเข้าห้อง' });
        if (e - s > 24 * 3600e3) return res.status(400).json({ error: 'ช่วงเข้า-ออกห้องเกิน 24 ชั่วโมง กรุณาตรวจวันที่' });
      }
      await db.query(cfg, `UPDATE operation_list SET enter_date = COALESCE(enter_date, ?), enter_time = COALESCE(enter_time, ?),
        leave_date = COALESCE(leave_date, ?), leave_time = COALESCE(leave_time, ?), update_datetime = CURRENT_TIMESTAMP
        WHERE operation_id = ?`, [inp.ed, inp.et, inp.ld, inp.lt, id]);
      const NAME = { ed: 'วันที่เข้าห้อง', et: 'เวลาเข้าห้อง', ld: 'วันที่ออกห้อง', lt: 'เวลาออกห้อง' };
      audit(req, 'or_time_save', `HN ${cur.hn || '-'} (operation_id ${id})`,
        fill.map((k) => ({ item: `HN ${cur.hn || '-'}`, field: NAME[k], from: '-', to: k.endsWith('t') ? inp[k].slice(0, 5) : inp[k] })));
      res.json({ ok: true, filled: fill.length });
    } catch (e) {
      res.status(500).json({ error: 'บันทึกลง HOSxP ไม่สำเร็จ: ' + (e.message || e) });
    }
  });
};

const pad2 = (n) => String(n).padStart(2, '0');
// วันเวลาแบบเวลาเครื่อง 'YYYY-MM-DD HH:MM' (ใช้แสดงเวลาเริ่ม/สิ้นสุดผ่าตัดอ้างอิง)
function dtText(v) {
  const ms = toMs(v);
  if (!isFinite(ms)) return '';
  const d = new Date(ms);
  return `${ymd(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// รายที่ผ่าตัดแล้ว (ไม่ยกเลิก ไม่รอผ่าตัด) แต่เวลาเข้า/ออกห้องไม่ครบ หรือออกก่อนเข้า
const NOTIME_SQL = `
  SELECT o.* FROM (
    SELECT l.operation_id AS id,
           COALESCE(l.enter_date, CAST(d.b AS DATE), CAST(d.inc AS DATE), l.doctor_incision_date, l.operation_date) AS vstdate,
           l.hn, p.pname, p.fname, p.lname, r.room_name, l.operation_name,
           l.enter_date AS ed, l.enter_time AS et, l.leave_date AS ld, l.leave_time AS lt, d.b AS b, d.e AS e
    FROM operation_list l
    LEFT JOIN (SELECT operation_id, MIN(begin_datetime) AS b, MAX(end_datetime) AS e, MIN(incision_datetime) AS inc
               FROM operation_detail GROUP BY operation_id) d ON d.operation_id = l.operation_id
    LEFT JOIN patient p ON p.hn = l.hn
    LEFT JOIN operation_room r ON r.room_id = l.room_id
    WHERE (l.status_id IS NULL OR l.status_id <> 9)
      AND l.operation_time_type_id = 1 -- เฉพาะเวร "ในเวลา" (operation_time_type: 1 ในเวลา, 2 นอกเวลา)
      AND (l.status_id IN (2, 3, 4) OR l.enter_date IS NOT NULL OR d.inc IS NOT NULL OR l.doctor_incision_time IS NOT NULL)
      AND (l.enter_date IS NULL OR l.enter_time IS NULL OR l.leave_time IS NULL
           OR COALESCE(l.leave_date, l.enter_date) < l.enter_date
           OR (COALESCE(l.leave_date, l.enter_date) = l.enter_date AND l.leave_time < l.enter_time))
  ) o
  WHERE o.vstdate BETWEEN ? AND ?
  ORDER BY o.vstdate, o.id`;
