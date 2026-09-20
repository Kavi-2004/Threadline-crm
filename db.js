// db.js — supports three backends behind one identical async API:
//
//   - SQLite (default): zero install, used for local development. This is
//     what's active if you just run `node server.js` with no setup.
//   - PostgreSQL: set DATABASE_URL and this switches automatically.
//     Install with: npm install pg
//   - Microsoft SQL Server / SQL Server Management Studio (SSMS): set
//     MSSQL_HOST (or MSSQL_CONNECTION_STRING) and this switches
//     automatically. Install with: npm install mssql
//     See README "Deploying with SQL Server" for the exact env vars.
//
// Every route file calls db.get(sql, params) / db.all(sql, params) /
// db.run(sql, params) — written ONCE, using `?` placeholders. Each adapter
// rewrites `?` to its own placeholder style automatically, so there's
// exactly one copy of every query to maintain, not three.

const path = require('node:path');
const crypto = require('node:crypto');

const MSSQL_CONFIGURED = !!(
  process.env.MSSQL_CONNECTION_STRING ||
  process.env.MSSQL_HOST ||
  process.env.MSSQL_SERVER
);
const USE_MSSQL = MSSQL_CONFIGURED;
const USE_PG = !USE_MSSQL && !!process.env.DATABASE_URL;

let sqliteDb = null;
let pgPool = null;
let mssqlSql = null;
let mssqlPoolPromise = null;

if (USE_MSSQL) {
  mssqlSql = require('mssql'); // npm install mssql — see README "Deploying with SQL Server"[cite: 2]
} else if (USE_PG) {
  const { Pool } = require('pg'); // npm install pg — see README "Deploying with PostgreSQL"[cite: 2]
  pgPool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
} else {
  const { DatabaseSync } = require('node:sqlite');
  const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.sqlite');
  sqliteDb = new DatabaseSync(DB_PATH);
}

