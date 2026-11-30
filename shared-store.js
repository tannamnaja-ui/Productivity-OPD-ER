// เก็บค่าที่ตั้งไว้ (ห้องที่ไม่คิด, ห้องฉุกเฉิน, จำนวนเจ้าหน้าที่, สูตร) และ Log การแก้ไข ไว้ในฐานข้อมูล HOSxP
// เพื่อให้ทุกเครื่องที่ต่อฐานเดียวกันใช้ค่าร่วมกัน (ตารางแยกของโปรแกรมนี้ ไม่แตะตารางของ HOSxP)
//   productivity_oe_store : 1 แถวต่อ 1 ค่า เช่น 'opdNoProdRooms', 'formula', 'staff|opd|2026-11-25'
//   productivity_oe_log   : 1 แถวต่อ 1 รายการ log
const fs = require('fs');
const { AsyncLocalStorage } = require('async_hooks');

const T = 'productivity_oe_store';
const L = 'productivity_oe_log';

module.exports = function createSharedStore({ db, getConfig, storeFile, logFile }) {
  const als = new AsyncLocalStorage();
  let cache = {}; // ค่าล่าสุดที่อ่านจากฐาน
  let readyKey = null; // การเชื่อมต่อที่สร้างตาราง/ย้ายข้อมูลแล้ว
  let queue = Promise.resolve(); // คิวเขียนฐาน (ทำทีละรายการตามลำดับ)

  const q = (sql, p) => db.query(getConfig(), sql, p);
  const isPg = () => getConfig().type === 'postgresql';
  const cfgKey = (c) => JSON.stringify([c.type, c.host, c.port, c.database, c.user]);
  const enqueue = (fn) => {
    const p = queue.then(fn);
    queue = p.catch(() => {});
    return p;
  };

  // แปลง store เป็นแถว key/value: staff แยกแถวละหน่วยงาน+ช่วงเวลา เพื่อให้แต่ละเครื่องบันทึกคนละวันได้ไม่ทับกัน
  function flatten(s) {
    const out = {};
    for (const [k, v] of Object.entries(s || {})) {
      if (k === 'staff' && v && typeof v === 'object') {
        for (const [unit, m] of Object.entries(v)) {
          for (const [key, val] of Object.entries(m || {})) out[`staff|${unit}|${key}`] = JSON.stringify(val);
        }
      } else if (v !== undefined) out[k] = JSON.stringify(v);
    }
    return out;
  }
  function unflatten(rows) {
    const s = {};
    for (const r of rows) {
      let v;
      try { v = JSON.parse(r.sval); } catch { continue; }
      const p = String(r.skey).split('|');
      if (p[0] === 'staff' && p.length >= 3) {
        s.staff = s.staff || {};
        (s.staff[p[1]] = s.staff[p[1]] || {})[p.slice(2).join('|')] = v;
      } else s[p[0]] = v;
    }
    return s;
  }

  const upsertSql = () =>
    isPg()
      ? `INSERT INTO ${T} (skey, sval, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT (skey) DO UPDATE SET sval = EXCLUDED.sval, updated_at = CURRENT_TIMESTAMP`
      : `INSERT INTO ${T} (skey, sval, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON DUPLICATE KEY UPDATE sval = VALUES(sval), updated_at = CURRENT_TIMESTAMP`;

  async function insertLogLines(lines) {
    const entries = [];
    for (const l of lines) {
      try { const e = JSON.parse(l); entries.push([String(e.time || ''), l]); } catch {}
    }
    for (let i = 0; i < entries.length; i += 100) {
      const part = entries.slice(i, i + 100);
      await q(`INSERT INTO ${L} (ltime, entry) VALUES ${part.map(() => '(?, ?)').join(', ')}`, part.flat());
    }
  }

  // สร้างตาราง (ถ้ายังไม่มี) และย้ายข้อมูลเดิมจากไฟล์ในเครื่องขึ้นฐาน
  async function ensure() {
    const c = getConfig();
    if (!c.host) throw new Error('ยังไม่ได้ตั้งค่าการเชื่อมต่อฐานข้อมูล');
    const k = cfgKey(c);
    if (readyKey === k) return;
    if (c.type === 'postgresql') {
      await q(`CREATE TABLE IF NOT EXISTS ${T} (skey varchar(200) PRIMARY KEY, sval text, updated_at timestamp DEFAULT CURRENT_TIMESTAMP)`);
      await q(`CREATE TABLE IF NOT EXISTS ${L} (id bigserial PRIMARY KEY, ltime varchar(30), entry text)`);
    } else {
      await q(`CREATE TABLE IF NOT EXISTS ${T} (skey varchar(200) NOT NULL PRIMARY KEY, sval longtext, updated_at datetime DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await q(`CREATE TABLE IF NOT EXISTS ${L} (id bigint NOT NULL AUTO_INCREMENT PRIMARY KEY, ltime varchar(30), entry longtext, KEY ix_ltime (ltime)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    }
    // ค่าที่ตั้งไว้: ย้ายจากไฟล์ของเครื่องนี้ เฉพาะครั้งแรกที่ตารางยังว่าง (ถ้าในฐานมีค่าแล้ว ใช้ค่าในฐาน)
    const [{ n }] = await q(`SELECT COUNT(*) AS n FROM ${T}`);
    if (Number(n) === 0 && fs.existsSync(storeFile)) {
      let local = {};
      try { local = JSON.parse(fs.readFileSync(storeFile, 'utf8')); } catch {}
      for (const [key, val] of Object.entries(flatten(local))) await q(upsertSql(), [key, val]);
      try { fs.renameSync(storeFile, storeFile + '.moved-to-db'); } catch {}
    }
    // Log: ย้ายรายการในไฟล์ของเครื่องนี้ขึ้นฐาน (รวมรายการที่เขียนลงไฟล์ตอนต่อฐานไม่ได้)
    if (fs.existsSync(logFile)) {
      const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
      await insertLogLines(lines);
      const moved = logFile.replace(/\.log$/, '') + '.moved-to-db.log';
      try {
        fs.appendFileSync(moved, lines.map((l) => l + '\n').join(''), 'utf8');
        fs.unlinkSync(logFile);
      } catch {}
    }
    readyKey = k;
  }

  // อ่านค่าล่าสุดจากฐาน (เรียกก่อนทุก API ที่เข้าสู่ระบบแล้ว)
  async function sync() {
    await queue;
    await ensure();
    cache = unflatten(await q(`SELECT skey, sval FROM ${T}`));
  }

  const get = () => structuredClone(cache);

  // บันทึกเฉพาะค่าที่เปลี่ยน (ค่าที่เครื่องอื่นแก้ระหว่างนั้นจะไม่ถูกทับ)
  function save(s) {
    const a = flatten(cache);
    const b = flatten(s);
    const up = Object.keys(b).filter((k) => a[k] !== b[k]);
    const del = Object.keys(a).filter((k) => !(k in b));
    cache = structuredClone(s);
    const p = enqueue(async () => {
      await ensure();
      for (const k of up) await q(upsertSql(), [k, b[k]]);
      for (const k of del) await q(`DELETE FROM ${T} WHERE skey = ?`, [k]);
    });
    p.catch((e) => console.error('บันทึกค่าลงฐานไม่สำเร็จ', e.message));
    const ctx = als.getStore();
    if (ctx) ctx.writes.push(p);
    return p;
  }

  // Log: เขียนลงฐาน ถ้าต่อฐานไม่ได้ เขียนลงไฟล์ในเครื่องไว้ก่อน (ย้ายขึ้นฐานภายหลัง)
  function log(entry) {
    const line = JSON.stringify(entry);
    enqueue(async () => {
      await ensure();
      await insertLogLines([line]);
    }).catch((e) => {
      try { fs.appendFileSync(logFile, line + '\n', 'utf8'); } catch {}
      console.error('เขียน log ลงฐานไม่สำเร็จ (เก็บในไฟล์แทน)', e.message);
    });
  }

  // from/to = YYYY-MM-DD (เวลาไทย) คืนรายการใหม่สุดก่อน
  async function readLogs(from, to) {
    await queue;
    await ensure();
    const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
    const w = [];
    const p = [];
    if (isDate(from)) { w.push('ltime >= ?'); p.push(new Date(`${from}T00:00:00+07:00`).toISOString()); }
    if (isDate(to)) { w.push('ltime < ?'); p.push(new Date(new Date(`${to}T00:00:00+07:00`).getTime() + 864e5).toISOString()); }
    const rows = await q(`SELECT entry FROM ${L} ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY ltime DESC, id DESC LIMIT 20000`, p);
    const out = [];
    for (const r of rows) {
      try { out.push(JSON.parse(r.entry)); } catch {}
    }
    return out;
  }

  // ใช้กับ middleware: ให้คำตอบของ API รอจนบันทึกลงฐานเสร็จ ถ้าบันทึกไม่สำเร็จแจ้ง error
  function middleware(errMsg) {
    return (req, res, next) => {
      if (!req.session.user) return next();
      const ctx = { writes: [] };
      const json = res.json.bind(res);
      res.json = (body) => {
        if (!ctx.writes.length) return json(body);
        Promise.all(ctx.writes).then(
          () => json(body),
          (e) => res.status(500) && json({ error: 'บันทึกลงฐานข้อมูลไม่สำเร็จ: ' + errMsg(e) })
        );
        return res;
      };
      sync().then(
        () => als.run(ctx, next),
        (e) => res.status(500).json({ error: 'อ่านค่าที่ตั้งไว้จากฐานข้อมูลไม่สำเร็จ: ' + errMsg(e) })
      );
    };
  }

  return { get, save, log, readLogs, middleware };
};
