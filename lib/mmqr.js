'use strict';
// MMQR payments through the gateway's SDK. The SDK returns error objects instead of throwing, has no timeout and keeps
// its handshake token on the instance. So every answer is checked, every call is raced against a timeout, and calls run
// one at a time. After a timeout the gateway is not asked again for one timeout's length (fail fast, not pile up).
const crypto = require('node:crypto');
const { safeEqual } = require('./crypto');

const STATUSES = ['PENDING', 'SUCCESS', 'FAILED', 'REFUNDED', 'CANCELLED', 'EXPIRED'];

function createMMQR({ sdk, secretKey, callbackUrl, timeoutMs = 30000 }) {
  let tail = Promise.resolve(), waiting = 0, quietUntil = 0;

  // Never rejects. After a timeout the queue moves on: the SDK call may still be running, its answer is dropped.
  function call(op, params) {
    waiting++;
    const run = tail.then(() => (Date.now() < quietUntil ? { error: 'timeout' } : new Promise((resolve) => {
      const timer = setTimeout(() => { quietUntil = Date.now() + timeoutMs; resolve({ error: 'timeout' }); }, timeoutMs);
      Promise.resolve().then(() => sdk[op](params))
        .then((r) => resolve(r && typeof r === 'object' ? r : {}), (e) => resolve({ error: e?.message }))
        .finally(() => clearTimeout(timer));
    }))).finally(() => { waiting--; });
    tail = run;
    return run;
  }
  const statusOf = (r) => { const st = String(r.status || '').toUpperCase(); return STATUSES.includes(st) ? st : null; };

  return {
    waiting: () => waiting,                         // a long queue refuses new checkouts before anything is written
    async pay(order) {
      const r = await call('pay', { orderId: order.id, amount: order.price_mmk, callbackUrl, customMessage: order.product_name.slice(0, 150) });
      return typeof r.qr === 'string' && r.qr ? { qr: r.qr } : { error: String(r.error || r.message || 'unreadable answer').slice(0, 160) };
    },
    async get(id) {
      const r = await call('get', { orderId: id });
      const status = statusOf(r);
      return status ? { status, amount: Number(r.amount), ref: r.transactionRefId || null } : { error: r.error || 'unreadable answer' };
    },
    // The callback's signature: HMAC-SHA256(secretKey, nonce + "." + body), over the exact bytes or over the
    // re-serialised JSON (the SDK's own example signs the latter).
    verify(rawBody, nonce, signature) {
      if (!secretKey || typeof nonce !== 'string' || !nonce || typeof signature !== 'string') return false;
      const raw = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '');
      const sign = (body) => crypto.createHmac('sha256', secretKey).update(`${nonce}.${body}`).digest('hex');
      const given = signature.trim().toLowerCase();
      if (safeEqual(given, sign(raw))) return true;
      try { return safeEqual(given, sign(JSON.stringify(JSON.parse(raw)))); } catch { return false; }
    },
  };
}

// A fake gateway SDK for the demo and the tests: same calls, same answer shapes. paid() returns the signed callback.
function fakeGatewaySdk(secretKey) {
  const orders = new Map();
  return {
    orders,
    hang: false,                                    // tests: never answer (the timeout path)
    pay({ orderId, amount }) {
      if (this.hang) return new Promise(() => {});
      orders.set(orderId, { orderId, amount, status: 'PENDING' });
      return { orderId, amount, status: 'PENDING', qr: `000201FAKEMMQR${orderId}` };
    },
    get({ orderId }) { return orders.get(orderId) ?? { message: 'not found', statusCode: 404 }; },
    paid(orderId, amount) {
      const o = orders.get(orderId);
      Object.assign(o, { status: 'SUCCESS', amount: amount ?? o.amount, transactionRefId: 'TXN' + crypto.randomBytes(5).toString('hex').toUpperCase() });
      const body = JSON.stringify({ orderId, amount: o.amount, status: 'SUCCESS', transactionRefId: o.transactionRefId });
      const nonce = String(Date.now());
      return { body, nonce, signature: crypto.createHmac('sha256', secretKey).update(`${nonce}.${body}`).digest('hex') };
    },
  };
}

module.exports = { createMMQR, fakeGatewaySdk };
