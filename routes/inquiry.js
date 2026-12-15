const express = require("express");
const router = express.Router();
const { pool } = require("../config/postgres");

const normalizeLast10 = (val) => String(val || "").replace(/\D/g, "").slice(-10);

// Convert YYYY-MM-DD in IST (+05:30) to UTC SQL timestamp string ('YYYY-MM-DD HH:MM:SS')
const istDateToUtcTimestamp = (dateStr, endOfDay = false) => {
  if (!dateStr) return null;
  const iso = `${dateStr}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}+05:30`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return `${dateStr} ${endOfDay ? "23:59:59" : "00:00:00"}`;
  }
  return d.toISOString().slice(0, 19).replace("T", " ");
};

const getIstTodayStartUtc = () => {
  const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const istDateStr = istNow.toISOString().slice(0, 10);
  return istDateToUtcTimestamp(istDateStr, false);
};

// Clean phone helper: removes spaces, dashes, parentheses, plus signs
const cleanPhone = (phone) => {
  if (!phone) return "";
  return String(phone).replace(/[\s\-\(\)\+]/g, "").trim();
};

// ========================================================
// 1. GET /api/inquiries
// List all inquiries with search, status & date filters (PostgreSQL only)
// ========================================================
router.get("/", async (req, res) => {
  try {
    const { search, status, startDate, endDate, sort = "desc" } = req.query;

    const whereClauses = [];
    const params = [];
    let paramIndex = 1;

    if (search && search.trim()) {
      const searchTerm = `%${search.trim()}%`;
      whereClauses.push(
        `(phone ILIKE $${paramIndex} OR name ILIKE $${paramIndex} OR notes ILIKE $${paramIndex})`
      );
      params.push(searchTerm);
      paramIndex++;
    }

    if (status && status.toUpperCase() !== "ALL") {
      whereClauses.push(`status = $${paramIndex}`);
      params.push(status.toUpperCase());
      paramIndex++;
    }

    if (startDate) {
      whereClauses.push(`created_at >= $${paramIndex}::timestamp`);
      params.push(istDateToUtcTimestamp(startDate, false));
      paramIndex++;
    }

    if (endDate) {
      whereClauses.push(`created_at <= $${paramIndex}::timestamp`);
      params.push(istDateToUtcTimestamp(endDate, true));
      paramIndex++;
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
    const orderSql =
      sort === "asc" ? "ORDER BY created_at ASC" : "ORDER BY updated_at DESC, created_at DESC";

    const query = `
      SELECT id, phone, name, status, call_count, notes, source, last_called_at, created_at, updated_at
      FROM inquiries
      ${whereSql}
      ${orderSql}
    `;

    const result = await pool.query(query, params);
    let inquiries = result.rows || [];

    // Enrich inquiries with matching Welcome 2027 (New Year) bookings cleanly
    if (inquiries.length > 0) {
      try {
        const regResult = await pool.query(
          `SELECT booking_id, name, phone, adult_count, kids_count, total_headcount, total_amount, payment_status, entry_status
           FROM welcome2027_registrations`
        );

        const regByExact = {};
        const regByLast10 = {};
        (regResult.rows || []).forEach((reg) => {
          if (reg.phone) {
            regByExact[reg.phone] = reg;
            const last10 = normalizeLast10(reg.phone);
            if (last10) regByLast10[last10] = reg;
          }
        });

        inquiries = inquiries.map((inq) => {
          const match =
            regByExact[inq.phone] ||
            regByLast10[normalizeLast10(inq.phone)] ||
            null;
          return {
            ...inq,
            welcome2027Registration: match,
            isRegisteredUser: !!match || inq.status === "REGISTERED",
          };
        });
      } catch (lookupErr) {
        console.warn("Welcome 2027 booking lookup skipped:", lookupErr.message);
        inquiries = inquiries.map((inq) => ({
          ...inq,
          welcome2027Registration: null,
          isRegisteredUser: inq.status === "REGISTERED",
        }));
      }
    }

    return res.json({
      success: true,
      count: inquiries.length,
      data: inquiries,
    });
  } catch (error) {
    console.error("Error fetching inquiries:", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching inquiry list",
      error: error.message,
    });
  }
});

