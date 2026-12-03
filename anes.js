// API ของหน้าวิสัญญี (แยกจาก OPD / ER ทั้งหมด: สูตร ข้อมูลเจ้าหน้าที่ และการคำนวณของตัวเอง)
const DEFAULT_FORMULA = {
  anesWeights: [3.52, 5.33, 6.64, 7.12, 7.53], // ASA 1-5 (ชม./คน)
  anesHours: 7, // ชั่วโมงทำงานในเวร ต่อคน
};
const FIELD = { rn: 'RN' };
const SHIFT = { 1: 'เช้า', 2: 'บ่าย', 3: 'ดึก' }; // เช้า 08:00-15:59 บ่าย 16:00-23:59 ดึก 00:00-07:59
const isShift = (v) => Object.prototype.hasOwnProperty.call(SHIFT, String(v));

// นับรายการผ่าตัดที่มีบันทึกการให้ยาระงับความรู้สึก (operation_anes) ที่เวลาทำงาน = ในเวลา (operation_time_type_id = 1) ไม่นับที่ยกเลิก (status_id = 9)
// วันที่และเวรใช้เวลาเริ่มให้ยาระงับความรู้สึก ถ้าไม่มีใช้เวลาเข้าห้องผ่าตัด และเวลานัดผ่าตัดตามลำดับ (shift 0 = ไม่มีเวลา)
// ประเภท 1-5 ใช้ ASA (สภาพผู้ป่วยก่อนระงับความรู้สึก) ในใบผ่าตัด: 1/1E = 1 ... 5/5E = 5 ถ้าไม่มีใช้ ASA ในบันทึกวิสัญญี
const SQL = `
  SELECT t.vstdate, t.shift, t.asa, COUNT(*) AS cnt
  FROM (
  SELECT o.vstdate, o.asa,
         CASE WHEN o.vsttime IS NULL THEN 0
              WHEN o.vsttime >= '08:00:00' AND o.vsttime < '16:00:00' THEN 1
              WHEN o.vsttime >= '16:00:00' THEN 2
              ELSE 3 END AS shift
  FROM (
    SELECT COALESCE(n.begin_date, CAST(n.begin_date_time AS DATE), l.enter_date, l.operation_date) AS vstdate,
           COALESCE(n.begin_time, CAST(n.begin_date_time AS TIME), l.enter_time, l.operation_time) AS vsttime,
           COALESCE(p.operation_anes_physical_status_name, a.name) AS asa
    FROM operation_list l
    LEFT JOIN (SELECT operation_id, MIN(anes_id) AS anes_id FROM operation_anes GROUP BY operation_id) f
           ON f.operation_id = l.operation_id
    LEFT JOIN operation_anes n ON n.anes_id = f.anes_id
    LEFT JOIN operation_anes_detail d ON d.operation_id = l.operation_id
    LEFT JOIN operation_anes_asa a ON a.asa_id = d.asa_id
    LEFT JOIN operation_anes_physical_status p
           ON p.operation_anes_physical_status_id = l.operation_anes_physical_status_id
    WHERE (l.status_id IS NULL OR l.status_id <> 9)
      AND n.operation_time_type_id = 1 -- เวลาทำงาน "ในเวลา" ในบันทึกการให้ยาระงับความรู้สึก
  ) o
  WHERE o.vstdate BETWEEN ? AND ?
  ) t
  GROUP BY t.vstdate, t.shift, t.asa`;

