'use strict';
// Accounts are optional: they exist for the wallet, agent prices and referrals; a guest buys without one.
// A password, a cookie value or a password hash never leaves this file: sessions are stored as sha256(cookie value).
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { now } = require('./db');
const { ShopError } = require('./errors');
const { safeEqual } = require('./crypto');

const scrypt = promisify(crypto.scrypt);
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const hash = async (password, salt = crypto.randomBytes(16)) => `${salt.toString('hex')}:${(await scrypt(String(password), salt, 64)).toString('hex')}`;
const matches = async (password, stored) => safeEqual(await hash(password, Buffer.from(stored.split(':')[0], 'hex')), stored);
const DAYS = 30;

// A Myanmar phone (09..., +959...) or an e-mail address, one spelling each, so one person cannot hold two logins.
function loginOf(text) {
  const t = String(text ?? '').trim().toLowerCase();
  const digits = t.replace(/[\s-]/g, '');
  if (/^(\+?959|09)\d{7,9}$/.test(digits)) return '09' + digits.replace(/^(\+?959|09)/, '');
  if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(t)) return t;
  throw new ShopError('bad_input', { field: 'login' });
}

function createAccounts({ db, security = null }) {
  const publicUser = (u) => (u ? { id: u.id, login: u.login, role: u.role, balance_mmk: u.balance_mmk, ref_code: u.ref_code } : null);

  async function register(login, password, ip) {
    const l = loginOf(login);
    if (String(password ?? '').length < 6) throw new ShopError('bad_input', { field: 'password' });
    if (db.prepare('SELECT 1 FROM users WHERE login = ?').get(l)) throw new ShopError('bad_input', { field: 'login_taken' });
    db.prepare('INSERT INTO users (login, pass, created_at) VALUES (?, ?, ?)').run(l, await hash(password), now());
    security?.note('signup', { login: l, ip });
    return signIn(l, password, ip);
  }

  // -> { cookie, user }. The same error for an unknown login and a wrong password.
  async function signIn(login, password, ip) {
    let l;
    try { l = loginOf(login); } catch { l = null; }
    const u = l && db.prepare('SELECT * FROM users WHERE login = ?').get(l);
    if (!u || !(await matches(password ?? '', u.pass))) { security?.note('signin_failed', { login: l, ip }); throw new ShopError('unauthorized'); }
    const cookie = crypto.randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(cookie), u.id, now(Date.now() + DAYS * 864e5));
    security?.note('signin', { login: l, ip });
    return { cookie, user: publicUser(u) };
  }

  const userOf = (cookie) => (cookie ? db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.id = ? AND s.expires_at > ?`).get(sha256(cookie), now()) ?? null : null);

  return { register, signIn, userOf, publicUser };
}

module.exports = { createAccounts, loginOf };
