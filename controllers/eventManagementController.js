const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { query } = require('../config/eventManagementDb');

const JWT_SECRET = process.env.JWT_SECRET || 'event_mgmt_super_secret_jwt_key_2026';

// Helper: Log audit trail (append-only)
async function logAudit({ userId, userName, userRole, partnerId = null, eventId = null, actionType, description, prevValue = null, newValue = null, ipAddress = '127.0.0.1' }) {
  try {
    await query(`
      INSERT INTO event_audit_logs (user_id, user_name, user_role, partner_id, event_id, action_type, description, previous_value, new_value, ip_address)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    `, [
      userId,
      userName || 'System',
      userRole || 'PARTNER',
      partnerId,
      eventId,
      actionType,
      description,
      prevValue ? String(prevValue) : null,
      newValue ? String(newValue) : null,
      ipAddress
    ]);
  } catch (err) {
    console.error('Audit log write error:', err.message);
  }
}

// Helper: Create notification
async function createNotification({ userId = null, partnerId = null, title, message, type = 'INFO', eventId = null }) {
  try {
    await query(`
      INSERT INTO event_notifications (user_id, partner_id, title, message, type, related_event_id, is_read)
      VALUES ($1, $2, $3, $4, $5, $6, FALSE)
    `, [userId, partnerId, title, message, type, eventId]);
  } catch (err) {
    console.error('Notification create error:', err.message);
  }
}

// Helper: Generate unique transaction ref
function generateTxnRef(prefix = 'TXN') {
  const timestamp = Date.now().toString(36).toUpperCase();
  const random = Math.floor(1000 + Math.random() * 9000);
  return `${prefix}-${timestamp}-${random}`;
}

// ==========================================
// 1. AUTHENTICATION CONTROLLERS
// ==========================================

exports.adminLogin = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const userRes = await query('SELECT * FROM event_users WHERE LOWER(email) = $1 AND role = $2', [cleanEmail, 'SUPER_ADMIN']);
    
    if (userRes.rows.length === 0) {
      return res.status(401).json({ success: false, message: 'Invalid Super Admin credentials' });
    }

    const user = userRes.rows[0];
    if (!user.is_active) {
      return res.status(403).json({ success: false, message: 'This admin account has been deactivated' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid Super Admin credentials' });
    }

    // Update last login
    await query('UPDATE event_users SET last_login = NOW() WHERE id = $1', [user.id]);

    const token = jwt.sign(
      { id: user.id, name: user.name, email: user.email, role: 'SUPER_ADMIN' },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    await logAudit({
      userId: user.id,
      userName: user.name,
      userRole: 'SUPER_ADMIN',
      actionType: 'ADMIN_LOGIN',
      description: 'Super Admin logged in successfully',
      ipAddress: req.ip || req.headers['x-forwarded-for'] || '127.0.0.1'
    });

    return res.json({
      success: true,
      message: 'Super Admin authenticated successfully',
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        phone: user.phone
      }
    });
  } catch (err) {
    console.error('Admin login error:', err);
    return res.status(500).json({ success: false, message: 'Server error during admin login' });
  }
};

exports.partnerLogin = async (req, res) => {
  try {
    const { loginId, password } = req.body; // Can be email or partner_code
    if (!loginId || !password) {
      return res.status(400).json({ success: false, message: 'Partner ID / Email and password are required' });
    }

    const cleanLogin = loginId.trim().toLowerCase();

    // Query user by email OR partner_code
    const partnerRes = await query(`
      SELECT u.id as user_id, u.name, u.email, u.password, u.role, u.phone, u.is_active,
             p.id as partner_id, p.partner_code, p.designation, p.share_percentage
      FROM event_users u
      JOIN event_partners p ON u.id = p.user_id
      WHERE (LOWER(u.email) = $1 OR LOWER(p.partner_code) = $1)
        AND u.role = 'PARTNER'
    `, [cleanLogin]);

    if (partnerRes.rows.length === 0) {
      return res.status(401).json({ success: false, message: 'Invalid Partner credentials' });
    }

    const partner = partnerRes.rows[0];
    if (!partner.is_active) {
      return res.status(403).json({ success: false, message: 'This partner account is inactive. Please contact Super Admin.' });
    }

    const isMatch = await bcrypt.compare(password, partner.password);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid Partner credentials' });
    }

    // Update last login
    await query('UPDATE event_users SET last_login = NOW() WHERE id = $1', [partner.user_id]);

    const token = jwt.sign(
      {
        id: partner.user_id,
        partnerId: partner.partner_id,
        partnerCode: partner.partner_code,
        name: partner.name,
        email: partner.email,
        role: 'PARTNER'
      },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    await logAudit({
      userId: partner.user_id,
      userName: partner.name,
      userRole: 'PARTNER',
      partnerId: partner.partner_id,
      actionType: 'PARTNER_LOGIN',
      description: `Partner ${partner.name} (${partner.partner_code}) logged in successfully`,
      ipAddress: req.ip || req.headers['x-forwarded-for'] || '127.0.0.1'
    });

    return res.json({
      success: true,
      message: 'Partner authenticated successfully',
      token,
      partner: {
        id: partner.partner_id,
        userId: partner.user_id,
        partnerCode: partner.partner_code,
        name: partner.name,
        email: partner.email,
        phone: partner.phone,
        designation: partner.designation,
        sharePercentage: partner.share_percentage,
        role: 'PARTNER'
      }
    });
  } catch (err) {
    console.error('Partner login error:', err);
    return res.status(500).json({ success: false, message: 'Server error during partner login' });
  }
};

exports.getMe = async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, message: 'No authentication token provided' });
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, JWT_SECRET);

    if (decoded.role === 'SUPER_ADMIN') {
      const uRes = await query('SELECT id, name, email, role, phone FROM event_users WHERE id = $1', [decoded.id]);
      if (uRes.rows.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
      return res.json({ success: true, user: uRes.rows[0] });
    } else {
      const pRes = await query(`
        SELECT u.id as user_id, u.name, u.email, u.role, u.phone,
               p.id as partner_id, p.partner_code, p.designation, p.share_percentage,
               p.total_contribution_paid, p.total_reimbursement_pending
        FROM event_users u
        JOIN event_partners p ON u.id = p.user_id
        WHERE u.id = $1
      `, [decoded.id]);
      if (pRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Partner not found' });
      return res.json({ success: true, partner: pRes.rows[0] });
    }
  } catch (err) {
    return res.status(401).json({ success: false, message: 'Session expired or invalid token' });
  }
};

// ==========================================
// 2. FINANCIAL CALCULATIONS & DASHBOARD
// ==========================================

/**
 * Universal Financial Aggregator for an event or all events
 * Implements strict Section 9 formula:
 * - Total Collected Income = Sponsor Payments Received + Partner Contributions Received
 * - Available Event Funds = Total Collected Income - Approved Expenses Paid From Event Funds - Reimbursements Paid
 * - Remaining Event Budget = Total Estimated Budget - Total Actual Event Expenses
 * - Sponsor Pending Amount = Agreed Sponsorship - Sponsor Payments Received
 * - Partner Pending Contribution = Expected Contribution - Actual Contribution Received
 * - Partner Reimbursement Balance = Approved Personal Expenses - Reimbursements Paid
 */
async function calculateFinancials(eventId = null) {
  let eventFilter = '';
  let params = [];
  if (eventId) {
    eventFilter = 'WHERE event_id = $1';
    params = [eventId];
  }

  // 1. Events count and budget
  const eventSql = eventId
    ? 'SELECT id, name, estimated_budget, status FROM event_master WHERE id = $1'
    : 'SELECT id, name, estimated_budget, status FROM event_master';
  const eventRows = (await query(eventSql, params)).rows;

  const totalEvents = eventRows.length;
  const activeEvents = eventRows.filter(e => ['APPROVED', 'ONGOING'].includes(e.status)).length;
  const totalEstimatedBudgets = eventRows.reduce((sum, e) => sum + parseFloat(e.estimated_budget || 0), 0);

  // 2. Sponsor collections (agreed vs actual payments)
  const sponsorSql = eventId
    ? 'SELECT COALESCE(SUM(agreed_amount), 0) as agreed, COALESCE(SUM(amount_received), 0) as received, COALESCE(SUM(pending_amount), 0) as pending FROM event_sponsors WHERE event_id = $1'
    : 'SELECT COALESCE(SUM(agreed_amount), 0) as agreed, COALESCE(SUM(amount_received), 0) as received, COALESCE(SUM(pending_amount), 0) as pending FROM event_sponsors';
  const sponsorRes = (await query(sponsorSql, params)).rows[0] || {};
  const totalAgreedSponsorship = parseFloat(sponsorRes.agreed || 0);
  const totalSponsorCollections = parseFloat(sponsorRes.received || 0);
  const totalSponsorPending = Math.max(0, totalAgreedSponsorship - totalSponsorCollections);

  // 3. Partner contributions
  const cleanContribSql = eventId
    ? "SELECT COALESCE(SUM(amount), 0) as paid, COALESCE(SUM(expected_amount), 0) as expected FROM event_partner_contributions WHERE event_id = $1 AND status = 'VERIFIED'"
    : "SELECT COALESCE(SUM(amount), 0) as paid, COALESCE(SUM(expected_amount), 0) as expected FROM event_partner_contributions WHERE status = 'VERIFIED'";
  const contribRes = (await query(cleanContribSql, params)).rows[0] || {};
  const totalPartnerContributions = parseFloat(contribRes.paid || 0);
  const expectedPartnerContributions = parseFloat(contribRes.expected || 0) || 100000;
  const totalPartnerPendingContributions = Math.max(0, expectedPartnerContributions - totalPartnerContributions);

  // Total Collected Income = Sponsor Payments Received + Partner Contributions Received
  const totalCollectedIncome = totalSponsorCollections + totalPartnerContributions;

  // 4. Expenses (All, Approved, Event Funds vs Partner Personal)
  const expSql = eventId
    ? 'SELECT id, amount, status, payment_source FROM event_expenses WHERE event_id = $1'
    : 'SELECT id, amount, status, payment_source FROM event_expenses';
  const expRows = (await query(expSql, params)).rows;

  let totalApprovedExpenses = 0;
  let totalApprovedExpensesFromEventFunds = 0;
  let totalApprovedPersonalAdvances = 0;
  let pendingExpensesAmount = 0;
  let pendingExpensesCount = 0;

  expRows.forEach(exp => {
    const amt = parseFloat(exp.amount || 0);
    if (['APPROVED', 'REIMBURSED'].includes(exp.status)) {
      totalApprovedExpenses += amt;
      if (exp.payment_source === 'EVENT_FUNDS') {
        totalApprovedExpensesFromEventFunds += amt;
      } else if (exp.payment_source === 'PARTNER_PERSONAL') {
        totalApprovedPersonalAdvances += amt;
      }
    } else if (exp.status === 'PENDING') {
      pendingExpensesAmount += amt;
      pendingExpensesCount += 1;
    }
  });

  // 5. Reimbursements Paid
  const cleanReimbSql = eventId
    ? "SELECT COALESCE(SUM(amount_paid), 0) as paid, COALESCE(SUM(amount_requested), 0) as requested FROM event_reimbursements WHERE event_id = $1 AND status = 'PAID'"
    : "SELECT COALESCE(SUM(amount_paid), 0) as paid, COALESCE(SUM(amount_requested), 0) as requested FROM event_reimbursements WHERE status = 'PAID'";
  const reimbRes = (await query(cleanReimbSql, params)).rows[0] || {};
  const totalReimbursementsPaid = parseFloat(reimbRes.paid || 0);

  // Pending Reimbursements (Approved Personal Expenses - Reimbursements Paid)
  const pendingReimbursementsAmount = Math.max(0, totalApprovedPersonalAdvances - totalReimbursementsPaid);

  // 6. Emergency Funds Disbursed (from available account balance)
  let totalEmergencyFundsDisbursed = 0;
  let totalEmergencyFundsPending = 0;
  try {
    const cleanEmgSql = eventId
      ? "SELECT status, COALESCE(SUM(amount_disbursed), 0) as disbursed, COALESCE(SUM(amount_requested), 0) as requested FROM event_emergency_funds WHERE event_id = $1 GROUP BY status"
      : "SELECT status, COALESCE(SUM(amount_disbursed), 0) as disbursed, COALESCE(SUM(amount_requested), 0) as requested FROM event_emergency_funds GROUP BY status";
    const emgRows = (await query(cleanEmgSql, params)).rows;
    emgRows.forEach(row => {
      if (row.status === 'DISBURSED' || row.status === 'SETTLED') {
        totalEmergencyFundsDisbursed += parseFloat(row.disbursed || 0);
      } else if (row.status === 'PENDING') {
        totalEmergencyFundsPending += parseFloat(row.requested || 0);
      }
    });
  } catch (e) {
    // If table not yet queried
  }

  // Available Event Funds (Account Balance) = Total Collected Income - Approved Expenses Paid From Event Funds - Reimbursements Paid - Emergency Funds Disbursed
  const totalAvailableFunds = Math.max(0, totalCollectedIncome - totalApprovedExpensesFromEventFunds - totalReimbursementsPaid - totalEmergencyFundsDisbursed);

  // Remaining Event Budget = Total Estimated Budget - Total Actual Event Expenses (Approved)
  const remainingBudget = totalEstimatedBudgets - totalApprovedExpenses;

  return {
    totalEvents,
    activeEvents,
    totalEstimatedBudgets,
    totalAgreedSponsorship,
    totalSponsorCollections,
    totalSponsorPending,
    totalPartnerContributions,
    expectedPartnerContributions,
    totalPartnerPendingContributions,
    totalCollectedIncome,
    totalApprovedExpenses,
    totalApprovedExpensesFromEventFunds,
    totalApprovedPersonalAdvances,
    pendingExpensesAmount,
    pendingExpensesCount,
    totalReimbursementsPaid,
    pendingReimbursementsAmount,
    totalEmergencyFundsDisbursed,
    totalEmergencyFundsPending,
    totalAvailableFunds,
    remainingBudget
  };
}

