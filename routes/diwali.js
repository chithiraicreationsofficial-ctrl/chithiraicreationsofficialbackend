const express = require("express");
const router = express.Router();
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const { pool } = require("../config/postgres");
const { sendDiwaliVerificationToken } = require("../services/emailService");
const { adminAuth } = require("../middleware/auth");

// Ensure payment screenshots directory exists (handles Vercel read-only filesystem by using /tmp)
const isServerless = !!(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const uploadDir = isServerless
  ? path.join("/tmp", "uploads", "payments")
  : path.join(__dirname, "../uploads/payments");

try {
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }
} catch (err) {
  console.warn("Upload dir initialization notice:", err.message);
}

// Multer Storage Configuration
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    try {
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }
    } catch (e) {}
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, `payment-${uniqueSuffix}${ext}`);
  },
});

const fileFilter = (req, file, cb) => {
  const allowedTypes = /jpeg|jpg|png|webp|heic/;
  const ext = path.extname(file.originalname).toLowerCase().replace(".", "");
  const mime = file.mimetype.toLowerCase();

  if (allowedTypes.test(ext) || mime.startsWith("image/")) {
    cb(null, true);
  } else {
    cb(new Error("Only image files (JPG, PNG, WEBP) are allowed for payment screenshots"));
  }
};

const upload = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: fileFilter,
});

const PaymentFile = require("../models/PaymentFile");

// Helper to persist uploaded files directly into database (survives Vercel ephemeral containers)
const persistPaymentFile = async (file) => {
  if (!file || !file.path) return;
  try {
    const fileBuffer = fs.readFileSync(file.path);
    await pool.query(
      `INSERT INTO payment_files (filename, mime_type, data, size)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (filename) DO UPDATE 
       SET data = EXCLUDED.data, mime_type = EXCLUDED.mime_type`,
      [file.filename, file.mimetype, fileBuffer, file.size]
    );

    try {
      await PaymentFile.findOneAndUpdate(
        { filename: file.filename },
        { filename: file.filename, mimeType: file.mimetype, data: fileBuffer, size: file.size },
        { upsert: true }
      );
    } catch (mErr) {}
  } catch (err) {
    console.error("Failed to persist payment file to database:", err.message);
  }
};

// ========================================================
// 1. POST /api/diwali/register
// Public Registration Officially Closed - Submissions Ended 22 Nov 2026
// ========================================================
router.post("/register", upload.single("paymentScreenshot"), async (req, res) => {
  try {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(403).json({
      success: false,
      message:
        "Contest registration is officially closed! Video & photo submissions ended on 22 Nov 2026. Jury evaluation is underway — prize distribution will be announced soon!",
    });
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(403).json({
      success: false,
      message: "Contest registration is officially closed. Prize distribution will be announced soon!",
    });
  }
});

