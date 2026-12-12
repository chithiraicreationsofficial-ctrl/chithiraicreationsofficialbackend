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

const sqlitePath = path.join(dataDir, 'event_management.db');
let sqliteDb = null;
let useSqlite = false;

// Initialize SQLite fallback using Node.js built-in node:sqlite
try {
  const { DatabaseSync } = require('node:sqlite');
  sqliteDb = new DatabaseSync(sqlitePath);
  console.log('📦 Local SQLite engine loaded for Event Management.');
} catch (err) {
  console.warn('⚠️ node:sqlite not available, using pure memory/PG:', err.message);
}

// PostgreSQL connection pool (supports DATABASE_URL / PG_URI for Neon & cloud PG)
const eventConnectionString = process.env.DATABASE_URL || process.env.PG_URI;
const pgPool = new Pool(
  eventConnectionString
    ? {
        connectionString: eventConnectionString,
        ssl: { rejectUnauthorized: false },
        max: 10,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
      }
    : {
        host: process.env.PG_HOST || 'localhost',
        port: Number(process.env.PG_PORT) || 5432,
        database: process.env.PG_DATABASE || 'neondb',
        user: process.env.PG_USER || 'neondb_owner',
        password: process.env.PG_PASSWORD,
        ssl: process.env.PG_SSL === 'false' ? false : { rejectUnauthorized: false },
        max: 10,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
      }
);

pgPool.on('error', (err) => {
  console.error('Event Mgmt PG Pool Error:', err.message);
});

/**
 * Universal Query Executor that seamlessly queries PostgreSQL if available,
 * or falls back to local high-speed persistent SQLite with parameter translation ($1, $2 -> ?).
 */
