'use strict';
// The three suppliers the shop buys from, behind one interface: balance(), buy(). Production has one adapter per
// supplier API; this demo ships in-memory fakes so the order engine runs offline. buy() is idempotent by `key`,
// like the real APIs: sending the same key twice returns the first purchase, never a second one.
const crypto = require('node:crypto');

class SupplierError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }   // kind: 'refused' | 'balance' | 'unknown'
}

function fakeSupplier(code, { balanceUsd = 100 } = {}) {
  const done = new Map();
  return {
    code, balanceUsd, mode: 'ok',                    // tests: 'refuse' | 'balance' | 'timeout'
    async balance() { return this.balanceUsd; },
    async buy({ key, product, quantity, costUsd }) {
      if (done.has(key)) return done.get(key);
      if (this.mode === 'refuse') throw new SupplierError('refused', `${code}: product temporarily out of stock`);
      if (this.mode === 'timeout') throw new SupplierError('unknown', `${code}: no answer`);
      if (this.mode === 'balance' || this.balanceUsd < costUsd) throw new SupplierError('balance', `${code}: insufficient balance`);
      this.balanceUsd -= costUsd;
      const r = { sup_order_id: `${code}-${crypto.randomBytes(4).toString('hex')}`, status: 'COMPLETED',
        codes: product.type === 'giftcard' ? Array.from({ length: quantity }, () => crypto.randomBytes(6).toString('hex').toUpperCase()) : [] };
      done.set(key, r);
      return r;
    },
  };
}

module.exports = { fakeSupplier, SupplierError };
