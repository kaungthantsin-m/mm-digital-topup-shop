'use strict';
// The whole data model: one SQLite file. Types: 'topup' (lands in a game account), 'giftcard' (a code), 'wallet'
// (a wallet top-up). Each catalogue line belongs to one of three suppliers, S1/S2/S3 (fakes in this demo).
const Database = require('better-sqlite3');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS categories (          -- a catalogue line: one game / one card brand at one supplier
  id INTEGER PRIMARY KEY, supplier TEXT NOT NULL, type TEXT NOT NULL, name TEXT NOT NULL, region TEXT, note TEXT,
  fields TEXT NOT NULL DEFAULT '[]',              -- what the buyer must type: [{key,label,required,secret}]
  margin REAL, active INTEGER NOT NULL DEFAULT 1, synced_at TEXT);
CREATE TABLE IF NOT EXISTS products (            -- a pack of a line, priced in USD by its supplier
  id INTEGER PRIMARY KEY, category_id INTEGER NOT NULL REFERENCES categories(id), sup_product TEXT NOT NULL,
  name TEXT NOT NULL, price_usd REAL NOT NULL, variable INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS twins (               -- the same pack at another supplier: 'ai' = proposed, 'on' = staff confirmed, 'off' = no
  product_id INTEGER NOT NULL, twin_id INTEGER NOT NULL, state TEXT NOT NULL, note TEXT, at TEXT,
  PRIMARY KEY (product_id, twin_id));
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, login TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'customer',
  balance_mmk INTEGER NOT NULL DEFAULT 0 CHECK (balance_mmk >= 0), sales_mmk INTEGER NOT NULL DEFAULT 0,
  agent_margin REAL, ref_code TEXT UNIQUE, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at TEXT NOT NULL); -- id = sha256(cookie)
CREATE TABLE IF NOT EXISTS wallet (              -- the ledger: the sum of a user's rows IS their balance
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, amount_mmk INTEGER NOT NULL,
  balance_mmk INTEGER NOT NULL, order_id TEXT, note TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS wallet_once ON wallet(order_id, kind) WHERE kind IN ('topup', 'purchase', 'reward');
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,                            -- also the gateway's orderId; its link token is derived, never stored
  status TEXT NOT NULL, type TEXT NOT NULL, user_id INTEGER, pay_method TEXT NOT NULL DEFAULT 'mmqr',
  product_id INTEGER NOT NULL, route_id INTEGER,  -- route_id = the twin pack bought instead (NULL = the listed one)
  product_name TEXT NOT NULL, quantity REAL NOT NULL DEFAULT 1,
  fields TEXT NOT NULL DEFAULT '{}', secret TEXT, -- secret = sealed JSON of secret fields, wiped when the order ends
  price_mmk INTEGER NOT NULL, fee_mmk INTEGER NOT NULL DEFAULT 0, ref_user_id INTEGER, ref_off_mmk INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL, rate REAL NOT NULL, qr TEXT,
  paid_mmk INTEGER, refunded_mmk INTEGER NOT NULL DEFAULT 0, pay_ref TEXT, pay_closed INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 0,             -- supplier purchases started: part of the idempotency key
  sup_order_id TEXT, fail_reason TEXT, delivery TEXT,  -- delivery = sealed JSON {codes}
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, paid_at TEXT, done_at TEXT);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, order_id TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT);
CREATE TABLE IF NOT EXISTS referrals (            -- one reward per friend, ever
  friend_id INTEGER PRIMARY KEY, inviter_id INTEGER NOT NULL, order_id TEXT NOT NULL, state TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS security_log (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, login TEXT, ip TEXT, note TEXT);
`;

// Demo settings (made-up numbers): selling rate, rounding, margins, the MMQR fee, agent levels, the referral offer.
const DEFAULTS = {
  usdt_rate_mmk: '4500', round: '100', margin_default: '8', min_profit_mmk: '100', mmqr_fee_pct: '0.5',
  order_ttl_min: '20', agent_margin_default: '4', agent_tier2_sales: '750000', agent_tier2_margin: '3',
  invite_min_mmk: '5000', invite_off_mmk: '500', invite_reward_mmk: '800', invite_month_max: '5',
};

function open(file = ':memory:') {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  const put = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULTS)) put.run(k, v);
  return db;
}

// Settings as the pricing code reads them.
const settings = (db) => ({
  get: (k) => db.prepare('SELECT value FROM settings WHERE key = ?').pluck().get(k) ?? '',
  num: (k) => Number(db.prepare('SELECT value FROM settings WHERE key = ?').pluck().get(k) ?? 0),
  set: (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(k, String(v)),
});

const now = (ms = Date.now()) => new Date(ms).toISOString();

module.exports = { open, settings, now, SCHEMA };
