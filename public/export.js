// Export Excel: แปลงตารางใบพิมพ์ (#printArea) เป็นไฟล์ .xlsx ให้หน้าตาเหมือนใบพิมพ์
// ใช้ ExcelJS ที่เก็บไว้ใน vendor/ (ไม่ต้องใช้อินเทอร์เน็ต) และโหลดเมื่อกดปุ่มเท่านั้น
let excelJsLoading = null;
function loadExcelJS() {
  if (window.ExcelJS) return Promise.resolve();
  if (!excelJsLoading) {
    excelJsLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/exceljs.min.js';
      s.onload = resolve;
      s.onerror = () => { excelJsLoading = null; reject(new Error('โหลดส่วนสร้างไฟล์ Excel ไม่สำเร็จ')); };
      document.head.appendChild(s);
    });
  }
  return excelJsLoading;
}

const XL_FONT = 'Tahoma';
// สีเกณฑ์ ใช้ค่าเดียวกับ .pv / .pg ใน style.css
const XL_GRADE = {
  low: { font: 'FFB45309', tag: 'FF92400E', fill: 'FFFEF3C7' },
  ok: { font: 'FF15803D', tag: 'FF166534', fill: 'FFDCFCE7' },
  high: { font: 'FFB91C1C', tag: 'FF991B1B', fill: 'FFFEE2E2' },
};
const xlFill = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const gradeOf = (el) => (el ? ['low', 'ok', 'high'].find((g) => el.classList.contains(g)) : null);

// ข้อความในช่อง: <br> = ขึ้นบรรทัดใหม่ ช่องว่างอื่นยุบเหลือช่องเดียว
function cellText(el) {
  const c = el.cloneNode(true);
  c.querySelectorAll('br').forEach((b) => b.replaceWith('\u0001'));
  return c.textContent.replace(/\s+/g, ' ').replace(/ ?\u0001 ?/g, '\n').trim();
}
// ความกว้างที่เห็นจริง (ไม่นับสระบน/ล่างและวรรณยุกต์ไทย)
const visLen = (s) => s.replace(/[ัิ-ฺ็-๎]/g, '').length;
const toNumber = (t) => (/^-?\d[\d,]*(\.\d+)?$/.test(t) ? Number(t.replace(/,/g, '')) : null);

