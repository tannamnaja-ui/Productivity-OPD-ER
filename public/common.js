// ฟังก์ชันใช้ร่วมกันทุกหน้า
async function api(url, opts = {}) {
  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (res.status === 401 && !opts.noRedirect) { location.href = '/'; throw new Error('unauthorized'); }
  if (!res.ok) throw new Error(data.error || 'เกิดข้อผิดพลาด');
  return data;
}

function showMsg(el, text, ok) {
  el.textContent = text;
  el.className = 'msg show ' + (ok ? 'ok' : 'err');
}

const n0 = (v) => { const x = parseFloat(v); return isFinite(x) ? x : 0; };
// ช่องจำนวนเจ้าหน้าที่: รับทศนิยมได้ไม่เกิน 2 ตำแหน่ง (เช่น ลาครึ่งวัน = 0.5) คืนค่าตัวเลข หรือ '' ถ้าว่าง
function staffValue(el) {
  let v = el.value.replace(/[^0-9.]/g, '');
  const i = v.indexOf('.');
  if (i >= 0) v = v.slice(0, i + 1) + v.slice(i + 1).replace(/\./g, '').slice(0, 2);
  if (el.value !== v) el.value = v;
  return v === '' || v === '.' ? '' : parseFloat(v);
}
const fmt = (v, d = 2) => Number(v).toLocaleString('th-TH', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtInt = (v) => Number(v).toLocaleString('th-TH');

// แสดง productivity พร้อมสี: < 90 ต่ำ, 90-110 เหมาะสม, > 110 สูง
// withLabel = true จะแสดงผลสรุปเกณฑ์ต่อท้าย เช่น "134.81 สูงกว่าเกณฑ์"
function prodBadge(v, withLabel = false) {
  if (v == null || !isFinite(v)) return '<span class="prod na">-</span>';
  const cls = v < 90 ? 'low' : v > 110 ? 'high' : 'ok';
  const label = { low: 'ต่ำกว่าเกณฑ์', ok: 'เหมาะสม', high: 'สูงกว่าเกณฑ์' }[cls];
  return `<span class="prod ${cls}">${fmt(v)}${withLabel ? ` <span class="prod-label">${label}</span>` : ''}</span>`;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const TH_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
function thDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return `${d} ${TH_MONTHS[m - 1]} ${y + 543}`;
}
function thMonth(s) {
  const [y, m] = s.split('-').map(Number);
  return `${TH_MONTHS[m - 1]} ${y + 543}`;
}

async function initTopbar() {
  try {
    const me = await api('/api/me');
    document.getElementById('userName').textContent = me.name;
  } catch {}
  document.getElementById('logoutBtn').onclick = async () => {
    await api('/api/logout', { method: 'POST', noRedirect: true }).catch(() => {});
    location.href = '/';
  };
}

// หน้าต่างตั้งค่าสูตร (ใช้ใน OPD และ ER)
const ER_CASE_KEYS = ['cpr', 'refer', 'ems', 'observe'];
const ER_STAFF_KEYS = ['rn', 'emt', 'staff']; // staff = PN
function setupFormulaModal(onSaved) {
  const modal = document.getElementById('formulaModal');
  const f = (id) => document.getElementById(id);
  document.getElementById('formulaBtn').onclick = async () => {
    const fm = await api('/api/formula');
    f('fOpd').value = fm.opdStandard;
    f('fHours').value = fm.hoursPerShift;
    fm.erWeights.forEach((w, i) => (f('fW' + (i + 1)).value = w));
    ER_CASE_KEYS.forEach((k) => (f('fC' + k).value = (fm.erCaseW || {})[k] ?? 0));
    ER_STAFF_KEYS.forEach((k) => {
      f('fH' + k).value = (fm.erStaffHours || {})[k] ?? 0;
      f('fS' + k).checked = (fm.erStaffSet || []).includes(k);
    });
    modal.classList.add('show');
  };
  f('fCancel').onclick = () => modal.classList.remove('show');
  f('fSave').onclick = async () => {
    const fm = await api('/api/formula', {
      method: 'POST',
      body: {
        opdStandard: f('fOpd').value,
        hoursPerShift: f('fHours').value,
        erWeights: [1, 2, 3, 4, 5].map((i) => f('fW' + i).value),
        erCaseW: Object.fromEntries(ER_CASE_KEYS.map((k) => [k, f('fC' + k).value])),
        erStaffHours: Object.fromEntries(ER_STAFF_KEYS.map((k) => [k, f('fH' + k).value])),
        erStaffSet: ER_STAFF_KEYS.filter((k) => f('fS' + k).checked),
      },
    });
    modal.classList.remove('show');
    onSaved(fm);
  };
}

// scope = 'opd' | 'er' : แสดงเฉพาะการตั้งค่าที่เกี่ยวกับหน้านั้น
const formulaModalHtml = (scope) => `
<div class="modal" id="formulaModal">
  <div class="box">
    <h3>ตั้งค่าสูตร Productivity ${scope === 'opd' ? 'OPD' : 'ER'}</h3>
    <div ${scope === 'opd' ? '' : 'hidden'}>
    <label>ค่ามาตรฐาน OPD (ชม./ราย)</label>
    <input id="fOpd" type="number" step="0.01">
    </div>
    <div ${scope === 'opd' ? '' : 'hidden'}>
    <label>ชั่วโมงทำงานต่อคน (ชม.)</label>
    <input id="fHours" type="number" step="0.5">
    </div>
    <div ${scope === 'er' ? '' : 'hidden'}>
    <label>ชั่วโมงทำงานต่อคน แยกตามเจ้าหน้าที่ (ชม.)</label>
    <div class="row">
      <div><small>RN/Paramedic</small><input id="fHrn" type="number" step="0.01" min="0"></div>
      <div><small>EMT</small><input id="fHemt" type="number" step="0.01" min="0"></div>
      <div><small>PN</small><input id="fHstaff" type="number" step="0.01" min="0"></div>
    </div>
    <label>ค่าน้ำหนักประเภทผู้ป่วย ER (ชม./ราย)</label>
    <div class="row">
      <div><small>1 Resus.</small><input id="fW1" type="number" step="0.01"></div>
      <div><small>2 Emerg.</small><input id="fW2" type="number" step="0.01"></div>
      <div><small>3 Urgent</small><input id="fW3" type="number" step="0.01"></div>
      <div><small>4 Semi</small><input id="fW4" type="number" step="0.01"></div>
      <div><small>5 Non</small><input id="fW5" type="number" step="0.01"></div>
    </div>
    <div class="row" style="margin-top:6px">
      <div><small>CPR</small><input id="fCcpr" type="number" step="0.01" min="0"></div>
      <div><small>Refer</small><input id="fCrefer" type="number" step="0.01" min="0"></div>
      <div><small>EMS</small><input id="fCems" type="number" step="0.01" min="0"></div>
      <div><small>Observe</small><input id="fCobserve" type="number" step="0.01" min="0"></div>
      <div></div>
    </div>
    <label>จำนวนเจ้าหน้าที่ (B) ของ ER คิดจาก <small style="font-weight:400">(เลือกได้หลายประเภท)</small></label>
    <div class="chkrow" style="display:flex;gap:22px;padding:6px 2px">
      <label style="display:flex;align-items:center;gap:6px;margin:0;font-weight:400"><input type="checkbox" id="fSrn" style="width:auto;margin:0"> RN/Paramedic</label>
      <label style="display:flex;align-items:center;gap:6px;margin:0;font-weight:400"><input type="checkbox" id="fSemt" style="width:auto;margin:0"> EMT</label>
      <label style="display:flex;align-items:center;gap:6px;margin:0;font-weight:400"><input type="checkbox" id="fSstaff" style="width:auto;margin:0"> PN</label>
    </div>
    </div>
    <div class="actions">
      <button class="btn secondary" id="fCancel">ยกเลิก</button>
      <button class="btn" id="fSave">บันทึกสูตร</button>
    </div>
  </div>
</div>`;