/* LEGACY PUBLIC REGISTRATION (REPLACED BY CLOSED NOTICE ABOVE)
router.post("/register_legacy", upload.single("paymentScreenshot"), async (req, res) => {
  try {
    const {
      name,
      age,
      gender,
      state = "Tamil Nadu",
      district,
      instagramProfile,
      phone,
      email,
      sweetName,
      category = "Reel Category",
      ingredients,
      conditionsAccepted,
    } = req.body;

    // 1. Validate Required Fields
    if (!name || !age || !gender || !district || !instagramProfile || !phone || !email || !sweetName) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: "Please fill in all required fields (Name, Age, Gender, District, Instagram, Phone, Email, Sweet Name).",
      });
    }

    if (Number(age) < 4) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: "Minimum age required to participate is 4 years+.",
      });
    }

    if (!conditionsAccepted || conditionsAccepted === "false") {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: "You must accept all contest terms & conditions to register.",
      });
    }

    // 2. Validate Payment Screenshot Upload
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "Payment screenshot is required! Please upload proof of your ₹249 entry fee payment.",
      });
    }

    const cleanPhone = phone.replace(/\D/g, "");
    if (cleanPhone.length !== 10) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: "Please enter a valid 10-digit mobile number.",
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: "Please enter a valid email address.",
      });
    }

    // 3. Duplicate Checks in PostgreSQL
    // Check if phone number already registered
    const existingPhone = await pool.query(
      "SELECT id, phone, name FROM diwali_registrations WHERE phone = $1",
      [cleanPhone]
    );
    if (existingPhone.rows.length > 0) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: `This phone number (${cleanPhone}) is already registered for this contest. Duplicate registration is not allowed.`,
      });
    }

    // Check if email already registered
    const existingEmail = await pool.query(
      "SELECT id, email, name FROM diwali_registrations WHERE LOWER(email) = LOWER($1)",
      [cleanEmail]
    );
    if (existingEmail.rows.length > 0) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: `This email address (${cleanEmail}) is already registered for this contest. Duplicate registration is not allowed.`,
      });
    }

    // 4. Generate Registration ID
    const registrationId =
      "DDPV-" + Date.now().toString(36).toUpperCase() + "-" + Math.floor(Math.random() * 900 + 100);

    const paymentScreenshotUrl = `/uploads/payments/${req.file.filename}`;
    // Persist file into database to survive Vercel ephemeral serverless containers
    await persistPaymentFile(req.file);

    // 5. Insert into PostgreSQL Database
    const insertQuery = `
      INSERT INTO diwali_registrations (
        registration_id, name, age, gender, state, district,
        phone, email, instagram_profile, sweet_name, category,
        ingredients, payment_screenshot, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'PENDING')
      RETURNING *
    `;

    const values = [
      registrationId,
      name.trim(),
      Number(age),
      gender,
      state || "Tamil Nadu",
      district.trim(),
      cleanPhone,
      cleanEmail,
      instagramProfile.trim(),
      sweetName.trim(),
      category,
      ingredients ? ingredients.trim() : "",
      paymentScreenshotUrl,
    ];

    const result = await pool.query(insertQuery, values);
    const newRecord = result.rows[0];

    res.status(201).json({
      success: true,
      message: "Registration submitted successfully! Your payment screenshot has been uploaded. Our admin team will verify it and email your official token.",
      data: {
        registrationId: newRecord.registration_id,
        name: newRecord.name,
        category: newRecord.category,
        sweetName: newRecord.sweet_name,
        district: newRecord.district,
        status: newRecord.status,
        paymentScreenshot: newRecord.payment_screenshot,
      },
    });
  } catch (error) {
    if (req.file) fs.unlink(req.file.path, () => {});
    console.error("Diwali registration error:", error);

    // Handle unique constraint violation from postgres
    if (error.code === "23505") {
      if (error.detail && error.detail.includes("phone")) {
        return res.status(400).json({
          success: false,
          message: "This mobile number is already registered for this contest.",
        });
      }
      if (error.detail && error.detail.includes("email")) {
        return res.status(400).json({
          success: false,
          message: "This email address is already registered for this contest.",
        });
      }
    }

    res.status(500).json({
      success: false,
      message: "Server error during registration. Please try again.",
      error: error.message,
    });
  }
});
*/

// ========================================================
// 2. GET /api/diwali/registrations
// Fetch All Registrations with Search & Filter
// ========================================================
router.get("/registrations", async (req, res) => {
  try {
    const { status, category, search, date, startDate, endDate, process, submissionStatus, notParticipated } = req.query;

    let query = "SELECT * FROM diwali_registrations";
    const conditions = [];
    const values = [];

    if (status && status !== "ALL") {
      values.push(status);
      conditions.push(`status = $${values.length}`);
    }

    if (category && category !== "ALL") {
      values.push(category);
      conditions.push(`category = $${values.length}`);
    }

    const effectiveProcess = process || submissionStatus;
    if (effectiveProcess === "COMPLETED") {
      conditions.push(`submission_url IS NOT NULL AND TRIM(submission_url) != '' AND (not_participated IS NOT TRUE)`);
    } else if (effectiveProcess === "PENDING_VIDEO" || effectiveProcess === "PENDING") {
      conditions.push(`(submission_url IS NULL OR TRIM(submission_url) = '') AND (not_participated IS NOT TRUE)`);
    } else if (effectiveProcess === "NOT_PARTICIPATED" || notParticipated === "true") {
      conditions.push(`not_participated IS TRUE`);
    } else if (effectiveProcess === "PARTICIPATING" || notParticipated === "false") {
      conditions.push(`(not_participated IS NOT TRUE)`);
    }

    if (search && search.trim()) {
      values.push(`%${search.trim().toLowerCase()}%`);
      conditions.push(`(
        LOWER(name) LIKE $${values.length} OR
        phone LIKE $${values.length} OR
        LOWER(email) LIKE $${values.length} OR
        LOWER(district) LIKE $${values.length} OR
        LOWER(sweet_name) LIKE $${values.length} OR
        LOWER(COALESCE(token, '')) LIKE $${values.length} OR
        LOWER(registration_id) LIKE $${values.length}
      )`);
    }

    if (date && date.trim()) {
      values.push(date.trim());
      conditions.push(`created_at::date = $${values.length}::date`);
    }

    if (startDate && startDate.trim()) {
      values.push(startDate.trim());
      conditions.push(`created_at::date >= $${values.length}::date`);
    }

    if (endDate && endDate.trim()) {
      values.push(endDate.trim());
      conditions.push(`created_at::date <= $${values.length}::date`);
    }

    if (conditions.length > 0) {
      query += " WHERE " + conditions.join(" AND ");
    }

    query += " ORDER BY created_at DESC";

    const result = await pool.query(query, values);

    res.json({
      success: true,
      count: result.rows.length,
      data: result.rows,
    });
  } catch (error) {
    console.error("Fetch registrations error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch registrations",
      error: error.message,
    });
  }
});

