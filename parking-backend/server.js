import { createServer } from 'node:http';
import { createHash, randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadEnvFile } from 'node:process';
import mysql from 'mysql2/promise';
import nodemailer from 'nodemailer';

const __dirname = dirname(fileURLToPath(import.meta.url));
try {
  loadEnvFile(join(__dirname, '.env'));
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
}

const PORT = Number(process.env.PORT) || 3000;
const DB_CONFIG = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'car_parking_full',
  connectionLimit: 10,
  dateStrings: true
};

const pool = mysql.createPool(DB_CONFIG);

// Gmail / SMTP settings for password reset codes
const SMTP_CONFIG = {
  host: process.env.SMTP_HOST || '',
  port: Number(process.env.SMTP_PORT) || 465,
  secure: String(process.env.SMTP_SECURE ?? 'true').toLowerCase() !== 'false',
  user: process.env.SMTP_USER || '',
  pass: process.env.SMTP_PASS || '',
  from: process.env.MAIL_FROM || process.env.SMTP_USER || ''
};
const smtpConfigured = Boolean(SMTP_CONFIG.host && SMTP_CONFIG.user && SMTP_CONFIG.pass);
const mailer = smtpConfigured
  ? nodemailer.createTransport({
      host: SMTP_CONFIG.host,
      port: SMTP_CONFIG.port,
      secure: SMTP_CONFIG.secure,
      auth: { user: SMTP_CONFIG.user, pass: SMTP_CONFIG.pass }
    })
  : null;

// Short-lived in-memory reset codes sent to the user's email (10 minutes, max 5 tries)
const resetTokens = new Map();
const resetCodeHash = (code, email) => createHash('sha256').update(`${code}:${email}`).digest('hex');

function resetMailHtml(name, code) {
  const safeName = String(name || 'there').replace(/[<>&]/g, '');
  return `
    <div style="font-family:Segoe UI,Arial,sans-serif;background:#f7f7ff;padding:24px">
      <div style="max-width:520px;margin:auto;background:#ffffff;border:1px solid #e4e3f1;border-radius:14px;padding:26px">
        <div style="font-size:13px;font-weight:800;color:#536fc3;letter-spacing:.04em">CAR PARKING</div>
        <h2 style="color:#25243b;margin:12px 0 6px">Reset your password</h2>
        <p style="color:#74758c;font-size:14px;line-height:1.6">Hi ${safeName}, we received a request to reset your Car Parking account password. Use this 6-digit code:</p>
        <div style="font-size:32px;font-weight:800;letter-spacing:8px;color:#25243b;background:#f2f1ff;border-radius:10px;text-align:center;padding:14px 8px;margin:16px 0">${code}</div>
        <p style="color:#74758c;font-size:13px;line-height:1.6">This code expires in 10 minutes. If you did not ask for a password reset, you can ignore this email.</p>
        <p style="color:#74758c;font-size:12px;margin-top:18px">Car Parking · Local project (demo payments only)</p>
      </div>
    </div>`;
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string' || !stored.startsWith('scrypt:')) return false;
  const parts = stored.split(':');
  if (parts.length !== 3) return false;
  const [, salt, hex] = parts;
  const expected = Buffer.from(hex, 'hex');
  const actual = scryptSync(password, salt, 64);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

function normalizeFeatures(val) {
  if (Array.isArray(val)) return val.map(x => String(x)).filter(Boolean);
  if (typeof val === 'string' && val.trim()) {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed.map(x => String(x)).filter(Boolean) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function sanitizePhoto(val) {
  const str = String(val || '').trim();
  if (!str) return '';
  if (str.startsWith('data:image/') || str.startsWith('https://') || str.startsWith('http://')) {
    return str;
  }
  return '';
}

function sanitizeVehicleNumber(val) {
  const clean = String(val || '').toUpperCase().replace(/[^A-Z0-9 -]/g, '').trim().slice(0, 24);
  return clean || 'DEMO-CAR';
}

function inferMethodFromRef(ref) {
  const s = String(ref || '').toUpperCase();
  if (s.includes('CARD')) return 'Card (Demo)';
  if (s.includes('CASH') || s.includes('LOC')) return 'Pay at location (Demo)';
  if (s.includes('UPI')) return 'UPI (Demo)';
  return 'Demo';
}

function nowSqlString() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// Pending-payment bookings expire automatically once their arrival time has passed.
// The slot is freed and the pending payment is marked failed.
async function expirePendingBookings() {
  const [result] = await pool.query(
    "UPDATE bookings SET status='expired' WHERE status='pending_payment' AND starts_at <= NOW()"
  );
  if (result.affectedRows > 0) {
    await pool.query(
      `UPDATE payments p
       JOIN bookings b ON b.id = p.booking_id
       SET p.status='failed'
       WHERE b.status='expired' AND p.status='pending'`
    );
  }
  return result.affectedRows;
}

// Booking date + time are treated as the parking location's local wall-clock time.
// They are stored and returned exactly as entered, so every page shows the same local time.
function bookingRange(date, time, duration) {
  const hours = Number(duration);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date || '') ||
    !/^\d{2}:\d{2}$/.test(time || '') ||
    !Number.isInteger(hours) ||
    hours < 1 ||
    hours > 24
  ) {
    throw httpError(400, 'Please enter a valid booking date, arrival time, and duration (1–24 hours).');
  }
  const [y, mo, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59) {
    throw httpError(400, 'Invalid date or time selected.');
  }
  const startDate = new Date(Date.UTC(y, mo - 1, d, hh, mm));
  if (startDate.getUTCFullYear() !== y || startDate.getUTCMonth() !== mo - 1 || startDate.getUTCDate() !== d) {
    throw httpError(400, 'Invalid date or time selected.');
  }
  // Reject past date/time (compare local wall-clock time with the server's current time).
  if (new Date(y, mo - 1, d, hh, mm).getTime() <= Date.now()) {
    throw httpError(400, 'Booking date and arrival time must be in the future. Please choose a later time.');
  }
  const endDate = new Date(startDate.getTime() + hours * 3600000);
  const fmt = dt => dt.toISOString().slice(0, 19).replace('T', ' ');
  return { hours, start: fmt(startDate), end: fmt(endDate) };
}

function sanitizeUpiId(val) {
  const clean = String(val || '').trim();
  if (!clean) return '';
  return /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,64}$/.test(clean) ? clean : '';
}

function sanitizeQrImage(val) {
  const str = String(val || '').trim();
  if (!str) return '';
  if (str.startsWith('data:image/') || str.startsWith('https://') || str.startsWith('http://')) return str;
  return '';
}

function sanitizePaymentReference(val) {
  return String(val || '').trim().replace(/[^A-Za-z0-9._/-]/g, '').slice(0, 40);
}

async function readBody(req) {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 3500000) throw httpError(413, 'Photo or request payload is too large.');
  }
  if (!data.trim()) return {};
  try {
    return JSON.parse(data);
  } catch {
    throw httpError(400, 'Invalid JSON request body.');
  }
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
}