exports.getAdminDashboard = async (req, res) => {
  try {
    const kpis = await calculateFinancials();

    // 1. Income vs Expense Chart data (by event)
    const eventsRes = await query(`
      SELECT e.id, e.name, e.estimated_budget, e.status,
             COALESCE((SELECT SUM(amount_received) FROM event_sponsors WHERE event_id = e.id), 0) as sponsor_income,
             COALESCE((SELECT SUM(amount) FROM event_partner_contributions WHERE event_id = e.id AND status = 'VERIFIED'), 0) as partner_income,
             COALESCE((SELECT SUM(amount) FROM event_expenses WHERE event_id = e.id AND status IN ('APPROVED', 'REIMBURSED')), 0) as actual_expenses
      FROM event_master e
      ORDER BY e.id DESC
      LIMIT 6
    `);

    const incomeVsExpenseChart = eventsRes.rows.map(e => {
      const income = parseFloat(e.sponsor_income) + parseFloat(e.partner_income);
      const expense = parseFloat(e.actual_expenses);
      return {
        event: e.name,
        income,
        expense,
        budget: parseFloat(e.estimated_budget)
      };
    });

    // 2. Budget Category breakdown (for showcase event or all)
    const catRes = await query(`
      SELECT category_name, SUM(allocated_amount) as allocated, SUM(spent_amount) as spent
      FROM event_budget_categories
      GROUP BY category_name
    `);

    // 3. 10 Partners Contribution Status
    const partnersContribRes = await query(`
      SELECT p.id, p.partner_code, u.name, p.designation,
             10000.00 as expected,
             COALESCE((SELECT SUM(amount) FROM event_partner_contributions WHERE partner_id = p.id AND status = 'VERIFIED'), 0) as paid
      FROM event_partners p
      JOIN event_users u ON p.user_id = u.id
      ORDER BY p.id ASC
    `);

    const partnerContributionsStatus = partnersContribRes.rows.map(p => {
      const paid = parseFloat(p.paid);
      const expected = parseFloat(p.expected);
      return {
        partnerCode: p.partner_code,
        name: p.name,
        designation: p.designation,
        expected,
        paid,
        pending: Math.max(0, expected - paid),
        isComplete: paid >= expected
      };
    });

    // 4. Recent Transactions (last 8)
    const txnsRes = await query(`
      SELECT t.*, e.name as event_name
      FROM event_financial_transactions t
      LEFT JOIN event_master e ON t.event_id = e.id
      ORDER BY t.id DESC
      LIMIT 8
    `);

    // 5. Recent Partner Activities (last 10)
    const activitiesRes = await query(`
      SELECT a.*, e.name as event_name
      FROM event_audit_logs a
      LEFT JOIN event_master e ON a.event_id = e.id
      ORDER BY a.id DESC
      LIMIT 10
    `);

    // 6. Pending Approvals list
    const pendingEvents = (await query("SELECT id, name, estimated_budget, created_at FROM event_master WHERE status = 'PENDING_APPROVAL'")).rows;
    const pendingExpenses = (await query(`
      SELECT ex.id, ex.expense_title, ex.amount, ex.payment_source, ex.created_at, e.name as event_name, u.name as partner_name
      FROM event_expenses ex
      JOIN event_master e ON ex.event_id = e.id
      JOIN event_partners p ON ex.partner_id = p.id
      JOIN event_users u ON p.user_id = u.id
      WHERE ex.status = 'PENDING'
    `)).rows;

    const pendingReimbursements = (await query(`
      SELECT r.id, r.amount_requested, r.created_at, e.name as event_name, u.name as partner_name
      FROM event_reimbursements r
      JOIN event_master e ON r.event_id = e.id
      JOIN event_partners p ON r.partner_id = p.id
      JOIN event_users u ON p.user_id = u.id
      WHERE r.status = 'PENDING'
    `)).rows;

    return res.json({
      success: true,
      kpis,
      charts: {
        incomeVsExpense: incomeVsExpenseChart,
        budgetCategories: catRes.rows,
        partnerContributions: partnerContributionsStatus
      },
      recentTransactions: txnsRes.rows,
      recentActivities: activitiesRes.rows,
      pendingApprovals: {
        events: pendingEvents,
        expenses: pendingExpenses,
        reimbursements: pendingReimbursements
      }
    });
  } catch (err) {
    console.error('Admin dashboard error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load Admin Dashboard' });
  }
};

exports.getPartnerDashboard = async (req, res) => {
  try {
    const rawPartnerId = req.query.partnerId || req.partner?.partnerId || req.user?.partnerId || 1;
    const partnerId = parseInt(rawPartnerId, 10) || 1;

    // Fetch Partner profile
    const pProfileRes = await query(`
      SELECT p.*, u.name, u.email, u.phone
      FROM event_partners p
      JOIN event_users u ON p.user_id = u.id
      WHERE p.id = $1
    `, [partnerId]);

    const partnerProfile = pProfileRes.rows[0] || {};

    // 1. My Events (assigned events or all available company events)
    let myEventsRes = await query(`
      SELECT e.*
      FROM event_master e
      JOIN event_partner_assignments a ON e.id = a.event_id
      WHERE a.partner_id = $1
      ORDER BY e.event_date ASC
    `, [partnerId]);

    if (myEventsRes.rows.length === 0) {
      myEventsRes = await query(`
        SELECT * FROM event_master
        ORDER BY event_date ASC
      `);
    }

    // 2. My Contributions
    const myContribRes = await query(`
      SELECT COALESCE(SUM(amount), 0) as paid
      FROM event_partner_contributions
      WHERE partner_id = $1 AND status = 'VERIFIED'
    `, [partnerId]);
    const myTotalContributions = parseFloat(myContribRes.rows[0]?.paid || 0);
    const myExpectedContributions = 10000.00;
    const myPendingContributions = Math.max(0, myExpectedContributions - myTotalContributions);

    // 3. My Submitted & Approved Expenses
    const myExpRes = await query(`
      SELECT
        COALESCE(SUM(amount), 0) as total_submitted,
        COALESCE(SUM(CASE WHEN status IN ('APPROVED', 'REIMBURSED') THEN amount ELSE 0 END), 0) as total_approved,
        COALESCE(SUM(CASE WHEN status = 'PENDING' THEN amount ELSE 0 END), 0) as total_pending,
        COALESCE(SUM(CASE WHEN payment_source = 'PARTNER_PERSONAL' AND status IN ('APPROVED', 'REIMBURSED') THEN amount ELSE 0 END), 0) as total_personal_advances
      FROM event_expenses
      WHERE partner_id = $1
    `, [partnerId]);
    const expStats = myExpRes.rows[0] || {};

    // 4. My Reimbursements
    const myReimbRes = await query(`
      SELECT
        COALESCE(SUM(amount_paid), 0) as total_reimbursed,
        COALESCE(SUM(CASE WHEN status = 'PENDING' THEN amount_requested ELSE 0 END), 0) as pending_reimbursements
      FROM event_reimbursements
      WHERE partner_id = $1
    `, [partnerId]);
    const reimbStats = myReimbRes.rows[0] || {};

    const myApprovedPersonalAdvances = parseFloat(expStats.total_personal_advances || 0);
    const myReimbursementsPaid = parseFloat(reimbStats.total_reimbursed || 0);
    const myPendingReimbursements = Math.max(0, myApprovedPersonalAdvances - myReimbursementsPaid);

    // 5. My Sponsors
    const mySponsorsRes = await query(`
      SELECT s.*, e.name as event_name
      FROM event_sponsors s
      JOIN event_master e ON s.event_id = e.id
      WHERE s.partner_id = $1
      ORDER BY s.id DESC
    `, [partnerId]);

    // 6. My Recent Expenses
    const myExpensesRes = await query(`
      SELECT ex.*, e.name as event_name, bc.category_name
      FROM event_expenses ex
      JOIN event_master e ON ex.event_id = e.id
      LEFT JOIN event_budget_categories bc ON ex.budget_category_id = bc.id
      WHERE ex.partner_id = $1
      ORDER BY ex.id DESC
      LIMIT 10
    `, [partnerId]);

    // 7. My Recent Activities
    const myActivitiesRes = await query(`
      SELECT a.*, e.name as event_name
      FROM event_audit_logs a
      LEFT JOIN event_master e ON a.event_id = e.id
      WHERE a.partner_id = $1
      ORDER BY a.id DESC
      LIMIT 10
    `, [partnerId]);

    const globalFinancials = await calculateFinancials();

    return res.json({
      success: true,
      partner: partnerProfile,
      kpis: {
        totalFundCollected: globalFinancials.totalCollectedIncome,
        totalFundAvailable: globalFinancials.totalAvailableFunds,
        totalExpense: globalFinancials.totalApprovedExpenses,
        totalEvents: globalFinancials.totalEvents,
        myEventsCount: myEventsRes.rows.length,
        myTotalContributions,
        myExpectedContributions,
        myPendingContributions,
        myTotalSubmittedExpenses: parseFloat(expStats.total_submitted || 0),
        myTotalApprovedExpenses: parseFloat(expStats.total_approved || 0),
        myPendingExpenses: parseFloat(expStats.total_pending || 0),
        myApprovedPersonalAdvances,
        myReimbursementsPaid,
        myPendingReimbursements
      },
      events: myEventsRes.rows,
      sponsors: mySponsorsRes.rows,
      expenses: myExpensesRes.rows,
      recentActivities: myActivitiesRes.rows
    });
  } catch (err) {
    console.error('Partner dashboard error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load Partner Dashboard' });
  }
};

// ==========================================
// 3. EVENTS MANAGEMENT
// ==========================================

exports.getAllEvents = async (req, res) => {
  try {
    const { status, search } = req.query;
    let sql = `
      SELECT e.*,
             COALESCE((SELECT SUM(amount_received) FROM event_sponsors WHERE event_id = e.id), 0) as sponsor_collected,
             COALESCE((SELECT SUM(amount) FROM event_partner_contributions WHERE event_id = e.id AND status = 'VERIFIED'), 0) as partner_collected,
             COALESCE((SELECT SUM(amount) FROM event_expenses WHERE event_id = e.id AND status IN ('APPROVED', 'REIMBURSED')), 0) as actual_expenses
      FROM event_master e
      WHERE 1=1
    `;
    const params = [];

    if (status && status !== 'ALL') {
      params.push(status);
      sql += ` AND e.status = $${params.length}`;
    }

    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      sql += ` AND (LOWER(e.name) LIKE $${params.length} OR LOWER(e.location) LIKE $${params.length})`;
    }

    sql += ' ORDER BY e.event_date DESC';

    const events = (await query(sql, params)).rows;

    for (let ev of events) {
      const estBudget = parseFloat(ev.estimated_budget || 0);
      const sponsorTarget = parseFloat(ev.expected_sponsorship || 0);
      const sponsorReceived = parseFloat(ev.sponsor_collected || 0);
      const sponsorPending = Math.max(0, sponsorTarget - sponsorReceived);

      const partnerTarget = parseFloat(ev.expected_partner_contribution || 0);
      const partnerReceived = parseFloat(ev.partner_collected || 0);
      const partnerPending = Math.max(0, partnerTarget - partnerReceived);

      const totalActualExpenses = parseFloat(ev.actual_expenses || 0);
      const remainingBudget = Math.max(0, estBudget - totalActualExpenses);

      ev.sponsor_target = sponsorTarget;
      ev.sponsor_received = sponsorReceived;
      ev.sponsor_pending = sponsorPending;

      ev.partner_target = partnerTarget;
      ev.partner_received = partnerReceived;
      ev.partner_pending = partnerPending;

      ev.remaining_budget = remainingBudget;

      // Fetch expenses list for this event
      const expRes = await query(`
        SELECT ex.*, bc.category_name, u.name as partner_name
        FROM event_expenses ex
        LEFT JOIN event_budget_categories bc ON ex.budget_category_id = bc.id
        LEFT JOIN event_partners p ON ex.partner_id = p.id
        LEFT JOIN event_users u ON p.user_id = u.id
        WHERE ex.event_id = $1
        ORDER BY ex.expense_date DESC
      `, [ev.id]);
      ev.expenses = expRes.rows;
    }

    return res.json({ success: true, events });
  } catch (err) {
    console.error('Get all events error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch events' });
  }
};