// ========================================================
// 3. GET /api/diwali/stats
// Quick Stats & Analytics for Diwali Contest Dashboard
// ========================================================
router.get("/stats", async (req, res) => {
  try {
    const totalRes = await pool.query("SELECT COUNT(*) FROM diwali_registrations");
    const verifiedRes = await pool.query("SELECT COUNT(*) FROM diwali_registrations WHERE status = 'VERIFIED'");
    const pendingRes = await pool.query("SELECT COUNT(*) FROM diwali_registrations WHERE status = 'PENDING'");
    const completedRes = await pool.query("SELECT COUNT(*) FROM diwali_registrations WHERE submission_url IS NOT NULL AND TRIM(submission_url) != '' AND (not_participated IS NOT TRUE)");
    const notParticipatedRes = await pool.query("SELECT COUNT(*) FROM diwali_registrations WHERE not_participated IS TRUE");
    const reelRes = await pool.query("SELECT COUNT(*) FROM diwali_registrations WHERE category = 'Reel Category'");
    const photoRes = await pool.query("SELECT COUNT(*) FROM diwali_registrations WHERE category = 'Photo Category'");

    // Top participating districts
    const districtRes = await pool.query(`
      SELECT district, COUNT(*) as count 
      FROM diwali_registrations 
      GROUP BY district 
      ORDER BY count DESC 
      LIMIT 8
    `);

    // Gender breakdown
    const genderRes = await pool.query(`
      SELECT gender, COUNT(*) as count 
      FROM diwali_registrations 
      GROUP BY gender 
      ORDER BY count DESC
    `);

    // Top sweets
    const sweetRes = await pool.query(`
      SELECT sweet_name, category, COUNT(*) as count 
      FROM diwali_registrations 
      GROUP BY sweet_name, category 
      ORDER BY count DESC 
      LIMIT 6
    `);

    // Recent 8 registrations for live feed
    const recentRes = await pool.query(`
      SELECT id, registration_id, token, name, phone, email, district, sweet_name, category, status, created_at, payment_screenshot
      FROM diwali_registrations
      ORDER BY created_at DESC
      LIMIT 8
    `);

    const total = parseInt(totalRes.rows[0].count, 10);
    const verified = parseInt(verifiedRes.rows[0].count, 10);
    const pending = parseInt(pendingRes.rows[0].count, 10);
    const completed = parseInt(completedRes.rows[0].count, 10);
    const notParticipated = parseInt(notParticipatedRes.rows[0].count, 10);

    res.json({
      success: true,
      data: {
        totalRegistrations: total,
        verifiedRegistrations: verified,
        pendingRegistrations: pending,
        completedRegistrations: completed,
        notParticipatedCount: notParticipated,
        reelCategoryCount: parseInt(reelRes.rows[0].count, 10),
        photoCategoryCount: parseInt(photoRes.rows[0].count, 10),
        totalFeeCollected: total * 249,
        districtBreakdown: districtRes.rows.map((r) => ({
          district: r.district,
          count: parseInt(r.count, 10),
        })),
        genderBreakdown: genderRes.rows.map((r) => ({
          gender: r.gender,
          count: parseInt(r.count, 10),
        })),
        topSweets: sweetRes.rows.map((r) => ({
          sweetName: r.sweet_name,
          category: r.category,
          count: parseInt(r.count, 10),
        })),
        recentRegistrations: recentRes.rows,
      },
    });
  } catch (error) {
    console.error("Fetch diwali stats error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch contest stats",
    });
  }
});

// Helper function to generate sequential category tokens (REFR01 for Reels, REFP01 for Photos)
const generateNextToken = async (category) => {
  const isReel = (category || "").toLowerCase().includes("reel");
  const prefix = isReel ? "REFR" : "REFP";

  const tokenRes = await pool.query(
    "SELECT token FROM diwali_registrations WHERE token ILIKE $1",
    [`${prefix}%`]
  );

  let maxNum = 0;
  for (const row of tokenRes.rows) {
    if (row.token) {
      const match = row.token.match(new RegExp(`${prefix}(\\d+)`, "i"));
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > maxNum) maxNum = num;
      }
    }
  }

  const nextNumber = maxNum + 1;
  return `${prefix}${String(nextNumber).padStart(2, "0")}`;
};

