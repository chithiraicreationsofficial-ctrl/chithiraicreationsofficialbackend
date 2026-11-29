const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const controller = require('../controllers/eventManagementController');

const JWT_SECRET = process.env.JWT_SECRET || 'event_mgmt_super_secret_jwt_key_2026';

// Middleware: Authenticate Token
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'Authentication required' });
  }

  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    if (decoded.partnerId) {
      req.partner = {
        partnerId: decoded.partnerId,
        partnerCode: decoded.partnerCode
      };
    }
    next();
  } catch (err) {
    return res.status(403).json({ success: false, message: 'Invalid or expired session token' });
  }
}

// Middleware: Verify Super Admin
function requireSuperAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ success: false, message: 'Super Admin access required' });
  }
  next();
}

// ==========================================
// AUTHENTICATION
// ==========================================
router.post('/auth/admin-login', controller.adminLogin);
router.post('/auth/partner-login', controller.partnerLogin);
router.get('/auth/me', controller.getMe);

// ==========================================
// SUPER ADMIN ROUTES (/api/event-mgmt/admin/...)
// ==========================================
router.get('/admin/dashboard', authenticateToken, requireSuperAdmin, controller.getAdminDashboard);
router.get('/admin/events', authenticateToken, controller.getAllEvents);
router.post('/admin/events', authenticateToken, requireSuperAdmin, controller.createEvent);
router.put('/admin/events/:id/status', authenticateToken, requireSuperAdmin, controller.updateEventStatus);
router.delete('/admin/events/delete-all', authenticateToken, requireSuperAdmin, controller.deleteAllEvents);
router.delete('/admin/events/:id', authenticateToken, requireSuperAdmin, controller.deleteEvent);

// Budgets
router.get('/admin/budgets/:eventId', authenticateToken, controller.getEventBudgets);
router.post('/admin/budgets/category', authenticateToken, requireSuperAdmin, controller.addBudgetCategory);

// Sponsorships & Brand Directory
router.get('/admin/brand-sponsors', authenticateToken, controller.getAllBrandSponsors);
router.post('/admin/brand-sponsors', authenticateToken, requireSuperAdmin, controller.createBrandSponsor);
router.put('/admin/brand-sponsors/:id', authenticateToken, requireSuperAdmin, controller.updateBrandSponsor);
router.delete('/admin/brand-sponsors/:id', authenticateToken, requireSuperAdmin, controller.deleteBrandSponsor);

router.get('/admin/sponsorships', authenticateToken, controller.getAllSponsorships);
router.post('/admin/sponsorships', authenticateToken, requireSuperAdmin, controller.addSponsor);
router.delete('/admin/sponsorships/:id', authenticateToken, requireSuperAdmin, controller.deleteSponsor);
router.post('/admin/sponsorship-payments', authenticateToken, requireSuperAdmin, controller.recordSponsorPayment);

// Contributions
router.get('/admin/contributions', authenticateToken, controller.getAllContributions);
router.post('/admin/contributions', authenticateToken, requireSuperAdmin, controller.recordContribution);

// Expenses
router.get('/admin/expenses', authenticateToken, controller.getAllExpenses);
router.post('/admin/expenses', authenticateToken, requireSuperAdmin, controller.submitExpense);
router.put('/admin/expenses/:id/approve', authenticateToken, requireSuperAdmin, controller.approveExpense);

// Reimbursements
router.get('/admin/reimbursements', authenticateToken, controller.getAllReimbursements);
router.post('/admin/reimbursements/pay', authenticateToken, requireSuperAdmin, controller.payReimbursement);

// Emergency Funds (Account Manager / Overall Manager)
router.get('/admin/emergency-funds', authenticateToken, requireSuperAdmin, controller.getAllEmergencyFunds);
router.post('/admin/emergency-funds/disburse', authenticateToken, requireSuperAdmin, controller.disburseEmergencyFund);
router.post('/admin/emergency-funds/reject', authenticateToken, requireSuperAdmin, controller.rejectEmergencyFund);
router.post('/admin/emergency-funds/settle', authenticateToken, requireSuperAdmin, controller.settleEmergencyFund);
router.post('/admin/emergency-funds/direct-issue', authenticateToken, requireSuperAdmin, controller.directIssueEmergencyFund);

// Partners & Dynamic Roles
router.get('/admin/roles', authenticateToken, requireSuperAdmin, controller.getAllRoles);
router.post('/admin/roles', authenticateToken, requireSuperAdmin, controller.createRole);
router.delete('/admin/roles/:id', authenticateToken, requireSuperAdmin, controller.deleteRole);

router.get('/admin/partners', authenticateToken, requireSuperAdmin, controller.getAllPartners);
router.post('/admin/partners', authenticateToken, requireSuperAdmin, controller.createPartner);
router.delete('/admin/partners/:id', authenticateToken, requireSuperAdmin, controller.deletePartner);
router.post('/admin/partners/:id/reset-password', authenticateToken, requireSuperAdmin, controller.resetPartnerPassword);
router.patch('/admin/partners/:id/toggle', authenticateToken, requireSuperAdmin, controller.togglePartnerStatus);

// Ledger & Audits & Reports
router.get('/admin/transactions', authenticateToken, requireSuperAdmin, controller.getAllTransactions);
router.get('/admin/audit-logs', authenticateToken, requireSuperAdmin, controller.getAuditLogs);
router.get('/admin/reports', authenticateToken, requireSuperAdmin, controller.getReports);

// Notifications
router.get('/admin/notifications', authenticateToken, controller.getNotifications);
router.patch('/notifications/:id/read', authenticateToken, controller.markNotificationRead);

// Document Upload
router.post('/upload', authenticateToken, controller.uploadDocument);

// ==========================================
// PARTNER ROUTES (/api/event-mgmt/partner/...)
// ==========================================
router.get('/partner/dashboard', authenticateToken, controller.getPartnerDashboard);
router.get('/partner/my-events', authenticateToken, controller.getAllEvents);
router.post('/partner/create-event', authenticateToken, (req, res) => res.status(403).json({ success: false, message: 'Access Denied: Only Super Admin is authorized to create events.' }));

router.get('/partner/budgets/:eventId', authenticateToken, controller.getEventBudgets);
router.get('/partner/brand-sponsors', authenticateToken, controller.getAllBrandSponsors);
router.post('/partner/brand-sponsors', authenticateToken, controller.createBrandSponsor);
router.get('/partner/sponsorships', authenticateToken, controller.getAllSponsorships);
router.post('/partner/add-sponsor', authenticateToken, controller.addSponsor);
router.post('/partner/record-sponsor-payment', authenticateToken, controller.recordSponsorPayment);

router.get('/partner/contributions', authenticateToken, controller.getAllContributions);
router.post('/partner/record-contribution', authenticateToken, controller.recordContribution);

router.get('/partner/expenses', authenticateToken, controller.getAllExpenses);
router.post('/partner/submit-expense', authenticateToken, controller.submitExpense);

router.get('/partner/reimbursements', authenticateToken, controller.getAllReimbursements);
router.get('/partner/emergency-funds', authenticateToken, controller.getPartnerEmergencyFunds);
router.post('/partner/emergency-funds/request', authenticateToken, controller.requestEmergencyFund);
router.get('/partner/notifications', authenticateToken, controller.getNotifications);

module.exports = router;
