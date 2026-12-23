// SQL ที่ใช้ดึงข้อมูลจากฐานข้อมูล HOSxP (ใช้ได้ทั้ง MySQL และ PostgreSQL)
// หากโครงสร้างฐานข้อมูลของโรงพยาบาลต่างออกไป แก้ไขที่ไฟล์นี้ได้เลย

// เวร: ดึก 00:00-07:59 = 3, เช้า 08:00-15:59 = 1, บ่าย 16:00-23:59 = 2
const SHIFT_CASE = `
  CASE
    WHEN o.vsttime >= '08:00:00' AND o.vsttime < '16:00:00' THEN 1
    WHEN o.vsttime >= '16:00:00' THEN 2
    ELSE 3
  END`;

module.exports = {
  // ผู้ใช้งาน: officer_login_password_md5 เก็บเป็น MD5 (เทียบโดยแปลงรหัสที่กรอกเป็น MD5)
  login: `
    SELECT *
    FROM officer
    WHERE officer_login_name = ?`,

  // OPD: นับทุกจุดที่บันทึกข้อมูลผู้ป่วย (ovst_service_time) ห้องละ 1 ครั้งต่อ visit
  // visit ที่ไม่มีข้อมูลจุดที่บันทึก (เช่น ก่อน 14 พ.ย. 2569) นับจากห้องที่ส่ง (ovst.main_dep) แทน → src = 'main'
  // พารามิเตอร์: [from, to, from, to]
  opd: `
    SELECT x.depcode, k.department AS depname, x.src, COUNT(*) AS cnt
    FROM (
      SELECT o.vn AS vn, s.depcode AS depcode, 'point' AS src
      FROM ovst o
      INNER JOIN ovst_service_time s ON s.vn = o.vn
      WHERE o.vstdate BETWEEN ? AND ? AND s.depcode IS NOT NULL AND TRIM(s.depcode) <> ''
      GROUP BY o.vn, s.depcode
      UNION ALL
      SELECT o.vn, o.main_dep, 'main'
      FROM ovst o
      WHERE o.vstdate BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM ovst_service_time s
                        WHERE s.vn = o.vn AND s.depcode IS NOT NULL AND TRIM(s.depcode) <> '')
    ) x
    LEFT JOIN kskdepartment k ON k.depcode = x.depcode
    GROUP BY x.depcode, k.department, x.src`,

  // รายชื่อห้องตรวจ (ใช้เลือกห้องฉุกเฉิน) — server.js จะกรองเฉพาะห้องที่เปิดใช้งาน
  // จากคอลัมน์ department_active / active (ค่า 'Y') ถ้าตารางมีคอลัมน์นั้น
  departments: `
    SELECT *
    FROM kskdepartment
    ORDER BY depcode`,

  // ER แบบกำหนดห้องฉุกเฉิน: นับเฉพาะผู้ป่วยที่ ovst.main_dep อยู่ในห้องที่เลือก
  // roomCount = จำนวนห้อง (สร้าง ? ตามจำนวน) พารามิเตอร์: [from, to, ...rooms]
  // คืน 1 แถวต่อ visit พร้อมข้อมูลเคสพิเศษ (server.js นับรวมต่อวัน/เวร):
  //   cpr   = มีบันทึก CPR (er_cpr)                         → นับเป็นเคส CPR ไม่นับใน 5 ระดับ
  //   refer = มีใบส่งต่อ (referout) ที่ไม่ถูกยกเลิก          → นับทั้ง Refer และ 5 ระดับ
  //   ems   = มาโดย First responder / BLS / ILS / ALS (er_nursing_detail.visit_type 3-6) → นับทั้ง EMS และ 5 ระดับ
  // การสั่งสังเกตอาการ (opd_observe) ของ visit ห้องฉุกเฉิน: server.js คิดระยะเวลาส่ง → ออก (Observe = >= 6 ชม.)
  erObserve: (roomCount) => `
    SELECT b.vn AS vn, b.send_date AS send_date, b.send_time AS send_time, b.leave_date AS leave_date, b.leave_time AS leave_time
    FROM ovst o
    JOIN opd_observe b ON b.vn = o.vn
    WHERE o.vstdate BETWEEN ? AND ?
      AND o.main_dep IN (${Array(roomCount).fill('?').join(', ')})`,
  erByRooms: (roomCount) => `
    SELECT o.vn AS vn,
           o.vstdate AS vstdate,
           ${SHIFT_CASE} AS shift,
           MAX(e.er_emergency_type) AS etype,
           MAX(CASE WHEN EXISTS (SELECT 1 FROM er_cpr c WHERE c.vn = o.vn) THEN 1 ELSE 0 END) AS cpr,
           MAX(CASE WHEN EXISTS (SELECT 1 FROM referout r WHERE r.vn = o.vn AND COALESCE(r.cancel_status, 'N') <> 'Y') THEN 1 ELSE 0 END) AS refer,
           MAX(CASE WHEN EXISTS (SELECT 1 FROM er_nursing_detail n WHERE n.vn = o.vn AND n.visit_type IN ('3', '4', '5', '6')) THEN 1 ELSE 0 END) AS ems
    FROM ovst o
    LEFT JOIN er_regist e ON e.vn = o.vn
    WHERE o.vstdate BETWEEN ? AND ?
      AND o.main_dep IN (${Array(roomCount).fill('?').join(', ')})
    GROUP BY o.vn, o.vstdate, o.vsttime`,

  // ER (ยังไม่กำหนดห้อง): นับผู้ป่วยที่ลงทะเบียน er_regist ตามวัน เวร และประเภทผู้ป่วย (1-5)
  er: `
    SELECT t.vstdate, t.shift, t.etype, COUNT(*) AS cnt
    FROM (
      SELECT o.vstdate AS vstdate,
             ${SHIFT_CASE} AS shift,
             e.er_emergency_type AS etype
      FROM er_regist e
      INNER JOIN ovst o ON o.vn = e.vn
      WHERE o.vstdate BETWEEN ? AND ?
    ) t
    GROUP BY t.vstdate, t.shift, t.etype`,
};