// ========================================================
// 4. POST /api/diwali/verify/:id
// Admin Verifies Participant, Assigns REFR01/REFP01 Token, and Sends Email
// ========================================================
router.post("/verify/:id", async (req, res) => {
  try {
    const regId = req.params.id;

    // Check if participant exists
    const checkRes = await pool.query("SELECT * FROM diwali_registrations WHERE id = $1", [regId]);
    if (checkRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Registration not found",
      });
    }

    const participant = checkRes.rows[0];

    let token = participant.token;

    // If token does not exist yet, generate sequential REFR01 (Reels) or REFP01 (Photos)
    if (!token) {
      token = await generateNextToken(participant.category);
    }

    const verifiedBy = req.body.verifiedBy || "Chithirai Creations Admin";

    // Update row in PostgreSQL
    const updateRes = await pool.query(
      `
      UPDATE diwali_registrations
      SET status = 'VERIFIED',
          token = $1,
          verified_at = CURRENT_TIMESTAMP,
          verified_by = $2,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $3
      RETURNING *
    `,
      [token, verifiedBy, regId]
    );

    const updatedParticipant = updateRes.rows[0];

    // Send the official verification token email via nodemailer with automatic retry
    const emailResult = await sendDiwaliVerificationToken(updatedParticipant, token);

    res.json({
      success: true,
      message: emailResult.success
        ? `Participant verified successfully! Official Token ${token} generated and emailed to ${updatedParticipant.email}.`
        : `Participant verified with Token ${token}. Email delivery could not complete immediately — please click Resend Token.`,
      token: token,
      emailSent: emailResult.success,
      emailMessageId: emailResult.messageId || null,
      data: updatedParticipant,
    });
  } catch (error) {
    console.error("Verification error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to verify registration",
      error: error.message,
    });
  }
});

// ========================================================
// 5. POST /api/diwali/resend-token/:id
// Resend Token Email
// ========================================================
router.post("/resend-token/:id", async (req, res) => {
  try {
    const regId = req.params.id;
    const checkRes = await pool.query("SELECT * FROM diwali_registrations WHERE id = $1", [regId]);

    if (checkRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Registration not found",
      });
    }

    const participant = checkRes.rows[0];

    if (!participant.token) {
      return res.status(400).json({
        success: false,
        message: "This participant has not been verified yet. Click Verify first.",
      });
    }

    const emailResult = await sendDiwaliVerificationToken(participant, participant.token);

    if (!emailResult.success) {
      return res.status(500).json({
        success: false,
        message: `Failed to resend email to ${participant.email}: ${emailResult.error || "SMTP error"}`,
      });
    }

    res.json({
      success: true,
      message: `Token email resent successfully to ${participant.email}!`,
      token: participant.token,
      emailSent: true,
      emailMessageId: emailResult.messageId || null,
    });
  } catch (error) {
    console.error("Resend token error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to resend token email",
      error: error.message,
    });
  }
});

// ========================================================
// 6. DELETE /api/diwali/registration/:id
// Admin Deletes a Registration (and cleans up local file)
// ========================================================
router.delete("/registration/:id", async (req, res) => {
  try {
    const regId = req.params.id;

    // Check if participant exists
    const checkRes = await pool.query("SELECT * FROM diwali_registrations WHERE id = $1", [regId]);
    if (checkRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Registration not found",
      });
    }

    const participant = checkRes.rows[0];

    // Safely delete payment screenshot file if it exists locally
    if (participant.payment_screenshot && !isServerless) {
      try {
        const localFileName = path.basename(participant.payment_screenshot);
        const localFilePath = path.join(uploadDir, localFileName);
        if (fs.existsSync(localFilePath)) {
          fs.unlinkSync(localFilePath);
        }
      } catch (fileErr) {
        console.warn("Could not delete payment screenshot file:", fileErr.message);
      }
    }

    await pool.query("DELETE FROM diwali_registrations WHERE id = $1", [regId]);

    res.json({
      success: true,
      message: `Registration for ${participant.name} (${participant.token || participant.registration_id}) deleted successfully.`,
      deletedId: regId,
    });
  } catch (error) {
    console.error("Delete registration error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete registration",
      error: error.message,
    });
  }
});