exports.createEvent = async (req, res) => {
  try {
    const creatorRole = req.user?.role || 'SUPER_ADMIN';
    if (creatorRole !== 'SUPER_ADMIN') {
      return res.status(403).json({
        success: false,
        message: 'Access Restricted: Only Super Admin is authorized to create events and set budgets.'
      });
    }

    const {
      name, description, category, eventDate, venue, location,
      estimatedBudget, expectedSponsorship,
      coordinatorId, coordinatorName, bannerUrl
    } = req.body;

    if (!name || !eventDate || !venue) {
      return res.status(400).json({ success: false, message: 'Event Name, event date, and venue are required' });
    }

    const estBudget = parseFloat(estimatedBudget || 0);
    const sponsorBudget = parseFloat(expectedSponsorship || 0);
    // Calculated Partner Share Amount = Estimated Budget - Sponsor Estimated Budget
    const partnerShare = Math.max(0, estBudget - sponsorBudget);

    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '') + '-' + Date.now().toString(36);
    const creatorId = req.user?.id || 1;

    await query(`
      INSERT INTO event_master (
        name, slug, description, category, event_date, venue, location,
        coordinator_id, coordinator_name, estimated_budget, expected_sponsorship,
        expected_partner_contribution, banner_url, status, approved_by, approved_at, created_by
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'APPROVED',
        'Super Admin', NOW(), $14
      )
    `, [
      name, slug, description || '', category || 'Corporate & Cultural',
      eventDate, venue, location || venue,
      coordinatorId || null, coordinatorName || 'Super Admin',
      estBudget, sponsorBudget, partnerShare,
      bannerUrl || 'https://images.unsplash.com/photo-1514565131-fce0801e5785?w=1200&q=80',
      creatorId
    ]);

    const createdEventRes = await query('SELECT * FROM event_master WHERE slug = $1', [slug]);
    const event = createdEventRes.rows[0];

    // Create Initial Budget Container
    await query(`
      INSERT INTO event_budgets (event_id, total_estimated_budget, total_actual_expenses, remaining_budget, status, approved_by, approved_at)
      VALUES ($1, $2, 0, $2, 'APPROVED', 'Super Admin', NOW())
    `, [event.id, estBudget]);

    // Assign all 10 partners to the new event
    const partnersRes = await query('SELECT id FROM event_partners');
    for (const p of partnersRes.rows) {
      await query(`
        INSERT INTO event_partner_assignments (event_id, partner_id, role_in_event)
        VALUES ($1, $2, 'Partner')
      `, [event.id, p.id]);
    }

    // Audit log
    await logAudit({
      userId: creatorId,
      userName: req.user?.name || 'Super Admin',
      userRole: 'SUPER_ADMIN',
      eventId: event.id,
      actionType: 'EVENT_CREATED',
      description: `Created new event "${name}" with total estimated budget ₹${estBudget.toLocaleString('en-IN')}, sponsor budget ₹${sponsorBudget.toLocaleString('en-IN')}, partner share ₹${partnerShare.toLocaleString('en-IN')}`,
      newValue: 'APPROVED',
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.status(201).json({ success: true, message: 'Event successfully created and active!', event });
  } catch (err) {
    console.error('Create event error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create event' });
  }
};

exports.deleteAllEvents = async (req, res) => {
  try {
    if (req.user?.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ success: false, message: 'Only Super Admin can delete all events.' });
    }

    await query("DELETE FROM event_partner_assignments");
    await query("DELETE FROM event_budgets");
    await query("DELETE FROM event_budget_categories");
    await query("DELETE FROM event_sponsorship_payments");
    await query("DELETE FROM event_sponsors");
    await query("DELETE FROM event_partner_contributions");
    await query("DELETE FROM event_expense_approvals");
    await query("DELETE FROM event_reimbursements");
    await query("DELETE FROM event_expenses");
    await query("DELETE FROM event_emergency_funds");
    await query("DELETE FROM event_financial_transactions");
    await query("DELETE FROM event_master");

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: 'SUPER_ADMIN',
      actionType: 'ALL_EVENTS_DELETED',
      description: 'Super Admin deleted all events and reset event financial records',
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.json({ success: true, message: 'All events deleted successfully' });
  } catch (err) {
    console.error('Delete all events error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete all events' });
  }
};

exports.deleteEvent = async (req, res) => {
  try {
    if (req.user?.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ success: false, message: 'Only Super Admin can delete events.' });
    }

    const { id } = req.params;
    const evRes = await query('SELECT name FROM event_master WHERE id = $1', [id]);
    if (evRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Event not found' });
    const evName = evRes.rows[0].name;

    await query("DELETE FROM event_partner_assignments WHERE event_id = $1", [id]);
    await query("DELETE FROM event_budgets WHERE event_id = $1", [id]);
    await query("DELETE FROM event_budget_categories WHERE event_id = $1", [id]);
    await query("DELETE FROM event_sponsorship_payments WHERE event_id = $1", [id]);
    await query("DELETE FROM event_sponsors WHERE event_id = $1", [id]);
    await query("DELETE FROM event_partner_contributions WHERE event_id = $1", [id]);
    await query("DELETE FROM event_expense_approvals WHERE expense_id IN (SELECT id FROM event_expenses WHERE event_id = $1)", [id]);
    await query("DELETE FROM event_reimbursements WHERE event_id = $1", [id]);
    await query("DELETE FROM event_expenses WHERE event_id = $1", [id]);
    await query("DELETE FROM event_emergency_funds WHERE event_id = $1", [id]);
    await query("DELETE FROM event_financial_transactions WHERE event_id = $1", [id]);
    await query("DELETE FROM event_master WHERE id = $1", [id]);

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: 'SUPER_ADMIN',
      eventId: id,
      actionType: 'EVENT_DELETED',
      description: `Deleted event "${evName}" and its financial records`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.json({ success: true, message: `Event "${evName}" deleted successfully` });
  } catch (err) {
    console.error('Delete event error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete event' });
  }
};

exports.updateEventStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, approvalNotes } = req.body;

    const validStatuses = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'ONGOING', 'COMPLETED', 'CLOSED'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid event status' });
    }

    const prevRes = await query('SELECT status, name FROM event_master WHERE id = $1', [id]);
    if (prevRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Event not found' });
    const prevStatus = prevRes.rows[0].status;
    const eventName = prevRes.rows[0].name;

    await query(`
      UPDATE event_master
      SET status = $1, approval_notes = $2, approved_by = 'Super Admin', approved_at = NOW(), updated_at = NOW()
      WHERE id = $3
    `, [status, approvalNotes || null, id]);

    // Update budget status if approved
    if (status === 'APPROVED') {
      await query("UPDATE event_budgets SET status = 'APPROVED', approved_by = 'Super Admin', approved_at = NOW() WHERE event_id = $1", [id]);
    }

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: 'SUPER_ADMIN',
      eventId: id,
      actionType: 'EVENT_STATUS_UPDATED',
      description: `Updated event status from ${prevStatus} to ${status} (${approvalNotes || 'No notes'})`,
      prevValue: prevStatus,
      newValue: status,
      ipAddress: req.ip || '127.0.0.1'
    });

    // Notify partners
    await createNotification({
      title: `Event ${status}: ${eventName}`,
      message: `Event status updated to ${status}. ${approvalNotes || ''}`,
      type: status === 'APPROVED' ? 'SUCCESS' : status === 'REJECTED' ? 'ALERT' : 'INFO',
      eventId: id
    });

    return res.json({ success: true, message: `Event status successfully updated to ${status}` });
  } catch (err) {
    console.error('Update event status error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update event status' });
  }
};

// ==========================================
// 4. BUDGETS & CATEGORIES MANAGEMENT
// ==========================================

exports.getEventBudgets = async (req, res) => {
  try {
    let { eventId } = req.params;
    let eventRes = await query('SELECT * FROM event_master WHERE id = $1', [eventId]);
    if (eventRes.rows.length === 0) {
      // Fallback to first available event if requested ID does not exist
      eventRes = await query('SELECT * FROM event_master ORDER BY event_date DESC, id DESC LIMIT 1');
      if (eventRes.rows.length === 0) {
        return res.json({ success: true, event: null, budget: null, categories: [] });
      }
    }
    const event = eventRes.rows[0];
    eventId = event.id;

    let budgetRes = await query('SELECT * FROM event_budgets WHERE event_id = $1', [eventId]);
    let budget = budgetRes.rows[0];
    if (!budget) {
      const estBudget = parseFloat(event.estimated_budget || 0);
      await query(`
        INSERT INTO event_budgets (event_id, total_estimated_budget, total_actual_expenses, remaining_budget, status, approved_by)
        VALUES ($1, $2, 0, $2, 'APPROVED', 'Super Admin')
      `, [eventId, estBudget]);
      budgetRes = await query('SELECT * FROM event_budgets WHERE event_id = $1', [eventId]);
      budget = budgetRes.rows[0] || {};
    }

    const categoriesRes = await query('SELECT * FROM event_budget_categories WHERE event_id = $1 ORDER BY allocated_amount DESC', [eventId]);

    // Overspending alerts
    const categoriesWithAlerts = categoriesRes.rows.map(cat => {
      const allocated = parseFloat(cat.allocated_amount);
      const spent = parseFloat(cat.spent_amount);
      const isOverspent = spent > allocated;
      const utilization = allocated > 0 ? (spent / allocated) * 100 : 0;
      return {
        ...cat,
        isOverspent,
        utilization: Math.round(utilization * 10) / 10
      };
    });

    return res.json({
      success: true,
      event,
      budget,
      categories: categoriesWithAlerts
    });
  } catch (err) {
    console.error('Get event budgets error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch event budgets' });
  }
};

exports.addBudgetCategory = async (req, res) => {
  try {
    const { eventId, categoryName, allocatedAmount, notes } = req.body;
    if (!eventId || !categoryName || !allocatedAmount) {
      return res.status(400).json({ success: false, message: 'Event, category name, and allocated amount are required' });
    }

    const amt = parseFloat(allocatedAmount);
    await query(`
      INSERT INTO event_budget_categories (event_id, category_name, allocated_amount, spent_amount, remaining_amount, notes)
      VALUES ($1, $2, $3, 0, $3, $4)
    `, [eventId, categoryName, amt, notes || '']);

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: req.user?.role || 'SUPER_ADMIN',
      eventId,
      actionType: 'BUDGET_CATEGORY_ADDED',
      description: `Added budget category "${categoryName}" with allocated amount ₹${amt.toLocaleString('en-IN')}`,
      newValue: amt,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.status(201).json({ success: true, message: 'Budget category added successfully' });
  } catch (err) {
    console.error('Add budget category error:', err);
    return res.status(500).json({ success: false, message: 'Failed to add budget category' });
  }
};

// ==========================================
// 5. SPONSORSHIPS & BRAND DIRECTORY
// ==========================================

exports.getAllBrandSponsors = async (req, res) => {
  try {
    const { search } = req.query;
    let sql = `
      SELECT b.*,
        (SELECT COUNT(DISTINCT event_id) FROM event_sponsors WHERE LOWER(sponsor_name) = LOWER(b.brand_name) OR brand_id = b.id) as events_sponsored_count,
        COALESCE((SELECT SUM(agreed_amount) FROM event_sponsors WHERE LOWER(sponsor_name) = LOWER(b.brand_name) OR brand_id = b.id), 0) as total_agreed,
        COALESCE((SELECT SUM(amount_received) FROM event_sponsors WHERE LOWER(sponsor_name) = LOWER(b.brand_name) OR brand_id = b.id), 0) as total_paid
      FROM event_brand_sponsors b
      WHERE 1=1
    `;
    const params = [];
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      sql += ` AND (LOWER(b.brand_name) LIKE $${params.length} OR LOWER(b.owner_name) LIKE $${params.length} OR b.phone LIKE $${params.length})`;
    }
    sql += ' ORDER BY b.id DESC';

    const brands = (await query(sql, params)).rows;

    // Enrich each brand with breakdown of events sponsored, event budget, and actual expenses
    for (let b of brands) {
      const spRes = await query(`
        SELECT s.id as sponsorship_id, s.event_id, s.sponsor_name, s.agreed_amount, s.amount_received, s.pending_amount, s.status as payment_status,
               e.name as event_name, e.category as event_category, e.event_date, e.location as event_location, e.estimated_budget,
               COALESCE((SELECT SUM(amount) FROM event_expenses WHERE event_id = e.id AND status IN ('APPROVED', 'REIMBURSED')), 0) as event_expenses
        FROM event_sponsors s
        JOIN event_master e ON s.event_id = e.id
        WHERE LOWER(s.sponsor_name) = LOWER($1) OR s.brand_id = $2
        ORDER BY e.event_date DESC
      `, [b.brand_name, b.id]);

      const sponsoredEvents = [];
      for (let row of spRes.rows) {
        const estBudget = parseFloat(row.estimated_budget || 0);
        const actualExpenses = parseFloat(row.event_expenses || 0);
        const remainingBudget = Math.max(0, estBudget - actualExpenses);

        // Fetch recent approved expenses for this event
        const expRes = await query(`
          SELECT id, expense_title, amount, expense_date, payment_method, status
          FROM event_expenses
          WHERE event_id = $1 AND status IN ('APPROVED', 'REIMBURSED')
          ORDER BY id DESC LIMIT 5
        `, [row.event_id]);

        sponsoredEvents.push({
          sponsorshipId: row.sponsorship_id,
          eventId: row.event_id,
          eventName: row.event_name,
          eventCategory: row.event_category,
          eventDate: row.event_date,
          eventLocation: row.event_location,
          agreedAmount: parseFloat(row.agreed_amount || 0),
          amountReceived: parseFloat(row.amount_received || 0),
          pendingAmount: parseFloat(row.pending_amount || 0),
          paymentStatus: row.payment_status,
          eventBudget: estBudget,
          eventExpenses: actualExpenses,
          eventRemainingBudget: remainingBudget,
          recentExpenses: expRes.rows
        });
      }
      b.sponsored_events = sponsoredEvents;
    }

    return res.json({ success: true, brands });
  } catch (err) {
    console.error('Get brand sponsors error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch brand sponsors' });
  }
};

