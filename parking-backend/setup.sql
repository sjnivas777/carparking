-- Car Parking Management System - MySQL Setup Script
-- Safe to re-run: uses CREATE TABLE IF NOT EXISTS and INSERT IGNORE.
-- Default DB: car_parking_full

CREATE DATABASE IF NOT EXISTS car_parking_full
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE car_parking_full;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  full_name VARCHAR(120) NOT NULL,
  email VARCHAR(254) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NULL,
  role ENUM('customer','admin') NOT NULL DEFAULT 'customer',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS user_sessions (
  token VARCHAR(128) PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  expires_at DATETIME NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY ix_session_user (user_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS parking_locations (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  admin_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(120) NOT NULL,
  address VARCHAR(255) NOT NULL,
  city VARCHAR(100) NOT NULL DEFAULT 'Tirupur',
  parking_type VARCHAR(60) NOT NULL DEFAULT 'Covered parking',
  price_per_hour DECIMAL(10,2) NOT NULL,
  description VARCHAR(500),
  photo_url VARCHAR(500),
  timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_admin_location (admin_id, name),
  FOREIGN KEY (admin_id) REFERENCES users(id),
  CHECK (price_per_hour >= 0)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS parking_location_details (
  location_id BIGINT UNSIGNED PRIMARY KEY,
  photo MEDIUMTEXT,
  features JSON,
  FOREIGN KEY (location_id) REFERENCES parking_locations(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS parking_slots (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  location_id BIGINT UNSIGNED NOT NULL,
  slot_code VARCHAR(24) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE KEY uq_location_slot (location_id, slot_code),
  FOREIGN KEY (location_id) REFERENCES parking_locations(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS bookings (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  booking_code VARCHAR(32) NOT NULL UNIQUE,
  customer_id BIGINT UNSIGNED NOT NULL,
  slot_id BIGINT UNSIGNED NOT NULL,
  vehicle_number VARCHAR(30) NOT NULL,
  starts_at DATETIME NOT NULL,
  ends_at DATETIME NOT NULL,
  hourly_rate DECIMAL(10,2) NOT NULL,
  total_amount DECIMAL(10,2) NOT NULL,
  status ENUM('pending_payment','confirmed','cancelled','completed','expired') NOT NULL DEFAULT 'pending_payment',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY ix_slot_time (slot_id, starts_at, ends_at),
  FOREIGN KEY (customer_id) REFERENCES users(id),
  FOREIGN KEY (slot_id) REFERENCES parking_slots(id),
  CHECK (ends_at > starts_at),
  CHECK (hourly_rate >= 0 AND total_amount >= 0)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS payments (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  booking_id BIGINT UNSIGNED NOT NULL,
  provider VARCHAR(40) NOT NULL,
  payment_reference VARCHAR(120),
  amount DECIMAL(10,2) NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  status ENUM('pending','paid','failed','refunded') NOT NULL DEFAULT 'pending',
  paid_at DATETIME,
  reference_submitted_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_provider_reference (provider, payment_reference),
  FOREIGN KEY (booking_id) REFERENCES bookings(id),
  CHECK (amount >= 0)
) ENGINE=InnoDB;

-- Admin UPI payment details (UPI ID + uploaded QR code image, stored as data URL)
CREATE TABLE IF NOT EXISTS admin_upi_settings (
  admin_id BIGINT UNSIGNED PRIMARY KEY,
  upi_id VARCHAR(120) NOT NULL,
  qr_image MEDIUMTEXT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (admin_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- Safe upgrades for databases created by the older version of this script
SET @has_ref_col = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payments' AND COLUMN_NAME = 'reference_submitted_at'
);
SET @ddl = IF(@has_ref_col = 0, 'ALTER TABLE payments ADD COLUMN reference_submitted_at DATETIME NULL', 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @has_tz_col = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'parking_locations' AND COLUMN_NAME = 'timezone'
);
SET @ddl = IF(@has_tz_col = 0, "ALTER TABLE parking_locations ADD COLUMN timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata'", 'SELECT 1');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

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
) ENGINE=InnoDB;

-- =====================================================================
-- DEMO ACCOUNTS (For local project testing only - change in production)
-- Admin    : admin@example.com    / admin123
-- Customer : customer@example.com / customer123
-- =====================================================================
INSERT INTO users (full_name, email, password_hash, role, is_active) VALUES
  (
    'Admin Manager',
    'admin@example.com',
    'scrypt:carparking_demo_admin_salt:cf95757e0fc386c97a39a65ac133749f796fbeb5454f80b862fde95850c60ba628b94b3ce51eaebff155b625040e78a4a1d9006f1096c8bf048eab417a47d499',
    'admin',
    TRUE
  ),
  (
    'Demo Customer',
    'customer@example.com',
    'scrypt:carparking_demo_customer_salt:dd7444aeb0700e9641328db3ba7f17d4215228bb5a96198f858376dd8a202920d232101c3df0fc060f944444d25612186f8c680a833559fbb9544a27157e105e',
    'customer',
    TRUE
  )
ON DUPLICATE KEY UPDATE
  password_hash = COALESCE(NULLIF(users.password_hash, ''), VALUES(password_hash)),
  is_active = TRUE;

-- Sample parking locations
INSERT IGNORE INTO parking_locations (admin_id, name, address, city, parking_type, price_per_hour, description)
SELECT id, 'City Parking', 'Main Road', 'Tirupur', 'Covered parking', 30.00,
       'Close to city shops and main junction. Easy entry and exit.'
FROM users WHERE email = 'admin@example.com';

INSERT IGNORE INTO parking_locations (admin_id, name, address, city, parking_type, price_per_hour, description)
SELECT id, 'Bus Stand Parking', 'Bus Stand Road', 'Tirupur', 'Open-air parking', 20.00,
       'Convenient parking near the central bus stand.'
FROM users WHERE email = 'admin@example.com';

INSERT IGNORE INTO parking_locations (admin_id, name, address, city, parking_type, price_per_hour, description)
SELECT id, 'Mall Parking', 'Shopping Mall, Avinashi Road', 'Tirupur', 'Multi-level garage', 50.00,
       'Spacious multi-level covered parking inside the mall complex.'
FROM users WHERE email = 'admin@example.com';

-- Sample location security features
INSERT IGNORE INTO parking_location_details (location_id, photo, features)
SELECT id, '', JSON_ARRAY('CCTV', 'Gated access', 'Well lit')
FROM parking_locations WHERE name = 'City Parking';

INSERT IGNORE INTO parking_location_details (location_id, photo, features)
SELECT id, '', JSON_ARRAY('Well lit', 'Security guard')
FROM parking_locations WHERE name = 'Bus Stand Parking';

INSERT IGNORE INTO parking_location_details (location_id, photo, features)
SELECT id, '', JSON_ARRAY('CCTV', 'Security guard', 'Gated access', 'Well lit')
FROM parking_locations WHERE name = 'Mall Parking';

-- Sample slots (P01 to P06 for each sample location)
INSERT IGNORE INTO parking_slots (location_id, slot_code)
SELECT p.id, s.code
FROM parking_locations p
JOIN users u ON u.id = p.admin_id
CROSS JOIN (
  SELECT 'P01' AS code UNION ALL
  SELECT 'P02' UNION ALL
  SELECT 'P03' UNION ALL
  SELECT 'P04' UNION ALL
  SELECT 'P05' UNION ALL
  SELECT 'P06'
) s
WHERE u.email = 'admin@example.com'
  AND p.name IN ('City Parking', 'Bus Stand Parking', 'Mall Parking');

-- Sample admin UPI settings (demo UPI ID only; admin uploads the QR image from the dashboard)
INSERT IGNORE INTO admin_upi_settings (admin_id, upi_id)
SELECT id, 'carparking.demo@upi' FROM users WHERE email = 'admin@example.com';

-- Sample confirmed booking & demo payment (already paid)
INSERT IGNORE INTO bookings (
  booking_code, customer_id, slot_id, vehicle_number, starts_at, ends_at,
  hourly_rate, total_amount, status
)
SELECT
  'DEMO-001',
  u.id,
  s.id,
  'TN39AB1234',
  DATE_FORMAT(DATE_ADD(NOW(), INTERVAL 1 DAY), '%Y-%m-%d 10:00:00'),
  DATE_FORMAT(DATE_ADD(NOW(), INTERVAL 1 DAY), '%Y-%m-%d 12:00:00'),
  30.00,
  60.00,
  'confirmed'
FROM users u
JOIN parking_locations p ON p.name = 'City Parking'
JOIN users a ON a.id = p.admin_id AND a.email = 'admin@example.com'
JOIN parking_slots s ON s.location_id = p.id AND s.slot_code = 'P01'
WHERE u.email = 'customer@example.com';

INSERT IGNORE INTO payments (booking_id, provider, payment_reference, amount, currency, status, paid_at)
SELECT id, 'demo', 'DEMO-UPI-001', total_amount, 'INR', 'paid', NOW()
FROM bookings
WHERE booking_code = 'DEMO-001';

-- Sample pending booking with a customer-entered UPI reference (payment NOT paid until admin confirms)
INSERT IGNORE INTO bookings (
  booking_code, customer_id, slot_id, vehicle_number, starts_at, ends_at,
  hourly_rate, total_amount, status
)
SELECT
  'DEMO-002',
  u.id,
  s.id,
  'TN39XY5678',
  DATE_FORMAT(DATE_ADD(NOW(), INTERVAL 2 DAY), '%Y-%m-%d 14:00:00'),
  DATE_FORMAT(DATE_ADD(NOW(), INTERVAL 2 DAY), '%Y-%m-%d 16:00:00'),
  20.00,
  40.00,
  'pending_payment'
FROM users u
JOIN parking_locations p ON p.name = 'Bus Stand Parking'
JOIN users a ON a.id = p.admin_id AND a.email = 'admin@example.com'
JOIN parking_slots s ON s.location_id = p.id AND s.slot_code = 'P02'
WHERE u.email = 'customer@example.com';

INSERT IGNORE INTO payments (booking_id, provider, payment_reference, amount, currency, status, reference_submitted_at)
SELECT id, 'upi_demo', 'DEMO-UTR-002', total_amount, 'INR', 'pending', NOW()
FROM bookings
WHERE booking_code = 'DEMO-002';

-- Sample parking notices (idempotent)
INSERT INTO parking_notices (admin_id, location_id, title, message, is_published)
SELECT a.id, p.id, '24/7 CCTV Monitoring Active', 'All covered parking bays at City Parking are monitored by CCTV. Please lock your vehicle before leaving.', TRUE
FROM users a
JOIN parking_locations p ON p.name = 'City Parking' AND p.admin_id = a.id
WHERE a.email = 'admin@example.com'
  AND NOT EXISTS (SELECT 1 FROM parking_notices WHERE title = '24/7 CCTV Monitoring Active');

INSERT INTO parking_notices (admin_id, location_id, title, message, is_published)
SELECT a.id, NULL, 'Weekend Parking Reminder', 'Weekend slots fill quickly near Mall Parking. Book your preferred slot in advance to guarantee entry.', TRUE
FROM users a
WHERE a.email = 'admin@example.com'
  AND NOT EXISTS (SELECT 1 FROM parking_notices WHERE title = 'Weekend Parking Reminder');

-- Quick verification output
SELECT id, name, address, city, parking_type, price_per_hour, is_active FROM parking_locations;
SELECT COUNT(*) AS total_slots FROM parking_slots;
SELECT booking_code, vehicle_number, starts_at, ends_at, total_amount, status FROM bookings;
SELECT b.booking_code, p.provider, p.payment_reference, p.amount, p.status, p.reference_submitted_at
FROM payments p JOIN bookings b ON b.id = p.booking_id;
SELECT u.email, s.upi_id, (s.qr_image IS NOT NULL AND s.qr_image <> '') AS has_qr FROM admin_upi_settings s JOIN users u ON u.id = s.admin_id;
SELECT id, title, is_published FROM parking_notices;