// ========================================================
// 7. PUT /api/diwali/registration/:id
// Admin Edits/Updates an Existing Live Participant Registration
// ========================================================
router.put("/registration/:id", upload.single("paymentScreenshot"), async (req, res) => {
  try {
    const regId = req.params.id;

    // Check if participant exists
    const checkRes = await pool.query("SELECT * FROM diwali_registrations WHERE id = $1", [regId]);
    if (checkRes.rows.length === 0) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(404).json({
        success: false,
        message: "Registration not found",
      });
    }

    const current = checkRes.rows[0];

    const {
      name,
      age,
      gender,
      state,
      district,
      phone,
      email,
      instagramProfile,
      instagram_profile,
      sweetName,
      sweet_name,
      category,
      ingredients,
      token,
      status,
      submissionUrl,
      submission_url,
      resendEmail,
    } = req.body;

    const newName = name !== undefined ? name.trim() : current.name;
    const newAge = age !== undefined && age !== "" ? parseInt(age) : current.age;
    const newGender = gender !== undefined ? gender.trim() : current.gender;
    const newState = state !== undefined ? state.trim() : current.state;
    const newDistrict = district !== undefined ? district.trim() : current.district;
    const newPhone = phone !== undefined ? phone.trim() : current.phone;
    const newEmail = email !== undefined ? email.trim().toLowerCase() : current.email;
    const newInstagram =
      (instagramProfile || instagram_profile) !== undefined
        ? (instagramProfile || instagram_profile).trim()
        : current.instagram_profile;
    const newSweetName =
      (sweetName || sweet_name) !== undefined
        ? (sweetName || sweet_name).trim()
        : current.sweet_name;
    const newCategory = category !== undefined ? category.trim() : current.category;
    const newIngredients = ingredients !== undefined ? ingredients.trim() : current.ingredients;
    const newToken = token !== undefined ? (token ? token.trim() : null) : current.token;
    const newStatus = status !== undefined ? status.trim().toUpperCase() : current.status;
    const newSubmissionUrl =
      (submissionUrl !== undefined || submission_url !== undefined)
        ? ((submissionUrl || submission_url || "").trim() || null)
        : current.submission_url;
    const newNotParticipated =
      (req.body.notParticipated !== undefined || req.body.not_participated !== undefined)
        ? Boolean(req.body.notParticipated !== undefined ? req.body.notParticipated : req.body.not_participated)
        : current.not_participated;

    // Validate phone uniqueness if changed
    if (newPhone && newPhone !== current.phone) {
      const phoneCheck = await pool.query(
        "SELECT id, name FROM diwali_registrations WHERE phone = $1 AND id != $2",
        [newPhone, regId]
      );
      if (phoneCheck.rows.length > 0) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(400).json({
          success: false,
          message: `Phone number ${newPhone} is already used by another participant (${phoneCheck.rows[0].name}).`,
        });
      }
    }

    // Validate email uniqueness if changed
    if (newEmail && newEmail !== current.email) {
      const emailCheck = await pool.query(
        "SELECT id, name FROM diwali_registrations WHERE email = $1 AND id != $2",
        [newEmail, regId]
      );
      if (emailCheck.rows.length > 0) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(400).json({
          success: false,
          message: `Email ${newEmail} is already used by another participant (${emailCheck.rows[0].name}).`,
        });
      }
    }

    // Validate token uniqueness if changed
    if (newToken && newToken !== current.token) {
      const tokenCheck = await pool.query(
        "SELECT id, name FROM diwali_registrations WHERE token ILIKE $1 AND id != $2",
        [newToken, regId]
      );
      if (tokenCheck.rows.length > 0) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(400).json({
          success: false,
          message: `Token ${newToken} is already assigned to another participant (${tokenCheck.rows[0].name}).`,
        });
      }
    }

    // Payment screenshot
    let newPaymentScreenshot = current.payment_screenshot;
    if (req.file) {
      newPaymentScreenshot = `/uploads/payments/${req.file.filename}`;
      await persistPaymentFile(req.file);
    }

    const updateQuery = `
      UPDATE diwali_registrations
      SET name = $1,
          age = $2,
          gender = $3,
          state = $4,
          district = $5,
          phone = $6,
          email = $7,
          instagram_profile = $8,
          sweet_name = $9,
          category = $10,
          ingredients = $11,
          token = $12,
          status = $13,
          payment_screenshot = $14,
          submission_url = $15,
          not_participated = $16,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $17
      RETURNING *;
    `;

    const updateRes = await pool.query(updateQuery, [
      newName,
      newAge,
      newGender,
      newState,
      newDistrict,
      newPhone,
      newEmail,
      newInstagram,
      newSweetName,
      newCategory,
      newIngredients,
      newToken,
      newStatus,
      newPaymentScreenshot,
      newSubmissionUrl,
      newNotParticipated,
      regId,
    ]);

    const updatedParticipant = updateRes.rows[0];

    // Also update inquiries table if phone exists there
    try {
      await pool.query(
        `UPDATE inquiries 
         SET name = $1, updated_at = CURRENT_TIMESTAMP 
         WHERE phone = $2`,
        [newName, newPhone]
      );
    } catch (inqErr) {}

    // Send updated token email if requested
    let emailStatus = "not_requested";
    if (resendEmail === true || resendEmail === "true") {
      try {
        const emailResult = await sendDiwaliVerificationToken({
          email: updatedParticipant.email,
          name: updatedParticipant.name,
          token: updatedParticipant.token,
          category: updatedParticipant.category,
          sweetName: updatedParticipant.sweet_name,
          registrationId: updatedParticipant.registration_id,
          gender: updatedParticipant.gender,
          district: updatedParticipant.district,
          state: updatedParticipant.state,
          phone: updatedParticipant.phone,
          instagramProfile: updatedParticipant.instagram_profile,
        });
        emailStatus = emailResult ? "sent" : "failed";
      } catch (mailErr) {
        console.error("Failed to send updated email:", mailErr.message);
        emailStatus = "failed";
      }
    }

    return res.json({
      success: true,
      message: `Registration for ${updatedParticipant.name} updated successfully!`,
      data: updatedParticipant,
      emailStatus,
    });
  } catch (error) {
    console.error("Update registration error:", error);
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(500).json({
      success: false,
      message: "Failed to update registration",
      error: error.message,
    });
  }
});

