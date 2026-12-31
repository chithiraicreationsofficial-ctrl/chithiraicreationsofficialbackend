const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const QRCode = require('qrcode');
const { pool } = require('../config/postgres');
const { sendWelcome2027BookingEmail } = require('../services/emailService');

const isServerless = !!(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const uploadDir = isServerless
  ? path.join('/tmp', 'uploads', 'payments')
  : path.join(__dirname, '../uploads/payments');

try {
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }
} catch (_) {}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    try {
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }
    } catch (_) {}
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname || '.jpg').toLowerCase() || '.jpg';
    cb(null, `w27-upi-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
  },
});

const uploadUpiProof = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|webp|heic/;
    const ext = path.extname(file.originalname || '').toLowerCase().replace('.', '');
    const mime = String(file.mimetype || '').toLowerCase();
    if (allowed.test(ext) || mime.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files (JPG, PNG, WEBP) are allowed for UPI payment screenshots'));
    }
  },
});

function handleOptionalUpload(req, res, next) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (ct.includes('multipart/form-data')) {
    return uploadUpiProof.single('paymentScreenshot')(req, res, (err) => {
      if (err) {
        return res.status(400).json({ success: false, message: err.message || 'Invalid screenshot upload' });
      }
      next();
    });
  }
  return next();
}

async function persistPaymentScreenshot(file) {
  if (!file || !file.path) return '';
  const urlPath = `/uploads/payments/${file.filename}`;
  try {
    const fileBuffer = fs.readFileSync(file.path);
    await pool.query(
      `INSERT INTO payment_files (filename, mime_type, data, size)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (filename) DO UPDATE
       SET data = EXCLUDED.data, mime_type = EXCLUDED.mime_type`,
      [file.filename, file.mimetype || 'image/jpeg', fileBuffer, file.size || fileBuffer.length]
    );
  } catch (err) {
    console.error('Failed to persist Welcome 2027 UPI screenshot to DB:', err.message);
  }
  return urlPath;
}

const ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || 'your_admin_jwt_secret_key_here';
const EVENT_JWT_SECRET = process.env.JWT_SECRET || 'event_mgmt_super_secret_jwt_key_2026';
const QR_AES_KEY = crypto
  .createHash('sha256')
  .update(process.env.QR_SECRET || ADMIN_JWT_SECRET)
  .digest();

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Encrypts booking_id (e.g. readyahmamae202701001) into URL-safe AES-256-GCM token (?a=...)
 */
function encryptBookingToken(bookingId) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', QR_AES_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(String(bookingId), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64url');
}

/**
 * Decrypts URL-safe ?a=... token back into booking_id cleanly
 */
function decryptBookingToken(token) {
  try {
    if (!token || typeof token !== 'string') return null;
    const raw = Buffer.from(token.trim(), 'base64url');
    if (raw.length <= 28) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const data = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', QR_AES_KEY, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    return plain || null;
  } catch (_) {
    return null;
  }
}

function parseEntryLogs(raw) {
  try {
    const arr = typeof raw === 'string' ? JSON.parse(raw) : Array.isArray(raw) ? raw : [];
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

function resolveIsFreePass(row) {
  if (!row) return false;
  return Boolean(
    row.is_free_pass === true ||
      row.is_free_pass === 1 ||
      String(row.pricing_tier || '').toLowerCase().startsWith('free pass') ||
      (Number(row.total_amount || 0) === 0 && Number(row.base_amount || 0) === 0)
  );
}

function formatBookingRecord(row) {
  if (!row) return null;
  const adultCount = Number(row.adult_count || 0);
  const kidsCount = Number(row.kids_count || 0);
  const paidKidsCount = Number(row.paid_kids_count || 0);
  const rawFreeKids = Number(row.free_kids_count || 0);
  const freeKidsCount =
    paidKidsCount === 0 && rawFreeKids === 0 && kidsCount > 0 ? kidsCount : rawFreeKids;
  const kidsUnitPrice =
    row.kids_unit_price !== undefined && row.kids_unit_price !== null
      ? Number(row.kids_unit_price)
      : 799;
  const isFreePass = resolveIsFreePass(row);
  const totalHeadcount = Number(row.total_headcount || adultCount + kidsCount);
  const paidTicketCount = isFreePass ? 0 : adultCount + paidKidsCount;
  const freeTicketCount = isFreePass ? totalHeadcount : freeKidsCount;
  const adultsEntered = Number(row.adults_entered || 0);
  const kidsEntered = Number(row.kids_entered || 0);
  const rawPaidKidsEntered = Number(row.paid_kids_entered || 0);
  const rawFreeKidsEntered = Number(row.free_kids_entered || 0);
  const hasExplicitKidsEntered = rawPaidKidsEntered > 0 || rawFreeKidsEntered > 0;
  const paidKidsEntered = hasExplicitKidsEntered
    ? rawPaidKidsEntered
    : Math.min(paidKidsCount, kidsEntered);
  const freeKidsEntered = hasExplicitKidsEntered
    ? rawFreeKidsEntered
    : Math.max(0, kidsEntered - paidKidsEntered);

  const totalEntered = adultsEntered + kidsEntered;
  const adultsRemaining = Math.max(0, adultCount - adultsEntered);
  const kidsRemaining = Math.max(0, kidsCount - kidsEntered);
  const paidKidsRemaining = Math.max(0, paidKidsCount - paidKidsEntered);
  const freeKidsRemaining = Math.max(0, freeKidsCount - freeKidsEntered);
  const paidTicketEntered = isFreePass ? 0 : adultsEntered + paidKidsEntered;
  const freeTicketEntered = isFreePass ? totalEntered : freeKidsEntered;
  const totalRemaining = Math.max(0, totalHeadcount - totalEntered);
  const entryLogsParsed = parseEntryLogs(row.entry_logs);

  return {
    ...row,
    adult_count: adultCount,
    kids_count: kidsCount,
    paid_kids_count: paidKidsCount,
    free_kids_count: freeKidsCount,
    kids_unit_price: kidsUnitPrice,
    is_free_pass: isFreePass,
    paid_ticket_count: paidTicketCount,
    free_ticket_count: freeTicketCount,
    total_headcount: totalHeadcount,
    adults_entered: adultsEntered,
    kids_entered: kidsEntered,
    paid_kids_entered: paidKidsEntered,
    free_kids_entered: freeKidsEntered,
    paid_ticket_entered: paidTicketEntered,
    free_ticket_entered: freeTicketEntered,
    total_entered: totalEntered,
    adults_remaining: adultsRemaining,
    kids_remaining: kidsRemaining,
    paid_kids_remaining: paidKidsRemaining,
    free_kids_remaining: freeKidsRemaining,
    total_remaining: totalRemaining,
    entry_logs_parsed: entryLogsParsed,
  };
}

/**
 * Accepts valid admin JWT from either /admin login or /eventadmin Super Admin login
 */
function verifyAnyAdmin(req, res, next) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'Admin authentication required' });
  }
  const token = authHeader.slice(7).trim();

  for (const secret of [ADMIN_JWT_SECRET, EVENT_JWT_SECRET]) {
    try {
      const decoded = jwt.verify(token, secret);
      const role = String(decoded.role || '').toUpperCase();
      if (role === 'PARTNER') {
        return res.status(403).json({ success: false, message: 'Admin privileges required' });
      }
      req.adminUser = decoded;
      return next();
    } catch (_) {
      // Try next secret
    }
  }

  return res.status(401).json({ success: false, message: 'Invalid or expired admin session' });
}

const DEFAULT_KIDS_4_11_PRICE = 799;

function parseCustomPrice(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  return !Number.isNaN(num) && num >= 0 ? round2(num) : null;
}

function calculateTierPricing({
  adultCount = 0,
  paidKidsCount,
  freeKidsCount,
  kidsCount = 0,
  customUnitPrice,
  customKidsUnitPrice,
  isFreePass = false,
}) {
  const adults = Math.max(0, parseInt(adultCount, 10) || 0);
  const hasSplitKids = paidKidsCount !== undefined || freeKidsCount !== undefined;
  const paidKids = hasSplitKids ? Math.max(0, parseInt(paidKidsCount, 10) || 0) : 0;
  const freeKids = hasSplitKids
    ? Math.max(0, parseInt(freeKidsCount, 10) || 0)
    : Math.max(0, parseInt(kidsCount, 10) || 0);
  const totalKids = paidKids + freeKids;

  if (isFreePass) {
    return {
      adults,
      kids: totalKids,
      paidKids,
      freeKids,
      totalHeadcount: adults + totalKids,
      unitPrice: 0,
      kidsUnitPrice: 0,
      pricingTier: 'Free Pass (₹0)',
      baseAmount: 0,
      isFreePass: true,
    };
  }

  let defaultAdultRate = 0;
  let adultTierLabel = '';

  if (adults >= 20) {
    defaultAdultRate = 1700;
    adultTierLabel = 'Group 20+ (₹1,700)';
  } else if (adults >= 10) {
    defaultAdultRate = 1800;
    adultTierLabel = 'Group 10+ (₹1,800)';
  } else if (adults > 0) {
    defaultAdultRate = 1999;
    adultTierLabel = 'Individual (₹1,999)';
  }

  const parsedCustomAdult = parseCustomPrice(customUnitPrice);
  const useCustomAdult =
    adults > 0 && parsedCustomAdult !== null && parsedCustomAdult !== defaultAdultRate;
  const unitPrice = useCustomAdult ? parsedCustomAdult : defaultAdultRate;

  const parsedCustomKids = parseCustomPrice(customKidsUnitPrice);
  const useCustomKids =
    paidKids > 0 && parsedCustomKids !== null && parsedCustomKids !== DEFAULT_KIDS_4_11_PRICE;
  const kidsUnitPrice =
    paidKids > 0
      ? useCustomKids
        ? parsedCustomKids
        : DEFAULT_KIDS_4_11_PRICE
      : DEFAULT_KIDS_4_11_PRICE;

  const adultSubtotal = round2(adults * unitPrice);
  const kidsSubtotal = round2(paidKids * kidsUnitPrice);
  const baseAmount = round2(adultSubtotal + kidsSubtotal);

  let finalTierLabel = 'Kids Only (Below 4 Free)';
  if (useCustomAdult || useCustomKids) {
    if (adults > 0 && paidKids > 0) {
      finalTierLabel = `Custom Rate (A: ₹${unitPrice}, K: ₹${kidsUnitPrice})`;
    } else if (paidKids > 0) {
      finalTierLabel = `Custom Kids 4–11 (₹${kidsUnitPrice})`;
    } else {
      finalTierLabel = `Custom Rate (₹${unitPrice})`;
    }
  } else if (adults > 0) {
    finalTierLabel =
      paidKids > 0 ? `${adultTierLabel} + Kids 4–11 (₹${DEFAULT_KIDS_4_11_PRICE})` : adultTierLabel;
  } else if (paidKids > 0) {
    finalTierLabel = `Kids 4–11 (₹${DEFAULT_KIDS_4_11_PRICE})`;
  }

  return {
    adults,
    kids: totalKids,
    paidKids,
    freeKids,
    totalHeadcount: adults + totalKids,
    unitPrice,
    kidsUnitPrice,
    pricingTier: finalTierLabel,
    baseAmount,
    isFreePass: false,
  };
}

function calculateBilling({
  adultCount,
  paidKidsCount,
  freeKidsCount,
  kidsCount,
  customUnitPrice,
  customKidsUnitPrice,
  isFreePass = false,
  discountMode = 'percent',
  discountPercent = 0,
  discountAmount = 0,
  gstPercent = 0,
}) {
  const tier = calculateTierPricing({
    adultCount,
    paidKidsCount,
    freeKidsCount,
    kidsCount,
    customUnitPrice,
    customKidsUnitPrice,
    isFreePass,
  });

  if (isFreePass) {
    return {
      ...tier,
      discountPercent: 0,
      discountAmount: 0,
      taxableAmount: 0,
      gstPercent: 0,
      gstAmount: 0,
      totalAmount: 0,
    };
  }

  const base = tier.baseAmount;

  let discPct = Math.max(0, Number(discountPercent) || 0);
  let discAmt = Math.max(0, Number(discountAmount) || 0);

  if (base <= 0) {
    discPct = 0;
    discAmt = 0;
  } else if (discountMode === 'amount' || (discAmt > 0 && discPct === 0)) {
    discAmt = Math.min(base, round2(discAmt));
    discPct = round2((discAmt / base) * 100);
  } else {
    discPct = Math.min(100, round2(discPct));
    discAmt = round2((base * discPct) / 100);
  }

  const taxableAmount = round2(Math.max(0, base - discAmt));
  const gstPct = Math.max(0, Math.min(100, round2(Number(gstPercent) || 0)));
  const gstAmount = round2((taxableAmount * gstPct) / 100);
  const totalAmount = round2(taxableAmount + gstAmount);

  return {
    ...tier,
    discountPercent: discPct,
    discountAmount: discAmt,
    taxableAmount,
    gstPercent: gstPct,
    gstAmount,
    totalAmount,
  };
}

function resolveGuestType(explicitType, adults, kids) {
  if (explicitType && ['Adult', 'Kids', 'Adult & Kids'].includes(explicitType)) {
    return explicitType;
  }
  if (adults > 0 && kids > 0) return 'Adult & Kids';
  if (kids > 0 && adults === 0) return 'Kids';
  return 'Adult';
}

async function generateNextBookingId() {
  const res = await pool.query('SELECT id, booking_id FROM welcome2027_registrations ORDER BY id DESC LIMIT 10');
  let maxSeq = 0;
  for (const row of res.rows || []) {
    if (Number(row.id) > maxSeq) maxSeq = Number(row.id);
    const match = String(row.booking_id || '').match(/^readyahmamae202701(\d+)$/i);
    if (match) {
      const seqNum = parseInt(match[1], 10);
      if (!Number.isNaN(seqNum) && seqNum > maxSeq) maxSeq = seqNum;
    }
  }
  const nextSeq = maxSeq + 1;
  return `readyahmamae202701${String(nextSeq).padStart(3, '0')}`;
}

async function generateBookingQR(bookingId, existingToken = '') {
  const baseUrl = process.env.FRONTEND_URL || 'https://www.chithiraicreations.in';
  const encryptedToken = existingToken || encryptBookingToken(bookingId);
  const qrPayload = `${baseUrl.replace(/\/$/, '')}/readyamamaey?a=${encodeURIComponent(encryptedToken)}`;
  const qrCode = await QRCode.toDataURL(qrPayload, {
    width: 320,
    margin: 2,
    color: { dark: '#29060a', light: '#ffffff' },
  });
  return { encryptedToken, qrPayload, qrCode };
}

async function ensureEncryptedQR(row) {
  if (!row) return row;
  if (row.encrypted_token && String(row.qr_payload || '').includes('?a=')) {
    return row;
  }
  const { encryptedToken, qrPayload, qrCode } = await generateBookingQR(row.booking_id, row.encrypted_token || '');
  await pool.query(
    'UPDATE welcome2027_registrations SET encrypted_token = $1, qr_payload = $2, qr_code = $3 WHERE booking_id = $4',
    [encryptedToken, qrPayload, qrCode, row.booking_id]
  );
  return { ...row, encrypted_token: encryptedToken, qr_payload: qrPayload, qr_code: qrCode };
}

async function dispatchBookingEmailWithStatus(bookingRecord, qrCode) {
  const emailResult = await sendWelcome2027BookingEmail(bookingRecord, qrCode);
  if (emailResult.success) {
    await pool.query(
      "UPDATE welcome2027_registrations SET email_sent = TRUE, email_sent_at = NOW(), email_error = '', updated_at = NOW() WHERE booking_id = $1",
      [bookingRecord.booking_id]
    );
  } else {
    await pool.query(
      'UPDATE welcome2027_registrations SET email_sent = FALSE, email_error = $1, updated_at = NOW() WHERE booking_id = $2',
      [emailResult.error || 'Failed to send email', bookingRecord.booking_id]
    );
  }
  return emailResult;
}

// --------------------------------------------------
// GET /api/welcome2027/pricing-config
// --------------------------------------------------
router.get('/pricing-config', verifyAnyAdmin, (req, res) => {
  res.json({
    success: true,
    data: {
      eventName: 'Ready Ah Maame – Welcome 2027',
      eventDate: '2026-12-31',
      venue: 'Party Hall, Madurai',
      kidsFreeAgeRange: 'Below Age 4',
      kidsPaidTier: { ageRange: 'Age 4 - 11', price: 799, label: 'Kids (Age 4 - 11)' },
      adultMinAge: 12,
      tiers: {
        individual: { min: 1, max: 9, price: 1999, label: 'Age 12+ (1-9 Tickets)' },
        group10: { min: 10, max: 19, price: 1800, label: 'Group of 10+ Tickets' },
        group20: { min: 20, max: null, price: 1700, label: 'Group of 20+ Tickets' },
      },
      bookingIdPrefix: 'readyahmamae202701',
    },
  });
});

// --------------------------------------------------
// GET /api/welcome2027/registrations
// --------------------------------------------------
router.get('/registrations', verifyAnyAdmin, async (req, res) => {
  try {
    const {
      search = '',
      guestType = 'all',
      pricingTier = 'all',
      paymentMethod = 'all',
      paymentStatus = 'all',
      entryStatus = 'all',
      emailStatus = 'all',
      dateFrom = '',
      dateTo = '',
    } = req.query;

    const conditions = [];
    const params = [];

    if (search.trim()) {
      const term = `%${search.trim()}%`;
      params.push(term);
      const idx = params.length;
      conditions.push(`(LOWER(booking_id) LIKE LOWER($${idx}) OR LOWER(name) LIKE LOWER($${idx}) OR LOWER(email) LIKE LOWER($${idx}) OR LOWER(phone) LIKE LOWER($${idx}))`);
    }

    if (guestType && guestType !== 'all') {
      if (guestType === 'has_kids') {
        conditions.push('kids_count > 0');
      } else {
        params.push(guestType);
        conditions.push(`guest_type = $${params.length}`);
      }
    }

    if (pricingTier && pricingTier !== 'all') {
      if (pricingTier === 'standard') {
        conditions.push(`pricing_tier LIKE 'Individual%'`);
      } else if (pricingTier === 'group10') {
        conditions.push(`pricing_tier LIKE 'Group 10+%'`);
      } else if (pricingTier === 'group20') {
        conditions.push(`pricing_tier LIKE 'Group 20+%'`);
      } else if (pricingTier === 'kids_free') {
        conditions.push(`(pricing_tier LIKE 'Kids Only%' OR (free_kids_count > 0 AND adult_count = 0 AND paid_kids_count = 0))`);
      } else if (pricingTier === 'kids_799') {
        conditions.push(`(pricing_tier LIKE 'Kids 4%' OR paid_kids_count > 0)`);
      } else if (pricingTier === 'free_pass') {
        conditions.push(`(is_free_pass = TRUE OR pricing_tier LIKE 'Free Pass%' OR (total_amount = 0 AND base_amount = 0))`);
      } else if (pricingTier === 'custom') {
        conditions.push(`pricing_tier LIKE 'Custom%'`);
      }
    }

    if (paymentMethod && paymentMethod !== 'all') {
      params.push(paymentMethod);
      conditions.push(`LOWER(payment_method) = LOWER($${params.length})`);
    }

    if (paymentStatus && paymentStatus !== 'all') {
      params.push(paymentStatus);
      conditions.push(`UPPER(payment_status) = UPPER($${params.length})`);
    }

    if (entryStatus && entryStatus !== 'all') {
      params.push(entryStatus);
      conditions.push(`UPPER(entry_status) = UPPER($${params.length})`);
    }

    if (emailStatus === 'sent') {
      conditions.push('(email_sent = true OR email_sent = 1)');
    } else if (emailStatus === 'pending') {
      conditions.push('(email_sent = false OR email_sent = 0 OR email_sent IS NULL)');
    }

    if (dateFrom) {
      params.push(dateFrom);
      conditions.push(`created_at >= $${params.length}`);
    }

    if (dateTo) {
      params.push(`${dateTo} 23:59:59`);
      conditions.push(`created_at <= $${params.length}`);
    }

    const summaryOnly = req.query.summaryOnly === '1' || req.query.summaryOnly === 'true';
    const listColumns = summaryOnly
      ? 'id, booking_id, name, email, phone, guest_type, adult_count, kids_count, paid_kids_count, free_kids_count, kids_unit_price, is_free_pass, total_headcount, pricing_tier, unit_price, base_amount, discount_percent, discount_amount, taxable_amount, gst_percent, gst_amount, total_amount, payment_method, payment_status, entry_status, adults_entered, kids_entered, paid_kids_entered, free_kids_entered, entry_logs, email_sent, email_error, created_by, created_at'
      : '*';

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Avoid duplicate full-table scans & redundant qr_code base64 transfer
    let recordsRes;
    let allSummaryRows;
    if (!whereClause) {
      recordsRes = await pool.query(
        `SELECT ${listColumns} FROM welcome2027_registrations ORDER BY id DESC`,
        params
      );
      allSummaryRows = recordsRes.rows || [];
    } else {
      const [recRes, sumRes] = await Promise.all([
        pool.query(`SELECT ${listColumns} FROM welcome2027_registrations ${whereClause} ORDER BY id DESC`, params),
        pool.query(
          `SELECT adult_count, kids_count, paid_kids_count, free_kids_count, kids_unit_price,
                  is_free_pass, pricing_tier, total_headcount, adults_entered, kids_entered,
                  paid_kids_entered, free_kids_entered,
                  base_amount, discount_amount, gst_amount, total_amount,
                  payment_status, entry_status, email_sent, entry_logs
           FROM welcome2027_registrations`
        ),
      ]);
      recordsRes = recRes;
      allSummaryRows = sumRes.rows || [];
    }

    const rawRows = recordsRes.rows || [];
    const filteredRows = summaryOnly
      ? rawRows.map(formatBookingRecord)
      : await Promise.all(
          rawRows.map(async (r) => {
            const upgraded = await ensureEncryptedQR(r);
            return formatBookingRecord(upgraded);
          })
        );

    const allFormatted = allSummaryRows.map(formatBookingRecord);

    const summarize = (list) => {
      const recentEntryWaves = [];
      list.forEach((b) => {
        (b.entry_logs_parsed || []).forEach((w) => {
          recentEntryWaves.push({
            booking_id: b.booking_id,
            name: b.name,
            phone: b.phone,
            is_free_pass: b.is_free_pass,
            total_headcount: b.total_headcount,
            total_entered: b.total_entered,
            total_remaining: b.total_remaining,
            ...w,
          });
        });
      });
      recentEntryWaves.sort((a, b) => new Date(b.verifiedAt || 0) - new Date(a.verifiedAt || 0));

      const paidList = list.filter((r) => !r.is_free_pass);
      const freePassList = list.filter((r) => r.is_free_pass);

      return {
        totalBookings: list.length,
        paidBookings: paidList.length,
        paidHeadcount: paidList.reduce((s, r) => s + r.total_headcount, 0),
        paidAdults: paidList.reduce((s, r) => s + r.adult_count, 0),
        paidKids: paidList.reduce((s, r) => s + r.kids_count, 0),
        paidKids4To11: paidList.reduce((s, r) => s + (r.paid_kids_count || 0), 0),
        paidBelow4Kids: paidList.reduce((s, r) => s + (r.free_kids_count || 0), 0),
        paidGuestsEntered: paidList.reduce((s, r) => s + r.total_entered, 0),
        paidGuestsRemaining: paidList.reduce((s, r) => s + r.total_remaining, 0),
        paidAttendedCount: paidList.filter((r) => String(r.entry_status).toUpperCase() === 'ATTENDED').length,
        paidPartialCount: paidList.filter((r) => String(r.entry_status).toUpperCase() === 'PARTIAL').length,

        freePassBookings: freePassList.length,
        freePassHeadcount: freePassList.reduce((s, r) => s + r.total_headcount, 0),
        freePassAdults: freePassList.reduce((s, r) => s + r.adult_count, 0),
        freePassKids: freePassList.reduce((s, r) => s + r.kids_count, 0),
        freePassEntered: freePassList.reduce((s, r) => s + r.total_entered, 0),
        freePassRemaining: freePassList.reduce((s, r) => s + r.total_remaining, 0),
        freePassAttendedCount: freePassList.filter((r) => String(r.entry_status).toUpperCase() === 'ATTENDED').length,
        freePassPartialCount: freePassList.filter((r) => String(r.entry_status).toUpperCase() === 'PARTIAL').length,

        totalAdults: list.reduce((s, r) => s + r.adult_count, 0),
        totalKids: list.reduce((s, r) => s + r.kids_count, 0),
        totalPaidKids: list.reduce((s, r) => s + (r.paid_kids_count || 0), 0),
        totalFreeKids: list.reduce((s, r) => s + (r.free_kids_count || 0), 0),
        totalHeadcount: list.reduce((s, r) => s + r.total_headcount, 0),
        totalGuestsEntered: list.reduce((s, r) => s + r.total_entered, 0),
        totalGuestsRemaining: list.reduce((s, r) => s + r.total_remaining, 0),
        totalBaseAmount: round2(list.reduce((s, r) => s + Number(r.base_amount || 0), 0)),
        totalDiscount: round2(list.reduce((s, r) => s + Number(r.discount_amount || 0), 0)),
        totalGst: round2(list.reduce((s, r) => s + Number(r.gst_amount || 0), 0)),
        totalRevenue: round2(list.reduce((s, r) => s + Number(r.total_amount || 0), 0)),
        paidCount: list.filter((r) => String(r.payment_status).toUpperCase() === 'PAID').length,
        attendedCount: list.filter((r) => String(r.entry_status).toUpperCase() === 'ATTENDED').length,
        partialCount: list.filter((r) => String(r.entry_status).toUpperCase() === 'PARTIAL').length,
        emailSentCount: list.filter((r) => r.email_sent === true || r.email_sent === 1).length,
        recentEntryWaves: recentEntryWaves.slice(0, 25),
      };
    };

    res.json({
      success: true,
      data: {
        registrations: filteredRows,
        stats: summarize(allFormatted),
        filteredStats: summarize(filteredRows),
      },
    });
  } catch (err) {
    console.error('Fetch Welcome 2027 registrations error:', err);
    res.status(500).json({ success: false, message: 'Failed to load registrations' });
  }
});

// --------------------------------------------------
// POST /api/welcome2027/registrations
// --------------------------------------------------
router.post('/registrations', verifyAnyAdmin, handleOptionalUpload, async (req, res) => {
  try {
    const {
      name,
      email = '',
      phone,
      guestType,
      adultCount = 0,
      kidsCount = 0,
      paidKidsCount,
      freeKidsCount,
      customUnitPrice,
      customKidsUnitPrice,
      isFreePass = false,
      discountMode = 'percent',
      discountPercent = 0,
      discountAmount = 0,
      gstPercent = 0,
      paymentMethod = 'Cash',
      paymentStatus = 'PAID',
      notes = '',
      sendEmail = true,
    } = req.body;

    const freePassFlag =
      isFreePass === true || isFreePass === 'true' || isFreePass === 1 || isFreePass === '1';
    const shouldSendEmail = sendEmail === true || sendEmail === 'true';

    if (!name || !name.trim()) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ success: false, message: 'Customer name is required' });
    }

    const cleanPhone = String(phone || '').replace(/\D/g, '');
    if (cleanPhone.length < 10) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ success: false, message: 'Valid 10-digit phone number is required' });
    }

    const cleanEmail = String(email || '').trim().toLowerCase();
    if (shouldSendEmail && (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail))) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ success: false, message: 'Valid email address is required to send Booking ID & QR' });
    }
    if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ success: false, message: 'Please enter a valid email format' });
    }

    const adults = Math.max(0, parseInt(adultCount, 10) || 0);
    const hasSplitKids = paidKidsCount !== undefined || freeKidsCount !== undefined;
    const paidKids = hasSplitKids ? Math.max(0, parseInt(paidKidsCount, 10) || 0) : 0;
    const freeKids = hasSplitKids
      ? Math.max(0, parseInt(freeKidsCount, 10) || 0)
      : Math.max(0, parseInt(kidsCount, 10) || 0);
    const kids = paidKids + freeKids;

    if (adults + kids <= 0) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ success: false, message: 'Select at least 1 Adult (12+) or Kid' });
    }

    if (!freePassFlag && String(paymentMethod).toUpperCase() === 'UPI' && !req.file) {
      return res.status(400).json({ success: false, message: 'UPI payment screenshot is required when payment method is UPI' });
    }

    const paymentScreenshotUrl = req.file ? await persistPaymentScreenshot(req.file) : '';

    const billing = calculateBilling({
      adultCount: adults,
      paidKidsCount: paidKids,
      freeKidsCount: freeKids,
      kidsCount: kids,
      customUnitPrice,
      customKidsUnitPrice,
      isFreePass: freePassFlag,
      discountMode,
      discountPercent,
      discountAmount,
      gstPercent,
    });

    const effectivePaymentMethod = freePassFlag ? paymentMethod || 'Complimentary' : paymentMethod || 'Cash';
    const effectivePaymentStatus = freePassFlag ? 'PAID' : String(paymentStatus || 'PAID').toUpperCase();

    const resolvedType = resolveGuestType(guestType, adults, kids);
    const bookingId = await generateNextBookingId();
    const { encryptedToken, qrPayload, qrCode } = await generateBookingQR(bookingId);
    const createdBy = req.adminUser?.name || req.adminUser?.email || 'Admin';

    await pool.query(
      `INSERT INTO welcome2027_registrations (
        booking_id, name, email, phone, guest_type,
        adult_count, kids_count, paid_kids_count, free_kids_count, kids_unit_price, is_free_pass, total_headcount,
        pricing_tier, unit_price, base_amount,
        discount_percent, discount_amount, taxable_amount,
        gst_percent, gst_amount, total_amount,
        payment_method, payment_status, payment_screenshot, entry_status,
        adults_entered, kids_entered, entry_logs,
        encrypted_token, qr_payload, qr_code, notes, created_by
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9, $10, $11, $12,
        $13, $14, $15,
        $16, $17, $18,
        $19, $20, $21,
        $22, $23, $24, 'BOOKED',
        0, 0, '[]',
        $25, $26, $27, $28, $29
      )`,
      [
        bookingId,
        name.trim(),
        cleanEmail,
        cleanPhone,
        resolvedType,
        billing.adults,
        billing.kids,
        billing.paidKids,
        billing.freeKids,
        billing.kidsUnitPrice,
        billing.isFreePass,
        billing.totalHeadcount,
        billing.pricingTier,
        billing.unitPrice,
        billing.baseAmount,
        billing.discountPercent,
        billing.discountAmount,
        billing.taxableAmount,
        billing.gstPercent,
        billing.gstAmount,
        billing.totalAmount,
        effectivePaymentMethod,
        effectivePaymentStatus,
        paymentScreenshotUrl,
        encryptedToken,
        qrPayload,
        qrCode,
        String(notes || '').trim(),
        createdBy,
      ]
    );

    const savedRes = await pool.query('SELECT * FROM welcome2027_registrations WHERE booking_id = $1 LIMIT 1', [bookingId]);
    let savedRecord = formatBookingRecord(savedRes.rows[0]);

    // Auto-mark matching Welcome 2027 Inquiry numbers as REGISTERED (Booked)
    try {
      const last10 = String(cleanPhone || '').replace(/\D/g, '').slice(-10);
      if (last10) {
        await pool.query(
          `UPDATE inquiries SET status = 'REGISTERED', updated_at = CURRENT_TIMESTAMP WHERE phone = $1 OR phone LIKE $2`,
          [cleanPhone, `%${last10}`]
        );
      }
    } catch (_) {}

    let emailResult = { success: false, skipped: true };
    let emailPending = false;
    if (shouldSendEmail && cleanEmail) {
      const dispatchPromise = dispatchBookingEmailWithStatus(savedRecord, qrCode).catch((err) => ({
        success: false,
        error: err?.message || 'Failed to send email',
      }));

      // Wait up to 7s for fast SMTP delivery; never stall booking creation past Axios timeout
      const raced = await Promise.race([
        dispatchPromise,
        new Promise((resolve) => setTimeout(() => resolve({ pending: true }), 7000)),
      ]);

      if (raced && raced.pending) {
        emailPending = true;
        emailResult = { success: false, pending: true };
      } else {
        emailResult = raced;
        const refreshed = await pool.query('SELECT * FROM welcome2027_registrations WHERE booking_id = $1 LIMIT 1', [bookingId]);
        if (refreshed.rows.length > 0) {
          savedRecord = formatBookingRecord(refreshed.rows[0]);
        }
      }
    }

    res.status(201).json({
      success: true,
      message:
        emailResult.success
          ? `Booking ${bookingId} created & QR pass emailed to ${cleanEmail}!`
          : emailPending
          ? `Booking ${bookingId} created! QR email is being sent to ${cleanEmail} in background.`
          : shouldSendEmail && cleanEmail
          ? `Booking ${bookingId} saved with encrypted QR, but email failed: ${emailResult.error}`
          : `Booking ${bookingId} created cleanly with encrypted QR code!`,
      data: {
        booking: savedRecord,
        emailResult,
        emailPending,
      },
    });
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    console.error('Create Welcome 2027 registration error:', err);
    res.status(500).json({ success: false, message: err.message || 'Failed to create registration' });
  }
});

// --------------------------------------------------
// POST /api/welcome2027/registrations/:bookingId/checkin
// Split / Batch Gate Entry (e.g. 5 + 3 + 2 for a group of 10)
// --------------------------------------------------
router.post('/registrations/:bookingId/checkin', verifyAnyAdmin, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const {
      enterAdults = 0,
      enterPaidKids,
      enterFreeKids,
      enterKids = 0,
      note = '',
    } = req.body || {};

    const found = await pool.query('SELECT * FROM welcome2027_registrations WHERE LOWER(booking_id) = LOWER($1) LIMIT 1', [bookingId]);
    if (!found.rows.length) {
      return res.status(404).json({ success: false, message: 'Booking ID not found' });
    }

    const booking = formatBookingRecord(found.rows[0]);
    const addAdults = Math.max(0, parseInt(enterAdults, 10) || 0);

    const hasSplitKidInput = enterPaidKids !== undefined || enterFreeKids !== undefined;
    let addPaidKids = 0;
    let addFreeKids = 0;
    if (hasSplitKidInput) {
      addPaidKids = Math.max(0, parseInt(enterPaidKids, 10) || 0);
      addFreeKids = Math.max(0, parseInt(enterFreeKids, 10) || 0);
    } else {
      const legacyKids = Math.max(0, parseInt(enterKids, 10) || 0);
      addPaidKids = Math.min(booking.paid_kids_remaining, legacyKids);
      addFreeKids = Math.max(0, legacyKids - addPaidKids);
    }
    const addKids = addPaidKids + addFreeKids;

    if (addAdults + addKids <= 0) {
      return res.status(400).json({ success: false, message: 'Enter at least 1 Adult or Kid checking in now' });
    }

    if (addAdults > booking.adults_remaining) {
      return res.status(400).json({
        success: false,
        message: `Only ${booking.adults_remaining} Adult ticket(s) remaining for ${booking.booking_id}`,
      });
    }

    if (hasSplitKidInput) {
      if (addPaidKids > booking.paid_kids_remaining) {
        return res.status(400).json({
          success: false,
          message: `Only ${booking.paid_kids_remaining} Paid Kid (4–11) ticket(s) remaining for ${booking.booking_id}`,
        });
      }
      if (addFreeKids > booking.free_kids_remaining) {
        return res.status(400).json({
          success: false,
          message: `Only ${booking.free_kids_remaining} Free Kid (<4) ticket(s) remaining for ${booking.booking_id}`,
        });
      }
    } else if (addKids > booking.kids_remaining) {
      return res.status(400).json({
        success: false,
        message: `Only ${booking.kids_remaining} Kid ticket(s) remaining for ${booking.booking_id}`,
      });
    }

    const newAdultsEntered = booking.adults_entered + addAdults;
    const newPaidKidsEntered = booking.paid_kids_entered + addPaidKids;
    const newFreeKidsEntered = booking.free_kids_entered + addFreeKids;
    const newKidsEntered = newPaidKidsEntered + newFreeKidsEntered;
    const prevLogs = booking.entry_logs_parsed;
    const adminName = req.adminUser?.name || req.adminUser?.email || 'Admin';

    const waveEntry = {
      batch: prevLogs.length + 1,
      adults: addAdults,
      paidKids: addPaidKids,
      freeKids: addFreeKids,
      kids: addKids,
      total: addAdults + addKids,
      note: String(note || '').trim(),
      verifiedBy: adminName,
      verifiedAt: new Date().toISOString(),
    };

    const nextLogs = [...prevLogs, waveEntry];
    const nextStatus =
      newAdultsEntered >= booking.adult_count && newKidsEntered >= booking.kids_count
        ? 'ATTENDED'
        : 'PARTIAL';

    await pool.query(
      `UPDATE welcome2027_registrations
       SET adults_entered = $1, kids_entered = $2, paid_kids_entered = $3, free_kids_entered = $4,
           entry_logs = $5, entry_status = $6, verified_by = $7, verified_at = NOW(), updated_at = NOW()
       WHERE booking_id = $8`,
      [
        newAdultsEntered,
        newKidsEntered,
        newPaidKidsEntered,
        newFreeKidsEntered,
        JSON.stringify(nextLogs),
        nextStatus,
        adminName,
        booking.booking_id,
      ]
    );

    const updatedRes = await pool.query('SELECT * FROM welcome2027_registrations WHERE booking_id = $1 LIMIT 1', [booking.booking_id]);
    const updatedBooking = formatBookingRecord(updatedRes.rows[0]);

    res.json({
      success: true,
      message:
        nextStatus === 'ATTENDED'
          ? `All ${updatedBooking.total_headcount} guest(s) checked in for ${booking.booking_id}!`
          : `Batch #${waveEntry.batch} checked in (${addAdults} Adults, ${addKids} Kids). ${updatedBooking.total_remaining} remaining.`,
      data: { booking: updatedBooking, wave: waveEntry },
    });
  } catch (err) {
    console.error('Batch check-in error:', err);
    res.status(500).json({ success: false, message: 'Failed to record batch check-in' });
  }
});

