const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

// Ensure data folder exists for local sqlite fallback
let dataDir = path.join(__dirname, '..', 'data');
try {
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
} catch (e) {
  dataDir = path.join('/tmp', 'chitricreations_data');
  try {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
  } catch (err) {}
}

const sqlitePath = path.join(dataDir, 'diwali_contest.db');
let sqliteDb = null;
let useSqlite = false;

// Initialize SQLite fallback using Node.js built-in node:sqlite
try {
  const { DatabaseSync } = require('node:sqlite');
  sqliteDb = new DatabaseSync(sqlitePath);
  console.log('📦 Local SQLite engine loaded for Diwali Contest database.');
} catch (err) {
  console.warn('⚠️ node:sqlite not available for Diwali database:', err.message);
}

const isServerlessRuntime = !!(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const connectionString = process.env.DATABASE_URL || process.env.PG_URI;
const pgPool = new Pool(
  connectionString
    ? {
        connectionString,
        ssl: { rejectUnauthorized: false },
        max: isServerlessRuntime ? 3 : 10,
        idleTimeoutMillis: isServerlessRuntime ? 60000 : 30000,
        connectionTimeoutMillis: 12000,
        keepAlive: true,
      }
    : {
        host: process.env.PG_HOST || 'localhost',
        port: Number(process.env.PG_PORT) || 5432,
        database: process.env.PG_DATABASE || 'neondb',
        user: process.env.PG_USER || 'neondb_owner',
        password: process.env.PG_PASSWORD,
        ssl: process.env.PG_SSL === 'false' ? false : { rejectUnauthorized: false },
        max: isServerlessRuntime ? 3 : 10,
        idleTimeoutMillis: isServerlessRuntime ? 60000 : 30000,
        connectionTimeoutMillis: 12000,
        keepAlive: true,
      }
);

pgPool.on('error', (err) => {
  console.warn('PostgreSQL pool idle error:', err.message);
});

const isTransientPgError = (err) => {
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '');
  return (
    msg.includes('connection terminated') ||
    msg.includes('connection reset') ||
    msg.includes('client has encountered a connection error') ||
    msg.includes('timeout') ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT' ||
    code === '57P01'
  );
};

/**
 * Universal query runner: tries PostgreSQL first (with 1 automatic retry for frozen/cold sockets),
 * and falls back to local persistent SQLite in offline local development only.
 */
