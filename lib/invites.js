'use strict';
// Invite a friend. A customer who has bought once gets a code. A signed-in friend's FIRST order of invite_min_mmk or
// more (without the MMQR fee) pays invite_off_mmk less; once that order is DELIVERED the inviter gets invite_reward_mmk
// as store credit (never cash). One reward per friend ever (referrals.friend_id is the key), at most invite_month_max
// a month per inviter, never for one's own code.
const crypto = require('node:crypto');
const { now } = require('./db');
const { createWallet } = require('./wallet');

const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';     // read out and typed over: no 0/O, 1/I/L, U
const cleanCode = (t) => { const c = String(t ?? '').trim().toUpperCase(); return /^[A-Z0-9]{3,20}$/.test(c) ? c : null; };

function createInvites({ db, s }) {
  const wallet = createWallet({ db });
  const bought = (userId) => !!db.prepare(`SELECT 1 FROM orders WHERE user_id = ? AND type != 'wallet' AND status = 'DELIVERED'`).get(userId);

  // The customer's own code, made on first ask, only once they have bought.
  function codeFor(userId) {
    const u = db.prepare('SELECT ref_code FROM users WHERE id = ?').get(userId);
    if (u?.ref_code) return u.ref_code;
    if (!bought(userId)) return null;
    for (;;) {
      const code = Array.from(crypto.randomBytes(6), (b) => ALPHABET[b % ALPHABET.length]).join('');
      if (db.prepare('UPDATE users SET ref_code = ? WHERE id = ? AND ref_code IS NULL AND NOT EXISTS (SELECT 1 FROM users WHERE ref_code = ?)')
        .run(code, userId, code).changes) return code;
    }
  }
  const inviterOf = (code) => db.prepare('SELECT id FROM users WHERE ref_code = ?').pluck().get(cleanCode(code)) ?? null;

  // The discount a checkout gets for a code: 0 unless every rule holds.
  function discountFor(user, code, goodsMmk) {
    const inviter = code && inviterOf(code);
    if (!user || !inviter || inviter === user.id) return 0;
    if (db.prepare(`SELECT 1 FROM orders WHERE user_id = ? AND type != 'wallet' AND status NOT IN ('EXPIRED','CANCELLED','PAYMENT_FAILED')`).get(user.id)) return 0;
    if (db.prepare('SELECT 1 FROM referrals WHERE friend_id = ?').get(user.id)) return 0;
    return goodsMmk >= s.num('invite_min_mmk') ? s.num('invite_off_mmk') : 0;
  }

  // Called once the friend's order is DELIVERED.
  function onDelivered(o) {
    if (!o.ref_user_id || !o.user_id) return null;
    const month = now().slice(0, 7);
    const given = db.prepare(`SELECT count(*) FROM referrals WHERE inviter_id = ? AND state = 'rewarded' AND substr(at, 1, 7) = ?`).pluck().get(o.ref_user_id, month);
    const state = given >= s.num('invite_month_max') ? 'capped' : 'rewarded';
    if (!db.prepare('INSERT OR IGNORE INTO referrals (friend_id, inviter_id, order_id, state, at) VALUES (?, ?, ?, ?, ?)')
      .run(o.user_id, o.ref_user_id, o.id, state, now()).changes) return 'already';
    if (state === 'rewarded') wallet.move(o.ref_user_id, s.num('invite_reward_mmk'), 'reward', { order_id: o.id });
    return state;
  }

  return { codeFor, inviterOf, discountFor, onDelivered };
}

module.exports = { createInvites, cleanCode };