// --------------------------------------------------
// POST /api/welcome2027/registrations/:bookingId/send-qr
// --------------------------------------------------
router.post('/registrations/:bookingId/send-qr', verifyAnyAdmin, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { emailOverride } = req.body || {};

    const found = await pool.query('SELECT * FROM welcome2027_registrations WHERE LOWER(booking_id) = LOWER($1) LIMIT 1', [bookingId]);
    if (!found.rows.length) {
      return res.status(404).json({ success: false, message: 'Booking ID not found' });
    }

    let booking = await ensureEncryptedQR(found.rows[0]);
    const targetEmail = (emailOverride ? String(emailOverride).trim().toLowerCase() : booking.email || '').trim();

    if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
      return res.status(400).json({ success: false, message: 'Valid email address is required to send QR pass' });
    }

    if (emailOverride && targetEmail !== booking.email) {
      await pool.query('UPDATE welcome2027_registrations SET email = $1, updated_at = NOW() WHERE booking_id = $2', [
        targetEmail,
        booking.booking_id,
      ]);
      booking = { ...booking, email: targetEmail };
    }

    const emailResult = await sendWelcome2027BookingEmail(formatBookingRecord(booking), booking.qr_code);
    if (emailResult.success) {
      await pool.query(
        "UPDATE welcome2027_registrations SET email_sent = TRUE, email_sent_at = NOW(), email_error = '', updated_at = NOW() WHERE booking_id = $1",
        [booking.booking_id]
      );
      const updated = await pool.query('SELECT * FROM welcome2027_registrations WHERE booking_id = $1 LIMIT 1', [booking.booking_id]);
      return res.json({
        success: true,
        message: `Booking ID (${booking.booking_id}) & Encrypted QR sent to ${targetEmail}`,
        data: { booking: formatBookingRecord(updated.rows[0]) },
      });
    }

    await pool.query('UPDATE welcome2027_registrations SET email_error = $1, updated_at = NOW() WHERE booking_id = $2', [
      emailResult.error || 'SMTP failure',
      booking.booking_id,
    ]);
    return res.status(200).json({
      success: false,
      message: `Email delivery failed: ${emailResult.error}`,
    });
  } catch (err) {
    console.error('Send QR email error:', err);
    res.status(500).json({ success: false, message: 'Failed to send QR email' });
  }
});