// ========================================================
// 7B. PUT /api/diwali/registration/:id/not-participated
// Toggle / Set Not Participated (Did not upload video/photo)
// Excludes from jury scorecard and tracks separately in stats
// ========================================================
router.put("/registration/:id/not-participated", async (req, res) => {
  try {
    const regId = req.params.id;
    const { notParticipated } = req.body;

    const checkRes = await pool.query(
      "SELECT id, name, token, registration_id, not_participated FROM diwali_registrations WHERE id = $1",
      [regId]
    );

    if (checkRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Registration not found",
      });
    }

    const currentVal = !!checkRes.rows[0].not_participated;
    const targetVal = typeof notParticipated === "boolean" ? notParticipated : !currentVal;

    const updateRes = await pool.query(
      `UPDATE diwali_registrations 
       SET not_participated = $1, updated_at = CURRENT_TIMESTAMP 
       WHERE id = $2 
       RETURNING *;`,
      [targetVal, regId]
    );

    const updated = updateRes.rows[0];

    return res.json({
      success: true,
      message: updated.not_participated
        ? `Marked ${updated.name} (${updated.token || updated.registration_id}) as Did Not Upload / Not Participated. Excluded from Scorecard.`
        : `Restored ${updated.name} (${updated.token || updated.registration_id}) to active contestants list.`,
      notParticipated: updated.not_participated,
      data: updated,
    });
  } catch (error) {
    console.error("Toggle not participated error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update participation status",
      error: error.message,
    });
  }
});