// แปลงชื่อ ASA เช่น "3", "3E", "3 - มีพยาธิสภาพ..." เป็นเลข 1-5 (ผ่าตัดฉุกเฉิน E นับรวมในระดับเดียวกัน)
function asaNo(name) {
  const m = /^\s*(?:ASA\s*)?([1-5])(?![0-9])/i.exec(name || '');
  return m ? Number(m[1]) : 0;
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

module.exports = function setupAnes(app, { auth, audit, db, getConfig, getStore, saveStore, diffStaff, keyText, rangeText, isKey, actionName }) {
  Object.assign(actionName, {
    anes_staff_save: 'บันทึกจำนวนเจ้าหน้าที่ วิสัญญี',
    anes_staff_clear: 'เคลียร์จำนวนเจ้าหน้าที่ วิสัญญี',
    anes_formula_save: 'แก้ไขสูตร วิสัญญี',
  });
  function store() {
    const s = getStore();
    s.staff.anes = s.staff.anes || {}; // { key: { เวร: { rn } } }
    s.anesFormula = { ...DEFAULT_FORMULA, ...(s.anesFormula || {}) };
    return s;
  }

  // mode=day|month|year, shift=1|2|3 (เวรที่เลือก)
  app.get('/api/anes', auth, async (req, res) => {
    const { mode, from } = req.query;
    const to = req.query.to || from;
    const shift = String(req.query.shift || '1');
    if (!isShift(shift)) return res.status(400).json({ error: 'เวรไม่ถูกต้อง' });
    const { error, periods } = buildPeriods(mode, from, to);
    if (error) return res.status(400).json({ error });
    try {
      const s = store();
      const rows = await db.query(getConfig(), SQL, [periods[0].from, periods[periods.length - 1].to]);
      // noAsa = รายที่ไม่ได้ระบุ ASA 1-5
      const result = periods.map((p) => ({ ...p, types: [0, 0, 0, 0, 0], noAsa: 0, staff: (s.staff.anes[p.key] || {})[shift] || {} }));
      let noTime = 0; // รายที่ไม่มีเวลา ระบุเวรไม่ได้
      for (const r of rows) {
        const d = String(r.vstdate).slice(0, 10);
        const p = result.find((x) => d >= x.from && d <= x.to);
        if (!p) continue;
        const n = Number(r.cnt) || 0;
        if (Number(r.shift) === 0) { noTime += n; continue; }
        if (String(r.shift) !== shift) continue;
        const t = asaNo(r.asa);
        if (t) p.types[t - 1] += n;
        else p.noAsa += n;
      }
      res.json({ mode, from, to, shift, noTime, periods: result, formula: s.anesFormula });
    } catch (e) {
      res.status(500).json({ error: 'ดึงข้อมูลไม่สำเร็จ: ' + (e.message || e) });
    }
  });

  const shiftText = (k, shift) => `${keyText(k)} เวร${SHIFT[shift]}`;

  app.post('/api/anes/staff', auth, (req, res) => {
    const shift = String((req.body && req.body.shift) || '');
    if (!isShift(shift)) return res.status(400).json({ error: 'เวรไม่ถูกต้อง' });
    const items = ((req.body && req.body.items) || []).filter((it) => isKey(it && it.key));
    const s = store();
    const changes = [];
    for (const it of items) {
      const now = it.staff || {};
      const day = (s.staff.anes[it.key] = s.staff.anes[it.key] || {});
      changes.push(...diffStaff({ [it.key]: day[shift] }, { [it.key]: now }, FIELD, (k) => shiftText(k, shift)));
      day[shift] = now;
    }
    saveStore(s);
    if (changes.length) audit(req, 'anes_staff_save', `${rangeText(items.map((it) => it.key))} เวร${SHIFT[shift]}`, changes);
    res.json({ ok: true });
  });

  // เคลียร์จำนวนเจ้าหน้าที่ของช่วงและเวรที่เลือก (บันทึกค่าเดิมไว้ใน log)
  app.post('/api/anes/staff/clear', auth, (req, res) => {
    const shift = String((req.body && req.body.shift) || '');
    if (!isShift(shift)) return res.status(400).json({ error: 'เวรไม่ถูกต้อง' });
    const keys = ((req.body && req.body.keys) || []).filter(isKey);
    if (!keys.length) return res.status(400).json({ error: 'วันที่ไม่ถูกต้อง' });
    const s = store();
    const changes = [];
    for (const k of keys) {
      const day = s.staff.anes[k];
      if (!day) continue;
      changes.push(...diffStaff({ [k]: day[shift] }, {}, FIELD, (x) => shiftText(x, shift)));
      delete day[shift];
    }
    saveStore(s);
    audit(req, 'anes_staff_clear', `${rangeText(keys)} เวร${SHIFT[shift]}`, changes);
    res.json({ ok: true });
  });

  app.get('/api/anes/formula', auth, (req, res) => res.json(store().anesFormula));
  app.post('/api/anes/formula', auth, (req, res) => {
    const s = store();
    const b = req.body || {};
    const num = (v, d) => (isFinite(parseFloat(v)) ? parseFloat(v) : d);
    const old = s.anesFormula;
    s.anesFormula = {
      anesWeights: old.anesWeights.map((w, i) => num((b.anesWeights || [])[i], w)),
      anesHours: num(b.anesHours, old.anesHours),
    };
    saveStore(s);
    const NAME = { anesWeights: 'ชม.มาตรฐาน ASA 1-5', anesHours: 'ชั่วโมงทำงานในเวร' };
    const changes = Object.keys(NAME)
      .filter((k) => String(old[k]) !== String(s.anesFormula[k]))
      .map((k) => ({ item: 'สูตร วิสัญญี', field: NAME[k], from: String(old[k]), to: String(s.anesFormula[k]) }));
    if (changes.length) audit(req, 'anes_formula_save', '', changes);
    res.json(s.anesFormula);
  });
};
