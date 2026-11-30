# Productivity OPD / ER

ระบบคำนวณ Productivity ของหน่วยงาน ผู้ป่วยนอก (OPD), ฉุกเฉิน (ER), วิสัญญี และผ่าตัด จากฐานข้อมูล HOSxP (PostgreSQL / MySQL)

## การใช้งาน

```
npm install
node server.js
```

เปิด http://localhost:6001 แล้วตั้งค่าการเชื่อมต่อฐานข้อมูล HOSxP และเข้าสู่ระบบด้วยบัญชี HOSxP

## หมายเหตุ

- การตั้งค่าการเชื่อมต่อเก็บที่ `data/config.json` ในเครื่อง (ไม่อยู่ใน repo)
- ค่าที่ตั้งไว้ (ห้องที่ไม่คิด Productivity, จำนวนเจ้าหน้าที่, สูตร) และ Log เก็บในฐาน HOSxP ตาราง `productivity_oe_store` และ `productivity_oe_log` เพื่อให้ทุกเครื่องใช้ร่วมกัน
- หน้าผ่าตัดบันทึกเวลาเข้า/ออกห้องลง `operation_list` ได้เฉพาะช่องที่ยังว่าง