// ========================================================
// 2. GET /api/inquiries/stats
// Summary metrics (PostgreSQL only)
// ========================================================
router.get("/stats", async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    let dateFilter = "";
    const params = [];
    let paramIdx = 1;

    if (startDate) {
      dateFilter += ` AND created_at >= $${paramIdx}::timestamp`;
      params.push(istDateToUtcTimestamp(startDate, false));
      paramIdx++;
    }
    if (endDate) {
      dateFilter += ` AND created_at <= $${paramIdx}::timestamp`;
      params.push(istDateToUtcTimestamp(endDate, true));
      paramIdx++;
    }

    const todayStartIdx = paramIdx;
    params.push(getIstTodayStartUtc());

    const statsQuery = `
      SELECT 
        COUNT(*)::int as total_inquiries,
        COALESCE(SUM(call_count), 0)::int as total_calls_came,
        COUNT(*) FILTER (WHERE status = 'INQUIRY')::int as total_inquiry,
        COUNT(*) FILTER (WHERE status = 'PROCESS')::int as total_process,
        COUNT(*) FILTER (WHERE status = 'REGISTERED')::int as total_registered,
        COUNT(*) FILTER (WHERE status = 'COMPLETED')::int as total_completed,
        COUNT(*) FILTER (WHERE created_at >= $${todayStartIdx}::timestamp)::int as today_inquiries
      FROM inquiries
      WHERE 1=1 ${dateFilter}
    `;

    const result = await pool.query(statsQuery, params);
    const row = result.rows[0] || {};

    return res.json({
      success: true,
      stats: {
        totalInquiries: row.total_inquiries || 0,
        totalCallsCame: row.total_calls_came || 0,
        totalInquiry: row.total_inquiry || 0,
        totalProcess: row.total_process || 0,
        totalRegistered: row.total_registered || 0,
        totalCompleted: row.total_completed || 0,
        todayInquiries: row.today_inquiries || 0,
      },
    });
  } catch (error) {
    console.error("Error fetching inquiry stats:", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching stats",
      error: error.message,
    });
  }
});

// ========================================================
// 3. POST /api/inquiries
// Add new inquiry number or increment call count (PostgreSQL only)
// ========================================================
router.post("/", async (req, res) => {
  try {
    const { phone, name = "", notes = "", status = "INQUIRY", source = "Direct Call" } = req.body;

    const cleanedPhone = cleanPhone(phone);
    if (!cleanedPhone || cleanedPhone.length < 6) {
      return res.status(200).json({
        success: false,
        message: "Please enter a valid phone number (at least 6-10 digits).",
      });
    }

    const formattedStatus = ["INQUIRY", "PROCESS", "REGISTERED", "COMPLETED"].includes(
      String(status).toUpperCase()
    )
      ? String(status).toUpperCase()
      : "INQUIRY";

    const existingResult = await pool.query(
      "SELECT * FROM inquiries WHERE phone = $1 LIMIT 1",
      [cleanedPhone]
    );

    if (existingResult.rows.length > 0) {
      const existing = existingResult.rows[0];
      const newCallCount = (existing.call_count || 1) + 1;
      const updatedName = name && name.trim() ? name.trim() : existing.name;
      const combinedNotes =
        notes && notes.trim()
          ? existing.notes
            ? `${existing.notes}\n[${new Date().toLocaleDateString()}] ${notes.trim()}`
            : notes.trim()
          : existing.notes;

      const updateResult = await pool.query(
        `UPDATE inquiries 
         SET call_count = $1, 
             name = $2, 
             notes = $3, 
             last_called_at = CURRENT_TIMESTAMP, 
             updated_at = CURRENT_TIMESTAMP 
         WHERE id = $4 
         RETURNING *`,
        [newCallCount, updatedName, combinedNotes, existing.id]
      );

      return res.json({
        success: true,
        isExisting: true,
        message: `Existing number found! Call count incremented to ${newCallCount}.`,
        data: updateResult.rows[0],
      });
    }

    // Match against existing Welcome 2027 bookings
    let matchedBooking = null;
    try {
      const last10 = normalizeLast10(cleanedPhone);
      const bookingCheck = await pool.query(
        "SELECT booking_id, name, phone FROM welcome2027_registrations WHERE phone = $1 OR phone LIKE $2 LIMIT 1",
        [cleanedPhone, `%${last10}`]
      );
      if (bookingCheck.rows.length > 0) {
        matchedBooking = bookingCheck.rows[0];
      }
    } catch (_) {}

    const isBooked = !!matchedBooking;
    const initialStatus = isBooked ? "REGISTERED" : formattedStatus;
    const callerName =
      name && name.trim() ? name.trim() : isBooked ? matchedBooking.name : "";

    const insertResult = await pool.query(
      `INSERT INTO inquiries (phone, name, status, call_count, notes, source, last_called_at, created_at, updated_at)
       VALUES ($1, $2, $3, 1, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       RETURNING *`,
      [cleanedPhone, callerName, initialStatus, String(notes || "").trim(), source || "Direct Call"]
    );

    return res.json({
      success: true,
      isExisting: false,
      message: isBooked
        ? `Number added! Matched with Welcome 2027 booking ${matchedBooking.booking_id}.`
        : "New inquiry added successfully with status 'Inquiry'.",
      data: insertResult.rows[0],
    });
  } catch (error) {
    console.error("Error creating inquiry:", error);
    return res.status(500).json({
      success: false,
      message: "Server error creating inquiry",
      error: error.message,
    });
  }
});

