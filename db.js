// ตัวเชื่อมต่อฐานข้อมูล รองรับ MySQL และ PostgreSQL
const mysql = require('mysql2/promise');
const { Pool, types } = require('pg');

// ให้ PostgreSQL คืนค่า DATE / TIME เป็น string
types.setTypeParser(1082, (v) => v);

let current = null; // { key, type, pool }

function keyOf(cfg) {
  return JSON.stringify([cfg.type, cfg.host, cfg.port, cfg.database, cfg.user, cfg.password]);
}

function createPool(cfg) {
  if (cfg.type === 'postgresql') {
    return new Pool({
      host: cfg.host,
      port: Number(cfg.port) || 5432,
      database: cfg.database,
      user: cfg.user,
      password: cfg.password,
      max: 5,
      connectionTimeoutMillis: 8000,
    });
  }
  return mysql.createPool({
    host: cfg.host,
    port: Number(cfg.port) || 3306,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    charset: 'utf8mb4',
    dateStrings: true,
    connectionLimit: 5,
    connectTimeout: 8000,
  });
}

// แปลง ? เป็น $1, $2 ... สำหรับ PostgreSQL
function toPg(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => '$' + ++i);
}

async function runQuery(type, pool, sql, params = []) {
  if (type === 'postgresql') {
    const r = await pool.query(toPg(sql), params);
    return r.rows;
  }
  const [rows] = await pool.query(sql, params);
  return rows;
}

async function query(cfg, sql, params) {
  if (!cfg || !cfg.host) throw new Error('ยังไม่ได้ตั้งค่าการเชื่อมต่อฐานข้อมูล');
  const k = keyOf(cfg);
  if (!current || current.key !== k) {
    if (current) current.pool.end().catch(() => {});
    current = { key: k, type: cfg.type, pool: createPool(cfg) };
  }
  return runQuery(current.type, current.pool, sql, params);
}

async function test(cfg) {
  const pool = createPool(cfg);
  try {
    await runQuery(cfg.type, pool, 'SELECT 1 AS ok');
  } finally {
    pool.end().catch(() => {});
  }
}

module.exports = { query, test };