exports.createBrandSponsor = async (req, res) => {
  try {
    const { brandName, ownerName, phone, email, logoUrl, category, notes } = req.body;

    if (!brandName || !ownerName || !phone) {
      return res.status(400).json({
        success: false,
        message: 'Brand Name, Owner Name, and Phone Number are required fields'
      });
    }

    const cleanBrand = brandName.trim();
    const cleanOwner = ownerName.trim();
    const cleanPhone = phone.trim();

    const insertRes = await query(`
      INSERT INTO event_brand_sponsors (brand_name, owner_name, phone, email, logo_url, category, notes)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *
    `, [
      cleanBrand,
      cleanOwner,
      cleanPhone,
      email ? email.trim() : null,
      logoUrl || null,
      category || 'Food & Beverage',
      notes || 'Registered Partner Brand'
    ]);

    const newBrand = insertRes.rows[0];

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Admin',
      userRole: req.user?.role || 'SUPER_ADMIN',
      partnerId: req.partner?.partnerId || null,
      actionType: 'BRAND_SPONSOR_CREATED',
      description: `Registered new Brand Sponsor "${cleanBrand}" (Owner: ${cleanOwner}, Phone: ${cleanPhone})`,
      newValue: cleanBrand,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.status(201).json({
      success: true,
      message: 'Brand Sponsor registered successfully',
      brand: newBrand
    });
  } catch (err) {
    console.error('Create brand sponsor error:', err);
    return res.status(500).json({ success: false, message: 'Failed to register brand sponsor' });
  }
};

exports.updateBrandSponsor = async (req, res) => {
  try {
    const { id } = req.params;
    const { brandName, ownerName, phone, email, logoUrl, category, notes } = req.body;

    if (!brandName || !ownerName || !phone) {
      return res.status(400).json({
        success: false,
        message: 'Brand Name, Owner Name, and Phone Number are required fields'
      });
    }

    await query(`
      UPDATE event_brand_sponsors
      SET brand_name = $1, owner_name = $2, phone = $3, email = $4,
          logo_url = $5, category = $6, notes = $7, updated_at = NOW()
      WHERE id = $8
    `, [
      brandName.trim(), ownerName.trim(), phone.trim(),
      email ? email.trim() : null, logoUrl || null, category || 'Food & Beverage',
      notes || '', id
    ]);

    return res.json({ success: true, message: 'Brand Sponsor updated successfully' });
  } catch (err) {
    console.error('Update brand sponsor error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update brand sponsor' });
  }
};

exports.deleteBrandSponsor = async (req, res) => {
  try {
    const { id } = req.params;
    await query('DELETE FROM event_brand_sponsors WHERE id = $1', [id]);
    return res.json({ success: true, message: 'Brand Sponsor removed from directory' });
  } catch (err) {
    console.error('Delete brand sponsor error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete brand sponsor' });
  }
};

exports.getAllSponsorships = async (req, res) => {
  try {
    const { eventId } = req.query;
    let sql = `
      SELECT s.*,
             COALESCE(s.logo_url, b.logo_url) as logo_url,
             COALESCE(s.contact_person, b.owner_name) as owner_name,
             e.name as event_name, u.name as partner_name, p.partner_code
      FROM event_sponsors s
      JOIN event_master e ON s.event_id = e.id
      LEFT JOIN event_brand_sponsors b ON s.brand_id = b.id
      LEFT JOIN event_partners p ON s.partner_id = p.id
      LEFT JOIN event_users u ON p.user_id = u.id
      WHERE 1=1
    `;
    const params = [];
    if (eventId && eventId !== 'ALL') {
      params.push(eventId);
      sql += ` AND s.event_id = $${params.length}`;
    }
    sql += ' ORDER BY s.id DESC';

    const sponsors = (await query(sql, params)).rows;

    // Fetch payments and full cross-event financial drilldown for each sponsor
    for (let s of sponsors) {
      const paymentsRes = await query('SELECT * FROM event_sponsorship_payments WHERE sponsor_id = $1 ORDER BY installment_number ASC', [s.id]);
      s.payments = paymentsRes.rows;

      // Find all events this brand/sponsor contributed to
      const crossEventsRes = await query(`
        SELECT sp.id as cross_sponsorship_id, sp.event_id, sp.agreed_amount, sp.amount_received, sp.pending_amount, sp.status as payment_status,
               em.name as event_name, em.category as event_category, em.event_date, em.venue, em.location, em.estimated_budget,
               COALESCE((SELECT SUM(amount) FROM event_expenses WHERE event_id = em.id AND status IN ('APPROVED', 'REIMBURSED')), 0) as event_actual_expenses
        FROM event_sponsors sp
        JOIN event_master em ON sp.event_id = em.id
        WHERE LOWER(sp.sponsor_name) = LOWER($1) OR (sp.brand_id IS NOT NULL AND sp.brand_id = $2)
        ORDER BY em.event_date DESC
      `, [s.sponsor_name, s.brand_id || 0]);

      let totalPaidAll = 0;
      let totalAgreedAll = 0;
      const eventsBreakdown = [];

      for (let ce of crossEventsRes.rows) {
        const estBudget = parseFloat(ce.estimated_budget || 0);
        const actualExpenses = parseFloat(ce.event_actual_expenses || 0);
        const remBudget = Math.max(0, estBudget - actualExpenses);
        const recAmt = parseFloat(ce.amount_received || 0);
        const agrAmt = parseFloat(ce.agreed_amount || 0);

        totalPaidAll += recAmt;
        totalAgreedAll += agrAmt;

        // Fetch recent approved expenses for this event
        const recentExpRes = await query(`
          SELECT id, expense_title, amount, expense_date, payment_method, status
          FROM event_expenses
          WHERE event_id = $1 AND status IN ('APPROVED', 'REIMBURSED')
          ORDER BY id DESC LIMIT 5
        `, [ce.event_id]);

        eventsBreakdown.push({
          eventId: ce.event_id,
          eventName: ce.event_name,
          eventCategory: ce.event_category,
          eventDate: ce.event_date,
          venue: ce.venue,
          location: ce.location,
          sponsorAgreed: agrAmt,
          sponsorReceived: recAmt,
          sponsorPending: Math.max(0, agrAmt - recAmt),
          paymentStatus: ce.payment_status,
          eventBudget: estBudget,
          eventExpenses: actualExpenses,
          eventRemainingBudget: remBudget,
          recentExpenses: recentExpRes.rows
        });
      }

      s.total_sponsor_paid_all_events = totalPaidAll;
      s.total_sponsor_agreed_all_events = totalAgreedAll;
      s.all_events_breakdown = eventsBreakdown;
    }

    return res.json({ success: true, sponsors });
  } catch (err) {
    console.error('Get sponsorships error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch sponsorships' });
  }
};

exports.addSponsor = async (req, res) => {
  try {
    let {
      eventId, brandId, partnerId, sponsorName, companyName, contactPerson,
      mobile, email, logoUrl, sponsorshipPackage, agreedAmount
    } = req.body;

    // If brandId is provided, fetch brand details from event_brand_sponsors
    if (brandId) {
      const bRes = await query('SELECT * FROM event_brand_sponsors WHERE id = $1', [brandId]);
      if (bRes.rows.length > 0) {
        const b = bRes.rows[0];
        sponsorName = sponsorName || b.brand_name;
        companyName = companyName || b.brand_name;
        contactPerson = contactPerson || b.owner_name;
        mobile = mobile || b.phone;
        email = email || b.email;
        logoUrl = logoUrl || b.logo_url;
      }
    }

    if (!eventId || !sponsorName || !agreedAmount) {
      return res.status(400).json({ success: false, message: 'Event ID, sponsor name, and agreed amount are required' });
    }

    const amt = parseFloat(agreedAmount);
    const pId = partnerId || req.partner?.partnerId || 1;

    // Auto-create brand sponsor in master directory if brandId not provided and brand doesn't exist
    if (!brandId && sponsorName) {
      try {
        const checkBrand = await query('SELECT id FROM event_brand_sponsors WHERE LOWER(brand_name) = LOWER($1)', [sponsorName.trim()]);
        if (checkBrand.rows.length === 0) {
          const autoBrand = await query(`
            INSERT INTO event_brand_sponsors (brand_name, owner_name, phone, email, logo_url, category)
            VALUES ($1, $2, $3, $4, $5, 'Food & Beverage')
            RETURNING id
          `, [sponsorName.trim(), contactPerson || 'Owner', mobile || '+91 98400 00000', email || null, logoUrl || null]);
          brandId = autoBrand.rows[0]?.id;
        } else {
          brandId = checkBrand.rows[0].id;
        }
      } catch (e) {}
    }

    await query(`
      INSERT INTO event_sponsors (
        event_id, brand_id, partner_id, sponsor_name, company_name, contact_person,
        mobile, email, logo_url, sponsorship_package, agreed_amount, amount_received, pending_amount, status
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0.00, $11, 'PLEDGED'
      )
    `, [
      eventId, brandId || null, pId, sponsorName, companyName || sponsorName, contactPerson || '',
      mobile || '', email || '', logoUrl || null, sponsorshipPackage || 'Associate Sponsor', amt
    ]);

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Partner',
      userRole: req.user?.role || 'PARTNER',
      partnerId: pId,
      eventId,
      actionType: 'SPONSOR_ADDED',
      description: `Added sponsor "${sponsorName}" (${companyName || sponsorName}) with pledged package of ₹${amt.toLocaleString('en-IN')}`,
      newValue: amt,
      ipAddress: req.ip || '127.0.0.1'
    });

    await createNotification({
      title: 'New Sponsor Added',
      message: `Partner added sponsor "${sponsorName}" with agreed package ₹${amt.toLocaleString('en-IN')}`,
      type: 'INFO',
      eventId
    });

    return res.status(201).json({ success: true, message: 'Sponsor successfully added' });
  } catch (err) {
    console.error('Add sponsor error:', err);
    return res.status(500).json({ success: false, message: 'Failed to add sponsor' });
  }
};