// ========================================================
// 4. PATCH /api/inquiries/:id/status
// ========================================================
router.patch("/:id/status", async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const validStatuses = ["INQUIRY", "PROCESS", "REGISTERED", "COMPLETED"];
    const formattedStatus = String(status || "").toUpperCase();

    if (!validStatuses.includes(formattedStatus)) {
      return res.status(200).json({
        success: false,
        message: `Invalid status. Must be one of: ${validStatuses.join(", ")}`,
      });
    }

    const updateResult = await pool.query(
      `UPDATE inquiries 
       SET status = $1, updated_at = CURRENT_TIMESTAMP 
       WHERE id = $2 
       RETURNING *`,
      [formattedStatus, id]
    );

    if (updateResult.rows.length === 0) {
      return res.status(200).json({
        success: false,
        message: "Inquiry not found",
      });
    }

    return res.json({
      success: true,
      message: `Status updated to ${formattedStatus}`,
      data: updateResult.rows[0],
    });
  } catch (error) {
    console.error("Error updating inquiry status:", error);
    return res.status(500).json({
      success: false,
      message: "Server error updating status",
      error: error.message,
    });
  }
});

// ========================================================
// 5. POST /api/inquiries/:id/log-call
// ========================================================
router.post("/:id/log-call", async (req, res) => {
  try {
    const { id } = req.params;
    const { note } = req.body;

    const existing = await pool.query("SELECT * FROM inquiries WHERE id = $1", [id]);
    if (existing.rows.length === 0) {
      return res.status(200).json({ success: false, message: "Inquiry not found" });
    }

    const row = existing.rows[0];
    const newCallCount = (row.call_count || 1) + 1;
    const newNotes =
      note && note.trim()
        ? row.notes
          ? `${row.notes}\n[Call #${newCallCount} on ${new Date().toLocaleDateString()}] ${note.trim()}`
          : `[Call #${newCallCount}] ${note.trim()}`
        : row.notes;

    const result = await pool.query(
      `UPDATE inquiries 
       SET call_count = $1, 
           notes = $2, 
           last_called_at = CURRENT_TIMESTAMP, 
           updated_at = CURRENT_TIMESTAMP 
       WHERE id = $3 
       RETURNING *`,
      [newCallCount, newNotes, id]
    );

    return res.json({
      success: true,
      message: `Logged call #${newCallCount} successfully!`,
      data: result.rows[0],
    });
  } catch (error) {
    console.error("Error logging call:", error);
    return res.status(500).json({
      success: false,
      message: "Server error logging call",
      error: error.message,
    });
  }
});

// ========================================================
// 6. PUT /api/inquiries/:id
// ========================================================
router.put("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { phone, name, status, notes, source, call_count } = req.body;

    const cleanedPhone = cleanPhone(phone);
    if (!cleanedPhone) {
      return res.status(200).json({ success: false, message: "Valid phone is required." });
    }

    const result = await pool.query(
      `UPDATE inquiries 
       SET phone = $1, 
           name = $2, 
           status = $3, 
           notes = $4, 
           source = $5, 
           call_count = COALESCE($6, call_count), 
           updated_at = CURRENT_TIMESTAMP 
       WHERE id = $7 
       RETURNING *`,
      [
        cleanedPhone,
        name || "",
        status || "INQUIRY",
        notes || "",
        source || "Direct Call",
        call_count ? parseInt(call_count, 10) : null,
        id,
      ]
    );

    if (result.rows.length === 0) {
      return res.status(200).json({ success: false, message: "Inquiry not found" });
    }

    return res.json({
      success: true,
      message: "Inquiry updated successfully",
      data: result.rows[0],
    });
  } catch (error) {
    console.error("Error editing inquiry:", error);
    return res.status(500).json({
      success: false,
      message: "Server error editing inquiry",
      error: error.message,
    });
  }
});

// ========================================================
// 7. DELETE /api/inquiries/:id
// ========================================================
router.delete("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query("DELETE FROM inquiries WHERE id = $1 RETURNING phone", [id]);
    if (result.rows.length === 0) {
      return res.status(200).json({ success: false, message: "Inquiry not found" });
    }

    return res.json({
      success: true,
      message: "Inquiry deleted successfully",
    });
  } catch (error) {
    console.error("Error deleting inquiry:", error);
    return res.status(500).json({
      success: false,
      message: "Server error deleting inquiry",
      error: error.message,
    });
  }
});

module.exports = router;