// ========================================================
// 8. POST /api/diwali/admin-register
// Admin Directly Registers a Participant:
// Automatically Marks VERIFIED, Generates REFR01/REFP01 Token,
// and Dispatches Official Email Immediately (No verification needed)
// ========================================================
router.post("/admin-register", upload.single("paymentScreenshot"), async (req, res) => {
  try {
    const {
      name,
      age,
      gender = "Female",
      state = "Tamil Nadu",
      district = "Madurai",
      instagramProfile,
      phone,
      email,
      sweetName,
      category = "Reel Category",
      ingredients = "",
      submissionUrl = "",
      submission_url = "",
      adminName = "Chithirai Creations Admin",
    } = req.body;

    // Validate Required Fields
    if (!name || !age || !gender || !district || !instagramProfile || !phone || !email || !sweetName) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: "Please fill in all required fields (Name, Age, Gender, District, Instagram, Phone, Email, Sweet Name).",
      });
    }

    if (Number(age) < 4) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: "Minimum age required to participate is 4 years+.",
      });
    }

    const cleanPhone = phone.replace(/\D/g, "");
    if (cleanPhone.length !== 10) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: "Please enter a valid 10-digit mobile number.",
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: "Please enter a valid email address.",
      });
    }

    // Check duplicate phone in PostgreSQL
    const existingPhone = await pool.query(
      "SELECT id, phone, name, token FROM diwali_registrations WHERE phone = $1",
      [cleanPhone]
    );
    if (existingPhone.rows.length > 0) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: `This phone number (${cleanPhone}) is already registered (${existingPhone.rows[0].name} - ${existingPhone.rows[0].token || "Pending"}). Duplicate entry is not allowed.`,
      });
    }

    // Check duplicate email in PostgreSQL
    const existingEmail = await pool.query(
      "SELECT id, email, name, token FROM diwali_registrations WHERE LOWER(email) = LOWER($1)",
      [cleanEmail]
    );
    if (existingEmail.rows.length > 0) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({
        success: false,
        message: `This email (${cleanEmail}) is already registered (${existingEmail.rows[0].name} - ${existingEmail.rows[0].token || "Pending"}). Duplicate entry is not allowed.`,
      });
    }

    // Automatically generate next token based on Category: REFR01 for Reels, REFP01 for Photos
    const token = await generateNextToken(category);

    const registrationId =
      "DDPV-" + Date.now().toString(36).toUpperCase() + "-" + Math.floor(Math.random() * 900 + 100);

    const paymentScreenshotUrl = req.file ? `/uploads/payments/${req.file.filename}` : null;
    if (req.file) await persistPaymentFile(req.file);

    // Insert directly as VERIFIED with Token and verified details
    const insertQuery = `
      INSERT INTO diwali_registrations (
        registration_id, name, age, gender, state, district,
        phone, email, instagram_profile, sweet_name, category,
        ingredients, payment_screenshot, submission_url, status, token,
        verified_at, verified_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'VERIFIED', $15, CURRENT_TIMESTAMP, $16)
      RETURNING *
    `;

    const cleanSubmissionUrl = ((submissionUrl || submission_url || "").trim()) || null;

    const values = [
      registrationId,
      name.trim(),
      Number(age),
      gender,
      state || "Tamil Nadu",
      district.trim(),
      cleanPhone,
      cleanEmail,
      instagramProfile.trim(),
      sweetName.trim(),
      category,
      ingredients ? ingredients.trim() : "",
      paymentScreenshotUrl,
      cleanSubmissionUrl,
      token,
      adminName,
    ];

    const result = await pool.query(insertQuery, values);
    const newRecord = result.rows[0];

    // Immediately send verification token email to participant
    const emailResult = await sendDiwaliVerificationToken(newRecord, token);

    res.status(201).json({
      success: true,
      message: emailResult.success
        ? `Registration successful! Token ${token} generated and emailed directly to ${newRecord.email}. No verification required.`
        : `Registration created with Token ${token}. Direct email delivery will be retried (or click Resend Token).`,
      token: token,
      emailSent: emailResult.success,
      emailMessageId: emailResult.messageId || null,
      data: newRecord,
    });
  } catch (error) {
    if (req.file) fs.unlink(req.file.path, () => {});
    console.error("Admin direct registration error:", error);
    res.status(500).json({
      success: false,
      message: "Server error during admin direct registration",
      error: error.message,
    });
  }
});

// ========================================================
// 9. GET /api/diwali/scores
// Fetch all contestants with scores, ranks, stats & filters
// ========================================================
router.get("/scores", async (req, res) => {
  try {
    const { category, search, scoredOnly, sortBy = "total_score" } = req.query;

    let query = `
      SELECT 
        id, registration_id, token, name, age, gender, state, district,
        phone, email, instagram_profile, sweet_name, category,
        ingredients, payment_screenshot, submission_url, status,
        COALESCE(score_creativity, 0) as score_creativity,
        COALESCE(score_innovation, 0) as score_innovation,
        COALESCE(score_presentation, 0) as score_presentation,
        COALESCE(score_clarity, 0) as score_clarity,
        COALESCE(score_overall, 0) as score_overall,
        COALESCE(total_score, 0) as total_score,
        score_notes, scored_by, scored_at, created_at,
        DENSE_RANK() OVER (
          PARTITION BY category 
          ORDER BY COALESCE(total_score, 0) DESC, COALESCE(scored_at, created_at) ASC
        ) as category_rank,
        DENSE_RANK() OVER (
          ORDER BY COALESCE(total_score, 0) DESC, COALESCE(scored_at, created_at) ASC
        ) as overall_rank
      FROM diwali_registrations
      WHERE (not_participated IS NOT TRUE)
    `;

    const values = [];

    if (category && category !== "All") {
      values.push(category);
      query += ` AND category = $${values.length}`;
    }

    if (search && search.trim()) {
      values.push(`%${search.trim()}%`);
      const idx = values.length;
      query += ` AND (name ILIKE $${idx} OR token ILIKE $${idx} OR sweet_name ILIKE $${idx} OR phone ILIKE $${idx} OR district ILIKE $${idx})`;
    }

    if (scoredOnly === "true") {
      query += ` AND (total_score > 0 OR scored_at IS NOT NULL)`;
    } else if (scoredOnly === "false") {
      query += ` AND (total_score IS NULL OR total_score = 0) AND scored_at IS NULL`;
    }

    if (sortBy === "token") {
      query += ` ORDER BY token ASC NULLS LAST, id ASC`;
    } else if (sortBy === "name") {
      query += ` ORDER BY name ASC`;
    } else if (sortBy === "scored_at") {
      query += ` ORDER BY scored_at DESC NULLS LAST, total_score DESC`;
    } else {
      query += ` ORDER BY COALESCE(total_score, 0) DESC, token ASC NULLS LAST`;
    }

    const result = await pool.query(query, values);

    // Compute summary stats
    const statsQuery = `
      SELECT 
        COUNT(*)::int as total_contestants,
        COUNT(CASE WHEN total_score > 0 OR scored_at IS NOT NULL THEN 1 END)::int as scored_contestants,
        COUNT(CASE WHEN (total_score IS NULL OR total_score = 0) AND scored_at IS NULL THEN 1 END)::int as pending_score,
        COUNT(CASE WHEN category ILIKE '%Photo%' THEN 1 END)::int as total_photo,
        COUNT(CASE WHEN category ILIKE '%Photo%' AND (total_score > 0 OR scored_at IS NOT NULL) THEN 1 END)::int as scored_photo,
        COUNT(CASE WHEN category ILIKE '%Reel%' THEN 1 END)::int as total_reel,
        COUNT(CASE WHEN category ILIKE '%Reel%' AND (total_score > 0 OR scored_at IS NOT NULL) THEN 1 END)::int as scored_reel,
        ROUND(AVG(CASE WHEN total_score > 0 THEN total_score END), 2) as avg_score,
        COALESCE(MAX(CASE WHEN category ILIKE '%Photo%' THEN total_score END), 0) as top_photo_score,
        COALESCE(MAX(CASE WHEN category ILIKE '%Reel%' THEN total_score END), 0) as top_reel_score
      FROM diwali_registrations
      WHERE (not_participated IS NOT TRUE);
    `;
    const statsResult = await pool.query(statsQuery);

    res.json({
      success: true,
      data: result.rows,
      stats: statsResult.rows[0] || {},
    });
  } catch (error) {
    console.error("Fetch diwali scores error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch contestant scorecard data",
      error: error.message,
    });
  }
});