async function query(sqlText, params = []) {
  if (!useSqlite) {
    try {
      const res = await pgPool.query(sqlText, params);
      return res;
    } catch (pgErr) {
      if (isTransientPgError(pgErr)) {
        await new Promise((r) => setTimeout(r, 150));
        try {
          const retryRes = await pgPool.query(sqlText, params);
          return retryRes;
        } catch (retryErr) {
          if (isServerlessRuntime) {
            throw retryErr;
          }
          if (
            retryErr.code === 'ENOTFOUND' ||
            retryErr.message.includes('getaddrinfo') ||
            retryErr.message.includes('ECONNREFUSED')
          ) {
            useSqlite = true;
          } else {
            throw retryErr;
          }
        }
      } else if (
        !isServerlessRuntime &&
        (pgErr.code === 'ENOTFOUND' ||
          pgErr.message.includes('getaddrinfo') ||
          pgErr.message.includes('ECONNREFUSED'))
      ) {
        useSqlite = true;
      } else {
        throw pgErr;
      }
    }
  }

  // SQLite execution fallback
  if (sqliteDb) {
    // Map $1, $2, etc. accurately to positional array for SQLite (?, ?)
    const paramMatches = [...sqlText.matchAll(/\$(\d+)/g)];
    const sanitizedParams = paramMatches.map(m => {
      const idx = parseInt(m[1], 10) - 1;
      let val = params[idx];
      if (typeof val === 'boolean') return val ? 1 : 0;
      return val !== undefined ? val : null;
    });

    let translatedSql = sqlText.replace(/\$\d+/g, '?');

    // Strip PostgreSQL cast syntax like ::int, ::text, ::numeric
    translatedSql = translatedSql.replace(/::[a-zA-Z0-9_]+/g, '');

    // Replace ILIKE with LIKE
    translatedSql = translatedSql.replace(/\bILIKE\b/gi, 'LIKE');

    // Replace NOW() with datetime('now')
    translatedSql = translatedSql.replace(/\bNOW\(\)/gi, "datetime('now')");

    // Only apply schema DDL type translations when creating or altering tables
    if (/^\s*CREATE\s+TABLE/i.test(sqlText) || /^\s*ALTER\s+TABLE/i.test(sqlText)) {
      translatedSql = translatedSql.replace(/SERIAL PRIMARY KEY/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT');
      translatedSql = translatedSql.replace(/TIMESTAMP DEFAULT CURRENT_TIMESTAMP/gi, 'DATETIME DEFAULT CURRENT_TIMESTAMP');
      translatedSql = translatedSql.replace(/\bTIMESTAMP\b/gi, 'DATETIME');
      translatedSql = translatedSql.replace(/\bBOOLEAN\b/gi, 'INTEGER');
      translatedSql = translatedSql.replace(/BYTEA/gi, 'BLOB');
      translatedSql = translatedSql.replace(/NUMERIC\(\d+,\d+\)/gi, 'NUMERIC');
    }

    const trimmed = translatedSql.trim();
    const isQuery =
      trimmed.toUpperCase().startsWith('SELECT') ||
      trimmed.toUpperCase().startsWith('WITH') ||
      trimmed.toUpperCase().startsWith('PRAGMA') ||
      /RETURNING\s+/i.test(trimmed);

    if (isQuery) {
      const stmt = sqliteDb.prepare(translatedSql);
      const rows = stmt.all(...sanitizedParams);

      // Normalize COUNT(*) so rows[0].count works just like Postgres
      for (const row of rows) {
        if (row && row['COUNT(*)'] !== undefined && row.count === undefined) {
          row.count = row['COUNT(*)'];
        }
      }

      return { rows, rowCount: rows.length };
    } else {
      const stmt = sqliteDb.prepare(translatedSql);
      const info = stmt.run(...sanitizedParams);
      return {
        rows: [],
        rowCount: info.changes,
        lastInsertRowid: info.lastInsertRowid
      };
    }
  }

  throw new Error('No database available for Diwali Contest');
}

/**
 * Universal pool object compatible with both PostgreSQL and SQLite
 */
const pool = {
  query,
  connect: async () => ({
    query,
    release: () => {}
  }),
  on: (event, handler) => pgPool.on(event, handler)
};

/**
 * Initialize PostgreSQL tables or fallback SQLite tables & seed
 */
async function initPostgres() {
  // Fast-path check (1 single round-trip instead of 18+ sequential DDL/seed queries on Vercel cold starts)
  if (!useSqlite) {
    try {
      const fastCheck = await query(
        "SELECT (SELECT COUNT(*) FROM admins) AS admin_cnt, (SELECT COUNT(*) FROM inquiries) AS inq_cnt, (SELECT COALESCE(MAX(paid_kids_count + free_kids_count + kids_unit_price + paid_kids_entered + free_kids_entered + CASE WHEN is_free_pass THEN 1 ELSE 0 END), 0) FROM welcome2027_registrations) AS w27_schema_ok"
      );
      if (Number(fastCheck.rows[0]?.admin_cnt || 0) >= 7) {
        return;
      }
    } catch (fastErr) {
      if (
        !isServerlessRuntime &&
        (fastErr.code === 'ENOTFOUND' ||
          fastErr.message?.includes('getaddrinfo') ||
          fastErr.message?.includes('ECONNREFUSED'))
      ) {
        console.warn('⚡ PostgreSQL unreachable. Switching to local persistent SQLite:', fastErr.message);
        useSqlite = true;
      } else if (isServerlessRuntime && isTransientPgError(fastErr)) {
        // Retry connection below if transient cold wake
      }
    }
  }

  if (!useSqlite) {
    try {
      const client = await pgPool.connect();
      client.release();
      console.log('✅ Connected to PostgreSQL database successfully!');
    } catch (firstErr) {
      if (isTransientPgError(firstErr)) {
        await new Promise((r) => setTimeout(r, 400));
        try {
          const retryClient = await pgPool.connect();
          retryClient.release();
          console.log('✅ Connected to PostgreSQL database on retry!');
        } catch (retryErr) {
          if (isServerlessRuntime) {
            throw retryErr;
          }
          console.warn('⚡ PostgreSQL unreachable. Switching to local persistent SQLite:', retryErr.message);
          useSqlite = true;
        }
      } else if (!isServerlessRuntime) {
        console.warn('⚡ PostgreSQL unreachable. Switching to local persistent SQLite:', firstErr.message);
        useSqlite = true;
      } else {
        throw firstErr;
      }
    }
  }

  // 1. diwali_registrations table
  await query(`
    CREATE TABLE IF NOT EXISTS diwali_registrations (
      id SERIAL PRIMARY KEY,
      registration_id VARCHAR(50) UNIQUE NOT NULL,
      token VARCHAR(50) UNIQUE,
      name VARCHAR(255) NOT NULL,
      age INTEGER NOT NULL DEFAULT 30,
      gender VARCHAR(50) NOT NULL DEFAULT 'Female',
      state VARCHAR(100) DEFAULT 'Tamil Nadu',
      district VARCHAR(100) NOT NULL,
      phone VARCHAR(20) UNIQUE NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      instagram_profile VARCHAR(255) DEFAULT '',
      sweet_name VARCHAR(255) NOT NULL,
      category VARCHAR(100) NOT NULL,
      ingredients TEXT DEFAULT '',
      payment_screenshot VARCHAR(500) DEFAULT '',
      submission_url VARCHAR(500) DEFAULT '',
      status VARCHAR(50) DEFAULT 'VERIFIED',
      verified_at TIMESTAMP,
      verified_by VARCHAR(255) DEFAULT 'Super Admin',
      not_participated BOOLEAN DEFAULT FALSE,
      score_creativity NUMERIC(5,2) DEFAULT 0,
      score_innovation NUMERIC(5,2) DEFAULT 0,
      score_presentation NUMERIC(5,2) DEFAULT 0,
      score_clarity NUMERIC(5,2) DEFAULT 0,
      score_overall NUMERIC(5,2) DEFAULT 0,
      total_score NUMERIC(5,2) DEFAULT 0,
      score_notes TEXT DEFAULT '',
      scored_by VARCHAR(255) DEFAULT '',
      scored_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 2. inquiries table
  await query(`
    CREATE TABLE IF NOT EXISTS inquiries (
      id SERIAL PRIMARY KEY,
      phone VARCHAR(20) NOT NULL,
      name VARCHAR(255),
      status VARCHAR(50) DEFAULT 'INQUIRY',
      call_count INTEGER DEFAULT 1,
      notes TEXT,
      source VARCHAR(100) DEFAULT 'Direct Call',
      last_called_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 3. payment_files table
  await query(`
    CREATE TABLE IF NOT EXISTS payment_files (
      id SERIAL PRIMARY KEY,
      filename VARCHAR(255) UNIQUE NOT NULL,
      mime_type VARCHAR(100) NOT NULL,
      data BYTEA NOT NULL,
      size INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 4. admins table
  await query(`
    CREATE TABLE IF NOT EXISTS admins (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      password VARCHAR(255) NOT NULL,
      role VARCHAR(50) DEFAULT 'admin',
      phone VARCHAR(50),
      is_active BOOLEAN DEFAULT TRUE,
      last_login TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 5. welcome2027_registrations table (Admin Manual Entry + QR + GST/Discount)
  await query(`
    CREATE TABLE IF NOT EXISTS welcome2027_registrations (
      id SERIAL PRIMARY KEY,
      booking_id VARCHAR(64) UNIQUE NOT NULL,
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) DEFAULT '',
      phone VARCHAR(25) NOT NULL,
      guest_type VARCHAR(50) NOT NULL DEFAULT 'Adult',
      adult_count INTEGER NOT NULL DEFAULT 0,
      kids_count INTEGER NOT NULL DEFAULT 0,
      paid_kids_count INTEGER NOT NULL DEFAULT 0,
      free_kids_count INTEGER NOT NULL DEFAULT 0,
      kids_unit_price NUMERIC(10,2) NOT NULL DEFAULT 799,
      is_free_pass BOOLEAN NOT NULL DEFAULT FALSE,
      total_headcount INTEGER NOT NULL DEFAULT 0,
      pricing_tier VARCHAR(80) NOT NULL DEFAULT 'Standard (₹1,999)',
      unit_price NUMERIC(10,2) NOT NULL DEFAULT 1999,
      base_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      discount_percent NUMERIC(6,2) NOT NULL DEFAULT 0,
      discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      taxable_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      gst_percent NUMERIC(6,2) NOT NULL DEFAULT 0,
      gst_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      total_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      payment_method VARCHAR(50) NOT NULL DEFAULT 'Cash',
      payment_status VARCHAR(50) NOT NULL DEFAULT 'PAID',
      payment_screenshot TEXT DEFAULT '',
      entry_status VARCHAR(50) NOT NULL DEFAULT 'BOOKED',
      adults_entered INTEGER NOT NULL DEFAULT 0,
      kids_entered INTEGER NOT NULL DEFAULT 0,
      paid_kids_entered INTEGER NOT NULL DEFAULT 0,
      free_kids_entered INTEGER NOT NULL DEFAULT 0,
      entry_logs TEXT DEFAULT '[]',
      encrypted_token TEXT DEFAULT '',
      qr_payload TEXT DEFAULT '',
      qr_code TEXT DEFAULT '',
      email_sent BOOLEAN DEFAULT FALSE,
      email_sent_at TIMESTAMP,
      email_error TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_by VARCHAR(255) DEFAULT 'Admin',
      verified_by VARCHAR(255) DEFAULT '',
      verified_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Safe migration for existing tables missing new split-entry/encrypted columns
  const alterCols = [
    "ALTER TABLE welcome2027_registrations ADD COLUMN adults_entered INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE welcome2027_registrations ADD COLUMN kids_entered INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE welcome2027_registrations ADD COLUMN entry_logs TEXT DEFAULT '[]'",
    "ALTER TABLE welcome2027_registrations ADD COLUMN encrypted_token TEXT DEFAULT ''",
    "ALTER TABLE welcome2027_registrations ADD COLUMN payment_screenshot TEXT DEFAULT ''",
    "ALTER TABLE welcome2027_registrations ADD COLUMN paid_kids_count INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE welcome2027_registrations ADD COLUMN free_kids_count INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE welcome2027_registrations ADD COLUMN kids_unit_price NUMERIC(10,2) NOT NULL DEFAULT 799",
    "ALTER TABLE welcome2027_registrations ADD COLUMN is_free_pass BOOLEAN NOT NULL DEFAULT FALSE",
    "ALTER TABLE welcome2027_registrations ADD COLUMN paid_kids_entered INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE welcome2027_registrations ADD COLUMN free_kids_entered INTEGER NOT NULL DEFAULT 0",
  ];
  for (const ddl of alterCols) {
    try { await query(ddl); } catch (_) {}
  }

  // ==========================================
  // SEED ADMINS & CHEF
  // ==========================================
  const defaultAdmins = [
    { name: "Diwali Contest Admin 1", email: "admin1@chithiraicreations.com", password: "Admin123!", role: "admin", phone: "+917010240042" },
    { name: "Diwali Contest Admin 2", email: "admin2@chithiraicreations.com", password: "Admin123!", role: "admin", phone: "+917010240043" },
    { name: "Chef Jury", email: "chef@chitricreations.com", password: "chef@123!", role: "chef", phone: "+919876543219" },
    { name: "Chef Jury Alias", email: "chef@chitricreations", password: "chef@123!", role: "chef", phone: "+919876543219" },
    { name: "Super Admin", email: "superadmin@chithiraicreations.com", password: "SuperAdmin123!", role: "super_admin", phone: "+919876543210" },
    { name: "Event Manager 1", email: "manager1@chithiraicreations.com", password: "Manager1123!", role: "admin", phone: "+919876543211" },
    { name: "Ticket Counter 1", email: "counter1@chithiraicreations.com", password: "Counter1123!", role: "support", phone: "+919876543213" },
    { name: "Ticket Counter 2", email: "counter2@chithiraicreations.com", password: "Counter2123!", role: "support", phone: "+919876543214" },
    { name: "Ticket Counter 3", email: "counter3@chithiraicreations.com", password: "Counter3123!", role: "support", phone: "+919876543215" },
  ];

  for (const a of defaultAdmins) {
    const existing = await query("SELECT id FROM admins WHERE LOWER(email) = LOWER($1)", [a.email]);
    if (existing.rows.length === 0) {
      const hash = await bcrypt.hash(a.password, 10);
      await query(
        "INSERT INTO admins (name, email, password, role, phone, is_active) VALUES ($1, $2, $3, $4, $5, TRUE)",
        [a.name, a.email.toLowerCase(), hash, a.role, a.phone]
      );
    }
  }

  console.log('✅ PostgreSQL admins, welcome2027_registrations, inquiries & payment_files ready.');
}

let initPromise = null;
function ensurePostgresReady() {
  if (!initPromise) {
    initPromise = initPostgres().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

module.exports = { pool, initPostgres, ensurePostgresReady };
