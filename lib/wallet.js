'use strict';
// The kyat wallet of an account. A balance changes only in move(): the UPDATE and its ledger row are one transaction,
// so the sum of a user's ledger is the balance, always.
const { now } = require('./db');
const { ShopError } = require('./errors');

const ONCE = ['topup', 'purchase', 'reward']; // at most one such row per order: the unique index wallet_once
const UNDO = Symbol('undo');                  // thrown inside move() when the caller's `with` says no: rolls back, not an error
const BALANCE_MAX = 1e10;                     // far below 2^53, where a balance would stop equalling its ledger

function createWallet({ db }) {
  // The guard is in the UPDATE itself: two spends racing for the same money cannot both pass it.
  const tx = db.transaction((userId, amount_mmk, kind, { order_id = null, note = '', with: first } = {}) => {
    if (!Number.isSafeInteger(amount_mmk) || !amount_mmk) throw new ShopError('bad_input', { field: 'amount_mmk' });
    if (ONCE.includes(kind) && !order_id) throw new ShopError('bad_input', { field: 'order_id' });
    // the caller's change goes first: an order someone else already moved says no before the wallet is touched
    if (first && first() === false) throw UNDO;
    const after = db.prepare(`UPDATE users SET balance_mmk = balance_mmk + @amount_mmk WHERE id = @userId
      AND balance_mmk + @amount_mmk >= 0 AND (@amount_mmk < 0 OR balance_mmk + @amount_mmk <= @max) RETURNING balance_mmk`)
      .get({ userId, amount_mmk, max: BALANCE_MAX });
    if (!after) throw new ShopError(amount_mmk > 0 ? 'bad_input' : 'insufficient_balance');
    // a second 'topup' / 'purchase' / 'reward' row of one order is refused by the index: that throws, the balance goes back
    db.prepare('INSERT INTO wallet (user_id, at, kind, amount_mmk, balance_mmk, order_id, note) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(userId, now(), kind, amount_mmk, after.balance_mmk, order_id, String(note).slice(0, 500));
    return after.balance_mmk;
  });

  // Signed change; returns the new balance, or null when the caller's `with` said no. Nothing is written on any refusal.
  function move(userId, amount_mmk, kind, opt) {
    try { return tx(userId, amount_mmk, kind, opt); } catch (e) { if (e === UNDO) return null; throw e; }
  }
  const history = (userId) => db.prepare('SELECT at, kind, amount_mmk, balance_mmk, order_id FROM wallet WHERE user_id = ? ORDER BY id DESC LIMIT 50').all(userId);
  return { move, history };
}

module.exports = { createWallet };