// --------------------------------------------------
// PATCH /api/welcome2027/registrations/:bookingId/status
// --------------------------------------------------
router.patch('/registrations/:bookingId/status', verifyAnyAdmin, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { entryStatus, paymentStatus } = req.body;

    const existing = await pool.query('SELECT * FROM welcome2027_registrations WHERE LOWER(booking_id) = LOWER($1) LIMIT 1', [bookingId]);
    if (!existing.rows.length) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }

    const current = formatBookingRecord(existing.rows[0]);
    const updates = [];
    const params = [];
    const adminName = req.adminUser?.name || req.adminUser?.email || 'Admin';

    if (entryStatus && ['BOOKED', 'PARTIAL', 'ATTENDED', 'CANCELLED'].includes(String(entryStatus).toUpperCase())) {
      const normalized = String(entryStatus).toUpperCase();
      params.push(normalized);
      updates.push(`entry_status = $${params.length}`);

      if (normalized === 'ATTENDED' && current.total_remaining > 0) {
        const nextLogs = [
          ...current.entry_logs_parsed,
          {
            batch: current.entry_logs_parsed.length + 1,
            adults: current.adults_remaining,
            kids: current.kids_remaining,
            total: current.total_remaining,
            note: 'Full remaining check-in',
            verifiedBy: adminName,
            verifiedAt: new Date().toISOString(),
          },
        ];
        params.push(current.adult_count);
        updates.push(`adults_entered = $${params.length}`);
        params.push(current.kids_count);
        updates.push(`kids_entered = $${params.length}`);
        params.push(current.paid_kids_count);
        updates.push(`paid_kids_entered = $${params.length}`);
        params.push(current.free_kids_count);
        updates.push(`free_kids_entered = $${params.length}`);
        params.push(JSON.stringify(nextLogs));
        updates.push(`entry_logs = $${params.length}`);
        params.push(adminName);
        updates.push(`verified_by = $${params.length}, verified_at = NOW()`);
      } else if (normalized === 'BOOKED') {
        updates.push("adults_entered = 0, kids_entered = 0, paid_kids_entered = 0, free_kids_entered = 0, entry_logs = '[]', verified_by = '', verified_at = NULL");
      }
    }

    if (paymentStatus && ['PAID', 'PENDING'].includes(String(paymentStatus).toUpperCase())) {
      params.push(String(paymentStatus).toUpperCase());
      updates.push(`payment_status = $${params.length}`);
    }

    if (!updates.length) {
      return res.status(400).json({ success: false, message: 'No valid status field provided' });
    }

    updates.push('updated_at = NOW()');
    params.push(current.booking_id);

    await pool.query(
      `UPDATE welcome2027_registrations SET ${updates.join(', ')} WHERE booking_id = $${params.length}`,
      params
    );

    const updated = await pool.query('SELECT * FROM welcome2027_registrations WHERE booking_id = $1 LIMIT 1', [current.booking_id]);
    res.json({ success: true, message: 'Status updated cleanly', data: { booking: formatBookingRecord(updated.rows[0]) } });
  } catch (err) {
    console.error('Update registration status error:', err);
    res.status(500).json({ success: false, message: 'Failed to update status' });
  }
});