async function query(sqlText, params = []) {
  if (!useSqlite) {
    try {
      const res = await pgPool.query(sqlText, params);
      return res;
    } catch (pgErr) {
      // If PG fails due to host resolution / network, switch to SQLite mode
      if (
        pgErr.code === 'ENOTFOUND' ||
        pgErr.message.includes('getaddrinfo') ||
        pgErr.message.includes('ECONNREFUSED') ||
        pgErr.message.includes('timeout')
      ) {
        console.warn('⚡ PostgreSQL unreachable. Switching Event Management to local persistent SQLite:', pgErr.message);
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

    // Remove Postgres-specific syntax if any during DDL table creation with safe word boundaries
    if (/^\s*CREATE\s+TABLE/i.test(sqlText) || /^\s*ALTER\s+TABLE/i.test(sqlText)) {
      translatedSql = translatedSql.replace(/SERIAL PRIMARY KEY/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT');
      translatedSql = translatedSql.replace(/TIMESTAMP DEFAULT CURRENT_TIMESTAMP/gi, 'DATETIME DEFAULT CURRENT_TIMESTAMP');
      translatedSql = translatedSql.replace(/\bTIMESTAMP\b/gi, 'DATETIME');
      translatedSql = translatedSql.replace(/\bDATE\b/gi, 'TEXT');
      translatedSql = translatedSql.replace(/\bBOOLEAN\b/gi, 'INTEGER');
      translatedSql = translatedSql.replace(/NUMERIC\(\d+,\d+\)/gi, 'NUMERIC');
    }
    translatedSql = translatedSql.replace(/\bNOW\(\)/gi, "datetime('now')");

    const trimmed = translatedSql.trim();
    if (trimmed.toUpperCase().startsWith('SELECT') || trimmed.toUpperCase().startsWith('WITH') || trimmed.toUpperCase().startsWith('PRAGMA')) {
      const stmt = sqliteDb.prepare(translatedSql);
      const rows = stmt.all(...sanitizedParams);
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

  throw new Error('No database available for Event Management');
}

/**
 * Initialize all 16 relational database tables and seed Super Admin & 10 Partners
 */
async function initEventManagementDb() {
  console.log('🔄 Initializing Event Management & Financial Tracking Database Schema...');

  // 1. users table (Super Admin + Partners authentication)
  await query(`
    CREATE TABLE IF NOT EXISTS event_users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      password VARCHAR(255) NOT NULL,
      role VARCHAR(50) NOT NULL, -- 'SUPER_ADMIN' or 'PARTNER'
      phone VARCHAR(50),
      avatar VARCHAR(500),
      is_active BOOLEAN DEFAULT TRUE,
      last_login TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 1.5 event_partner_roles table (dynamic roles definition)
  await query(`
    CREATE TABLE IF NOT EXISTS event_partner_roles (
      id SERIAL PRIMARY KEY,
      role_name VARCHAR(150) NOT NULL,
      department VARCHAR(150) NOT NULL,
      description TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 2. partners profile table (10 partners tracking)
  await query(`
    CREATE TABLE IF NOT EXISTS event_partners (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      partner_code VARCHAR(50) UNIQUE NOT NULL,
      designation VARCHAR(150),
      department VARCHAR(150),
      share_percentage NUMERIC(5,2) DEFAULT 10.00,
      total_contribution_pledged NUMERIC(12,2) DEFAULT 100000.00,
      total_contribution_paid NUMERIC(12,2) DEFAULT 0.00,
      total_reimbursement_pending NUMERIC(12,2) DEFAULT 0.00,
      total_reimbursement_paid NUMERIC(12,2) DEFAULT 0.00,
      status VARCHAR(50) DEFAULT 'ACTIVE', -- 'ACTIVE', 'INACTIVE'
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 3. events master table
  await query(`
    CREATE TABLE IF NOT EXISTS event_master (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      slug VARCHAR(255) UNIQUE NOT NULL,
      description TEXT,
      category VARCHAR(100) NOT NULL,
      event_date DATE NOT NULL,
      venue VARCHAR(255) NOT NULL,
      location VARCHAR(255) NOT NULL,
      coordinator_id INTEGER,
      coordinator_name VARCHAR(255),
      estimated_budget NUMERIC(12,2) DEFAULT 0.00,
      expected_sponsorship NUMERIC(12,2) DEFAULT 0.00,
      expected_partner_contribution NUMERIC(12,2) DEFAULT 0.00,
      banner_url VARCHAR(500),
      status VARCHAR(50) DEFAULT 'DRAFT', -- 'DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'ONGOING', 'COMPLETED', 'CLOSED'
      approval_notes TEXT,
      approved_by VARCHAR(255),
      approved_at TIMESTAMP,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 4. event_partner_assignments table
  await query(`
    CREATE TABLE IF NOT EXISTS event_partner_assignments (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL,
      partner_id INTEGER NOT NULL,
      role_in_event VARCHAR(100) DEFAULT 'Partner',
      assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 5. event_budgets table
  await query(`
    CREATE TABLE IF NOT EXISTS event_budgets (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL,
      total_estimated_budget NUMERIC(12,2) NOT NULL,
      total_actual_expenses NUMERIC(12,2) DEFAULT 0.00,
      remaining_budget NUMERIC(12,2) DEFAULT 0.00,
      status VARCHAR(50) DEFAULT 'APPROVED', -- 'PENDING_APPROVAL', 'APPROVED', 'REVISED'
      approved_by VARCHAR(255),
      approved_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 6. budget_categories table
  await query(`
    CREATE TABLE IF NOT EXISTS event_budget_categories (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL,
      category_name VARCHAR(150) NOT NULL,
      allocated_amount NUMERIC(12,2) NOT NULL,
      spent_amount NUMERIC(12,2) DEFAULT 0.00,
      remaining_amount NUMERIC(12,2) DEFAULT 0.00,
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 6.5 Master Brand Sponsors Directory
  await query(`
    CREATE TABLE IF NOT EXISTS event_brand_sponsors (
      id SERIAL PRIMARY KEY,
      brand_name VARCHAR(255) NOT NULL,
      owner_name VARCHAR(255) NOT NULL,
      phone VARCHAR(50) NOT NULL,
      email VARCHAR(255),
      logo_url TEXT,
      category VARCHAR(150) DEFAULT 'Food & Beverage',
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 7. sponsors table (linked to events)
  await query(`
    CREATE TABLE IF NOT EXISTS event_sponsors (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL,
      brand_id INTEGER,
      partner_id INTEGER,
      sponsor_name VARCHAR(255) NOT NULL,
      company_name VARCHAR(255) NOT NULL,
      contact_person VARCHAR(255),
      mobile VARCHAR(50),
      email VARCHAR(255),
      logo_url TEXT,
      sponsorship_package VARCHAR(100), -- 'Title Sponsor', 'Platinum', 'Gold', 'Silver', 'Associate'
      agreed_amount NUMERIC(12,2) NOT NULL,
      amount_received NUMERIC(12,2) DEFAULT 0.00,
      pending_amount NUMERIC(12,2) DEFAULT 0.00,
      status VARCHAR(50) DEFAULT 'PLEDGED', -- 'PLEDGED', 'PARTIALLY_PAID', 'FULLY_PAID'
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 8. sponsorship_payments table (multiple installments supported)
  await query(`
    CREATE TABLE IF NOT EXISTS event_sponsorship_payments (
      id SERIAL PRIMARY KEY,
      sponsor_id INTEGER NOT NULL,
      event_id INTEGER NOT NULL,
      partner_id INTEGER,
      installment_number INTEGER DEFAULT 1,
      amount NUMERIC(12,2) NOT NULL,
      payment_date DATE NOT NULL,
      payment_method VARCHAR(50) NOT NULL, -- 'Bank Transfer', 'UPI', 'Cheque', 'Cash', 'Card'
      transaction_reference VARCHAR(150),
      proof_document_url VARCHAR(500),
      status VARCHAR(50) DEFAULT 'COMPLETED',
      recorded_by VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 9. partner_contributions table
  await query(`
    CREATE TABLE IF NOT EXISTS event_partner_contributions (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL,
      partner_id INTEGER NOT NULL,
      expected_amount NUMERIC(12,2) DEFAULT 0.00,
      amount NUMERIC(12,2) NOT NULL,
      payment_date DATE NOT NULL,
      payment_method VARCHAR(50) NOT NULL,
      transaction_reference VARCHAR(150),
      proof_document_url VARCHAR(500),
      status VARCHAR(50) DEFAULT 'VERIFIED', -- 'PENDING', 'VERIFIED', 'REJECTED'
      verified_by VARCHAR(255),
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 10. expenses table
  await query(`
    CREATE TABLE IF NOT EXISTS event_expenses (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL,
      partner_id INTEGER NOT NULL,
      budget_category_id INTEGER,
      expense_title VARCHAR(255) NOT NULL,
      description TEXT,
      amount NUMERIC(12,2) NOT NULL,
      expense_date DATE NOT NULL,
      payment_method VARCHAR(50) NOT NULL,
      payment_source VARCHAR(50) NOT NULL, -- 'EVENT_FUNDS' (Company/Event Fund) or 'PARTNER_PERSONAL' (Personal Money)
      receipt_url VARCHAR(500),
      status VARCHAR(50) DEFAULT 'PENDING', -- 'PENDING', 'APPROVED', 'REJECTED', 'REIMBURSEMENT_PENDING', 'REIMBURSED'
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 11. expense_approvals history table
  await query(`
    CREATE TABLE IF NOT EXISTS event_expense_approvals (
      id SERIAL PRIMARY KEY,
      expense_id INTEGER NOT NULL,
      approved_by VARCHAR(255) NOT NULL,
      status VARCHAR(50) NOT NULL,
      comments TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 12. reimbursements table (Distinguish partner investments from recoverable personal advances)
  await query(`
    CREATE TABLE IF NOT EXISTS event_reimbursements (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL,
      partner_id INTEGER NOT NULL,
      expense_id INTEGER,
      amount_requested NUMERIC(12,2) NOT NULL,
      amount_paid NUMERIC(12,2) DEFAULT 0.00,
      payment_reference VARCHAR(150),
      payment_proof_url VARCHAR(500),
      payment_date DATE,
      payment_method VARCHAR(50),
      status VARCHAR(50) DEFAULT 'PENDING', -- 'PENDING', 'APPROVED', 'PAID', 'REJECTED'
      notes TEXT,
      processed_by VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 13. financial_transactions centralized ledger
  await query(`
    CREATE TABLE IF NOT EXISTS event_financial_transactions (
      id SERIAL PRIMARY KEY,
      transaction_ref VARCHAR(100) UNIQUE NOT NULL,
      event_id INTEGER NOT NULL,
      user_id INTEGER,
      partner_id INTEGER,
      transaction_type VARCHAR(50) NOT NULL, -- 'SPONSORSHIP_INCOME', 'PARTNER_CONTRIBUTION', 'EVENT_EXPENSE', 'PARTNER_ADVANCE', 'PARTNER_REIMBURSEMENT', 'REFUND', 'ADJUSTMENT'
      amount NUMERIC(12,2) NOT NULL,
      transaction_date DATE NOT NULL,
      payment_method VARCHAR(50),
      reference_number VARCHAR(150),
      proof_document_url VARCHAR(500),
      status VARCHAR(50) DEFAULT 'COMPLETED', -- 'PENDING', 'APPROVED', 'COMPLETED', 'REJECTED'
      description TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 14. documents table
  await query(`
    CREATE TABLE IF NOT EXISTS event_documents (
      id SERIAL PRIMARY KEY,
      event_id INTEGER,
      uploaded_by INTEGER,
      partner_id INTEGER,
      document_type VARCHAR(100), -- 'BILL', 'RECEIPT', 'SPONSOR_PROOF', 'CONTRIBUTION_PROOF', 'REIMBURSEMENT_PROOF', 'EVENT_BANNER'
      document_name VARCHAR(255) NOT NULL,
      file_url VARCHAR(500) NOT NULL,
      file_size INTEGER,
      mime_type VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 15. notifications table
  await query(`
    CREATE TABLE IF NOT EXISTS event_notifications (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      partner_id INTEGER,
      title VARCHAR(255) NOT NULL,
      message TEXT NOT NULL,
      type VARCHAR(50) DEFAULT 'INFO', -- 'INFO', 'SUCCESS', 'WARNING', 'ALERT'
      related_event_id INTEGER,
      is_read BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 16. audit_logs append-only table (No delete, no edit)
  await query(`
    CREATE TABLE IF NOT EXISTS event_audit_logs (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      user_name VARCHAR(255) NOT NULL,
      user_role VARCHAR(50) NOT NULL,
      partner_id INTEGER,
      event_id INTEGER,
      action_type VARCHAR(100) NOT NULL,
      description TEXT NOT NULL,
      previous_value TEXT,
      new_value TEXT,
      ip_address VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 17. emergency_funds table (Partner emergency cash advances disbursed by Account Manager)
  await query(`
    CREATE TABLE IF NOT EXISTS event_emergency_funds (
      id SERIAL PRIMARY KEY,
      request_code VARCHAR(50) UNIQUE,
      partner_id INTEGER NOT NULL,
      event_id INTEGER,
      amount_requested NUMERIC(12,2) NOT NULL,
      amount_disbursed NUMERIC(12,2) DEFAULT 0.00,
      purpose TEXT NOT NULL,
      urgency_reason TEXT,
      required_by_date DATE,
      bank_details TEXT,
      status VARCHAR(50) DEFAULT 'PENDING', -- 'PENDING', 'DISBURSED', 'REJECTED', 'SETTLED'
      disbursed_by_role VARCHAR(100) DEFAULT 'Account Manager',
      disbursed_by_name VARCHAR(150),
      disbursed_at TIMESTAMP,
      payment_method VARCHAR(50) DEFAULT 'Bank Transfer',
      transaction_ref VARCHAR(150),
      rejection_reason TEXT,
      settled_at TIMESTAMP,
      settled_notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  console.log('✅ All 17 Event Management database tables verified successfully.');

  // Ensure event_sponsors has brand_id and logo_url if table already existed
  try {
    await query("ALTER TABLE event_sponsors ADD COLUMN brand_id INTEGER");
  } catch (e) {}
  try {
    await query("ALTER TABLE event_sponsors ADD COLUMN logo_url TEXT");
  } catch (e) {}

  // Seed default Brand Sponsors into Directory
  try {
    const brandsCountRes = await query("SELECT COUNT(*) as count FROM event_brand_sponsors");
    const count = parseInt(brandsCountRes.rows[0]?.count || 0, 10);
    if (count === 0) {
      const defaultBrands = [
        { brand: 'Sri Krishna Sweets', owner: 'M. Ramanathan', phone: '+91 98400 12345', email: 'raman@srikrishnasweets.com', category: 'Traditional Festive Sweets', logo: 'https://images.unsplash.com/photo-1541832676-9b763b0239ab?w=150&auto=format&fit=crop&q=60' },
        { brand: 'Aachi Masala', owner: 'K. Suresh', phone: '+91 98400 54321', email: 'sponsorship@aachifoods.com', category: 'Spices & Culinary', logo: 'https://images.unsplash.com/photo-1596040033229-a9821ebd058d?w=150&auto=format&fit=crop&q=60' },
        { brand: 'Udhayam Agro Foods', owner: 'P. Natarajan', phone: '+91 98400 98765', email: 'natarajan@udhayamagro.com', category: 'Agro & Pulses', logo: 'https://images.unsplash.com/photo-1586201375761-83865001e31c?w=150&auto=format&fit=crop&q=60' },
        { brand: 'SVS Foods', owner: 'S. V. Sundaram', phone: '+91 98400 33445', email: 'contact@svsfoods.com', category: 'Packaged Foods & Savories', logo: 'https://images.unsplash.com/photo-1509440159596-0249088772ff?w=150&auto=format&fit=crop&q=60' }
      ];

      for (const b of defaultBrands) {
        await query(`
          INSERT INTO event_brand_sponsors (brand_name, owner_name, phone, email, category, logo_url, notes)
          VALUES ($1, $2, $3, $4, $5, $6, 'Verified Premier Festival Partner')
        `, [b.brand, b.owner, b.phone, b.email, b.category, b.logo]);
      }
      console.log('🏢 Seeded 4 default Brand Sponsors into Directory.');
    }
  } catch (e) {
    console.warn('Brand sponsors seeding note:', e.message);
  }

  // ==========================================
  // AUTO-SEED SUPER ADMIN & 10 PARTNERS
  // ==========================================
  await seedEventUsersAndData();
}

/**
 * Seed Super Admin and 10 Partners with realistic sample event data
 */
async function seedEventUsersAndData() {
  // Ensure department column in event_partners
  try {
    await query('ALTER TABLE event_partners ADD COLUMN department VARCHAR(150)');
  } catch (e) {
    // Column already exists
  }

  // Seed default dynamic roles if empty
  try {
    const rolesCountRes = await query('SELECT COUNT(*) as count FROM event_partner_roles');
    if (parseInt(rolesCountRes.rows[0]?.count || 0, 10) === 0) {
      const defaultRoles = [
        { name: 'Sponsorship Partner', dept: 'Sponsorship & Funds', desc: 'Adds and manages sponsor funds, brand directory, and sponsorship packages' },
        { name: 'Finance & Accounts Partner', dept: 'Finance & Accounts', desc: 'Manages capital contributions, payment ledger, and claims verification' },
        { name: 'Operations Partner', dept: 'Operations', desc: 'Event planning, operational coordination, and venue execution' },
        { name: 'Marketing & PR Partner', dept: 'Marketing & PR', desc: 'Marketing campaigns, promotions, and public relations' },
        { name: 'Logistics Partner', dept: 'Logistics', desc: 'Material procurement, shipping, and equipment logistics' },
        { name: 'Venue & Production Partner', dept: 'Production', desc: 'Stage setup, lighting, sound, and on-site production' },
        { name: 'Hospitality Partner', dept: 'Hospitality', desc: 'VIP reception, food stalls, and guest catering' },
        { name: 'Vendor Relations Partner', dept: 'Vendor Relations', desc: 'Vendor quotes, contracts, and supplier management' },
        { name: 'Creative & Media Partner', dept: 'Creative & Media', desc: 'Photography, videography, creatives, and digital assets' },
        { name: 'Managing Partner', dept: 'Executive Management', desc: 'Overall executive oversight, governance, and partner coordination' }
      ];
      for (const r of defaultRoles) {
        await query(`
          INSERT INTO event_partner_roles (role_name, department, description)
          VALUES ($1, $2, $3)
        `, [r.name, r.dept, r.desc]);
      }
    }
  } catch (err) {
    console.error('Error seeding default roles:', err);
  }

  const usersCountRes = await query('SELECT COUNT(*) as count FROM event_users');
  const userCount = parseInt(usersCountRes.rows[0]?.count || 0, 10);

  if (userCount > 0) {
    return; // Already seeded
  }

  console.log('🌱 Seeding Super Admin and 10 Partners accounts...');
  const salt = await bcrypt.genSalt(10);
  const defaultPasswordHash = await bcrypt.hash('Partner123!', salt);
  const superAdminPasswordHash = await bcrypt.hash('SuperAdmin123!', salt);

  // 1. Seed Super Admin
  const adminRes = await query(`
    INSERT INTO event_users (name, email, password, role, phone, is_active)
    VALUES ($1, $2, $3, $4, $5, TRUE)
  `, [
    'Super Admin',
    'superadmin@chitricreations.com',
    superAdminPasswordHash,
    'SUPER_ADMIN',
    '+91 98765 43210'
  ]);

  // 2. 10 Partners data
  const partnersData = [
    { name: 'Anand Kumar', email: 'partner1@chitricreations.com', phone: '+91 98401 11001', code: 'PARTNER-01', designation: 'Managing Partner' },
    { name: 'Priya Sundaram', email: 'partner2@chitricreations.com', phone: '+91 98402 22002', code: 'PARTNER-02', designation: 'Finance & Accounts Partner' },
    { name: 'Rajesh Kannan', email: 'partner3@chitricreations.com', phone: '+91 98403 33003', code: 'PARTNER-03', designation: 'Operations Partner' },
    { name: 'Divya Bharathi', email: 'partner4@chitricreations.com', phone: '+91 98404 44004', code: 'PARTNER-04', designation: 'Marketing & PR Partner' },
    { name: 'Karthik Raja', email: 'partner5@chitricreations.com', phone: '+91 98405 55005', code: 'PARTNER-05', designation: 'Sponsorship Partner' },
    { name: 'Meenakshi Iyer', email: 'partner6@chitricreations.com', phone: '+91 98406 66006', code: 'PARTNER-06', designation: 'Logistics Partner' },
    { name: 'Vignesh Waran', email: 'partner7@chitricreations.com', phone: '+91 98407 77007', code: 'PARTNER-07', designation: 'Venue & Production Partner' },
    { name: 'Sneha Reddy', email: 'partner8@chitricreations.com', phone: '+91 98408 88008', code: 'PARTNER-08', designation: 'Hospitality Partner' },
    { name: 'Suresh Babu', email: 'partner9@chitricreations.com', phone: '+91 98409 99009', code: 'PARTNER-09', designation: 'Vendor Relations Partner' },
    { name: 'Kripa Shankari', email: 'partner10@chitricreations.com', phone: '+91 98410 00010', code: 'PARTNER-10', designation: 'Creative & Media Partner' }
  ];

  for (let i = 0; i < partnersData.length; i++) {
    const p = partnersData[i];
    await query(`
      INSERT INTO event_users (name, email, password, role, phone, is_active)
      VALUES ($1, $2, $3, 'PARTNER', $4, TRUE)
    `, [p.name, p.email, defaultPasswordHash, p.phone]);

    // Fetch user id
    const uRes = await query('SELECT id FROM event_users WHERE email = $1', [p.email]);
    const userId = uRes.rows[0].id;

    await query(`
      INSERT INTO event_partners (user_id, partner_code, designation, share_percentage, total_contribution_pledged, total_contribution_paid, total_reimbursement_pending, total_reimbursement_paid, status)
      VALUES ($1, $2, $3, 10.00, 100000.00, 10000.00, 0.00, 0.00, 'ACTIVE')
    `, [userId, p.code, p.designation]);
  }

  // 3. Seed Sample Showcase Event: "Digital Diwali Festival 2026"
  await query(`
    INSERT INTO event_master (
      name, slug, description, category, event_date, venue, location,
      coordinator_id, coordinator_name, estimated_budget, expected_sponsorship,
      expected_partner_contribution, banner_url, status, approved_by, approved_at, created_by
    ) VALUES (
      'Digital Diwali Festival 2026',
      'digital-diwali-festival-2026',
      'Grand state-level festive confectionery, live cooking masterclass, and cultural celebration.',
      'Cultural & Culinary',
      '2026-11-15',
      'Chennai Trade Centre, Nandambakkam',
      'Chennai, Tamil Nadu',
      1,
      'Anand Kumar',
      500000.00,
      400000.00,
      100000.00,
      'https://images.unsplash.com/photo-1514565131-fce0801e5785?w=1200&q=80',
      'APPROVED',
      'Super Admin',
      NOW(),
      1
    )
  `);

  const eventRes = await query("SELECT id FROM event_master WHERE slug = 'digital-diwali-festival-2026'");
  const eventId = eventRes.rows[0]?.id || 1;

  // Budget
  await query(`
    INSERT INTO event_budgets (event_id, total_estimated_budget, total_actual_expenses, remaining_budget, status, approved_by, approved_at)
    VALUES ($1, 500000.00, 225000.00, 275000.00, 'APPROVED', 'Super Admin', NOW())
  `, [eventId]);

  // Budget categories
  const categories = [
    { name: 'Venue & Audio Setup', allocated: 100000.00, spent: 40000.00 },
    { name: 'Food & Catering', allocated: 75000.00, spent: 30000.00 },
    { name: 'Marketing & Digital Ads', allocated: 50000.00, spent: 25000.00 },
    { name: 'Decorations & Festive Lighting', allocated: 50000.00, spent: 20000.00 },
    { name: 'Technical Setup & Live Stream', allocated: 75000.00, spent: 50000.00 },
    { name: 'Prizes & Awards', allocated: 50000.00, spent: 35000.00 },
    { name: 'Other Contingencies', allocated: 100000.00, spent: 25000.00 }
  ];

  for (const cat of categories) {
    await query(`
      INSERT INTO event_budget_categories (event_id, category_name, allocated_amount, spent_amount, remaining_amount, notes)
      VALUES ($1, $2, $3, $4, $5, 'Standard festival allocation')
    `, [eventId, cat.name, cat.allocated, cat.spent, cat.allocated - cat.spent]);
  }

  // Assign all 10 partners to the event
  const partnersRes = await query('SELECT id FROM event_partners');
  for (const p of partnersRes.rows) {
    await query(`
      INSERT INTO event_partner_assignments (event_id, partner_id, role_in_event)
      VALUES ($1, $2, 'Executive Committee Partner')
    `, [eventId, p.id]);
  }

  // Seed Sponsors
  await query(`
    INSERT INTO event_sponsors (event_id, partner_id, sponsor_name, company_name, contact_person, mobile, email, sponsorship_package, agreed_amount, amount_received, pending_amount, status)
    VALUES
      ($1, 5, 'Sri Krishna Sweets', 'Sri Krishna Sweets Pvt Ltd', 'M. Ramanathan', '+91 98400 12345', 'raman@srikrishnasweets.com', 'Title Sponsor', 200000.00, 150000.00, 50000.00, 'PARTIALLY_PAID'),
      ($1, 5, 'Aachi Masala', 'Aachi Foods India', 'K. Suresh', '+91 98400 54321', 'sponsorship@aachifoods.com', 'Associate Sponsor', 100000.00, 100000.00, 0.00, 'FULLY_PAID'),
      ($1, 1, 'Udhayam Agro Foods', 'Udhayam Agro Mills', 'P. Natarajan', '+91 98400 98765', 'natarajan@udhayamagro.com', 'Gold Sponsor', 100000.00, 50000.00, 50000.00, 'PARTIALLY_PAID')
  `, [eventId]);

  // Seed Sponsor Payments
  const sRes = await query('SELECT id, agreed_amount FROM event_sponsors WHERE event_id = $1', [eventId]);
  if (sRes.rows.length >= 3) {
    await query(`
      INSERT INTO event_sponsorship_payments (sponsor_id, event_id, partner_id, installment_number, amount, payment_date, payment_method, transaction_reference, status, recorded_by)
      VALUES
        ($1, $4, 5, 1, 100000.00, '2026-10-15', 'Bank Transfer', 'HDFC78901234', 'COMPLETED', 'Karthik Raja'),
        ($1, $4, 5, 2, 50000.00, '2026-11-01', 'Bank Transfer', 'HDFC78905678', 'COMPLETED', 'Karthik Raja'),
        ($2, $4, 5, 1, 100000.00, '2026-10-20', 'UPI', 'UPI_AACHI_9911', 'COMPLETED', 'Karthik Raja'),
        ($3, $4, 1, 1, 50000.00, '2026-10-25', 'Cheque', 'CHQ_887766', 'COMPLETED', 'Anand Kumar')
    `, [sRes.rows[0].id, sRes.rows[1].id, sRes.rows[2].id, eventId]);
  }

  // Seed Partner Contributions (₹10,000 each for 10 partners = ₹1,00,000)
  for (let i = 0; i < partnersRes.rows.length; i++) {
    const pId = partnersRes.rows[i].id;
    await query(`
      INSERT INTO event_partner_contributions (event_id, partner_id, expected_amount, amount, payment_date, payment_method, transaction_reference, status, verified_by, notes)
      VALUES ($1, $2, 10000.00, 10000.00, '2026-10-10', 'UPI', $3, 'VERIFIED', 'Super Admin', 'Initial Festive Partner Contribution')
    `, [eventId, pId, `UPI_PARTNER_CONTRIB_${i + 1}`]);
  }

  // Seed Expenses (Company Fund vs Personal Fund)
  await query(`
    INSERT INTO event_expenses (
      event_id, partner_id, budget_category_id, expense_title, description,
      amount, expense_date, payment_method, payment_source, receipt_url, status, notes
    ) VALUES
      ($1, 1, 1, 'Advance for Hall Booking', 'Chennai Trade Centre main hall security deposit and initial booking', 40000.00, '2026-10-18', 'Bank Transfer', 'EVENT_FUNDS', '/uploads/receipt_hall.pdf', 'APPROVED', 'Approved by Super Admin on 19th Oct'),
      ($1, 2, 2, 'Live Cooking Chef Ingredients', 'Premium dry fruits, ghee, milk solids, and packaging containers', 25000.00, '2026-10-22', 'Card', 'PARTNER_PERSONAL', '/uploads/receipt_ingredients.pdf', 'APPROVED', 'Paid personally by Priya Sundaram. Eligible for reimbursement.'),
      ($1, 4, 3, 'Meta & Google Ad Campaign', 'Social media reach across Tamil Nadu food community', 25000.00, '2026-10-28', 'UPI', 'EVENT_FUNDS', '/uploads/receipt_ads.pdf', 'APPROVED', 'Invoiced to company account'),
      ($1, 7, 5, 'Stage LED Backdrop & Sound Rigging', 'High-definition 4K LED backdrop setup for live awards ceremony', 50000.00, '2026-11-02', 'Bank Transfer', 'EVENT_FUNDS', '/uploads/receipt_led.pdf', 'APPROVED', 'Vendor verified')
  `, [eventId]);

  // Seed Reimbursement for the personal expense
  const personalExpRes = await query("SELECT id FROM event_expenses WHERE payment_source = 'PARTNER_PERSONAL' LIMIT 1");
  if (personalExpRes.rows.length > 0) {
    await query(`
      INSERT INTO event_reimbursements (
        event_id, partner_id, expense_id, amount_requested, amount_paid,
        payment_reference, payment_date, payment_method, status, notes, processed_by
      ) VALUES (
        $1, 2, $2, 25000.00, 25000.00,
        'NEFT_REIMB_88190', '2026-10-25', 'Bank Transfer', 'PAID',
        'Reimbursement cleared to Priya Sundaram ICICI Account', 'Super Admin'
      )
    `, [eventId, personalExpRes.rows[0].id]);
  }

  // Seed Centralized Financial Transactions Ledger
  await query(`
    INSERT INTO event_financial_transactions (
      transaction_ref, event_id, user_id, partner_id, transaction_type,
      amount, transaction_date, payment_method, reference_number, status, description
    ) VALUES
      ('TXN-SPON-001', $1, 1, 5, 'SPONSORSHIP_INCOME', 100000.00, '2026-10-15', 'Bank Transfer', 'HDFC78901234', 'COMPLETED', 'Installment 1 from Sri Krishna Sweets'),
      ('TXN-SPON-002', $1, 1, 5, 'SPONSORSHIP_INCOME', 100000.00, '2026-10-20', 'UPI', 'UPI_AACHI_9911', 'COMPLETED', 'Full Payment from Aachi Masala'),
      ('TXN-SPON-003', $1, 1, 1, 'SPONSORSHIP_INCOME', 50000.00, '2026-10-25', 'Cheque', 'CHQ_887766', 'COMPLETED', 'Installment 1 from Udhayam Agro Foods'),
      ('TXN-CONTRIB-001', $1, 1, 1, 'PARTNER_CONTRIBUTION', 100000.00, '2026-10-10', 'UPI', 'POOL_CONTRIB_10', 'COMPLETED', 'Consolidated Partner Contributions (10 Partners x 10,000)'),
      ('TXN-EXP-001', $1, 1, 1, 'EVENT_EXPENSE', 40000.00, '2026-10-18', 'Bank Transfer', 'HDFC_EXP_01', 'COMPLETED', 'Advance for Hall Booking at Chennai Trade Centre'),
      ('TXN-EXP-002', $1, 1, 4, 'EVENT_EXPENSE', 25000.00, '2026-10-28', 'UPI', 'UPI_META_ADS', 'COMPLETED', 'Meta & Google Ad Campaign'),
      ('TXN-EXP-003', $1, 1, 7, 'EVENT_EXPENSE', 50000.00, '2026-11-02', 'Bank Transfer', 'NEFT_LED_RIG', 'COMPLETED', 'Stage LED Backdrop & Sound Rigging'),
      ('TXN-REIMB-001', $1, 1, 2, 'PARTNER_REIMBURSEMENT', 25000.00, '2026-10-25', 'Bank Transfer', 'NEFT_REIMB_88190', 'COMPLETED', 'Reimbursement paid to Priya Sundaram for Chef Ingredients')
  `, [eventId]);

  // Seed Notifications
  await query(`
    INSERT INTO event_notifications (user_id, partner_id, title, message, type, related_event_id, is_read)
    VALUES
      (1, NULL, 'Event Approved', 'Digital Diwali Festival 2026 has been approved and budget active.', 'SUCCESS', $1, TRUE),
      (1, 5, 'Sponsorship Received', '₹1,00,000 received from Sri Krishna Sweets (Installment 1).', 'SUCCESS', $1, TRUE),
      (1, 2, 'Reimbursement Processed', 'Your reimbursement of ₹25,000 for Chef Ingredients has been paid.', 'SUCCESS', $1, TRUE),
      (1, NULL, 'Partner Contribution Complete', 'All 10 partners have successfully completed their ₹10,000 contribution.', 'INFO', $1, FALSE)
  `, [eventId]);

  // Seed Audit Logs
  await query(`
    INSERT INTO event_audit_logs (user_id, user_name, user_role, partner_id, event_id, action_type, description, previous_value, new_value, ip_address)
    VALUES
      (1, 'Super Admin', 'SUPER_ADMIN', NULL, $1, 'EVENT_APPROVED', 'Approved event Digital Diwali Festival 2026 and released budget', 'PENDING_APPROVAL', 'APPROVED', '127.0.0.1'),
      (5, 'Karthik Raja', 'PARTNER', 5, $1, 'SPONSOR_ADDED', 'Added Sri Krishna Sweets as Title Sponsor with ₹2,00,000 package', 'NULL', '200000', '127.0.0.1'),
      (5, 'Karthik Raja', 'PARTNER', 5, $1, 'SPONSORSHIP_PAYMENT_RECORDED', 'Recorded ₹1,00,000 installment via HDFC Bank Transfer', '0', '100000', '127.0.0.1'),
      (2, 'Priya Sundaram', 'PARTNER', 2, $1, 'EXPENSE_SUBMITTED', 'Submitted personal expense of ₹25,000 for Chef Ingredients', 'NULL', '25000', '127.0.0.1'),
      (1, 'Super Admin', 'SUPER_ADMIN', NULL, $1, 'REIMBURSEMENT_PROCESSED', 'Cleared ₹25,000 reimbursement to Priya Sundaram via NEFT', 'PENDING', 'PAID', '127.0.0.1')
  `, [eventId]);

  console.log('🎉 Seeding completed! 1 Super Admin, 10 Partners, and Showcase Event "Digital Diwali Festival 2026" ready.');
}

let eventInitPromise = null;
function ensureEventDbReady() {
  if (!eventInitPromise) {
    eventInitPromise = initEventManagementDb().catch((err) => {
      eventInitPromise = null;
      throw err;
    });
  }
  return eventInitPromise;
}

module.exports = {
  query,
  initEventManagementDb,
  ensureEventDbReady,
  pgPool
};