exports.recordSponsorPayment = async (req, res) => {
  try {
    const {
      sponsorId, eventId, amount, paymentDate, paymentMethod,
      transactionReference, proofDocumentUrl
    } = req.body;

    if (!sponsorId || !eventId || !amount) {
      return res.status(400).json({ success: false, message: 'Sponsor ID, Event ID, and amount are required' });
    }

    const payAmt = parseFloat(amount);
    const partnerId = req.partner?.partnerId || req.body.partnerId || 1;
    const recorderName = req.user?.name || 'Partner';

    // Get current sponsor details
    const sRes = await query('SELECT * FROM event_sponsors WHERE id = $1', [sponsorId]);
    if (sRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Sponsor not found' });
    const sponsor = sRes.rows[0];

    // Determine installment number
    const countRes = await query('SELECT COUNT(*) as count FROM event_sponsorship_payments WHERE sponsor_id = $1', [sponsorId]);
    const installmentNumber = parseInt(countRes.rows[0]?.count || 0, 10) + 1;

    // Insert installment payment
    await query(`
      INSERT INTO event_sponsorship_payments (
        sponsor_id, event_id, partner_id, installment_number, amount,
        payment_date, payment_method, transaction_reference, proof_document_url, status, recorded_by
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, 'COMPLETED', $10
      )
    `, [
      sponsorId, eventId, partnerId, installmentNumber, payAmt,
      paymentDate || new Date().toISOString().split('T')[0],
      paymentMethod || 'Bank Transfer',
      transactionReference || `TXN-SPON-${Date.now()}`,
      proofDocumentUrl || '',
      recorderName
    ]);

    // Update sponsor amount_received and status
    const newReceived = parseFloat(sponsor.amount_received || 0) + payAmt;
    const agreed = parseFloat(sponsor.agreed_amount || 0);
    const newPending = Math.max(0, agreed - newReceived);
    const newStatus = newPending === 0 ? 'FULLY_PAID' : 'PARTIALLY_PAID';

    await query(`
      UPDATE event_sponsors
      SET amount_received = $1, pending_amount = $2, status = $3, updated_at = NOW()
      WHERE id = $4
    `, [newReceived, newPending, newStatus, sponsorId]);

    // Record in centralized financial transactions ledger
    const txnRef = generateTxnRef('TXN-SPON');
    await query(`
      INSERT INTO event_financial_transactions (
        transaction_ref, event_id, user_id, partner_id, transaction_type,
        amount, transaction_date, payment_method, reference_number, proof_document_url, status, description
      ) VALUES (
        $1, $2, $3, $4, 'SPONSORSHIP_INCOME',
        $5, $6, $7, $8, $9, 'COMPLETED', $10
      )
    `, [
      txnRef, eventId, req.user?.id || 1, partnerId,
      payAmt, paymentDate || new Date().toISOString().split('T')[0],
      paymentMethod || 'Bank Transfer', transactionReference, proofDocumentUrl,
      `Installment #${installmentNumber} of ₹${payAmt.toLocaleString('en-IN')} from ${sponsor.sponsor_name}`
    ]);

    // Audit log
    await logAudit({
      userId: req.user?.id || 1,
      userName: recorderName,
      userRole: req.user?.role || 'PARTNER',
      partnerId,
      eventId,
      actionType: 'SPONSORSHIP_PAYMENT_RECORDED',
      description: `Recorded ₹${payAmt.toLocaleString('en-IN')} payment for sponsor "${sponsor.sponsor_name}" (Installment #${installmentNumber})`,
      newValue: payAmt,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.status(201).json({ success: true, message: 'Sponsorship payment recorded successfully', txnRef });
  } catch (err) {
    console.error('Record sponsor payment error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record sponsorship payment' });
  }
};

exports.deleteSponsor = async (req, res) => {
  try {
    const { id } = req.params;
    const sRes = await query('SELECT * FROM event_sponsors WHERE id = $1', [id]);
    if (sRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Sponsor record not found' });
    const sponsor = sRes.rows[0];

    await query('DELETE FROM event_sponsorship_payments WHERE sponsor_id = $1', [id]);
    await query('DELETE FROM event_sponsors WHERE id = $1', [id]);

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: req.user?.role || 'SUPER_ADMIN',
      eventId: sponsor.event_id,
      actionType: 'SPONSOR_DELETED',
      description: `Deleted sponsor "${sponsor.sponsor_name}" from event #${sponsor.event_id}`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.json({ success: true, message: `Sponsor "${sponsor.sponsor_name}" deleted successfully` });
  } catch (err) {
    console.error('Delete sponsor error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete sponsor' });
  }
};

// ==========================================
// 6. PARTNER CONTRIBUTIONS MANAGEMENT
// ==========================================

exports.getAllContributions = async (req, res) => {
  try {
    const { eventId, status } = req.query;

    const partnersRes = await query(`
      SELECT p.id as partner_id, p.partner_code, p.designation, p.share_percentage,
             u.id as user_id, u.name, u.email, u.phone
      FROM event_partners p
      JOIN event_users u ON p.user_id = u.id
      ORDER BY p.id ASC
    `);

    let partners = partnersRes.rows;

    for (let p of partners) {
      let contribSql = 'SELECT * FROM event_partner_contributions WHERE partner_id = $1';
      const params = [p.partner_id];
      if (eventId && eventId !== 'ALL') {
        contribSql += ' AND event_id = $2';
        params.push(eventId);
      }
      contribSql += ' ORDER BY payment_date DESC';

      const contribs = (await query(contribSql, params)).rows;
      const totalPaid = contribs.filter(c => c.status === 'VERIFIED').reduce((sum, c) => sum + parseFloat(c.amount), 0);
      const expected = 10000.00;

      p.contributions = contribs;
      p.totalPaid = totalPaid;
      p.expected = expected;
      p.pending = Math.max(0, expected - totalPaid);
      p.isComplete = totalPaid > 0;
    }

    // Also fetch all individual contribution transaction logs with event details
    let allContribSql = `
      SELECT c.*, p.partner_code, u.name as partner_name, u.phone as partner_phone, e.name as event_name, e.category as event_category
      FROM event_partner_contributions c
      JOIN event_partners p ON c.partner_id = p.id
      JOIN event_users u ON p.user_id = u.id
      JOIN event_master e ON c.event_id = e.id
      WHERE 1=1
    `;
    const acParams = [];
    if (eventId && eventId !== 'ALL') {
      acParams.push(eventId);
      allContribSql += ` AND c.event_id = $${acParams.length}`;
    }
    allContribSql += ' ORDER BY c.payment_date DESC, c.id DESC';
    const allContributions = (await query(allContribSql, acParams)).rows;

    return res.json({ success: true, partners, transactions: allContributions });
  } catch (err) {
    console.error('Get contributions error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch contributions' });
  }
};

exports.recordContribution = async (req, res) => {
  try {
    const {
      eventId, partnerId, amount, expectedAmount, paymentDate,
      paymentMethod, transactionReference, proofDocumentUrl, notes
    } = req.body;

    const pId = partnerId || req.partner?.partnerId;
    if (!eventId || !pId || !amount) {
      return res.status(400).json({ success: false, message: 'Event ID, Partner ID, and contribution amount are required' });
    }

    const amt = parseFloat(amount);
    const expAmt = parseFloat(expectedAmount || 10000.00);

    await query(`
      INSERT INTO event_partner_contributions (
        event_id, partner_id, expected_amount, amount, payment_date,
        payment_method, transaction_reference, proof_document_url, status, verified_by, notes
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, 'VERIFIED', 'Super Admin', $9
      )
    `, [
      eventId, pId, expAmt, amt,
      paymentDate || new Date().toISOString().split('T')[0],
      paymentMethod || 'UPI',
      transactionReference || `UPI_CONTRIB_${Date.now()}`,
      proofDocumentUrl || '',
      notes || 'Partner contribution received'
    ]);

    // Update partner aggregate paid
    await query(`
      UPDATE event_partners
      SET total_contribution_paid = total_contribution_paid + $1, updated_at = NOW()
      WHERE id = $2
    `, [amt, pId]);

    // Record in central financial ledger
    const txnRef = generateTxnRef('TXN-CONTRIB');
    await query(`
      INSERT INTO event_financial_transactions (
        transaction_ref, event_id, user_id, partner_id, transaction_type,
        amount, transaction_date, payment_method, reference_number, proof_document_url, status, description
      ) VALUES (
        $1, $2, $3, $4, 'PARTNER_CONTRIBUTION',
        $5, $6, $7, $8, $9, 'COMPLETED', $10
      )
    `, [
      txnRef, eventId, req.user?.id || 1, pId,
      amt, paymentDate || new Date().toISOString().split('T')[0],
      paymentMethod || 'UPI', transactionReference, proofDocumentUrl,
      `Partner contribution of ₹${amt.toLocaleString('en-IN')}`
    ]);

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Partner',
      userRole: req.user?.role || 'PARTNER',
      partnerId: pId,
      eventId,
      actionType: 'PARTNER_CONTRIBUTION_RECORDED',
      description: `Recorded contribution of ₹${amt.toLocaleString('en-IN')} via ${paymentMethod || 'UPI'}`,
      newValue: amt,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.status(201).json({ success: true, message: 'Partner contribution recorded successfully', txnRef });
  } catch (err) {
    console.error('Record contribution error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record partner contribution' });
  }
};

// ==========================================
// 7. EXPENSES MANAGEMENT
// ==========================================

exports.getAllExpenses = async (req, res) => {
  try {
    const { eventId, partnerId, status, paymentSource } = req.query;
    let sql = `
      SELECT ex.*, e.name as event_name, u.name as partner_name, p.partner_code,
             bc.category_name
      FROM event_expenses ex
      JOIN event_master e ON ex.event_id = e.id
      JOIN event_partners p ON ex.partner_id = p.id
      JOIN event_users u ON p.user_id = u.id
      LEFT JOIN event_budget_categories bc ON ex.budget_category_id = bc.id
      WHERE 1=1
    `;
    const params = [];

    if (eventId) {
      params.push(eventId);
      sql += ` AND ex.event_id = $${params.length}`;
    }
    if (partnerId) {
      params.push(partnerId);
      sql += ` AND ex.partner_id = $${params.length}`;
    }
    if (status && status !== 'ALL') {
      params.push(status);
      sql += ` AND ex.status = $${params.length}`;
    }
    if (paymentSource && paymentSource !== 'ALL') {
      params.push(paymentSource);
      sql += ` AND ex.payment_source = $${params.length}`;
    }

    sql += ' ORDER BY ex.id DESC';
    const expenses = (await query(sql, params)).rows;

    return res.json({ success: true, expenses });
  } catch (err) {
    console.error('Get all expenses error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch expenses' });
  }
};

exports.submitExpense = async (req, res) => {
  try {
    const {
      eventId, partnerId, budgetCategoryId, expenseTitle,
      description, amount, expenseDate, paymentMethod, paymentSource,
      receiptUrl, notes
    } = req.body;

    if (!eventId || !expenseTitle || !amount) {
      return res.status(400).json({ success: false, message: 'Event, expense title, and amount are required' });
    }

    const pId = partnerId || req.partner?.partnerId || 1;
    const amt = parseFloat(amount);
    const source = paymentSource || 'EVENT_FUNDS'; // 'EVENT_FUNDS' or 'PARTNER_PERSONAL'
    const isAdmin = req.user?.role === 'SUPER_ADMIN';
    const initialStatus = isAdmin ? 'APPROVED' : 'PENDING';

    const insRes = await query(`
      INSERT INTO event_expenses (
        event_id, partner_id, budget_category_id, expense_title,
        description, amount, expense_date, payment_method, payment_source,
        receipt_url, status, notes
      ) VALUES (
        $1, $2, $3, $4,
        $5, $6, $7, $8, $9,
        $10, $11, $12
      ) RETURNING id
    `, [
      eventId, pId, budgetCategoryId || null, expenseTitle,
      description || '', amt, expenseDate || new Date().toISOString().split('T')[0],
      paymentMethod || 'UPI', source,
      receiptUrl || '', initialStatus, notes || ''
    ]);

    const expenseId = insRes.rows[0].id;

    if (isAdmin) {
      // Direct Admin creation -> auto-approved and deducted from event budget
      if (budgetCategoryId) {
        await query(`
          UPDATE event_budget_categories
          SET spent_amount = spent_amount + $1, updated_at = NOW()
          WHERE id = $2
        `, [amt, budgetCategoryId]);
      }

      await query(`
        UPDATE event_budgets
        SET total_actual_expenses = total_actual_expenses + $1,
            remaining_budget = total_estimated_budget - (total_actual_expenses + $1),
            updated_at = NOW()
        WHERE event_id = $2
      `, [amt, eventId]);

      if (source === 'EVENT_FUNDS') {
        const txnRef = generateTxnRef('TXN-EXP');
        await query(`
          INSERT INTO event_financial_transactions (
            transaction_ref, event_id, user_id, partner_id, transaction_type,
            amount, transaction_date, payment_method, reference_number, proof_document_url, status, description
          ) VALUES (
            $1, $2, 1, $3, 'EVENT_EXPENSE',
            $4, $5, $6, $7, $8, 'COMPLETED', $9
          )
        `, [
          txnRef, eventId, pId, amt,
          expenseDate || new Date().toISOString().split('T')[0],
          paymentMethod || 'UPI',
          `EXP_REF_${expenseId}`, receiptUrl || '',
          `Admin logged & approved expense: ${expenseTitle}`
        ]);
      }

      await query(`
        INSERT INTO event_expense_approvals (expense_id, approved_by, status, comments)
        VALUES ($1, 'Super Admin', 'APPROVED', 'Created and approved directly by Super Admin')
      `, [expenseId]);

      await logAudit({
        userId: req.user?.id || 1,
        userName: req.user?.name || 'Super Admin',
        userRole: 'SUPER_ADMIN',
        partnerId: pId,
        eventId,
        actionType: 'EXPENSE_APPROVED',
        description: `Super Admin created and directly approved expense "${expenseTitle}" of ₹${amt.toLocaleString('en-IN')}`,
        newValue: amt,
        ipAddress: req.ip || '127.0.0.1'
      });

      return res.status(201).json({ success: true, message: 'Expense added and approved directly by Super Admin' });
    } else {
      await logAudit({
        userId: req.user?.id || 1,
        userName: req.user?.name || 'Partner',
        userRole: req.user?.role || 'PARTNER',
        partnerId: pId,
        eventId,
        actionType: 'EXPENSE_SUBMITTED',
        description: `Partner submitted expense "${expenseTitle}" of ₹${amt.toLocaleString('en-IN')} (Source: ${source}) for admin approval`,
        newValue: amt,
        ipAddress: req.ip || '127.0.0.1'
      });

      await createNotification({
        title: 'New Expense Submitted',
        message: `Partner submitted expense "${expenseTitle}" (₹${amt.toLocaleString('en-IN')}) for approval.`,
        type: 'WARNING',
        eventId
      });

      return res.status(201).json({ success: true, message: 'Expense submitted for Super Admin approval' });
    }
  } catch (err) {
    console.error('Submit expense error:', err);
    return res.status(500).json({ success: false, message: 'Failed to submit expense' });
  }
};

