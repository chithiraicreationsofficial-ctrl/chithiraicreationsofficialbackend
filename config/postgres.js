const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
require('dotenv').config();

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

const pgPool = new Pool({
  host: process.env.PG_HOST || 'pg-1f2f3255-chithiraicreationsofficial.b.aivencloud.com',
  port: Number(process.env.PG_PORT) || 10254,
  database: process.env.PG_DATABASE || 'defaultdb',
  user: process.env.PG_USER || 'avnadmin',
  password: process.env.PG_PASSWORD,
  ssl: {
    rejectUnauthorized: false,
  },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 3000, // Quick 3s timeout to fallback immediately if cloud PG is down
});

pgPool.on('error', (err) => {
  // Silent fallback on pool error
  useSqlite = true;
});

/**
 * Universal query runner: tries PostgreSQL first, seamlessly falls back to persistent SQLite
 */
async function query(sqlText, params = []) {
  if (!useSqlite) {
    try {
      const res = await pgPool.query(sqlText, params);
      return res;
    } catch (pgErr) {
      if (
        pgErr.code === 'ENOTFOUND' ||
        pgErr.message.includes('getaddrinfo') ||
        pgErr.message.includes('ECONNREFUSED') ||
        pgErr.message.includes('timeout')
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
  let connectedPg = false;
  try {
    const client = await pgPool.connect();
    client.release();
    connectedPg = true;
    console.log('✅ Connected to Aiven PostgreSQL database successfully!');
  } catch (err) {
    console.warn('⚡ PostgreSQL unreachable. Switching Diwali Contest to local persistent SQLite:', err.message);
    useSqlite = true;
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

  // ==========================================
  // SEED 41 OFFICIAL CONTEST PARTICIPANTS
  // ==========================================
  const regCountRes = await query("SELECT COUNT(*) as count FROM diwali_registrations");
  const currentCount = parseInt(regCountRes.rows[0]?.count || 0, 10);

  if (currentCount === 0) {
    console.log("🌱 Seeding official 41 Diwali Contest contestants into database...");
    const staticRoster = [
      { token: 'REFP01', phone: '8056217029', name: 'Anupama balaji keloji', category: 'Photo Category', dish: 'Milk boli', district: 'Chennai' },
      { token: 'REFP02', phone: '7397788978', name: 'Priyadharshini.R', category: 'Photo Category', dish: 'Rava laddu', district: 'Madurai' },
      { token: 'REFP03', phone: '9042049021', name: 'P.Manicka Selvi', category: 'Photo Category', dish: 'Traditional Festive Sweet/Snack', district: 'Coimbatore' },
      { token: 'REFP04', phone: '6381213651', name: 'Thenmozhi A', category: 'Photo Category', dish: 'Traditional Festive Sweet/Snack', district: 'Coimbatore' },
      { token: 'REFP05', phone: '8190011211', name: 'R.Arshit', category: 'Photo Category', dish: 'Traditional Festive Sweet/Snack', district: 'Madurai' },
      { token: 'REFP06', phone: '8610204175', name: 'Gowsalya.G', category: 'Photo Category', dish: 'Traditional Festive Sweet/Snack', district: 'Madurai' },
      { token: 'REFP07', phone: '9150174155', name: 'S. Sakthikumar', category: 'Photo Category', dish: 'Motichoor Ladoo', district: 'Thanjavur' },
      { token: 'REFP08', phone: '7708281728', name: 'vidhya rangaraj', category: 'Photo Category', dish: 'Traditional Festive Sweet/Snack', district: 'Madurai' },
      { token: 'REFR01', phone: '8870600288', name: 'Vanitha Jayaseelan', category: 'Reel Category', dish: 'Bhakarwadi', district: 'Thanjavur' },
      { token: 'REFR02', phone: '7339548005', name: 'S.Nithyalakshmi', category: 'Reel Category', dish: 'Arcot Makkan Peda', district: 'Thanjavur' },
      { token: 'REFR027', phone: '9491586249', name: 'praharika', category: 'Reel Category', dish: 'sweet', district: 'Madurai' },
      { token: 'REFR03', phone: '7539990521', name: 'Manjula Kumar', category: 'Reel Category', dish: 'Traditional Festive Sweet/Snack', district: 'Coimbatore' },
      { token: 'REFR04', phone: '7904118486', name: 'Karthiga lakshmi', category: 'Reel Category', dish: 'Suyyam', district: 'Madurai' },
      { token: 'REFR05', phone: '9566695077', name: 'Anish Fatima', category: 'Reel Category', dish: 'Traditional Festive Sweet/Snack', district: 'Madurai' },
      { token: 'REFR06', phone: '8680888809', name: 'S. Fatima Sultana', category: 'Reel Category', dish: 'Traditional Festive Sweet/Snack', district: 'Madurai' },
      { token: 'REFR07', phone: '9789253931', name: 'kavitha mohan', category: 'Reel Category', dish: 'Banana Blossom Bajjji Banana Blossom Paniyaram', district: 'Madurai' },
      { token: 'REFR08', phone: '9443501721', name: 'Subramanian Balakrishnan', category: 'Reel Category', dish: 'BUTTER MYSORE PA', district: 'Madurai' },
      { token: 'REFR09', phone: '9940221736', name: 'C.PragnaDeviRupani', category: 'Reel Category', dish: 'FAFDA/ICE Halwa', district: 'Madurai' },
      { token: 'REFR10', phone: '6374046132', name: 'Bhuvaneswari A', category: 'Reel Category', dish: 'Traditional Festive Sweet/Snack', district: 'Coimbatore' },
      { token: 'REFR11', phone: '9949882108', name: 'K SHANTHI', category: 'Reel Category', dish: 'MUESLI KAMBU LADDU', district: 'Madurai' },
      { token: 'REFR12', phone: '8148490420', name: 'BALKIS BANU.B', category: 'Reel Category', dish: 'VALAI ELAI HALWA', district: 'Ramanathapuram' },
      { token: 'REFR13', phone: '9390145808', name: 'K.VIGNESWARI', category: 'Reel Category', dish: 'SVS பாரம்பரிய வீட்டு மிக்சர்', district: 'Kanyakumari' },
      { token: 'REFR14', phone: '9080235959', name: 'Subash M', category: 'Reel Category', dish: 'Thirupagam Creme Brulee', district: 'Madurai' },
      { token: 'REFR15', phone: '9488301618', name: 'Saraswathi R', category: 'Reel Category', dish: 'Mysore Pak', district: 'Tenkasi' },
      { token: 'REFR16', phone: '9384900169', name: 'D.Vinotha', category: 'Reel Category', dish: 'Traditional Festive Sweet/Snack', district: 'Madurai' },
      { token: 'REFR17', phone: '9043133676', name: 'Gayathri', category: 'Reel Category', dish: 'Thirupagam', district: 'Madurai' },
      { token: 'REFR18', phone: '8675320260', name: 'Syed ali fathima', category: 'Reel Category', dish: 'ரத்தசாலி அரிசி பால் பணியாரம்', district: 'Madurai' },
      { token: 'REFR19', phone: '9750787682', name: 'Benazir begam R', category: 'Reel Category', dish: 'SVS samba wheat rava kheer', district: 'Madurai' },
      { token: 'REFR20', phone: '7010580328', name: 'CHEN SILVIA MARY S', category: 'Reel Category', dish: 'Green Gram Susiyam', district: 'Virudhunagar' },
      { token: 'REFR21', phone: '7826944005', name: 'Asha Jerold', category: 'Reel Category', dish: 'Traditional Festive Sweet/Snack', district: 'Madurai' },
      { token: 'REFR22', phone: '9843732368', name: 'Vimala V', category: 'Reel Category', dish: 'Traditional Festive Sweet/Snack', district: 'Madurai' },
      { token: 'REFR23', phone: '9600820826', name: 'Vijitha Sathish Kumar', category: 'Reel Category', dish: 'Ketti urundai', district: 'Thanjavur' },
      { token: 'REFR24', phone: '9944835712', name: 'Nasreen banu', category: 'Reel Category', dish: 'Thothal', district: 'Ramanathapuram' },
      { token: 'REFR25', phone: '9092826088', name: 'S.Prema', category: 'Reel Category', dish: 'pinnal sweet', district: 'Tirunelveli' },
      { token: 'REFR26', phone: '6381748208', name: 'C. Sharmila devi', category: 'Reel Category', dish: 'Traditional Festive Sweet/Snack', district: 'Madurai' },
      { token: 'REFR28', phone: '9123580930', name: 'Aruna K', category: 'Reel Category', dish: 'Vellai Poosanikai Halwa or  Kasi Halwa', district: 'Chennai' },
      { token: 'REFR29', phone: '8610085611', name: 'Divyapriyadharshini L', category: 'Reel Category', dish: 'Manoharam', district: 'Madurai' },
      { token: 'REFR30', phone: '9677904016', name: 'Elaveny Mohanraj v', category: 'Reel Category', dish: 'Traditional Festive Sweet/Snack', district: 'Chennai' },
      { token: 'REFR31', phone: '7448548172', name: 'Saravanan. V', category: 'Reel Category', dish: 'Traditional Festive Sweet/Snack', district: 'Tiruchirappalli' },
      { token: 'REFR32', phone: '9894461721', name: 'M.vasanthakokila', category: 'Reel Category', dish: 'Traditional Festive Sweet/Snack', district: 'Sivaganga' },
      { token: 'REFR33', phone: '9940998918', name: 'Elakkiya m', category: 'Reel Category', dish: 'Gulabjamun', district: 'Madurai' },
    ];

    for (const item of staticRoster) {
      const regId = `CC-DIWALI-${item.token}`;
      const email = `${item.token.toLowerCase()}@diwali.chithiraicreations.in`;
      await query(`
        INSERT INTO diwali_registrations (
          registration_id, token, name, age, gender, state, district,
          phone, email, instagram_profile, sweet_name, category, status, verified_by
        ) VALUES (
          $1, $2, $3, $4, 'Female', 'Tamil Nadu', $5,
          $6, $7, $8, $9, $10, 'VERIFIED', 'Super Admin'
        )
      `, [
        regId, item.token, item.name, 32, item.district,
        item.phone, email, `@${item.name.toLowerCase().replace(/[^a-z0-9]/g, '_')}`, item.dish, item.category
      ]);
    }
    console.log(`🎉 Successfully seeded ${staticRoster.length} contestants into diwali_registrations!`);
  }

  console.log('✅ diwali_registrations, inquiries, payment_files & admins database ready.');
}

module.exports = { pool, initPostgres };