// --------------------------------------------------
// DELETE /api/welcome2027/registrations/:bookingId
// --------------------------------------------------
router.delete('/registrations/:bookingId', verifyAnyAdmin, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const del = await pool.query('DELETE FROM welcome2027_registrations WHERE LOWER(booking_id) = LOWER($1)', [bookingId]);
    if (!del.rowCount) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    res.json({ success: true, message: `Booking ${bookingId} deleted` });
  } catch (err) {
    console.error('Delete registration error:', err);
    res.status(500).json({ success: false, message: 'Failed to delete registration' });
  }
});

// --------------------------------------------------
// Shared Lookup Helper for Encrypted ?a=... OR Direct booking_id
// --------------------------------------------------
async function resolveAndServePass(rawIdentifier, res, isEncryptedQuery = false) {
  if (!rawIdentifier) {
    return res.status(400).json({ success: false, message: 'Missing booking token or ID' });
  }

  let resolvedBookingId = null;
  let decryptedFromToken = false;

  if (isEncryptedQuery) {
    resolvedBookingId = decryptBookingToken(rawIdentifier);
    decryptedFromToken = Boolean(resolvedBookingId);
  } else {
    const tryDecrypt = decryptBookingToken(rawIdentifier);
    if (tryDecrypt) {
      resolvedBookingId = tryDecrypt;
      decryptedFromToken = true;
    } else {
      resolvedBookingId = rawIdentifier;
    }
  }

  if (!resolvedBookingId) {
    return res.status(404).json({ success: false, message: 'Invalid or corrupted encrypted booking pass token' });
  }

  const trimmedId = String(resolvedBookingId).trim();
  const normalizedId = trimmedId.toLowerCase();
  const passCols =
    'booking_id, name, email, phone, guest_type, adult_count, kids_count, paid_kids_count, free_kids_count, unit_price, kids_unit_price, base_amount, is_free_pass, total_headcount, adults_entered, kids_entered, paid_kids_entered, free_kids_entered, entry_logs, pricing_tier, total_amount, payment_method, payment_status, entry_status, encrypted_token, qr_payload, verified_at, verified_by, created_at';

  // Exact match hits booking_id UNIQUE B-tree index in O(1) without LOWER() full-table scan
  let found = await pool.query(
    `SELECT ${passCols} FROM welcome2027_registrations WHERE booking_id = $1 LIMIT 1`,
    [normalizedId]
  );

  if (!found.rows.length && trimmedId !== normalizedId) {
    found = await pool.query(
      `SELECT ${passCols} FROM welcome2027_registrations WHERE LOWER(booking_id) = LOWER($1) LIMIT 1`,
      [trimmedId]
    );
  }

  if (!found.rows.length) {
    return res.status(404).json({ success: false, message: 'Booking ID not found' });
  }

  const row = found.rows[0];
  const upgraded =
    row.encrypted_token && String(row.qr_payload || '').includes('?a=')
      ? row
      : await ensureEncryptedQR(row);

  return res.json({
    success: true,
    data: {
      booking: formatBookingRecord({ ...upgraded, qr_code: undefined }),
      decryptedFromToken,
    },
  });
}

// GET /api/welcome2027/verify?a=<encrypted>  OR  ?booking_id=...
router.get('/verify', async (req, res) => {
  try {
    const { a, booking_id } = req.query;
    if (a) {
      return await resolveAndServePass(a, res, true);
    }
    if (booking_id) {
      return await resolveAndServePass(booking_id, res, false);
    }
    return res.status(400).json({ success: false, message: 'Pass query parameter ?a= or ?booking_id= is required' });
  } catch (err) {
    console.error('Verify pass error:', err);
    res.status(500).json({ success: false, message: 'Failed to verify booking' });
  }
});

// GET /api/welcome2027/verify/:bookingId (backwards compatible + supports encrypted token in param)
router.get('/verify/:bookingId', async (req, res) => {
  try {
    return await resolveAndServePass(req.params.bookingId, res, false);
  } catch (err) {
    console.error('Verify booking param error:', err);
    res.status(500).json({ success: false, message: 'Failed to verify booking' });
  }
});

module.exports = router;
