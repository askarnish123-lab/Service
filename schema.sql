-- Jyothi Infotech Service & Inventory App — Cloudflare D1 Schema
-- Run once: wrangler d1 execute jyothi-service-db --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS staff (
  uid TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT DEFAULT '',
  role TEXT NOT NULL DEFAULT 'Engineer', -- 'CEO', 'Admin', 'Engineer', 'Front Desk'
  specialization TEXT DEFAULT '',
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY, -- e.g. JI-2026-101
  status TEXT NOT NULL DEFAULT 'pending_estimation',
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  customer_address TEXT DEFAULT '',
  product_type TEXT NOT NULL, -- Laptop, Desktop, Monitor, CPU, Camera, Printer
  model TEXT DEFAULT '',
  serial_number TEXT NOT NULL,
  problem TEXT NOT NULL,
  product_photo TEXT DEFAULT '', -- R2 URL (/api/photos/...) or compressed data URL fallback
  serial_photo TEXT DEFAULT '',
  estimation_json TEXT DEFAULT '{}', -- { serviceCharge, estimatedParts, notes, approved, approvedAt, declinedReason }
  assigned_engineer_id TEXT DEFAULT '',
  assigned_engineer_name TEXT DEFAULT '',
  parts_used_json TEXT DEFAULT '[]', -- [{ itemId, name, sku, qty, unitPrice, usedAt, usedBy }]
  dispatch_json TEXT DEFAULT '{}',   -- { mode, trackingNo, dispatchedAt, dispatchedBy, notes }
  payment_json TEXT DEFAULT '{}',    -- { method, discount, received, verifiedById, verifiedByName, verifiedAt }
  created_by_uid TEXT DEFAULT '',
  created_by_name TEXT DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS inventory (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sku TEXT NOT NULL,
  category TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  stock INTEGER NOT NULL DEFAULT 0,
  min_stock INTEGER NOT NULL DEFAULT 3,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_logs (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item_name TEXT NOT NULL,
  sku TEXT DEFAULT '',
  qty INTEGER NOT NULL DEFAULT 1,
  unit_price REAL NOT NULL DEFAULT 0,
  used_by_uid TEXT DEFAULT '',
  used_by_name TEXT DEFAULT '',
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  target_uid TEXT NOT NULL DEFAULT 'all', -- 'all' or specific staff uid
  ticket_id TEXT DEFAULT '',
  sender_uid TEXT DEFAULT '',
  sender_name TEXT DEFAULT '',
  type TEXT DEFAULT 'info',
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_usage (
  id TEXT PRIMARY KEY,
  pool TEXT NOT NULL DEFAULT 'shared',
  uid TEXT DEFAULT '',
  user_name TEXT DEFAULT '',
  user_role TEXT DEFAULT '',
  model TEXT NOT NULL DEFAULT 'gemini-2.5-flash',
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok',
  ist_date TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tickets_created ON tickets(created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_logs(created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_notif_created ON notifications(created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage(created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_ist_date ON ai_usage(ist_date);