exports.approveExpense = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, comments } = req.body; // 'APPROVED' or 'REJECTED'

    if (!['APPROVED', 'REJECTED'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Status must be APPROVED or REJECTED' });
    }

    const expRes = await query(`
      SELECT ex.*, e.name as event_name, u.name as partner_name
      FROM event_expenses ex
      JOIN event_master e ON ex.event_id = e.id
      JOIN event_partners p ON ex.partner_id = p.id
      JOIN event_users u ON p.user_id = u.id
      WHERE ex.id = $1
    `, [id]);

    if (expRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Expense not found' });
    const expense = expRes.rows[0];

    // Update expense status
    await query('UPDATE event_expenses SET status = $1, updated_at = NOW() WHERE id = $2', [status, id]);

    // Insert into approval history
    await query(`
      INSERT INTO event_expense_approvals (expense_id, approved_by, status, comments)
      VALUES ($1, 'Super Admin', $2, $3)
    `, [id, status, comments || '']);

    const amt = parseFloat(expense.amount);

    if (status === 'APPROVED') {
      // Update spent amount in budget category
      if (expense.budget_category_id) {
        await query(`
          UPDATE event_budget_categories
          SET spent_amount = spent_amount + $1,
              remaining_amount = allocated_amount - (spent_amount + $1),
              updated_at = NOW()
          WHERE id = $2
        `, [amt, expense.budget_category_id]);
      }

      // Update event actual expenses
      await query(`
        UPDATE event_budgets
        SET total_actual_expenses = total_actual_expenses + $1,
            remaining_budget = total_estimated_budget - (total_actual_expenses + $1),
            updated_at = NOW()
        WHERE event_id = $2
      `, [amt, expense.event_id]);

      // If paid from EVENT_FUNDS, log immediately into financial ledger
      if (expense.payment_source === 'EVENT_FUNDS') {
        const txnRef = generateTxnRef('TXN-EXP');
        await query(`
          INSERT INTO event_financial_transactions (
            transaction_ref, event_id, user_id, partner_id, transaction_type,
            amount, transaction_date, payment_method, reference_number, proof_document_url, status, description
          ) VALUES (
            $1, $2, 1, $3, 'EVENT_EXPENSE',
            $4, $5, $6, $7, $8, 'COMPLETED', $9
          )
        `, [
          txnRef, expense.event_id, expense.partner_id, amt,
          expense.expense_date, expense.payment_method,
          `EXP_REF_${expense.id}`, expense.receipt_url,
          `Approved expense: ${expense.expense_title}`
        ]);
      } else if (expense.payment_source === 'PARTNER_PERSONAL') {
        // If partner paid personally, create pending reimbursement record!
        await query(`
          INSERT INTO event_reimbursements (
            event_id, partner_id, expense_id, amount_requested, amount_paid, status, notes
          ) VALUES (
            $1, $2, $3, $4, 0.00, 'PENDING', $5
          )
        `, [
          expense.event_id, expense.partner_id, expense.id, amt,
          `Reimbursement for personal advance on: ${expense.expense_title}`
        ]);

        // Update partner reimbursement pending balance
        await query(`
          UPDATE event_partners
          SET total_reimbursement_pending = total_reimbursement_pending + $1, updated_at = NOW()
          WHERE id = $2
        `, [amt, expense.partner_id]);
      }
    }

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: 'SUPER_ADMIN',
      partnerId: expense.partner_id,
      eventId: expense.event_id,
      actionType: status === 'APPROVED' ? 'EXPENSE_APPROVED' : 'EXPENSE_REJECTED',
      description: `${status} expense "${expense.expense_title}" of ₹${amt.toLocaleString('en-IN')} (${comments || 'Approved'})`,
      newValue: status,
      ipAddress: req.ip || '127.0.0.1'
    });

    await createNotification({
      partnerId: expense.partner_id,
      title: `Expense ${status}: ${expense.expense_title}`,
      message: `Your expense of ₹${amt.toLocaleString('en-IN')} was ${status.toLowerCase()} by Super Admin.`,
      type: status === 'APPROVED' ? 'SUCCESS' : 'ALERT',
      eventId: expense.event_id
    });

    return res.json({ success: true, message: `Expense successfully ${status.toLowerCase()}` });
  } catch (err) {
    console.error('Approve expense error:', err);
    return res.status(500).json({ success: false, message: 'Failed to process expense approval' });
  }
};

// ==========================================
// 8. REIMBURSEMENTS MANAGEMENT
// ==========================================

exports.getAllReimbursements = async (req, res) => {
  try {
    const { eventId, partnerId, status } = req.query;
    let sql = `
      SELECT r.*, e.name as event_name, u.name as partner_name, p.partner_code,
             ex.expense_title, ex.receipt_url, ex.expense_date
      FROM event_reimbursements r
      JOIN event_master e ON r.event_id = e.id
      JOIN event_partners p ON r.partner_id = p.id
      JOIN event_users u ON p.user_id = u.id
      LEFT JOIN event_expenses ex ON r.expense_id = ex.id
      WHERE 1=1
    `;
    const params = [];
    if (eventId) {
      params.push(eventId);
      sql += ` AND r.event_id = $${params.length}`;
    }
    if (partnerId) {
      params.push(partnerId);
      sql += ` AND r.partner_id = $${params.length}`;
    }
    if (status && status !== 'ALL') {
      params.push(status);
      sql += ` AND r.status = $${params.length}`;
    }

    sql += ' ORDER BY r.id DESC';
    const reimbursements = (await query(sql, params)).rows;

    return res.json({ success: true, reimbursements });
  } catch (err) {
    console.error('Get reimbursements error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch reimbursements' });
  }
};

exports.payReimbursement = async (req, res) => {
  try {
    const {
      reimbursementId, paymentReference, paymentDate, paymentMethod,
      paymentProofUrl, notes
    } = req.body;

    if (!reimbursementId || !paymentReference) {
      return res.status(400).json({ success: false, message: 'Reimbursement ID and payment reference are required' });
    }

    const rRes = await query(`
      SELECT r.*, e.name as event_name, u.name as partner_name, ex.expense_title
      FROM event_reimbursements r
      JOIN event_master e ON r.event_id = e.id
      JOIN event_partners p ON r.partner_id = p.id
      JOIN event_users u ON p.user_id = u.id
      LEFT JOIN event_expenses ex ON r.expense_id = ex.id
      WHERE r.id = $1
    `, [reimbursementId]);

    if (rRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Reimbursement record not found' });
    const r = rRes.rows[0];

    const amt = parseFloat(r.amount_requested);

    // Update reimbursement record
    await query(`
      UPDATE event_reimbursements
      SET amount_paid = $1, payment_reference = $2, payment_date = $3,
          payment_method = $4, payment_proof_url = $5, status = 'PAID',
          notes = $6, processed_by = 'Super Admin', updated_at = NOW()
      WHERE id = $7
    `, [
      amt, paymentReference, paymentDate || new Date().toISOString().split('T')[0],
      paymentMethod || 'Bank Transfer', paymentProofUrl || '',
      notes || 'Reimbursement paid in full', reimbursementId
    ]);

    // Update original expense status to REIMBURSED
    if (r.expense_id) {
      await query("UPDATE event_expenses SET status = 'REIMBURSED', updated_at = NOW() WHERE id = $1", [r.expense_id]);
    }

    // Update partner balances
    await query(`
      UPDATE event_partners
      SET total_reimbursement_paid = total_reimbursement_paid + $1,
          total_reimbursement_pending = MAX(0, total_reimbursement_pending - $1),
          updated_at = NOW()
      WHERE id = $2
    `, [amt, r.partner_id]);

    // Record in central financial ledger (Now it officially deducts company funds!)
    const txnRef = generateTxnRef('TXN-REIMB');
    await query(`
      INSERT INTO event_financial_transactions (
        transaction_ref, event_id, user_id, partner_id, transaction_type,
        amount, transaction_date, payment_method, reference_number, proof_document_url, status, description
      ) VALUES (
        $1, $2, 1, $3, 'PARTNER_REIMBURSEMENT',
        $4, $5, $6, $7, $8, 'COMPLETED', $9
      )
    `, [
      txnRef, r.event_id, r.partner_id, amt,
      paymentDate || new Date().toISOString().split('T')[0],
      paymentMethod || 'Bank Transfer', paymentReference, paymentProofUrl,
      `Reimbursement paid to ${r.partner_name} for ${r.expense_title || 'event expense'}`
    ]);

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: 'SUPER_ADMIN',
      partnerId: r.partner_id,
      eventId: r.event_id,
      actionType: 'REIMBURSEMENT_PAID',
      description: `Cleared reimbursement of ₹${amt.toLocaleString('en-IN')} to ${r.partner_name} (Ref: ${paymentReference})`,
      newValue: amt,
      ipAddress: req.ip || '127.0.0.1'
    });

    await createNotification({
      partnerId: r.partner_id,
      title: 'Reimbursement Cleared!',
      message: `Your reimbursement of ₹${amt.toLocaleString('en-IN')} for ${r.expense_title || 'advance'} has been paid (Ref: ${paymentReference}).`,
      type: 'SUCCESS',
      eventId: r.event_id
    });

    return res.json({ success: true, message: 'Reimbursement successfully paid and recorded', txnRef });
  } catch (err) {
    console.error('Pay reimbursement error:', err);
    return res.status(500).json({ success: false, message: 'Failed to process reimbursement payment' });
  }
};

// ==========================================
// 9. PARTNER MANAGEMENT (10 PARTNERS)
// ==========================================

exports.getAllPartners = async (req, res) => {
  try {
    const partnersRes = await query(`
      SELECT p.*, u.name, u.email, u.phone, u.is_active, u.last_login
      FROM event_partners p
      JOIN event_users u ON p.user_id = u.id
      ORDER BY p.id ASC
    `);

    // Fetch live statistics for each partner
    const partners = partnersRes.rows;
    for (let p of partners) {
      const contribRes = await query("SELECT COALESCE(SUM(amount), 0) as paid FROM event_partner_contributions WHERE partner_id = $1 AND status = 'VERIFIED'", [p.id]);
      p.total_contribution_paid = parseFloat(contribRes.rows[0]?.paid || 0);

      const expRes = await query(`
        SELECT
          COALESCE(SUM(amount), 0) as total_expenses,
          COALESCE(SUM(CASE WHEN payment_source = 'PARTNER_PERSONAL' AND status IN ('APPROVED', 'REIMBURSED') THEN amount ELSE 0 END), 0) as personal_advances
        FROM event_expenses
        WHERE partner_id = $1
      `, [p.id]);
      p.total_expenses_submitted = parseFloat(expRes.rows[0]?.total_expenses || 0);

      const reimbRes = await query("SELECT COALESCE(SUM(amount_paid), 0) as paid FROM event_reimbursements WHERE partner_id = $1 AND status = 'PAID'", [p.id]);
      p.total_reimbursement_paid = parseFloat(reimbRes.rows[0]?.paid || 0);
      p.total_reimbursement_pending = Math.max(0, parseFloat(expRes.rows[0]?.personal_advances || 0) - p.total_reimbursement_paid);
    }

    return res.json({ success: true, partners });
  } catch (err) {
    console.error('Get all partners error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch partners' });
  }
};

exports.togglePartnerStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const pRes = await query(`
      SELECT p.id, u.id as user_id, u.name, u.is_active
      FROM event_partners p
      JOIN event_users u ON p.user_id = u.id
      WHERE p.id = $1
    `, [id]);

    if (pRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Partner not found' });
    const partner = pRes.rows[0];

    const newActive = !partner.is_active;
    await query('UPDATE event_users SET is_active = $1 WHERE id = $2', [newActive, partner.user_id]);
    await query("UPDATE event_partners SET status = $1 WHERE id = $2", [newActive ? 'ACTIVE' : 'INACTIVE', id]);

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: 'SUPER_ADMIN',
      partnerId: id,
      actionType: newActive ? 'PARTNER_ACTIVATED' : 'PARTNER_DEACTIVATED',
      description: `${newActive ? 'Activated' : 'Deactivated'} partner account for ${partner.name}`,
      prevValue: partner.is_active,
      newValue: newActive,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.json({ success: true, message: `Partner ${partner.name} is now ${newActive ? 'Active' : 'Inactive'}` });
  } catch (err) {
    console.error('Toggle partner status error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update partner status' });
  }
};

// ==========================================
// DYNAMIC ROLES & PARTNER CREATION WITH LOGIN
// ==========================================

exports.getAllRoles = async (req, res) => {
  try {
    const rolesRes = await query(`
      SELECT r.*,
             (SELECT COUNT(*) FROM event_partners p WHERE LOWER(p.designation) = LOWER(r.role_name)) as partners_count
      FROM event_partner_roles r
      ORDER BY r.id ASC
    `);
    return res.json({ success: true, roles: rolesRes.rows });
  } catch (err) {
    console.error('Get roles error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch roles' });
  }
};

exports.createRole = async (req, res) => {
  try {
    const { roleName, department, description } = req.body;
    if (!roleName || !department) {
      return res.status(400).json({ success: false, message: 'Role name and department are required' });
    }
    const ins = await query(`
      INSERT INTO event_partner_roles (role_name, department, description)
      VALUES ($1, $2, $3)
    `, [roleName.trim(), department.trim(), description || '']);

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: 'SUPER_ADMIN',
      actionType: 'ROLE_CREATED',
      description: `Created dynamic role "${roleName}" in department "${department}"`,
      newValue: roleName,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.status(201).json({ success: true, message: `Role "${roleName}" created successfully` });
  } catch (err) {
    console.error('Create role error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create role' });
  }
};

exports.deleteRole = async (req, res) => {
  try {
    const { id } = req.params;
    const rRes = await query('SELECT * FROM event_partner_roles WHERE id = $1', [id]);
    if (rRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Role not found' });
    const r = rRes.rows[0];

    await query('DELETE FROM event_partner_roles WHERE id = $1', [id]);

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: 'SUPER_ADMIN',
      actionType: 'ROLE_DELETED',
      description: `Deleted role "${r.role_name}"`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.json({ success: true, message: `Role "${r.role_name}" deleted` });
  } catch (err) {
    console.error('Delete role error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete role' });
  }
};