// ========================================================
// 10. PUT /api/diwali/score/:id
// Score a participant across 5 judging criteria (Max 20 each, Total 100)
// ========================================================
router.put("/score/:id", async (req, res) => {
  try {
    const regId = req.params.id;
    const {
      scoreCreativity = 0,
      scoreInnovation = 0,
      scorePresentation = 0,
      scoreClarity = 0,
      scoreOverall = 0,
      scoreNotes = "",
      scoredBy = "Admin",
    } = req.body;

    const clamp = (val) => {
      const n = parseFloat(val) || 0;
      return Math.min(20, Math.max(0, parseFloat(n.toFixed(2))));
    };

    const c = clamp(scoreCreativity);
    const inn = clamp(scoreInnovation);
    const p = clamp(scorePresentation);
    const cl = clamp(scoreClarity);
    const o = clamp(scoreOverall);
    const total = parseFloat((c + inn + p + cl + o).toFixed(2));

    const checkRes = await pool.query(
      "SELECT id, name, token, category, sweet_name FROM diwali_registrations WHERE id = $1",
      [regId]
    );

    if (checkRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Participant not found",
      });
    }

    const updateQuery = `
      UPDATE diwali_registrations
      SET score_creativity = $1,
          score_innovation = $2,
          score_presentation = $3,
          score_clarity = $4,
          score_overall = $5,
          total_score = $6,
          score_notes = $7,
          scored_by = $8,
          scored_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $9
      RETURNING *;
    `;

    const updateRes = await pool.query(updateQuery, [
      c,
      inn,
      p,
      cl,
      o,
      total,
      scoreNotes ? scoreNotes.trim() : null,
      (scoredBy || "Admin").trim(),
      regId,
    ]);

    res.json({
      success: true,
      message: `Score updated successfully for ${checkRes.rows[0].name} (Total: ${total}/100)`,
      data: updateRes.rows[0],
    });
  } catch (error) {
    console.error("Update participant score error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update participant score",
      error: error.message,
    });
  }
});

// ========================================================
// 11. DELETE /api/diwali/score/:id
// Reset/Clear score for a participant
// ========================================================
router.delete("/score/:id", async (req, res) => {
  try {
    const regId = req.params.id;
    const updateRes = await pool.query(
      `UPDATE diwali_registrations
       SET score_creativity = 0,
           score_innovation = 0,
           score_presentation = 0,
           score_clarity = 0,
           score_overall = 0,
           total_score = 0,
           score_notes = NULL,
           scored_by = NULL,
           scored_at = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING *;`,
      [regId]
    );

    if (updateRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Participant not found",
      });
    }

    res.json({
      success: true,
      message: `Score reset successfully for ${updateRes.rows[0].name}`,
      data: updateRes.rows[0],
    });
  } catch (error) {
    console.error("Reset score error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to reset score",
      error: error.message,
    });
  }
});

module.exports = router;