async function buildWorkbook(area, sheetName) {
  await loadExcelJS();
  const table = area.querySelector('table');
  const rows = [...table.rows];
  const cols = [...table.querySelectorAll('col')];
  const nCol = cols.length;

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName, {
    pageSetup: {
      paperSize: 9, orientation: table.dataset.orient || 'portrait', // ผ่าตัดใช้ data-orient="landscape" fitToPage: true, fitToWidth: 1, fitToHeight: 0, horizontalCentered: true,
      margins: { left: 0.39, right: 0.39, top: 0.39, bottom: 0.39, header: 0.2, footer: 0.2 },
    },
    views: [{ showGridLines: false }],
  });
  ws.pageSetup.printTitlesRow = `1:${table.tHead.rows.length}`; // พิมพ์หัวตารางซ้ำทุกหน้า

  // ความกว้างคอลัมน์ตามสัดส่วนใบพิมพ์
  const pct = cols.map((c) => parseFloat(c.style.width) || 0);
  const free = pct.filter((p) => !p).length;
  const rest = 100 - pct.reduce((a, b) => a + b, 0);
  const widths = pct.map((p) => (p || rest / free) * 1.08);
  // ขยายคอลัมน์ที่ตัวเลขยาวกว่าช่อง ไม่ให้ Excel แสดงเป็น #### (ตัวเลขตัดบรรทัดไม่ได้)
  {
    const used = new Set();
    rows.forEach((tr, y) => {
      let x = 0;
      for (const td of tr.cells) {
        while (used.has(`${y},${x}`)) x++;
        for (let i = 0; i < td.rowSpan; i++) for (let j = 0; j < td.colSpan; j++) used.add(`${y + i},${x + j}`);
        const t = cellText(td);
        if (td.tagName === 'TD' && td.colSpan === 1 && !td.classList.contains('l') && (toNumber(t) != null || td.querySelector('.pv'))) {
          widths[x] = Math.max(widths[x], visLen(t) * 1.2 + 1.5);
        }
        x += td.colSpan;
      }
    });
  }
  widths.forEach((w, i) => (ws.getColumn(i + 1).width = w));

  const taken = new Set(); // ช่องที่ถูก rowspan/colspan จองไว้แล้ว
  const heights = rows.map(() => 18);
  const tall = []; // ช่องที่กินหลายแถว ปรับความสูงภายหลัง
  const last = rows.length;

  rows.forEach((tr, ri) => {
    const r = ri + 1;
    let c = 1;
    for (const td of tr.cells) {
      while (taken.has(`${r},${c}`)) c++;
      const r2 = r + td.rowSpan - 1;
      const c2 = c + td.colSpan - 1;
      for (let y = r; y <= r2; y++) for (let x = c; x <= c2; x++) taken.add(`${y},${x}`);

      const isHead = td.tagName === 'TH';
      const left = td.classList.contains('l');
      const pv = td.querySelector('.pv');
      const pg = td.querySelector('.pg');
      const grade = gradeOf(pv || pg);
      const text = cellText(td);
      const cell = ws.getCell(r, c);
      const font = {
        name: XL_FONT,
        size: td.classList.contains('big') ? 12 : 10,
        bold: isHead || td.classList.contains('b') || tr.classList.contains('b') || !!grade,
      };

      if (pv) {
        // คะแนนเก็บเป็นตัวเลขจริง ข้อความเกณฑ์แสดงต่อท้ายด้วยรูปแบบตัวเลข
        cell.value = toNumber(cellText(pv));
        cell.numFmt = pg ? `#,##0.00" ${cellText(pg)}"` : '#,##0.00';
        font.color = { argb: XL_GRADE[grade].font };
      } else {
        const num = isHead || left ? null : toNumber(text);
        if (num == null) cell.value = text || null;
        else {
          cell.value = num;
          const dec = (text.split('.')[1] || '').length;
          cell.numFmt = dec ? `#,##0.${'0'.repeat(dec)}` : '#,##0';
        }
        if (grade) font.color = { argb: XL_GRADE[grade].tag };
      }
      cell.font = font;
      cell.alignment = {
        vertical: 'middle', wrapText: true,
        horizontal: left ? 'left' : td.classList.contains('r') ? 'right' : 'center',
        indent: left || td.classList.contains('r') ? 1 : 0,
      };

      // เส้นตารางทุกช่อง กรอบนอกและเส้นคั่นระหว่างช่วง (ER) หนากว่า
      const fill = td.classList.contains('shade') ? 'FFD9D9D9' : pv && pg ? XL_GRADE[grade].fill : null;
      for (let y = r; y <= r2; y++) {
        for (let x = c; x <= c2; x++) {
          const k = ws.getCell(y, x);
          const line = (thick) => ({ style: thick ? 'medium' : 'thin', color: { argb: 'FF000000' } });
          k.border = {
            top: line(y === 1 || (y === r && tr.classList.contains('pstart'))),
            bottom: line(y === last),
            left: line(x === 1),
            right: line(x === nCol),
          };
          if (fill) k.fill = xlFill(fill);
        }
      }
      if (r2 > r || c2 > c) ws.mergeCells(r, c, r2, c2);

      // ประมาณจำนวนบรรทัดเพื่อกำหนดความสูงแถว
      const w = widths.slice(c - 1, c2).reduce((a, b) => a + b, 0) - 1;
      const shown = pv && pg ? `${cellText(pv)} ${cellText(pg)}` : text;
      const lines = shown.split('\n').reduce((n, s) => n + Math.max(1, Math.ceil((visLen(s) * font.size) / 10 / w)), 0);
      const need = lines * (font.size + 5) + 3;
      if (r2 === r) heights[ri] = Math.max(heights[ri], need);
      else tall.push({ from: ri, to: r2 - 1, need });
      c = c2 + 1;
    }
  });
  tall.forEach(({ from, to, need }) => {
    const have = heights.slice(from, to + 1).reduce((a, b) => a + b, 0);
    if (need > have) for (let i = from; i <= to; i++) heights[i] += (need - have) / (to - from + 1);
  });
  heights.forEach((h, i) => (ws.getRow(i + 1).height = h));

  // ข้อความท้ายใบ: สูตร / ห้องฉุกเฉิน / คำอธิบายเกณฑ์
  let r = last + 1;
  const totalW = widths.reduce((a, b) => a + b, 0);
  area.querySelectorAll('.pnote').forEach((note) => {
    const tags = [...note.querySelectorAll('.pg')];
    if (tags.length) {
      const c0 = ws.getCell(r, 1);
      c0.value = 'เกณฑ์:';
      c0.font = { name: XL_FONT, size: 9 };
      c0.alignment = { horizontal: 'right', vertical: 'middle' };
      const span = (nCol - 1) / tags.length;
      tags.forEach((t, i) => {
        const a = 2 + Math.round(i * span);
        const b = 1 + Math.round((i + 1) * span);
        const g = XL_GRADE[gradeOf(t)];
        const k = ws.getCell(r, a);
        k.value = cellText(t);
        k.font = { name: XL_FONT, size: 9, bold: true, color: { argb: g.tag } };
        k.alignment = { horizontal: 'center', vertical: 'middle' };
        for (let x = a; x <= b; x++) ws.getCell(r, x).fill = xlFill(g.fill);
        if (b > a) ws.mergeCells(r, a, r, b);
      });
      ws.getRow(r).height = 18;
    } else {
      const k = ws.getCell(r, 1);
      k.value = cellText(note);
      k.font = { name: XL_FONT, size: 9 };
      k.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
      ws.mergeCells(r, 1, r, nCol);
      ws.getRow(r).height = Math.ceil((visLen(k.value) * 0.9) / totalW) * 14 + 4;
    }
    r++;
  });
  return wb;
}

async function exportExcel(area, sheetName, fileName) {
  const wb = await buildWorkbook(area, sheetName);
  const buf = await wb.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ผูกปุ่ม Export: build() สร้างใบพิมพ์ใน #printArea และคืน false ถ้ายังไม่มีข้อมูล
function setupExcelButton(btn, build, sheetName, fileName) {
  btn.onclick = async () => {
    if (build() === false) return alert('กรุณากดแสดงข้อมูลก่อน');
    btn.disabled = true;
    try {
      await exportExcel(document.getElementById('printArea'), sheetName, fileName());
    } catch (e) {
      alert('สร้างไฟล์ Excel ไม่สำเร็จ: ' + e.message);
    } finally {
      btn.disabled = false;
    }
  };
}