function send(res, code, data) {
  setCors(res);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function demoUser(conn, role) {
  const email = role === 'admin' ? 'admin@example.com' : 'customer@example.com';
  const [rows] = await conn.query('SELECT id, full_name, email, role FROM users WHERE email=? AND role=? LIMIT 1', [email, role]);
  if (!rows.length) {
    const [anyRole] = await conn.query('SELECT id, full_name, email, role FROM users WHERE role=? ORDER BY id ASC LIMIT 1', [role]);
    if (!anyRole.length) throw httpError(500, 'No sample user found. Please run parking-backend/setup.sql in MySQL.');
    return anyRole[0];
  }
  return rows[0];
}

async function getAuthUser(req, db = pool) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  if (!token) return null;
  const [rows] = await db.query(
    `SELECT u.id, u.full_name, u.email, u.role
     FROM user_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token = ? AND s.expires_at > NOW() AND u.is_active = 1
     LIMIT 1`,
    [token]
  );
  return rows[0] || null;
}

async function requireAdmin(req, db = pool) {
  const user = await getAuthUser(req, db);
  if (!user) throw httpError(401, 'Admin sign-in required. Please sign in at /login.html?role=admin.');
  if (user.role !== 'admin') throw httpError(403, 'Admin access required for this action.');
  return user;
}

async function createSession(db, userId) {
  const token = randomBytes(32).toString('hex');
  await db.query(
    'INSERT INTO user_sessions (token, user_id, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 7 DAY))',
    [token, userId]
  );
  return token;
}