exports.createPartner = async (req, res) => {
  try {
    const { name, email, password, phone, roleId, roleName, department, partnerCode, sharePercentage } = req.body;

    if (!name || !email || !password || !phone) {
      return res.status(400).json({ success: false, message: 'Name, email, password, and phone are required' });
    }

    const cleanEmail = email.trim().toLowerCase();

    // Check if user email already exists
    const checkUser = await query('SELECT id FROM event_users WHERE LOWER(email) = $1', [cleanEmail]);
    if (checkUser.rows.length > 0) {
      return res.status(400).json({ success: false, message: 'A user with this email already exists' });
    }

    // Determine next partner code if not provided
    let code = partnerCode ? partnerCode.trim().toUpperCase() : null;
    if (!code) {
      const countRes = await query('SELECT COUNT(*) as count FROM event_partners');
      const nextNum = parseInt(countRes.rows[0]?.count || 0) + 1;
      code = `PARTNER-${nextNum < 10 ? '0' + nextNum : nextNum}`;
    }

    // Resolve role name & department
    let designation = roleName || 'Partner';
    let dept = department || 'Operations';
    if (roleId) {
      const rRes = await query('SELECT * FROM event_partner_roles WHERE id = $1', [roleId]);
      if (rRes.rows.length > 0) {
        designation = rRes.rows[0].role_name;
        dept = rRes.rows[0].department;
      }
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    // 1. Insert into event_users (separate login credentials!)
    await query(`
      INSERT INTO event_users (name, email, password, role, phone, is_active)
      VALUES ($1, $2, $3, 'PARTNER', $4, TRUE)
    `, [name.trim(), cleanEmail, passwordHash, phone.trim()]);

    const uRes = await query('SELECT id FROM event_users WHERE email = $1', [cleanEmail]);
    const userId = uRes.rows[0].id;

    // 2. Insert into event_partners
    await query(`
      INSERT INTO event_partners (
        user_id, partner_code, designation, department, share_percentage,
        total_contribution_pledged, total_contribution_paid,
        total_reimbursement_pending, total_reimbursement_paid, status
      ) VALUES ($1, $2, $3, $4, $5, 0.00, 0.00, 0.00, 0.00, 'ACTIVE')
    `, [userId, code, designation, dept, parseFloat(sharePercentage) || 10.00]);

    const pRes = await query('SELECT id FROM event_partners WHERE partner_code = $1', [code]);
    const partnerId = pRes.rows[0]?.id;

    // 3. Assign partner to all active events
    const eventsRes = await query('SELECT id FROM event_master');
    for (const ev of eventsRes.rows) {
      await query(`
        INSERT INTO event_partner_assignments (event_id, partner_id, role_in_event)
        VALUES ($1, $2, $3)
      `, [ev.id, partnerId, designation]);
    }

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: 'SUPER_ADMIN',
      partnerId,
      actionType: 'PARTNER_CREATED',
      description: `Added partner "${name}" (${code}) with role "${designation}" in department "${dept}" and separate login`,
      newValue: code,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.status(201).json({
      success: true,
      message: `Partner "${name}" added successfully with role "${designation}" and separate login created!`,
      partnerCode: code
    });
  } catch (err) {
    console.error('Create partner error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create partner account' });
  }
};

exports.deletePartner = async (req, res) => {
  try {
    const { id } = req.params;
    const pRes = await query('SELECT p.*, u.name, u.email FROM event_partners p JOIN event_users u ON p.user_id = u.id WHERE p.id = $1', [id]);
    if (pRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Partner not found' });
    const p = pRes.rows[0];

    await query('DELETE FROM event_partner_assignments WHERE partner_id = $1', [id]);
    await query('DELETE FROM event_partners WHERE id = $1', [id]);
    await query('DELETE FROM event_users WHERE id = $1', [p.user_id]);

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: 'SUPER_ADMIN',
      actionType: 'PARTNER_DELETED',
      description: `Deleted partner "${p.name}" (${p.partner_code})`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.json({ success: true, message: `Partner "${p.name}" removed successfully` });
  } catch (err) {
    console.error('Delete partner error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete partner' });
  }
};

exports.resetPartnerPassword = async (req, res) => {
  try {
    const { id } = req.params;
    const { newPassword } = req.body;
    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }
    const pRes = await query('SELECT p.id, u.id as user_id, u.name, u.email FROM event_partners p JOIN event_users u ON p.user_id = u.id WHERE p.id = $1', [id]);
    if (pRes.rows.length === 0) return res.status(404).json({ success: false, message: 'Partner not found' });
    const partner = pRes.rows[0];

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(newPassword, salt);
    await query('UPDATE event_users SET password = $1, updated_at = NOW() WHERE id = $2', [passwordHash, partner.user_id]);

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'Super Admin',
      userRole: 'SUPER_ADMIN',
      partnerId: id,
      actionType: 'PARTNER_PASSWORD_RESET',
      description: `Reset password for partner "${partner.name}" (${partner.email})`,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.json({ success: true, message: `Password reset successfully for ${partner.name}` });
  } catch (err) {
    console.error('Reset partner password error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reset partner password' });
  }
};

// ==========================================
// 10. TRANSACTIONS & AUDIT LOGS
// ==========================================

exports.getAllTransactions = async (req, res) => {
  try {
    const { eventId, transactionType, dateFrom, dateTo } = req.query;
    let sql = `
      SELECT t.*, e.name as event_name, u.name as partner_name, p.partner_code
      FROM event_financial_transactions t
      LEFT JOIN event_master e ON t.event_id = e.id
      LEFT JOIN event_partners p ON t.partner_id = p.id
      LEFT JOIN event_users u ON p.user_id = u.id
      WHERE 1=1
    `;
    const params = [];

    if (eventId) {
      params.push(eventId);
      sql += ` AND t.event_id = $${params.length}`;
    }
    if (transactionType && transactionType !== 'ALL') {
      params.push(transactionType);
      sql += ` AND t.transaction_type = $${params.length}`;
    }
    if (dateFrom) {
      params.push(dateFrom);
      sql += ` AND t.transaction_date >= $${params.length}`;
    }
    if (dateTo) {
      params.push(dateTo);
      sql += ` AND t.transaction_date <= $${params.length}`;
    }

    sql += ' ORDER BY t.id DESC';
    const transactions = (await query(sql, params)).rows;

    return res.json({ success: true, transactions });
  } catch (err) {
    console.error('Get transactions error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch financial transactions' });
  }
};

exports.getAuditLogs = async (req, res) => {
  try {
    const { partnerId, eventId, actionType, dateFrom, dateTo } = req.query;
    let sql = `
      SELECT a.*, e.name as event_name, u.name as logged_partner_name, p.partner_code
      FROM event_audit_logs a
      LEFT JOIN event_master e ON a.event_id = e.id
      LEFT JOIN event_partners p ON a.partner_id = p.id
      LEFT JOIN event_users u ON p.user_id = u.id
      WHERE 1=1
    `;
    const params = [];

    if (partnerId) {
      params.push(partnerId);
      sql += ` AND a.partner_id = $${params.length}`;
    }
    if (eventId) {
      params.push(eventId);
      sql += ` AND a.event_id = $${params.length}`;
    }
    if (actionType && actionType !== 'ALL') {
      params.push(actionType);
      sql += ` AND a.action_type = $${params.length}`;
    }

    sql += ' ORDER BY a.id DESC LIMIT 100';
    const logs = (await query(sql, params)).rows;

    return res.json({ success: true, logs });
  } catch (err) {
    console.error('Get audit logs error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch audit logs' });
  }
};

// ==========================================
// 11. REPORTS & EXPORTS
// ==========================================

exports.getReports = async (req, res) => {
  try {
    const financials = await calculateFinancials();

    // 1. Event closing report
    const eventReports = (await query(`
      SELECT e.id, e.name, e.category, e.event_date, e.status, e.estimated_budget,
             COALESCE((SELECT SUM(amount_received) FROM event_sponsors WHERE event_id = e.id), 0) as sponsor_collected,
             COALESCE((SELECT SUM(amount) FROM event_partner_contributions WHERE event_id = e.id AND status = 'VERIFIED'), 0) as partner_collected,
             COALESCE((SELECT SUM(amount) FROM event_expenses WHERE event_id = e.id AND status IN ('APPROVED', 'REIMBURSED')), 0) as actual_expenses
      FROM event_master e
      ORDER BY e.event_date DESC
    `)).rows.map(e => {
      const inc = parseFloat(e.sponsor_collected) + parseFloat(e.partner_collected);
      const exp = parseFloat(e.actual_expenses);
      return {
        ...e,
        totalIncome: inc,
        netSurplus: inc - exp,
        budgetUtilization: e.estimated_budget > 0 ? Math.round((exp / e.estimated_budget) * 100) : 0
      };
    });

    // 2. Partner Contribution & Expense summary
    const partnerReports = (await query(`
      SELECT p.id, p.partner_code, u.name, p.designation,
             COALESCE((SELECT SUM(amount) FROM event_partner_contributions WHERE partner_id = p.id AND status = 'VERIFIED'), 0) as total_contributed,
             COALESCE((SELECT SUM(amount) FROM event_expenses WHERE partner_id = p.id), 0) as total_expenses_submitted,
             COALESCE((SELECT SUM(amount_paid) FROM event_reimbursements WHERE partner_id = p.id AND status = 'PAID'), 0) as total_reimbursed
      FROM event_partners p
      JOIN event_users u ON p.user_id = u.id
      ORDER BY p.id ASC
    `)).rows;

    return res.json({
      success: true,
      financials,
      eventReports,
      partnerReports
    });
  } catch (err) {
    console.error('Get reports error:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate financial reports' });
  }
};

// ==========================================
// 12. NOTIFICATIONS
// ==========================================

exports.getNotifications = async (req, res) => {
  try {
    const partnerId = req.query.partnerId;
    let sql = 'SELECT * FROM event_notifications WHERE 1=1';
    const params = [];

    if (partnerId) {
      params.push(partnerId);
      sql += ` AND (partner_id = $${params.length} OR partner_id IS NULL)`;
    }

    sql += ' ORDER BY id DESC LIMIT 30';
    const notifications = (await query(sql, params)).rows;

    return res.json({ success: true, notifications });
  } catch (err) {
    console.error('Get notifications error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch notifications' });
  }
};

exports.markNotificationRead = async (req, res) => {
  try {
    const { id } = req.params;
    await query('UPDATE event_notifications SET is_read = TRUE WHERE id = $1', [id]);
    return res.json({ success: true, message: 'Notification marked as read' });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to update notification' });
  }
};

// ==========================================
// 13. FILE UPLOADS (BILLS, RECEIPTS, PROOFS)
// ==========================================