function toPgPlaceholders(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

// --- SQL Server connection ---
// Either set MSSQL_CONNECTION_STRING directly, or set the individual
// MSSQL_HOST / MSSQL_USER / MSSQL_PASSWORD / MSSQL_DATABASE vars and this
// builds the config for you (this is what you'll use with a normal SQL
// Server Management Studio instance).[cite: 2]
function getMssqlConfig() {
  if (process.env.MSSQL_CONNECTION_STRING) return process.env.MSSQL_CONNECTION_STRING;
  return {
    server: process.env.MSSQL_HOST || process.env.MSSQL_SERVER,
    port: process.env.MSSQL_PORT ? Number(process.env.MSSQL_PORT) : 1433,
    user: process.env.MSSQL_USER,
    password: process.env.MSSQL_PASSWORD,
    database: process.env.MSSQL_DATABASE,
    options: {
      // Local SSMS installs / dev boxes usually need these two off unless
      // you've set up a trusted certificate.[cite: 2]
      encrypt: process.env.MSSQL_ENCRYPT ? process.env.MSSQL_ENCRYPT === 'true' : true,
      trustServerCertificate: process.env.MSSQL_TRUST_SERVER_CERTIFICATE
        ? process.env.MSSQL_TRUST_SERVER_CERTIFICATE === 'true'
        : true,
    },
  };
}

async function getMssqlPool() {
  if (!mssqlPoolPromise) {
    mssqlPoolPromise = mssqlSql.connect(getMssqlConfig());
  }
  return mssqlPoolPromise;
}

// Converts `?, ?, ?` into `@p1, @p2, @p3` and returns the param names in
// order, so we can bind them positionally same as sqlite/pg.[cite: 2]
function toMssqlNamed(sql) {
  let i = 0;
  const names = [];
  const text = sql.replace(/\?/g, () => {
    const name = `p${++i}`;
    names.push(name);
    return `@${name}`;
  });
  return { text, names };
}

async function mssqlQuery(sql, params = []) {
  const pool = await getMssqlPool();
  const { text, names } = toMssqlNamed(sql);
  const request = pool.request();
  names.forEach((name, idx) => request.input(name, params[idx]));
  return request.query(text);
}

// Helper to format WhatsApp numbers neatly if needed before saving/fetching
function formatPhoneNumber(phone) {
  if (!phone) return phone;
  const cleaned = phone.replace(/\D/g, '');
  // Optionally clean or store standard numbers
  return phone; 
}

async function run(sql, params = []) {
  if (USE_MSSQL) {
    await mssqlQuery(sql, params);
  } else if (USE_PG) {
    await pgPool.query(toPgPlaceholders(sql), params);
  } else {
    sqliteDb.prepare(sql).run(...params);
  }
}

// Run an UPDATE/INSERT/DELETE and return number of affected rows.
async function runWithResult(sql, params = []) {
  if (USE_MSSQL) {
    const res = await mssqlQuery(sql, params);
    return Array.isArray(res.rowsAffected) ? res.rowsAffected[0] : 0;
  }
  if (USE_PG) {
    const res = await pgPool.query(toPgPlaceholders(sql), params);
    return res.rowCount || 0;
  }
  const r = sqliteDb.prepare(sql).run(...params);
  return r && r.changes ? r.changes : 0;
}

async function get(sql, params = []) {
  if (USE_MSSQL) {
    const res = await mssqlQuery(sql, params);
    return res.recordset[0];
  }
  if (USE_PG) {
    const res = await pgPool.query(toPgPlaceholders(sql), params);
    return res.rows[0];
  }
  return sqliteDb.prepare(sql).get(...params);
}

async function all(sql, params = []) {
  if (USE_MSSQL) {
    const res = await mssqlQuery(sql, params);
    return res.recordset;
  }
  if (USE_PG) {
    const res = await pgPool.query(toPgPlaceholders(sql), params);
    return res.rows;
  }
  return sqliteDb.prepare(sql).all(...params);
}

async function exec(sql) {
  if (USE_MSSQL) {
    const pool = await getMssqlPool();
    await pool.request().query(sql);
  } else if (USE_PG) {
    await pgPool.query(sql);
  } else {
    sqliteDb.exec(sql);
  }
}

// channel_accounts has a UNIQUE(channel, account_id) upsert used to map an
// incoming WhatsApp/Facebook/Instagram account to a business.[cite: 2]
async function upsertChannelAccount(businessId, channel, accountId) {
  if (USE_MSSQL) {
    const pool = await getMssqlPool();
    const request = pool.request();
    request.input('id', crypto.randomUUID());
    request.input('businessId', businessId);
    request.input('channel', channel);
    request.input('accountId', accountId);
    await request.query(`
      MERGE channel_accounts AS target
      USING (SELECT @channel AS channel, @accountId AS account_id) AS src
        ON target.channel = src.channel AND target.account_id = src.account_id
      WHEN MATCHED THEN
        UPDATE SET business_id = @businessId
      WHEN NOT MATCHED THEN
        INSERT (id, business_id, channel, account_id) VALUES (@id, @businessId, @channel, @accountId);
    `);
  } else {
    await run(
      `INSERT INTO channel_accounts (id, business_id, channel, account_id) VALUES (?, ?, ?, ?)
       ON CONFLICT(channel, account_id) DO UPDATE SET business_id = excluded.business_id`,
      [crypto.randomUUID(), businessId, channel, accountId]
    );
  }
}

function ensureSqliteColumn(table, column, definition) {
  const cols = sqliteDb.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some(c => c.name === column)) {
    sqliteDb.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

async function ensureMssqlColumn(pool, table, column, definition) {
  await pool.request().query(`
    IF COL_LENGTH('${table}', '${column}') IS NULL
    ALTER TABLE ${table} ADD ${column} ${definition}
  `);
}

async function initMssqlSchema() {
  const pool = await getMssqlPool();

  const statements = [
    `IF OBJECT_ID('businesses', 'U') IS NULL
     CREATE TABLE businesses (
       id NVARCHAR(64) PRIMARY KEY,
       name NVARCHAR(255) NOT NULL,
       reply_template NVARCHAR(MAX) DEFAULT N'Hi {{first_name}}! Thanks for reaching out — someone from our team will call you shortly.',
       followup_days INT DEFAULT 6,
       staff_list NVARCHAR(MAX) DEFAULT N'[]',
       created_at NVARCHAR(64) NOT NULL
     )`,
    `IF OBJECT_ID('users', 'U') IS NULL
     CREATE TABLE users (
       id NVARCHAR(64) PRIMARY KEY,
       business_id NVARCHAR(64) NOT NULL,
       email NVARCHAR(255) NOT NULL UNIQUE,
       password_hash NVARCHAR(255) NOT NULL,
       status NVARCHAR(20) NOT NULL DEFAULT 'approved',
       last_login_at NVARCHAR(64) NULL,
       approved_at NVARCHAR(64) NULL,
       rejected_at NVARCHAR(64) NULL,
       disabled_at NVARCHAR(64) NULL,
       created_at NVARCHAR(64) NOT NULL
     )`,
    `IF OBJECT_ID('leads', 'U') IS NULL
     CREATE TABLE leads (
       id NVARCHAR(64) PRIMARY KEY,
       business_id NVARCHAR(64) NOT NULL,
       sender_id NVARCHAR(255),
       name NVARCHAR(255) NOT NULL,
       phone NVARCHAR(64),
       channel NVARCHAR(64) NOT NULL,
       status NVARCHAR(64) NOT NULL DEFAULT 'New',
       last_message NVARCHAR(MAX),
       assigned_staff NVARCHAR(255),
       email NVARCHAR(255),
       notes NVARCHAR(MAX),
       follow_up_count INT DEFAULT 0,
       last_contacted_at NVARCHAR(64),
       interested_at NVARCHAR(64),
       not_answered_at NVARCHAR(64),
       captured_at NVARCHAR(64) NOT NULL,
        next_followup_at NVARCHAR(64),
        requires_call BIT DEFAULT 0,
        last_followup_status NVARCHAR(64)
     )`,
    `IF OBJECT_ID('history', 'U') IS NULL
     CREATE TABLE history (
       id NVARCHAR(64) PRIMARY KEY,
       lead_id NVARCHAR(64) NOT NULL,
       type NVARCHAR(64) NOT NULL,
       channel NVARCHAR(64),
       label NVARCHAR(255) NOT NULL,
       detail NVARCHAR(MAX),
       created_at NVARCHAR(64) NOT NULL
     )`,
    `IF OBJECT_ID('channel_accounts', 'U') IS NULL
     CREATE TABLE channel_accounts (
       id NVARCHAR(64) PRIMARY KEY,
       business_id NVARCHAR(64) NOT NULL,
       channel NVARCHAR(64) NOT NULL,
       account_id NVARCHAR(255) NOT NULL,
       CONSTRAINT UQ_channel_accounts_channel_account UNIQUE (channel, account_id)
     )`,
    `IF OBJECT_ID('channel_tokens', 'U') IS NULL
     CREATE TABLE channel_tokens (
       channel_account_key NVARCHAR(255) PRIMARY KEY,
       access_token NVARCHAR(MAX) NOT NULL
     )`,
    `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_leads_business')
     CREATE INDEX idx_leads_business ON leads(business_id)`,
    `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_history_lead')
     CREATE INDEX idx_history_lead ON history(lead_id)`,
  ];

  for (const stmt of statements) {
    await pool.request().query(stmt);
  }

  await ensureMssqlColumn(pool, 'users', 'status', "NVARCHAR(20) DEFAULT 'approved'");
  await ensureMssqlColumn(pool, 'users', 'last_login_at', 'NVARCHAR(64)');
  await ensureMssqlColumn(pool, 'users', 'approved_at', 'NVARCHAR(64)');
  await ensureMssqlColumn(pool, 'users', 'rejected_at', 'NVARCHAR(64)');
  await ensureMssqlColumn(pool, 'businesses', 'followup_days', 'INT DEFAULT 6');
    await ensureMssqlColumn(pool, 'businesses', 'followup_schedule', "NVARCHAR(MAX) DEFAULT N'[]'");
  await ensureMssqlColumn(pool, 'businesses', 'staff_list', "NVARCHAR(MAX) DEFAULT N'[]'");
  await ensureMssqlColumn(pool, 'businesses', 'auto_reply_enabled', 'BIT DEFAULT 1');
  await ensureMssqlColumn(pool, 'businesses', 'whatsapp_number', "NVARCHAR(64)");
  await ensureMssqlColumn(pool, 'leads', 'assigned_staff', 'NVARCHAR(255)');
  await ensureMssqlColumn(pool, 'users', 'disabled_at', 'NVARCHAR(64)');
  await ensureMssqlColumn(pool, 'leads', 'email', 'NVARCHAR(255)');
  await ensureMssqlColumn(pool, 'leads', 'notes', 'NVARCHAR(MAX)');
  await ensureMssqlColumn(pool, 'leads', 'follow_up_count', 'INT DEFAULT 0');
  await ensureMssqlColumn(pool, 'leads', 'last_contacted_at', 'NVARCHAR(64)');
  await ensureMssqlColumn(pool, 'leads', 'interested_at', 'NVARCHAR(64)');
  await ensureMssqlColumn(pool, 'leads', 'not_answered_at', 'NVARCHAR(64)');
  await ensureMssqlColumn(pool, 'leads', 'sender_id', 'NVARCHAR(255)');
  await ensureMssqlColumn(pool, 'leads', 'message_count', 'INT DEFAULT 0');
  await ensureMssqlColumn(pool, 'leads', 'auto_reply_sent_at', "NVARCHAR(64)");
  await ensureMssqlColumn(pool, 'leads', 'mapping_file', 'NVARCHAR(255)');
  await ensureMssqlColumn(pool, 'leads', 'requires_call', 'BIT DEFAULT 0');
  await ensureMssqlColumn(pool, 'leads', 'last_followup_status', "NVARCHAR(64)");
}

async function initSchema() {
  if (USE_MSSQL) {
    return initMssqlSchema();
  }

  await exec(`
    CREATE TABLE IF NOT EXISTS businesses (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      reply_template TEXT DEFAULT 'Hi {{first_name}}! Thanks for reaching out — someone from our team will call you shortly.',
      followup_days INTEGER DEFAULT 6,
      staff_list TEXT DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'approved',
      last_login_at TEXT,
      approved_at TEXT,
      rejected_at TEXT,
      disabled_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS leads (
      id TEXT PRIMARY KEY,
      sender_id TEXT,
      business_id TEXT NOT NULL,
      name TEXT NOT NULL,
      phone TEXT,
      channel TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'New',
      last_message TEXT,
      assigned_staff TEXT,
      email TEXT,
      notes TEXT,
      follow_up_count INTEGER DEFAULT 0,
      last_contacted_at TEXT,
      interested_at TEXT,
      not_answered_at TEXT,
      captured_at TEXT NOT NULL,
      next_followup_at TEXT,
      requires_call INTEGER DEFAULT 0,
      last_followup_status TEXT
    );
    CREATE TABLE IF NOT EXISTS history (
      id TEXT PRIMARY KEY,
      lead_id TEXT NOT NULL,
      type TEXT NOT NULL,
      channel TEXT,
      label TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_accounts (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      account_id TEXT NOT NULL,
      UNIQUE(channel, account_id)
    );
    CREATE TABLE IF NOT EXISTS channel_tokens (
      channel_account_key TEXT PRIMARY KEY,
      access_token TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_leads_business ON leads(business_id);
    CREATE INDEX IF NOT EXISTS idx_history_lead ON history(lead_id);
  `);

  if (USE_PG) {
    await exec(`
      ALTER TABLE businesses ADD COLUMN IF NOT EXISTS followup_days INTEGER DEFAULT 6;
      ALTER TABLE businesses ADD COLUMN IF NOT EXISTS followup_schedule TEXT DEFAULT '[]';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'approved';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_at TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS rejected_at TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at TEXT;
      ALTER TABLE businesses ADD COLUMN IF NOT EXISTS staff_list TEXT DEFAULT '[]';
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS assigned_staff TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS email TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS notes TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS follow_up_count INTEGER DEFAULT 0;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_contacted_at TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS interested_at TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS not_answered_at TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS requires_call INTEGER DEFAULT 0;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_followup_status TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS mapping_file TEXT;
    `);
  } else {
    ensureSqliteColumn('users', 'status', "TEXT DEFAULT 'approved'");
    ensureSqliteColumn('users', 'last_login_at', 'TEXT');
    ensureSqliteColumn('users', 'approved_at', 'TEXT');
    ensureSqliteColumn('users', 'rejected_at', 'TEXT');
    ensureSqliteColumn('users', 'disabled_at', 'TEXT');
    ensureSqliteColumn('businesses', 'followup_days', 'INTEGER DEFAULT 3');
    ensureSqliteColumn('businesses', 'followup_schedule', "TEXT DEFAULT '[]'");
    ensureSqliteColumn('businesses', 'staff_list', "TEXT DEFAULT '[]'");
    ensureSqliteColumn('businesses', 'auto_reply_enabled', 'INTEGER DEFAULT 1');
    ensureSqliteColumn('businesses', 'whatsapp_number', 'TEXT');
    ensureSqliteColumn('leads', 'assigned_staff', 'TEXT');
    ensureSqliteColumn('leads', 'email', 'TEXT');
    ensureSqliteColumn('leads', 'notes', 'TEXT');
    ensureSqliteColumn('leads', 'sender_id', 'TEXT');
    ensureSqliteColumn('leads', 'follow_up_count', 'INTEGER DEFAULT 0');
    ensureSqliteColumn('leads', 'last_contacted_at', 'TEXT');
    ensureSqliteColumn('leads', 'interested_at', 'TEXT');
    ensureSqliteColumn('leads', 'not_answered_at', 'TEXT');
    ensureSqliteColumn('leads', 'message_count', 'INTEGER DEFAULT 0');
    ensureSqliteColumn('leads', 'auto_reply_sent_at', 'TEXT');
    ensureSqliteColumn('leads', 'mapping_file', 'TEXT');
    ensureSqliteColumn('leads', 'requires_call', 'INTEGER DEFAULT 0');
    ensureSqliteColumn('leads', 'last_followup_status', 'TEXT');
  }
}

module.exports = {
  get,
  all,
  run,
  exec,
  initSchema,
  upsertChannelAccount,
  isPostgres: USE_PG,
  isMssql: USE_MSSQL,
  runWithResult,
};