async function ensureSchema() {
  await pool.query('SELECT id FROM parking_locations LIMIT 1');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_sessions (
      token VARCHAR(128) PRIMARY KEY,
      user_id BIGINT UNSIGNED NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      KEY ix_session_user (user_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS parking_location_details (
      location_id BIGINT UNSIGNED PRIMARY KEY,
      photo MEDIUMTEXT,
      features JSON,
      FOREIGN KEY (location_id) REFERENCES parking_locations(id) ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_upi_settings (
      admin_id BIGINT UNSIGNED PRIMARY KEY,
      upi_id VARCHAR(120) NOT NULL,
      qr_image MEDIUMTEXT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (admin_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
  const [[refCol]] = await pool.query(
    "SELECT COUNT(*) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='payments' AND COLUMN_NAME='reference_submitted_at'"
  );
  if (!Number(refCol.c)) {
    await pool.query('ALTER TABLE payments ADD COLUMN reference_submitted_at DATETIME NULL');
  }
  const [[tzCol]] = await pool.query(
    "SELECT COUNT(*) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='parking_locations' AND COLUMN_NAME='timezone'"
  );
  if (!Number(tzCol.c)) {
    await pool.query("ALTER TABLE parking_locations ADD COLUMN timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata'");
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS parking_notices (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      admin_id BIGINT UNSIGNED NOT NULL,
      location_id BIGINT UNSIGNED,
      title VARCHAR(120) NOT NULL,
      message VARCHAR(1000) NOT NULL,
      is_published BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (admin_id) REFERENCES users(id),
      FOREIGN KEY (location_id) REFERENCES parking_locations(id)
    ) ENGINE=InnoDB
  `);
}

function mapBookingRow(r) {
  return {
    id: r.booking_code,
    booking_code: r.booking_code,
    location_id: String(r.location_id),
    place: r.place,
    address: r.address,
    city: r.city,
    slot: r.slot_code,
    vehicle_number: r.vehicle_number,
    date: r.date,
    start_time: r.start_time,
    end_time: r.end_time,
    starts_at: r.starts_at,
    ends_at: r.ends_at,
    hours: Number(r.hours),
    hourly_rate: Number(r.hourly_rate),
    amount: Number(r.total_amount),
    status: r.status,
    customer_id: r.customer_id,
    customer_name: r.customer_name,
    customer_email: r.customer_email,
    payment_provider: r.payment_provider || 'demo',
    payment_status: r.payment_status || 'pending',
    payment_reference: r.payment_reference || '',
    reference_submitted_at: r.reference_submitted_at || null,
    payment_method: r.payment_provider === 'upi_demo' ? 'UPI (Demo)' : inferMethodFromRef(r.payment_reference),
    is_demo_payment: true,
    created_at: r.created_at
  };
}

try {
  await ensureSchema();
  console.log(`MySQL connected (${DB_CONFIG.database} @ ${DB_CONFIG.host}:${DB_CONFIG.port})`);
} catch (e) {
  console.error('MySQL connection failed:', e.code || e.message);
  console.error('Make sure MySQL is running, parking-backend/setup.sql is executed, and parking-backend/.env has the right credentials.');
  await pool.end();
  process.exit(1);
}

createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    setCors(res);
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;
  const q = url.searchParams;
  let conn;

  try {
    // Health check (public)
    // Clear expired pending bookings before normal requests so slots stay accurate.
    if (['GET', 'POST', 'PATCH'].includes(req.method) && path.startsWith('/api/') && path !== '/api/health') {
      await expirePendingBookings();
    }

    if (req.method === 'GET' && path === '/api/health') {
      await pool.query('SELECT 1');
      return send(res, 200, {
        ok: true,
        database: 'connected',
        databaseName: DB_CONFIG.database,
        demoPaymentMode: true,
        smtpConfigured,
        serverTime: nowSqlString()
      });
    }

    // ---------- AUTH ----------
    if (req.method === 'POST' && path === '/api/auth/register') {
      const body = await readBody(req);
      const fullName = String(body.fullName || body.name || '').trim().slice(0, 120);
      const email = String(body.email || '').trim().toLowerCase().slice(0, 254);
      const password = String(body.password || '');
      const role = body.role === 'admin' ? 'admin' : 'customer';

      if (!fullName) throw httpError(400, 'Please enter your full name.');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError(400, 'Please enter a valid email address.');
      if (password.length < 6) throw httpError(400, 'Password must be at least 6 characters.');

      conn = await pool.getConnection();
      await conn.beginTransaction();
      const [existing] = await conn.query('SELECT id FROM users WHERE email=? LIMIT 1', [email]);
      if (existing.length) throw httpError(409, 'An account with this email already exists. Please sign in.');

      const passwordHash = hashPassword(password);
      const [result] = await conn.query(
        'INSERT INTO users (full_name, email, password_hash, role, is_active) VALUES (?, ?, ?, ?, TRUE)',
        [fullName, email, passwordHash, role]
      );
      const token = await createSession(conn, result.insertId);
      await conn.commit();

      return send(res, 201, {
        token,
        user: { id: result.insertId, name: fullName, email, role }
      });
    }

    if (req.method === 'POST' && path === '/api/auth/login') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const requestedRole = String(body.role || '').trim().toLowerCase();

      if (!email || !password) throw httpError(400, 'Please enter both email and password.');

      const [rows] = await pool.query(
        'SELECT id, full_name, email, password_hash, role, is_active FROM users WHERE email=? LIMIT 1',
        [email]
      );
      if (!rows.length) throw httpError(401, 'Invalid email or password.');

      const user = rows[0];
      if (!user.is_active) throw httpError(403, 'This account is inactive.');
      if (!verifyPassword(password, user.password_hash)) throw httpError(401, 'Invalid email or password.');
      if (requestedRole && requestedRole !== user.role) {
        throw httpError(403, `This account is registered as "${user.role}". Please switch to the ${user.role} tab.`);
      }

      const token = await createSession(pool, user.id);
      return send(res, 200, {
        token,
        user: { id: user.id, name: user.full_name, email: user.email, role: user.role }
      });
    }

    if (req.method === 'GET' && path === '/api/auth/me') {
      const user = await getAuthUser(req);
      if (!user) return send(res, 401, { message: 'Not signed in.' });
      return send(res, 200, { user: { id: user.id, name: user.full_name, email: user.email, role: user.role } });
    }

    if (req.method === 'POST' && path === '/api/auth/logout') {
      const header = req.headers.authorization || '';
      if (header.startsWith('Bearer ')) {
        const token = header.slice(7).trim();
        if (token) await pool.query('DELETE FROM user_sessions WHERE token=?', [token]);
      }
      return send(res, 200, { ok: true });
    }

    // Password reset: sends a 6-digit code to the user's email (Gmail SMTP)
    if (req.method === 'POST' && path === '/api/auth/forgot-password') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError(400, 'Please enter a valid email address.');

      // Clean expired codes
      const now = Date.now();
      for (const [k, v] of resetTokens.entries()) {
        if (v.expiresAt < now) resetTokens.delete(k);
      }

      const [rows] = await pool.query('SELECT id, full_name, role, is_active FROM users WHERE email=? LIMIT 1', [email]);
      const genericMessage = 'If an account exists for this email, a 6-digit reset code has been sent. Check your inbox and spam folder.';
      if (!rows.length || !rows[0].is_active) {
        return send(res, 200, { ok: true, sent: true, message: genericMessage });
      }

      if (!mailer) {
        throw httpError(503, 'Email sending is not configured on the server. Add Gmail SMTP details (SMTP_USER, SMTP_PASS) in parking-backend/.env and restart the server.');
      }

      const existing = resetTokens.get(email);
      if (existing && existing.lastSentAt && now - existing.lastSentAt < 30 * 1000) {
        throw httpError(429, 'Please wait 30 seconds before requesting another code.');
      }

      const code = String(randomInt(100000, 1000000));
      resetTokens.set(email, {
        userId: rows[0].id,
        email,
        codeHash: resetCodeHash(code, email),
        expiresAt: now + 10 * 60 * 1000,
        lastSentAt: now,
        attempts: 0
      });

      try {
        await mailer.sendMail({
          from: SMTP_CONFIG.from,
          to: email,
          subject: `Car Parking password reset code: ${code}`,
          text: `Hi ${rows[0].full_name || 'there'},\n\nYour Car Parking password reset code is ${code}.\nIt expires in 10 minutes.\n\nIf you did not ask for a password reset, ignore this email.`,
          html: resetMailHtml(rows[0].full_name, code)
        });
      } catch (mailErr) {
        resetTokens.delete(email);
        console.error('[MAIL ERROR]', mailErr.code || mailErr.message);
        throw httpError(502, 'Could not send the email. Check the Gmail SMTP settings in parking-backend/.env (use a Gmail App Password, not your normal password).');
      }

      return send(res, 200, {
        ok: true,
        sent: true,
        expiresInMinutes: 10,
        message: 'A 6-digit reset code has been sent to your email. Check your inbox and spam folder.'
      });
    }

    if (req.method === 'POST' && path === '/api/auth/reset-password') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const token = String(body.token || '').trim();
      const newPassword = String(body.newPassword || '');
      if (!token) throw httpError(400, 'Please enter the reset code.');
      if (!/^\d{6}$/.test(token)) throw httpError(400, 'Please enter the 6-digit reset code from your email.');
      if (newPassword.length < 6) throw httpError(400, 'New password must be at least 6 characters.');

      const entry = resetTokens.get(email);
      if (!entry || entry.expiresAt < Date.now()) {
        resetTokens.delete(email);
        throw httpError(400, 'Reset code is invalid or expired. Please request a new one.');
      }

      entry.attempts += 1;
      const expected = Buffer.from(entry.codeHash, 'hex');
      const actual = Buffer.from(resetCodeHash(token, email), 'hex');
      if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) {
        if (entry.attempts >= 5) resetTokens.delete(email);
        throw httpError(400, entry.attempts >= 5
          ? 'Too many wrong attempts. Please request a new code.'
          : 'Incorrect reset code. Please check the code in your email and try again.');
      }

      const passwordHash = hashPassword(newPassword);
      await pool.query('UPDATE users SET password_hash=? WHERE id=?', [passwordHash, entry.userId]);
      await pool.query('DELETE FROM user_sessions WHERE user_id=?', [entry.userId]);
      resetTokens.delete(email);
      return send(res, 200, { ok: true, message: 'Password updated in MySQL. You can now sign in.' });
    }

    // ---------- ADMIN STATS (admin protected) ----------
    if (req.method === 'GET' && path === '/api/stats') {
      await requireAdmin(req);
      const [[locStats]] = await pool.query(
        'SELECT COUNT(*) AS locations, COALESCE(AVG(price_per_hour), 0) AS avgPrice FROM parking_locations WHERE is_active=1'
      );
      const [[slotStats]] = await pool.query(
        `SELECT
           COUNT(*) AS totalSlots,
           COALESCE(SUM(CASE WHEN s.is_active=1 THEN 1 ELSE 0 END), 0) AS activeSlots
         FROM parking_slots s
         JOIN parking_locations p ON p.id = s.location_id
         WHERE p.is_active=1`
      );
      const [[bookStats]] = await pool.query(
        `SELECT
           COUNT(*) AS totalBookings,
           COALESCE(SUM(CASE WHEN status IN ('confirmed','pending_payment') THEN 1 ELSE 0 END), 0) AS activeBookings,
           COALESCE(SUM(CASE WHEN status='confirmed' THEN 1 ELSE 0 END), 0) AS confirmedBookings,
           COALESCE(SUM(CASE WHEN status='pending_payment' THEN 1 ELSE 0 END), 0) AS pendingBookings,
           COALESCE(SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END), 0) AS cancelledBookings,
           COALESCE(SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END), 0) AS completedBookings,
           (SELECT COALESCE(SUM(p.amount), 0) FROM payments p
              JOIN bookings b2 ON b2.id = p.booking_id
              WHERE p.status='paid' AND b2.status IN ('confirmed','completed')) AS demoRevenue
         FROM bookings`
      );
      const [[noticeStats]] = await pool.query(
        'SELECT COUNT(*) AS totalNotices, COALESCE(SUM(CASE WHEN is_published=1 THEN 1 ELSE 0 END), 0) AS activeNotices FROM parking_notices'
      );

      return send(res, 200, {
        locations: Number(locStats.locations),
        avgPrice: Number(locStats.avgPrice),
        totalSlots: Number(slotStats.totalSlots),
        activeSlots: Number(slotStats.activeSlots),
        totalBookings: Number(bookStats.totalBookings),
        activeBookings: Number(bookStats.activeBookings),
        confirmedBookings: Number(bookStats.confirmedBookings),
        pendingBookings: Number(bookStats.pendingBookings),
        cancelledBookings: Number(bookStats.cancelledBookings),
        completedBookings: Number(bookStats.completedBookings),
        demoRevenue: Number(bookStats.demoRevenue),
        totalNotices: Number(noticeStats.totalNotices),
        activeNotices: Number(noticeStats.activeNotices)
      });
    }

    // ---------- ADMIN UPI DETAILS ----------
    // Public: customer checkout shows the selected location's admin UPI ID and QR code.
    async function readUpiSettings(adminId) {
      const [rows] = await pool.query('SELECT upi_id, qr_image, updated_at FROM admin_upi_settings WHERE admin_id=? LIMIT 1', [adminId]);
      return rows.length
        ? { configured: Boolean(rows[0].upi_id), upi_id: rows[0].upi_id || '', qr_image: rows[0].qr_image || '', updated_at: rows[0].updated_at || null, demo: true }
        : { configured: false, upi_id: '', qr_image: '', updated_at: null, demo: true };
    }

    if (req.method === 'GET' && path === '/api/upi') {
      const locationId = q.get('locationId');
      let adminId;
      if (/^\d+$/.test(locationId || '')) {
        const [locs] = await pool.query('SELECT admin_id FROM parking_locations WHERE id=? AND is_active=1 LIMIT 1', [locationId]);
        if (!locs.length) throw httpError(404, 'Parking location not found.');
        adminId = locs[0].admin_id;
      }
      if (!adminId) {
        const admin = await demoUser(pool, 'admin');
        adminId = admin.id;
      }
      return send(res, 200, await readUpiSettings(adminId));
    }

    if (req.method === 'GET' && path === '/api/admin/upi') {
      const admin = await requireAdmin(req);
      return send(res, 200, await readUpiSettings(admin.id));
    }

    if (req.method === 'PUT' && path === '/api/admin/upi') {
      const admin = await requireAdmin(req);
      const body = await readBody(req);
      const upiId = sanitizeUpiId(body.upiId);
      if (!upiId) throw httpError(400, 'Please enter a valid UPI ID (for example name@bank).');
      const hasQrField = typeof body.qrImage === 'string';
      const qrImage = hasQrField ? sanitizeQrImage(body.qrImage) : null;
      if (hasQrField && body.qrImage.trim() && !qrImage) throw httpError(400, 'QR code must be an image file.');

      if (hasQrField) {
        await pool.query(
          `INSERT INTO admin_upi_settings (admin_id, upi_id, qr_image) VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE upi_id=VALUES(upi_id), qr_image=VALUES(qr_image)`,
          [admin.id, upiId, qrImage]
        );
      } else {
        await pool.query(
          `INSERT INTO admin_upi_settings (admin_id, upi_id) VALUES (?, ?)
           ON DUPLICATE KEY UPDATE upi_id=VALUES(upi_id)`,
          [admin.id, upiId]
        );
      }
      return send(res, 200, { ok: true, message: 'UPI details saved in MySQL.', ...(await readUpiSettings(admin.id)) });
    }

    // ---------- LOCATIONS ----------
    if (req.method === 'GET' && path === '/api/locations') {
      const dateParam = q.get('date');
      const timeParam = q.get('time');
      const hoursParam = q.get('hours');
      let range = null;
      if (dateParam && timeParam && hoursParam) {
        try {
          range = bookingRange(dateParam, timeParam, hoursParam);
        } catch {
          range = null;
        }
      }

      const [rows] = await pool.query(
        `SELECT
           p.id,
           p.name,
           p.address,
           p.city,
           p.price_per_hour AS price,
           p.parking_type AS kind,
           p.description,
           p.timezone,
           d.photo,
           d.features,
           (SELECT COUNT(*) FROM parking_slots s WHERE s.location_id=p.id AND s.is_active=1) AS slots,
           (SELECT COUNT(*) FROM parking_slots s WHERE s.location_id=p.id) AS totalSlots,
           (SELECT COUNT(*) FROM bookings b JOIN parking_slots s ON s.id=b.slot_id
            WHERE s.location_id=p.id AND b.status IN ('pending_payment','confirmed')) AS activeBookings
         FROM parking_locations p
         LEFT JOIN parking_location_details d ON d.location_id=p.id
         WHERE p.is_active=1
         ORDER BY p.id DESC`
      );

      let availMap = new Map();
      if (range) {
        const [availRows] = await pool.query(
          `SELECT s.location_id, COUNT(*) AS freeCount
           FROM parking_slots s
           JOIN parking_locations p ON p.id=s.location_id
           WHERE s.is_active=1 AND p.is_active=1
             AND NOT EXISTS (
               SELECT 1 FROM bookings b
               WHERE b.slot_id=s.id
                 AND b.status IN ('pending_payment','confirmed')
                 AND b.starts_at < ? AND b.ends_at > ?
             )
           GROUP BY s.location_id`,
          [range.end, range.start]
        );
        availMap = new Map(availRows.map(r => [String(r.location_id), Number(r.freeCount)]));
      }

      return send(res, 200, rows.map(x => ({
        id: String(x.id),
        name: x.name,
        address: x.address,
        city: x.city || 'Tirupur',
        price: Number(x.price),
        kind: x.kind || 'Covered parking',
        description: x.description || '',
        timezone: x.timezone || 'Asia/Kolkata',
        photo: x.photo || '',
        security: normalizeFeatures(x.features),
        slots: Number(x.slots),
        totalSlots: Number(x.totalSlots),
        activeBookings: Number(x.activeBookings),
        availableSlots: range ? (availMap.get(String(x.id)) || 0) : null
      })));
    }

    if (req.method === 'POST' && path === '/api/locations') {
      const admin = await requireAdmin(req);
      const x = await readBody(req);
      const name = String(x.name || '').trim().slice(0, 120);
      const address = String(x.address || '').trim().slice(0, 255);
      const city = String(x.city || '').trim().slice(0, 100) || 'Tirupur';
      const kind = String(x.kind || 'Covered parking').trim().slice(0, 60);
      const description = String(x.description || '').trim().slice(0, 500);
      const count = Number(x.slots);
      const price = Number(x.price);
      const photo = sanitizePhoto(x.photo);
      const features = normalizeFeatures(x.security);

      if (!name || !address || !Number.isInteger(count) || count < 1 || count > 200 || !Number.isFinite(price) || price < 0) {
        throw httpError(400, 'Check location name, address, slot count (1–200), and hourly price.');
      }

      conn = await pool.getConnection();
      await conn.beginTransaction();

      const [existing] = await conn.query(
        'SELECT id, is_active FROM parking_locations WHERE admin_id=? AND name=? LIMIT 1',
        [admin.id, name]
      );

      let locationId;
      if (existing.length && existing[0].is_active === 1) {
        throw httpError(409, `A parking location named "${name}" already exists.`);
      } else if (existing.length && existing[0].is_active === 0) {
        locationId = existing[0].id;
        await conn.query(
          'UPDATE parking_locations SET address=?, city=?, parking_type=?, price_per_hour=?, description=?, is_active=1 WHERE id=?',
          [address, city, kind, price, description, locationId]
        );
        await conn.query(
          `INSERT INTO parking_location_details (location_id, photo, features) VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE photo=VALUES(photo), features=VALUES(features)`,
          [locationId, photo, JSON.stringify(features)]
        );
      } else {
        const [result] = await conn.query(
          'INSERT INTO parking_locations (admin_id, name, address, city, parking_type, price_per_hour, description) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [admin.id, name, address, city, kind, price, description]
        );
        locationId = result.insertId;
        const slots = Array.from({ length: count }, (_, i) => [locationId, 'P' + String(i + 1).padStart(2, '0')]);
        await conn.query('INSERT INTO parking_slots (location_id, slot_code) VALUES ?', [slots]);
        await conn.query(
          'INSERT INTO parking_location_details (location_id, photo, features) VALUES (?, ?, ?)',
          [locationId, photo, JSON.stringify(features)]
        );
      }

      await conn.commit();
      return send(res, 201, { id: String(locationId), message: 'Location saved in MySQL.' });
    }

    if (req.method === 'PUT' && /^\/api\/locations\/\d+$/.test(path)) {
      await requireAdmin(req);
      const id = path.split('/').pop();
      const x = await readBody(req);
      const name = String(x.name || '').trim().slice(0, 120);
      const address = String(x.address || '').trim().slice(0, 255);
      const city = String(x.city || '').trim().slice(0, 100) || 'Tirupur';
      const kind = String(x.kind || 'Covered parking').trim().slice(0, 60);
      const description = String(x.description || '').trim().slice(0, 500);
      const price = Number(x.price);
      const features = normalizeFeatures(x.security);

      if (!name || !address || !Number.isFinite(price) || price < 0) {
        throw httpError(400, 'Please enter valid name, address, and hourly price.');
      }

      conn = await pool.getConnection();
      await conn.beginTransaction();
      const [rows] = await conn.query('SELECT id FROM parking_locations WHERE id=? AND is_active=1 LIMIT 1', [id]);
      if (!rows.length) throw httpError(404, 'Parking location not found.');

      await conn.query(
        'UPDATE parking_locations SET name=?, address=?, city=?, parking_type=?, price_per_hour=?, description=? WHERE id=?',
        [name, address, city, kind, price, description, id]
      );

      if (typeof x.photo === 'string') {
        const photo = sanitizePhoto(x.photo);
        await conn.query(
          `INSERT INTO parking_location_details (location_id, photo, features) VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE photo=VALUES(photo), features=VALUES(features)`,
          [id, photo, JSON.stringify(features)]
        );
      } else {
        await conn.query(
          `INSERT INTO parking_location_details (location_id, photo, features) VALUES (?, '', ?)
           ON DUPLICATE KEY UPDATE features=VALUES(features)`,
          [id, JSON.stringify(features)]
        );
      }

      await conn.commit();
      return send(res, 200, { ok: true, id: String(id), message: 'Location updated in MySQL.' });
    }

    if (req.method === 'DELETE' && /^\/api\/locations\/\d+$/.test(path)) {
      await requireAdmin(req);
      const id = path.split('/').pop();
      const [[activeCheck]] = await pool.query(
        `SELECT COUNT(*) AS cnt FROM bookings b
         JOIN parking_slots s ON s.id=b.slot_id
         WHERE s.location_id=? AND b.status IN ('pending_payment','confirmed') AND b.ends_at > NOW()`,
        [id]
      );
      await pool.query('UPDATE parking_locations SET is_active=0 WHERE id=?', [id]);
      return send(res, 200, {
        ok: true,
        hadActiveBookings: Number(activeCheck.cnt) > 0,
        activeBookingsCount: Number(activeCheck.cnt)
      });
    }

    // ---------- SLOTS MANAGEMENT (admin protected) ----------
    if (req.method === 'GET' && /^\/api\/locations\/\d+\/slots$/.test(path)) {
      await requireAdmin(req);
      const locationId = path.split('/')[3];
      const [locs] = await pool.query('SELECT id, name FROM parking_locations WHERE id=? AND is_active=1 LIMIT 1', [locationId]);
      if (!locs.length) throw httpError(404, 'Parking location not found.');

      const [rows] = await pool.query(
        `SELECT
           s.id,
           s.slot_code,
           s.is_active,
           (SELECT COUNT(*) FROM bookings b
            WHERE b.slot_id=s.id AND b.status IN ('pending_payment','confirmed')) AS active_bookings,
           (SELECT COUNT(*) FROM bookings b
            WHERE b.slot_id=s.id AND b.status IN ('pending_payment','confirmed')
              AND b.starts_at <= NOW() AND b.ends_at >= NOW()) AS occupied_now
         FROM parking_slots s
         WHERE s.location_id=?
         ORDER BY s.id ASC`,
        [locationId]
      );

      return send(res, 200, {
        locationId: String(locationId),
        locationName: locs[0].name,
        slots: rows.map(r => ({
          id: r.id,
          slot_code: r.slot_code,
          is_active: Boolean(r.is_active),
          active_bookings: Number(r.active_bookings),
          occupied_now: Number(r.occupied_now) > 0
        }))
      });
    }

    if (req.method === 'POST' && /^\/api\/locations\/\d+\/slots$/.test(path)) {
      await requireAdmin(req);
      const locationId = path.split('/')[3];
      const body = await readBody(req);
      const customCode = String(body.slotCode || '').trim().toUpperCase().slice(0, 24);
      const count = Math.min(Math.max(Number(body.count || 1), 1), 50);

      conn = await pool.getConnection();
      await conn.beginTransaction();
      const [locs] = await conn.query('SELECT id FROM parking_locations WHERE id=? AND is_active=1 LIMIT 1', [locationId]);
      if (!locs.length) throw httpError(404, 'Parking location not found.');

      if (customCode) {
        const [dup] = await conn.query('SELECT id FROM parking_slots WHERE location_id=? AND slot_code=? LIMIT 1', [locationId, customCode]);
        if (dup.length) throw httpError(409, `Slot ${customCode} already exists at this location.`);
        await conn.query('INSERT INTO parking_slots (location_id, slot_code, is_active) VALUES (?, ?, TRUE)', [locationId, customCode]);
        await conn.commit();
        return send(res, 201, { added: [customCode] });
      }

      const [existing] = await conn.query('SELECT slot_code FROM parking_slots WHERE location_id=?', [locationId]);
      let maxNum = 0;
      const used = new Set();
      for (const r of existing) {
        used.add(r.slot_code);
        const m = /^P(\d+)$/i.exec(r.slot_code);
        if (m) maxNum = Math.max(maxNum, Number(m[1]));
      }

      const added = [];
      let n = maxNum;
      while (added.length < count) {
        n += 1;
        const code = 'P' + String(n).padStart(2, '0');
        if (!used.has(code)) {
          used.add(code);
          added.push(code);
        }
      }
      await conn.query(
        'INSERT INTO parking_slots (location_id, slot_code, is_active) VALUES ?',
        [added.map(code => [locationId, code, 1])]
      );
      await conn.commit();
      return send(res, 201, { added });
    }

    if (req.method === 'PATCH' && /^\/api\/slots\/\d+$/.test(path)) {
      await requireAdmin(req);
      const slotId = path.split('/').pop();
      const body = await readBody(req);
      const isActive = body.is_active ? 1 : 0;

      const [rows] = await pool.query('SELECT id, slot_code FROM parking_slots WHERE id=? LIMIT 1', [slotId]);
      if (!rows.length) throw httpError(404, 'Slot not found.');

      await pool.query('UPDATE parking_slots SET is_active=? WHERE id=?', [isActive, slotId]);
      return send(res, 200, { ok: true, id: Number(slotId), slot_code: rows[0].slot_code, is_active: Boolean(isActive) });
    }

    // ---------- NOTICES (public read published; admin CRUD) ----------
    if (req.method === 'GET' && path === '/api/notices') {
      const includeAll = q.get('all') === '1';
      if (includeAll) await requireAdmin(req);
      const whereSql = includeAll ? '' : 'WHERE n.is_published = 1';
      const [rows] = await pool.query(
        `SELECT n.id, n.location_id, p.name AS location_name, n.title, n.message, n.is_published, n.created_at
         FROM parking_notices n
         LEFT JOIN parking_locations p ON p.id = n.location_id
         ${whereSql}
         ORDER BY n.id DESC
         LIMIT 50`
      );
      return send(res, 200, rows.map(r => ({
        id: r.id,
        location_id: r.location_id ? String(r.location_id) : null,
        location_name: r.location_name || 'All locations',
        title: r.title,
        message: r.message,
        is_published: Boolean(r.is_published),
        created_at: r.created_at
      })));
    }

    if (req.method === 'POST' && path === '/api/notices') {
      const admin = await requireAdmin(req);
      const body = await readBody(req);
      const title = String(body.title || '').trim().slice(0, 120);
      const message = String(body.message || '').trim().slice(0, 1000);
      const locationId = body.locationId && /^\d+$/.test(String(body.locationId)) ? Number(body.locationId) : null;
      const isPublished = body.isPublished === false ? 0 : 1;

      if (!title || !message) throw httpError(400, 'Please enter both notice title and message.');
      if (locationId) {
        const [locs] = await pool.query('SELECT id FROM parking_locations WHERE id=? AND is_active=1 LIMIT 1', [locationId]);
        if (!locs.length) throw httpError(404, 'Selected parking location not found.');
      }

      const [result] = await pool.query(
        'INSERT INTO parking_notices (admin_id, location_id, title, message, is_published) VALUES (?, ?, ?, ?, ?)',
        [admin.id, locationId, title, message, isPublished]
      );
      return send(res, 201, { id: result.insertId, message: 'Notice posted in MySQL.' });
    }

    if (req.method === 'PATCH' && /^\/api\/notices\/\d+$/.test(path)) {
      await requireAdmin(req);
      const id = path.split('/').pop();
      const body = await readBody(req);
      const isPublished = body.is_published ? 1 : 0;
      const [result] = await pool.query('UPDATE parking_notices SET is_published=? WHERE id=?', [isPublished, id]);
      if (!result.affectedRows) throw httpError(404, 'Notice not found.');
      return send(res, 200, { ok: true, id: Number(id), is_published: Boolean(isPublished) });
    }

    if (req.method === 'DELETE' && /^\/api\/notices\/\d+$/.test(path)) {
      await requireAdmin(req);
      const id = path.split('/').pop();
      const [result] = await pool.query('DELETE FROM parking_notices WHERE id=?', [id]);
      if (!result.affectedRows) throw httpError(404, 'Notice not found.');
      return send(res, 200, { ok: true });
    }

    // ---------- AVAILABILITY (public) ----------
    if (req.method === 'GET' && path === '/api/availability') {
      const { hours, start, end } = bookingRange(q.get('date'), q.get('time'), q.get('hours'));
      const locationId = q.get('locationId');
      if (!/^\d+$/.test(locationId || '')) throw httpError(400, 'Choose a valid location.');

      const [rows] = await pool.query(
        `SELECT
           s.id,
           s.slot_code,
           NOT EXISTS (
             SELECT 1 FROM bookings b
             WHERE b.slot_id = s.id
               AND b.status IN ('pending_payment','confirmed')
               AND b.starts_at < ? AND b.ends_at > ?
           ) AS is_available
         FROM parking_slots s
         JOIN parking_locations p ON p.id = s.location_id
         WHERE s.location_id = ? AND s.is_active = 1 AND p.is_active = 1
         ORDER BY s.id ASC`,
        [end, start, locationId]
      );

      const slots = rows.map(r => ({
        id: r.id,
        slot_code: r.slot_code,
        available: Boolean(r.is_available)
      }));

      return send(res, 200, {
        locationId: String(locationId),
        date: q.get('date'),
        time: q.get('time'),
        hours,
        start,
        end,
        totalActive: slots.length,
        availableCount: slots.filter(s => s.available).length,
        slots
      });
    }

    // ---------- BOOKINGS ----------
    if (req.method === 'GET' && path === '/api/bookings') {
      const status = q.get('status') || '';
      const search = (q.get('search') || '').trim();
      const mine = q.get('mine') === '1';

      const where = [];
      const params = [];

      if (mine) {
        const authUser = await getAuthUser(req);
        if (authUser) {
          where.push('b.customer_id = ?');
          params.push(authUser.id);
        } else if (String(req.headers.authorization || '').startsWith('Bearer ')) {
          throw httpError(401, 'Your session has expired. Please sign in again.');
        } else {
          const demo = await demoUser(pool, 'customer');
          where.push('b.customer_id = ?');
          params.push(demo.id);
        }
      } else {
        await requireAdmin(req);
      }

      if (status && ['pending_payment', 'confirmed', 'cancelled', 'completed', 'expired'].includes(status)) {
        where.push('b.status = ?');
        params.push(status);
      }

      if (search) {
        const like = `%${search}%`;
        where.push('(b.booking_code LIKE ? OR p.name LIKE ? OR s.slot_code LIKE ? OR b.vehicle_number LIKE ? OR u.full_name LIKE ?)');
        params.push(like, like, like, like, like);
      }

      const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

      const [rows] = await pool.query(
        `SELECT
           b.booking_code,
           b.customer_id,
           p.id AS location_id,
           p.name AS place,
           p.address,
           p.city,
           s.slot_code,
           b.vehicle_number,
           DATE_FORMAT(b.starts_at, '%Y-%m-%d') AS date,
           DATE_FORMAT(b.starts_at, '%H:%i') AS start_time,
           DATE_FORMAT(b.ends_at, '%H:%i') AS end_time,
           b.starts_at,
           b.ends_at,
           TIMESTAMPDIFF(HOUR, b.starts_at, b.ends_at) AS hours,
           b.hourly_rate,
           b.total_amount,
           b.status,
           u.full_name AS customer_name,
           u.email AS customer_email,
           pay.provider AS payment_provider,
           pay.status AS payment_status,
           pay.payment_reference,
           pay.reference_submitted_at,
           b.created_at
         FROM bookings b
         JOIN parking_slots s ON s.id = b.slot_id
         JOIN parking_locations p ON p.id = s.location_id
         JOIN users u ON u.id = b.customer_id
         LEFT JOIN payments pay ON pay.id = (
           SELECT p2.id FROM payments p2 WHERE p2.booking_id = b.id ORDER BY p2.id DESC LIMIT 1
         )
         ${whereSql}
         ORDER BY b.id DESC
         LIMIT 200`,
        params
      );

      return send(res, 200, rows.map(mapBookingRow));
    }

    if (req.method === 'POST' && path === '/api/bookings') {
      const x = await readBody(req);
      const { hours, start, end } = bookingRange(x.date, x.time, x.hours);
      const locationId = String(x.locationId || '');
      if (!/^\d+$/.test(locationId)) throw httpError(400, 'Please choose a valid parking location.');

      const rawSlot = String(x.slotCode || x.slot || '').trim().toUpperCase();
      if (!rawSlot) throw httpError(400, 'Please choose a parking slot.');
      const slotCode = /^\d+$/.test(rawSlot) ? 'P' + rawSlot.padStart(2, '0') : rawSlot;
      const vehicleNumber = sanitizeVehicleNumber(x.vehicleNumber);

      conn = await pool.getConnection();
      await conn.beginTransaction();

      const [slots] = await conn.query(
        `SELECT s.id, s.slot_code, p.name AS place, p.price_per_hour
         FROM parking_slots s
         JOIN parking_locations p ON p.id = s.location_id
         WHERE s.location_id = ? AND s.slot_code = ? AND s.is_active = 1 AND p.is_active = 1
         FOR UPDATE`,
        [locationId, slotCode]
      );
      if (!slots.length) throw httpError(404, `Slot ${slotCode} was not found or is currently unavailable.`);

      const [occupied] = await conn.query(
        `SELECT id FROM bookings
         WHERE slot_id = ? AND status IN ('pending_payment','confirmed')
           AND starts_at < ? AND ends_at > ?
         LIMIT 1`,
        [slots[0].id, end, start]
      );
      if (occupied.length) throw httpError(409, `Slot ${slotCode} is already booked for this time. Please choose another slot.`);

      const authUser = await getAuthUser(req, conn);
      if (!authUser && String(req.headers.authorization || '').startsWith('Bearer ')) {
        throw httpError(401, 'Your session has expired. Please sign in again.');
      }
      const customer = authUser ? authUser : await demoUser(conn, 'customer');

      const shortId = randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase();
      const bookingCode = `CP-${shortId}`;
      const hourlyRate = Number(slots[0].price_per_hour);
      const totalAmount = Number((hourlyRate * hours).toFixed(2));

      // Every new booking starts as PENDING. Payment is never marked paid here.
      // The admin confirms the payment after checking the customer's UPI reference.
      const [bookingResult] = await conn.query(
        `INSERT INTO bookings (
           booking_code, customer_id, slot_id, vehicle_number, starts_at, ends_at,
           hourly_rate, total_amount, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment')`,
        [bookingCode, customer.id, slots[0].id, vehicleNumber, start, end, hourlyRate, totalAmount]
      );

      await conn.query(
        `INSERT INTO payments (booking_id, provider, payment_reference, amount, currency, status)
         VALUES (?, 'upi_demo', NULL, ?, 'INR', 'pending')`,
        [bookingResult.insertId, totalAmount]
      );

      await conn.commit();
      return send(res, 201, {
        id: bookingCode,
        booking_code: bookingCode,
        location_id: String(locationId),
        place: slots[0].place,
        slot: slots[0].slot_code,
        vehicle_number: vehicleNumber,
        date: x.date,
        start_time: x.time,
        end_time: end.slice(11, 16),
        hours,
        hourly_rate: hourlyRate,
        amount: totalAmount,
        status: 'pending_payment',
        payment_method: 'UPI (Demo)',
        payment_status: 'pending',
        payment_reference: '',
        is_demo_payment: true
      });
    }

    // Customer enters a UPI reference / UTR number after paying.
    // This only saves the reference. Payment stays PENDING until an admin confirms it.
    if (req.method === 'POST' && /^\/api\/bookings\/[A-Za-z0-9-]+\/payment-reference$/.test(path)) {
      const code = path.split('/')[3];
      const body = await readBody(req);
      const reference = sanitizePaymentReference(body.reference);
      if (reference.length < 6) {
        throw httpError(400, 'Please enter a valid UPI reference / UTR number (at least 6 letters or digits).');
      }

      conn = await pool.getConnection();
      await conn.beginTransaction();
      const [rows] = await conn.query(
        'SELECT id, booking_code, customer_id, total_amount, status FROM bookings WHERE booking_code=? FOR UPDATE',
        [code]
      );
      if (!rows.length) throw httpError(404, 'Booking not found.');
      const b = rows[0];

      const authUser = await getAuthUser(req, conn);
      if (!authUser && String(req.headers.authorization || '').startsWith('Bearer ')) {
        throw httpError(401, 'Your session has expired. Please sign in again.');
      }
      const demo = await demoUser(conn, 'customer');
      const allowed = (authUser && (authUser.role === 'admin' || authUser.id === b.customer_id)) || (!authUser && b.customer_id === demo.id);
      if (!allowed) throw httpError(403, 'You are not allowed to update this booking.');

      if (b.status !== 'pending_payment') {
        throw httpError(400, `Payment reference cannot be added for booking with status "${b.status}".`);
      }

      const [dup] = await conn.query(
        'SELECT p.id FROM payments p JOIN bookings b2 ON b2.id=p.booking_id WHERE p.payment_reference=? AND b2.id<>? LIMIT 1',
        [reference, b.id]
      );
      if (dup.length) throw httpError(409, 'This payment reference is already used for another booking. Please check and try again.');

      const [payRows] = await conn.query(
        'SELECT id, status FROM payments WHERE booking_id=? ORDER BY id DESC LIMIT 1 FOR UPDATE',
        [b.id]
      );
      if (payRows.length && payRows[0].status === 'paid') {
        throw httpError(400, 'This booking payment is already confirmed.');
      }
      if (payRows.length) {
        await conn.query(
          "UPDATE payments SET provider='upi_demo', payment_reference=?, amount=?, currency='INR', status='pending', reference_submitted_at=NOW(), paid_at=NULL WHERE id=?",
          [reference, b.total_amount, payRows[0].id]
        );
      } else {
        await conn.query(
          `INSERT INTO payments (booking_id, provider, payment_reference, amount, currency, status, reference_submitted_at)
           VALUES (?, 'upi_demo', ?, ?, 'INR', 'pending', NOW())`,
          [b.id, reference, b.total_amount]
        )
      }
      await conn.commit();

      return send(res, 200, {
        ok: true,
        id: b.booking_code,
        status: 'pending_payment',
        payment_status: 'pending',
        payment_reference: reference,
        payment_method: 'UPI (Demo)',
        is_demo_payment: true,
        message: 'Reference saved. Payment is still PENDING until the admin confirms it.'
      });
    }

    if (req.method === 'POST' && /^\/api\/bookings\/[A-Za-z0-9-]+\/cancel$/.test(path)) {
      const code = path.split('/')[3];
      conn = await pool.getConnection();
      await conn.beginTransaction();
      const [rows] = await conn.query(
        'SELECT id, booking_code, customer_id, status FROM bookings WHERE booking_code=? FOR UPDATE',
        [code]
      );
      if (!rows.length) throw httpError(404, 'Booking not found.');
      const b = rows[0];

      const authUser = await getAuthUser(req, conn);
      if (!authUser && String(req.headers.authorization || '').startsWith('Bearer ')) {
        throw httpError(401, 'Your session has expired. Please sign in again.');
      }
      const demo = await demoUser(conn, 'customer');
      const allowed = (authUser && (authUser.role === 'admin' || authUser.id === b.customer_id)) || (!authUser && b.customer_id === demo.id);
      if (!allowed) throw httpError(403, 'You are not allowed to cancel this booking.');

      if (b.status === 'cancelled') throw httpError(400, 'Booking is already cancelled.');
      if (b.status === 'completed') throw httpError(400, 'Completed bookings cannot be cancelled.');
      if (b.status === 'expired') throw httpError(400, 'Expired bookings cannot be cancelled.');

      await conn.query("UPDATE bookings SET status='cancelled' WHERE id=?", [b.id]);
      await conn.query("UPDATE payments SET status='refunded' WHERE booking_id=? AND status='paid'", [b.id]);
      await conn.commit();

      return send(res, 200, { ok: true, id: b.booking_code, status: 'cancelled' });
    }

    if (req.method === 'PATCH' && /^\/api\/bookings\/[A-Za-z0-9-]+\/status$/.test(path)) {
      await requireAdmin(req);
      const code = path.split('/')[3];
      const body = await readBody(req);
      const nextStatus = String(body.status || '');
      if (!['pending_payment', 'confirmed', 'cancelled', 'completed'].includes(nextStatus)) {
        throw httpError(400, 'Invalid booking status.');
      }

      conn = await pool.getConnection();
      await conn.beginTransaction();
      const [rows] = await conn.query(
        'SELECT id, booking_code, total_amount, status FROM bookings WHERE booking_code=? FOR UPDATE',
        [code]
      );
      if (!rows.length) throw httpError(404, 'Booking not found.');
      const b = rows[0];

      if (nextStatus === 'pending_payment') {
        throw httpError(400, 'Booking status cannot be changed back to pending payment.');
      }
      if (['cancelled', 'expired', 'completed'].includes(b.status)) {
        throw httpError(400, `Bookings with status "${b.status}" cannot be changed.`);
      }
      if (nextStatus === 'completed' && b.status !== 'confirmed') {
        throw httpError(400, 'Only confirmed bookings can be completed.');
      }
      if (nextStatus === 'confirmed' && !['pending_payment', 'confirmed'].includes(b.status)) {
        throw httpError(400, `Bookings with status "${b.status}" cannot be confirmed.`);
      }

      let paymentRef = '';
      if (nextStatus === 'confirmed') {
        // Admin can confirm the payment only after the customer has submitted a UPI reference.
        const [latest] = await conn.query(
          'SELECT id, payment_reference, status FROM payments WHERE booking_id=? ORDER BY id DESC LIMIT 1 FOR UPDATE',
          [b.id]
        );
        if (!latest.length || !String(latest[0].payment_reference || '').trim()) {
          throw httpError(400, 'Customer has not submitted a UPI reference yet. Payment cannot be confirmed without a reference.');
        }
        paymentRef = String(latest[0].payment_reference).trim();
      }

      await conn.query('UPDATE bookings SET status=? WHERE id=?', [nextStatus, b.id]);
      if (nextStatus === 'cancelled') {
        await conn.query("UPDATE payments SET status='refunded' WHERE booking_id=? AND status='paid'", [b.id]);
        await conn.query("UPDATE payments SET status='failed' WHERE booking_id=? AND status='pending'", [b.id]);
      } else if (nextStatus === 'confirmed') {
        // Mark the payment paid (DEMO) using the customer's submitted reference.
        const [paidRows] = await conn.query("SELECT id FROM payments WHERE booking_id=? AND status='paid' LIMIT 1", [b.id]);
        if (!paidRows.length) {
          const [latest] = await conn.query('SELECT id FROM payments WHERE booking_id=? ORDER BY id DESC LIMIT 1 FOR UPDATE', [b.id]);
          await conn.query(
            "UPDATE payments SET provider='upi_demo', payment_reference=?, amount=?, currency='INR', status='paid', paid_at=NOW() WHERE id=?",
            [paymentRef, b.total_amount, latest[0].id]
          );
        }
      }
      await conn.commit();

      return send(res, 200, { ok: true, id: b.booking_code, status: nextStatus });
    }

    return send(res, 404, { message: 'API route not found.' });
  } catch (e) {
    if (conn) {
      try { await conn.rollback(); } catch { /* ignore */ }
    }
    const status = e.status || (e.code === 'ER_DUP_ENTRY' ? 409 : 400);
    const msg = e.status
      ? e.message
      : e.code === 'ER_DUP_ENTRY'
        ? 'That record already exists in MySQL.'
        : e.code
          ? `Database error (${e.code}). Please check MySQL tables and .env config.`
          : e.message || 'Request failed.';
    if (!e.status) console.error('[API ERROR]', req.method, path, e.code || e.message);
    return send(res, status, { message: msg });
  } finally {
    if (conn) conn.release();
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`Parking API running at http://127.0.0.1:${PORT}`);
});

// Background sweep: expire unpaid pending bookings every minute, even without requests.
setInterval(() => {
  expirePendingBookings().catch(e => console.error('[EXPIRE ERROR]', e.code || e.message));
}, 60 * 1000).unref();