exports.uploadDocument = async (req, res) => {
  try {
    const { eventId, partnerId, documentType, documentName, fileData, mimeType, fileSize } = req.body;

    if (!documentName || !fileData) {
      return res.status(400).json({ success: false, message: 'Document name and file data are required' });
    }

    // Save document record
    await query(`
      INSERT INTO event_documents (event_id, uploaded_by, partner_id, document_type, document_name, file_url, file_size, mime_type)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [
      eventId || null, req.user?.id || 1, partnerId || null,
      documentType || 'RECEIPT', documentName, fileData,
      fileSize || 0, mimeType || 'application/pdf'
    ]);

    await logAudit({
      userId: req.user?.id || 1,
      userName: req.user?.name || 'User',
      userRole: req.user?.role || 'PARTNER',
      partnerId,
      eventId,
      actionType: 'DOCUMENT_UPLOADED',
      description: `Uploaded document "${documentName}" (${documentType || 'Receipt'})`,
      newValue: documentName,
      ipAddress: req.ip || '127.0.0.1'
    });

    return res.status(201).json({
      success: true,
      message: 'Document uploaded successfully',
      fileUrl: fileData
    });
  } catch (err) {
    console.error('Upload document error:', err);
    return res.status(500).json({ success: false, message: 'Failed to upload document' });
  }
};

// ==========================================
// 14. EMERGENCY FUNDS (ACCOUNT MANAGER / OVERALL MANAGER)
// ==========================================

exports.getAllEmergencyFunds = async (req, res) => {
  try {
    const { status, partnerId } = req.query;
    let sql = `
      SELECT ef.*,
             p.partner_code, p.designation as partner_designation, p.department as partner_department,
             u.name as partner_name, u.email as partner_email, u.phone as partner_phone,
             em.name as event_name, em.category as event_category
      FROM event_emergency_funds ef
      JOIN event_partners p ON ef.partner_id = p.id
      JOIN event_users u ON p.user_id = u.id
      LEFT JOIN event_master em ON ef.event_id = em.id
      WHERE 1=1
    `;
    const params = [];

    if (status && status !== 'ALL') {
      params.push(status);
      sql += ` AND ef.status = $${params.length}`;
    }

    if (partnerId) {
      params.push(partnerId);
      sql += ` AND ef.partner_id = $${params.length}`;
    }

    sql += ' ORDER BY ef.id DESC';

    const requests = (await query(sql, params)).rows;

    const financials = await calculateFinancials();
    const availableAccountBalance = financials.totalAvailableFunds;

    const totalDisbursed = requests
      .filter(r => ['DISBURSED', 'SETTLED'].includes(r.status))
      .reduce((sum, r) => sum + parseFloat(r.amount_disbursed || 0), 0);

    const pendingRequests = requests.filter(r => r.status === 'PENDING');
    const totalPendingAmount = pendingRequests.reduce((sum, r) => sum + parseFloat(r.amount_requested || 0), 0);

    return res.json({
      success: true,
      requests,
      accountBalance: availableAccountBalance,
      summary: {
        accountBalance: availableAccountBalance,
        totalDisbursed,
        pendingCount: pendingRequests.length,
        totalPendingAmount,
        totalRequests: requests.length
      }
    });
  } catch (err) {
    console.error('Get emergency funds error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch emergency funds' });
  }
};

exports.getPartnerEmergencyFunds = async (req, res) => {
  try {
    const partnerId = req.partner?.partnerId || req.query.partnerId || 1;
    const sql = `
      SELECT ef.*,
             em.name as event_name, em.category as event_category
      FROM event_emergency_funds ef
      LEFT JOIN event_master em ON ef.event_id = em.id
      WHERE ef.partner_id = $1
      ORDER BY ef.id DESC
    `;
    const requests = (await query(sql, [partnerId])).rows;

    const totalDisbursed = requests
      .filter(r => ['DISBURSED', 'SETTLED'].includes(r.status))
      .reduce((sum, r) => sum + parseFloat(r.amount_disbursed || 0), 0);

    const pendingRequests = requests.filter(r => r.status === 'PENDING');
    const totalPending = pendingRequests.reduce((sum, r) => sum + parseFloat(r.amount_requested || 0), 0);

    return res.json({
      success: true,
      requests,
      summary: {
        totalDisbursed,
        pendingCount: pendingRequests.length,
        totalPending,
        totalRequests: requests.length
      }
    });
  } catch (err) {
    console.error('Get partner emergency funds error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch partner emergency funds' });
  }
};

exports.requestEmergencyFund = async (req, res) => {
  try {
    const partnerId = req.partner?.partnerId || req.body.partnerId || 1;
    const { eventId, amountRequested, purpose, urgencyReason, requiredByDate, bankDetails } = req.body;

    if (!amountRequested || parseFloat(amountRequested) <= 0 || !purpose) {
      return res.status(400).json({ success: false, message: 'Amount requested and purpose are required' });
    }

    const amt = parseFloat(amountRequested);
    const countRes = await query('SELECT COUNT(*) as count FROM event_emergency_funds');
    const nextNum = parseInt(countRes.rows[0]?.count || 0) + 1;
    const requestCode = `EMG-${String(nextNum).padStart(3, '0')}`;

    await query(`
      INSERT INTO event_emergency_funds (
        request_code, partner_id, event_id, amount_requested,
        purpose, urgency_reason, required_by_date, bank_details, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING')
    `, [
      requestCode, partnerId, eventId || null, amt,
      purpose, urgencyReason || '', requiredByDate || null, bankDetails || ''
    ]);

    const pRes = await query('SELECT p.partner_code, u.name FROM event_partners p JOIN event_users u ON p.user_id = u.id WHERE p.id = $1', [partnerId]);
    const partnerName = pRes.rows[0]?.name || 'Partner';
    const partnerCode = pRes.rows[0]?.partner_code || 'PARTNER';

    await logAudit({
      userId: req.user?.id || 1,
      userName: partnerName,
      userRole: 'PARTNER',
      partnerId,
      eventId: eventId || null,
      actionType: 'EMERGENCY_FUND_REQUESTED',
      description: `Partner ${partnerName} (${partnerCode}) requested emergency fund of ₹${amt.toLocaleString('en-IN')}: ${purpose}`,
      newValue: amt,
      ipAddress: req.ip || '127.0.0.1'
    });

    await createNotification({
      title: '🚨 Emergency Fund Requested',
      message: `${partnerName} requested emergency fund of ₹${amt.toLocaleString('en-IN')} for: ${purpose}`,
      type: 'ALERT',
      eventId: eventId || null
    });

    return res.status(201).json({
      success: true,
      message: `Emergency fund request (${requestCode}) submitted. The Account Manager will review and provide the money.`,
      requestCode
    });
  } catch (err) {
    console.error('Request emergency fund error:', err);
    return res.status(500).json({ success: false, message: 'Failed to submit emergency fund request' });
  }
};

exports.disburseEmergencyFund = async (req, res) => {
  try {
    const {
      requestId, amountDisbursed, paymentMethod, transactionRef,
      disbursedByRole, disbursedByName, notes
    } = req.body;

    if (!requestId || !amountDisbursed || parseFloat(amountDisbursed) <= 0) {
      return res.status(400).json({ success: false, message: 'Request ID and valid disbursed amount are required' });
    }

    const reqRes = await query(`
      SELECT ef.*, p.partner_code, u.name as partner_name, u.id as partner_user_id
      FROM event_emergency_funds ef
      JOIN event_partners p ON ef.partner_id = p.id
      JOIN event_users u ON p.user_id = u.id
      WHERE ef.id = $1
    `, [requestId]);

    if (reqRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Emergency fund request not found' });
    }

    const emg = reqRes.rows[0];
    const amt = parseFloat(amountDisbursed);

    // Verify account balance
    const financials = await calculateFinancials();
    if (amt > financials.totalAvailableFunds) {
      return res.status(400).json({
        success: false,
        message: `Insufficient Account Balance. Current available balance is ₹${financials.totalAvailableFunds.toLocaleString('en-IN')}, cannot disburse ₹${amt.toLocaleString('en-IN')}.`
      });
    }

    const roleName = disbursedByRole || 'Account Manager';
    const managerName = disbursedByName || req.user?.name || 'Account Manager';
    const txnRef = transactionRef || generateTxnRef('TXN-EMG');

    // 1. Update request status to DISBURSED
    await query(`
      UPDATE event_emergency_funds
      SET amount_disbursed = $1,
          status = 'DISBURSED',
          disbursed_by_role = $2,
          disbursed_by_name = $3,
          disbursed_at = NOW(),
          payment_method = $4,
          transaction_ref = $5,
          settled_notes = $6,
          updated_at = NOW()
      WHERE id = $7
    `, [
      amt, roleName, managerName,
      paymentMethod || 'Bank Transfer', txnRef, notes || '',
      requestId
    ]);

    // 2. Record in financial ledger as cash outflow
    await query(`
      INSERT INTO event_financial_transactions (
        transaction_ref, event_id, user_id, partner_id, transaction_type,
        amount, transaction_date, payment_method, reference_number, status, description
      ) VALUES (
        $1, $2, $3, $4, 'EMERGENCY_FUND_DISBURSEMENT',
        $5, $6, $7, $8, 'COMPLETED', $9
      )
    `, [
      txnRef, emg.event_id || 1, req.user?.id || 1, emg.partner_id,
      amt, new Date().toISOString().split('T')[0],
      paymentMethod || 'Bank Transfer', txnRef,
      `Emergency fund disbursed by ${roleName} (${managerName}) to ${emg.partner_name} (${emg.partner_code}): ${emg.purpose}`
    ]);

    // 3. Log audit trail
    await logAudit({
      userId: req.user?.id || 1,
      userName: managerName,
      userRole: 'SUPER_ADMIN',
      partnerId: emg.partner_id,
      eventId: emg.event_id,
      actionType: 'EMERGENCY_FUND_DISBURSED',
      description: `${roleName} (${managerName}) disbursed emergency fund of ₹${amt.toLocaleString('en-IN')} to ${emg.partner_name} (${emg.partner_code})`,
      newValue: amt,
      ipAddress: req.ip || '127.0.0.1'
    });

    // 4. Notify partner
    await createNotification({
      title: '💸 Emergency Fund Disbursed',
      message: `Your emergency fund of ₹${amt.toLocaleString('en-IN')} has been disbursed by ${roleName} (${managerName}) via ${paymentMethod || 'Bank Transfer'}. Ref: ${txnRef}`,
      type: 'SUCCESS',
      partnerId: emg.partner_id,
      eventId: emg.event_id
    });

    return res.json({
      success: true,
      message: `Emergency fund of ₹${amt.toLocaleString('en-IN')} successfully provided by ${roleName} to ${emg.partner_name}.`,
      transactionRef: txnRef
    });
  } catch (err) {
    console.error('Disburse emergency fund error:', err);
    return res.status(500).json({ success: false, message: 'Failed to disburse emergency fund' });
  }
};

exports.rejectEmergencyFund = async (req, res) => {
  try {
    const { requestId, reason } = req.body;
    if (!requestId) {
      return res.status(400).json({ success: false, message: 'Request ID is required' });
    }

    const reqRes = await query(`
      SELECT ef.*, p.partner_code, u.name as partner_name
      FROM event_emergency_funds ef
      JOIN event_partners p ON ef.partner_id = p.id
      JOIN event_users u ON p.user_id = u.id
      WHERE ef.id = $1
    `, [requestId]);

    if (reqRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Emergency fund request not found' });
    }

    const emg = reqRes.rows[0];

    await query(`
      UPDATE event_emergency_funds
      SET status = 'REJECTED',
          rejection_reason = $1,
          updated_at = NOW()
      WHERE id = $2
    `, [reason || 'Declined by Account Manager', requestId]);

    await createNotification({
      title: 'Emergency Fund Request Declined',
      message: `Your emergency fund request for ₹${parseFloat(emg.amount_requested).toLocaleString('en-IN')} was declined. Reason: ${reason || 'Insufficient funds or policy restriction'}`,
      type: 'WARNING',
      partnerId: emg.partner_id,
      eventId: emg.event_id
    });

    return res.json({ success: true, message: 'Emergency fund request declined' });
  } catch (err) {
    console.error('Reject emergency fund error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reject emergency fund' });
  }
};

exports.settleEmergencyFund = async (req, res) => {
  try {
    const { requestId, notes } = req.body;
    if (!requestId) {
      return res.status(400).json({ success: false, message: 'Request ID is required' });
    }

    await query(`
      UPDATE event_emergency_funds
      SET status = 'SETTLED',
          settled_at = NOW(),
          settled_notes = $1,
          updated_at = NOW()
      WHERE id = $2
    `, [notes || 'Bills verified and advance settled', requestId]);

    return res.json({ success: true, message: 'Emergency fund marked as settled' });
  } catch (err) {
    console.error('Settle emergency fund error:', err);
    return res.status(500).json({ success: false, message: 'Failed to settle emergency fund' });
  }
};

exports.directIssueEmergencyFund = async (req, res) => {
  try {
    const {
      partnerId, eventId, amount, purpose, urgencyReason,
      disbursedByRole, disbursedByName, paymentMethod, transactionRef, notes
    } = req.body;

    if (!partnerId || !amount || parseFloat(amount) <= 0 || !purpose) {
      return res.status(400).json({ success: false, message: 'Partner, amount, and purpose are required' });
    }

    const amt = parseFloat(amount);
    const financials = await calculateFinancials();
    if (amt > financials.totalAvailableFunds) {
      return res.status(400).json({
        success: false,
        message: `Insufficient Account Balance. Current available balance is ₹${financials.totalAvailableFunds.toLocaleString('en-IN')}, cannot disburse ₹${amt.toLocaleString('en-IN')}.`
      });
    }

    const countRes = await query('SELECT COUNT(*) as count FROM event_emergency_funds');
    const nextNum = parseInt(countRes.rows[0]?.count || 0) + 1;
    const requestCode = `EMG-DIR-${String(nextNum).padStart(3, '0')}`;

    const roleName = disbursedByRole || 'Account Manager';
    const managerName = disbursedByName || req.user?.name || 'Account Manager';
    const txnRef = transactionRef || generateTxnRef('TXN-EMG');

    await query(`
      INSERT INTO event_emergency_funds (
        request_code, partner_id, event_id, amount_requested, amount_disbursed,
        purpose, urgency_reason, status, disbursed_by_role, disbursed_by_name,
        disbursed_at, payment_method, transaction_ref, settled_notes
      ) VALUES (
        $1, $2, $3, $4, $4,
        $5, $6, 'DISBURSED', $7, $8,
        NOW(), $9, $10, $11
      )
    `, [
      requestCode, partnerId, eventId || null, amt,
      purpose, urgencyReason || 'Direct advance issued by Account Manager',
      roleName, managerName,
      paymentMethod || 'Bank Transfer', txnRef, notes || ''
    ]);

    await query(`
      INSERT INTO event_financial_transactions (
        transaction_ref, event_id, user_id, partner_id, transaction_type,
        amount, transaction_date, payment_method, reference_number, status, description
      ) VALUES (
        $1, $2, $3, $4, 'EMERGENCY_FUND_DISBURSEMENT',
        $5, $6, $7, $8, 'COMPLETED', $9
      )
    `, [
      txnRef, eventId || 1, req.user?.id || 1, partnerId,
      amt, new Date().toISOString().split('T')[0],
      paymentMethod || 'Bank Transfer', txnRef,
      `Direct emergency cash advance disbursed by ${roleName} (${managerName}): ${purpose}`
    ]);

    const pRes = await query('SELECT p.partner_code, u.name FROM event_partners p JOIN event_users u ON p.user_id = u.id WHERE p.id = $1', [partnerId]);
    const partnerName = pRes.rows[0]?.name || 'Partner';

    await logAudit({
      userId: req.user?.id || 1,
      userName: managerName,
      userRole: 'SUPER_ADMIN',
      partnerId,
      eventId: eventId || null,
      actionType: 'EMERGENCY_FUND_DISBURSED',
      description: `${roleName} (${managerName}) directly provided emergency advance of ₹${amt.toLocaleString('en-IN')} to ${partnerName}`,
      newValue: amt,
      ipAddress: req.ip || '127.0.0.1'
    });

    await createNotification({
      title: '💸 Emergency Cash Advance Disbursed',
      message: `${roleName} (${managerName}) has disbursed an emergency fund of ₹${amt.toLocaleString('en-IN')} to your account. Ref: ${txnRef}`,
      type: 'SUCCESS',
      partnerId,
      eventId: eventId || null
    });

    return res.status(201).json({
      success: true,
      message: `Emergency fund of ₹${amt.toLocaleString('en-IN')} directly provided to ${partnerName} by ${roleName}.`,
      requestCode,
      transactionRef: txnRef
    });
  } catch (err) {
    console.error('Direct issue emergency fund error:', err);
    return res.status(500).json({ success: false, message: 'Failed to issue emergency fund' });
  }
};
