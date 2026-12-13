'use strict';
// The life of an order: created with a QR -> paid -> bought from a supplier -> delivered.
// A status changes only through one atomic UPDATE ... WHERE status IN (...); its `.changes` decides who goes on, so a
// callback, the polling job and a staff click racing on one order can never buy or refund it twice.
const { now } = require('./db');
const { ShopError } = require('./errors');
const { quote } = require('./pricing');
const { seal, unseal, newId, orderToken, safeEqual } = require('./crypto');
const { createWallet } = require('./wallet');

const MIN = 60e3;
const UNPAID = ['AWAITING_PAYMENT', 'EXPIRED', 'CANCELLED', 'PAYMENT_FAILED'];
const STAGE = {
  AWAITING_PAYMENT: 'waiting', PAID: 'paid', FULFILLING: 'fulfilling', DELIVERED: 'delivered',
  DELIVERY_FAILED: 'problem', NEEDS_CHECK: 'problem',
  EXPIRED: 'closed', CANCELLED: 'closed', PAYMENT_FAILED: 'closed', REFUNDED: 'closed',
};
const sqlList = (states) => [states].flat().map((st) => `'${st}'`).join(', ');
// a supplier's own words never reach a customer (they name the supplier); staff read them in the events
const SUPPLIER_NAME = /\bS[123]\b:?\s*/g;

function createOrders({ db, s, suppliers, mmqr, codesKey, alerts = { send() {} }, invites = null }) {
  const wallet = createWallet({ db });
  const inFlight = new Map();
  const row = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(String(id));
  const tokenOf = (id) => orderToken(id, codesKey);

  function move(id, from, to, set = {}) {
    const cols = Object.keys(set).map((c) => `, ${c} = @${c}`).join('') + (to === 'DELIVERED' || to === 'REFUNDED' ? ', secret = NULL' : '');
    return db.prepare(`UPDATE orders SET status = @to${cols} WHERE id = @id AND status IN (${sqlList(from)})`).run({ ...set, id, to }).changes === 1;
  }
  const event = (id, kind, data = {}) => db.prepare('INSERT INTO events (order_id, at, kind, data) VALUES (?, ?, ?, ?)').run(id, now(), kind, JSON.stringify(data));
  const happened = (id, kind) => !!db.prepare('SELECT 1 FROM events WHERE order_id = ? AND kind = ?').get(id, kind);
  const tell = (o, state, why) => alerts.send(`[${state}] ${o.id} ${o.product_name} ${o.price_mmk} Ks${why ? '\n' + why : ''}`);

  // ── checkout ──────────────────────────────────────────────────────────────
  // The buyer's fields checked against the line's field list; secret ones (a game-account password) are sealed apart.
  function accept(c, input) {
    const defs = JSON.parse(c.fields), fields = {}, secret = {};
    for (const f of defs) {
      const v = String(input?.[f.key] ?? '').trim().slice(0, 200);
      if (f.required && !v) throw new ShopError('bad_input', { field: f.key });
      if (f.secret) { secret[f.key] = v; fields[f.key] = null; } else if (v) fields[f.key] = v;
    }
    return { fields: JSON.stringify(fields), secret: Object.keys(secret).length ? seal(JSON.stringify(secret), codesKey) : null };
  }

  async function create({ productId, quantity = 1, fields = {}, user = null, pay = 'mmqr', refCode = null } = {}) {
    const p = db.prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(Number(productId));
    const c = p && db.prepare('SELECT * FROM categories WHERE id = ? AND active = 1').get(p.category_id);
    if (!c) throw new ShopError('not_found');
    if (pay === 'wallet' && !user) throw new ShopError('unauthorized');
    if (pay === 'mmqr' && mmqr.waiting() > 5) throw new ShopError('unavailable');      // gateway backed up: refuse early
    const q = quote(s, c, p, { quantity, user, pay });
    const off = invites ? invites.discountFor(user, refCode, q.price_mmk - q.fee_mmk) : 0;
    const id = newId(), at = Date.now();
    db.prepare(`INSERT INTO orders (id, status, type, user_id, pay_method, product_id, product_name, quantity, fields, secret,
      price_mmk, fee_mmk, ref_user_id, ref_off_mmk, cost_usd, rate, created_at, expires_at)
      VALUES (@id, 'AWAITING_PAYMENT', @type, @user_id, @pay, @product_id, @name, @quantity, @fields, @secret,
      @price, @fee, @ref_user_id, @off, @cost_usd, @rate, @created_at, @expires_at)`).run({
      id, type: c.type, user_id: user?.id ?? null, pay, product_id: p.id, name: `${c.name} ${p.name}`, quantity: Number(quantity),
      ...accept(c, fields), price: q.price_mmk - off, fee: q.fee_mmk, ref_user_id: off ? invites.inviterOf(refCode) : null, off,
      cost_usd: q.cost_usd, rate: q.rate, created_at: now(at), expires_at: now(at + s.num('order_ttl_min') * MIN),
    });
    if (pay === 'wallet') {
      const o = row(id);
      try {
        wallet.move(user.id, -o.price_mmk, 'purchase', { order_id: id, with: () => move(id, 'AWAITING_PAYMENT', 'PAID', { paid_mmk: o.price_mmk, paid_at: now() }) });
      } catch (e) { move(id, 'AWAITING_PAYMENT', 'CANCELLED', { fail_reason: e.code }); throw e; }
      event(id, 'paid', { source: 'wallet' });
      fulfil(id);
    } else {
      const r = await mmqr.pay(row(id));
      if (!r.qr) { move(id, 'AWAITING_PAYMENT', 'PAYMENT_FAILED', { fail_reason: r.error }); throw new ShopError('unavailable'); }
      db.prepare('UPDATE orders SET qr = ? WHERE id = ?').run(r.qr, id);
    }
    return { ...view(id, tokenOf(id)), token: tokenOf(id) };
  }

  // A wallet top-up is an order of its own type, paid by MMQR like any other.
  async function topup(user, amount_mmk) {
    const amount = Number(amount_mmk);
    if (!user) throw new ShopError('unauthorized');
    if (!Number.isSafeInteger(amount) || amount < 1000 || amount > 1e7) throw new ShopError('bad_input', { field: 'amount_mmk' });
    const fee = Math.ceil(amount * s.num('mmqr_fee_pct') / 100), id = newId('TU'), at = Date.now();
    db.prepare(`INSERT INTO orders (id, status, type, user_id, product_id, product_name, price_mmk, fee_mmk, cost_usd, rate, created_at, expires_at)
      VALUES (?, 'AWAITING_PAYMENT', 'wallet', ?, 0, 'Wallet top-up', ?, ?, 0, 0, ?, ?)`).run(id, user.id, amount + fee, fee, now(at), now(at + s.num('order_ttl_min') * MIN));
    const r = await mmqr.pay(row(id));
    if (!r.qr) { move(id, 'AWAITING_PAYMENT', 'PAYMENT_FAILED', { fail_reason: r.error }); throw new ShopError('unavailable'); }
    db.prepare('UPDATE orders SET qr = ? WHERE id = ?').run(r.qr, id);
    return { ...view(id, tokenOf(id)), token: tokenOf(id) };
  }

  // ── payment ───────────────────────────────────────────────────────────────
  // From the signed callback or the polling job: the same function, so the two can race safely.
  function payment(id, { status, amount, ref } = {}, source = 'callback') {
    const o = row(id);
    if (!o) return 'unknown_order';
    const st = String(status || '').toUpperCase(), paid = Number(amount), info = { source, status: st, amount: paid, ref: ref || null };
    if (st === 'SUCCESS') {
      if (!UNPAID.includes(o.status)) {
        // a different payment than the one this order holds: its QR was paid twice. Staff hear once per payment.
        if (info.ref && o.pay_ref && info.ref !== o.pay_ref && !happened(o.id, 'paid_again')) {
          event(o.id, 'paid_again', info);
          tell(o, 'PAID AGAIN', `another payment of ${paid} Ks (${info.ref}): refund it in the gateway dashboard`);
        }
        return 'duplicate';
      }
      const money = { paid_mmk: Number.isFinite(paid) ? Math.round(paid) : null, pay_ref: info.ref, paid_at: now(), pay_closed: 1 };
      if (paid !== o.price_mmk) {
        if (move(o.id, UNPAID, 'NEEDS_CHECK', { ...money, fail_reason: `paid ${paid} Ks, the price is ${o.price_mmk} Ks` })) {
          event(o.id, 'paid_wrong_amount', info);
          tell(o, 'NEEDS CHECK', 'wrong amount');
        }
        return 'needs_check';
      }
      // also a LATE payment of an expired order: the money is real, so the order goes on
      if (!move(o.id, UNPAID, 'PAID', money)) return 'duplicate';
      event(o.id, 'paid', { ...info, was: o.status });
      fulfil(o.id);
      return 'paid';
    }
    if (['FAILED', 'EXPIRED', 'CANCELLED'].includes(st)) {
      const r = db.prepare(`UPDATE orders SET pay_closed = 1, status = CASE status WHEN 'AWAITING_PAYMENT' THEN ? ELSE status END
        WHERE id = ? AND pay_closed = 0 AND status IN (${sqlList(UNPAID)})`).run(st === 'FAILED' ? 'PAYMENT_FAILED' : st, o.id);
      if (r.changes) event(o.id, 'payment_closed', info);
      return 'closed';
    }
    return 'ignored';
  }

  // Buys a PAID order. Safe to call from anywhere, any number of times: one run per order at a time, and the claim is atomic.
  function fulfil(id) {
    if (!inFlight.has(id)) inFlight.set(id, buy(id).catch((e) => console.error(`fulfil ${id}: ${e.message}`)).finally(() => inFlight.delete(id)));
    return inFlight.get(id);
  }

  // A paid wallet top-up: PAID -> DELIVERED and the credit in ONE transaction (the fee inside the price is no wallet money).
  function credit(o) {
    const balance = wallet.move(o.user_id, o.price_mmk - o.fee_mmk, 'topup', { order_id: o.id, with: () => move(o.id, 'PAID', 'DELIVERED', { done_at: now() }) });
    if (balance != null) event(o.id, 'delivered', { credited_mmk: o.price_mmk - o.fee_mmk, balance_mmk: balance });
  }

  // ── buying from the suppliers ─────────────────────────────────────────────
  // The ways to buy an order: its listed pack, plus every pack staff confirmed as the same at another supplier.
  const ways = (o) => db.prepare(`SELECT p.*, c.supplier, c.type FROM products p JOIN categories c ON c.id = p.category_id
    WHERE p.active = 1 AND c.active = 1 AND (p.id = @pid OR p.id IN (SELECT twin_id FROM twins WHERE product_id = @pid AND state = 'on'))`).all({ pid: o.product_id });
  const costOf = (o, p) => Math.round(p.price_usd * o.quantity * 1e7) / 1e7;
  const goods = (o) => (o.paid_mmk ?? 0) + o.ref_off_mmk - o.fee_mmk;                  // what the goods were really paid
  const loss = (o, p) => costOf(o, p) * s.num('usdt_rate_mmk') - 1e-9 > goods(o);       // never buy at a loss
  const givenUp = (id) => db.prepare(`SELECT json_extract(data, '$.from') FROM events WHERE order_id = ? AND kind = 'rerouted'`).pluck().all(id);
  const wanted = (o) => ({ ...JSON.parse(o.fields), ...(o.secret ? JSON.parse(unseal(o.secret, codesKey)) : {}) });

  async function buy(id) {
    const o = row(id);
    if (o?.type === 'wallet' && o.status === 'PAID') return credit(o);
    if (o?.status !== 'PAID') return;
    const gone = givenUp(id);
    const fit = ways(o).filter((p) => !gone.includes(p.id)).sort((a, b) => costOf(o, a) - costOf(o, b));
    if (!fit.length) return failed(id, 'PAID', 'no supplier can sell this pack now');
    const safe = fit.filter((p) => !loss(o, p));
    if (!safe.length) {
      if (move(id, 'PAID', 'NEEDS_CHECK', { fail_reason: 'every supplier would sell at a loss now' })) tell(o, 'NEEDS CHECK', 'price rose above what was paid');
      return;
    }
    // the cheapest way whose supplier balance covers it now
    let pick = null;
    for (const p of safe) if ((await suppliers[p.supplier].balance().catch(() => 0)) >= costOf(o, p)) { pick = p; break; }
    if (!pick) {
      if (!happened(id, 'waiting_balance')) { event(id, 'waiting_balance', {}); tell(o, 'WAITING', 'supplier balances do not cover it: top up, it goes out then'); }
      return;                                       // stays PAID; tickPaid() tries again
    }
    // the claim: PAID -> FULFILLING with a new attempt number, which is part of the idempotency key sent to the supplier
    if (db.prepare(`UPDATE orders SET status = 'FULFILLING', attempt = attempt + 1, route_id = ? WHERE id = ? AND status = 'PAID'`)
      .run(pick.id === o.product_id ? null : pick.id, id).changes !== 1) return;
    const attempt = row(id).attempt, key = `${id}:${attempt}`;
    event(id, 'supplier_request', { supplier: pick.supplier, product: pick.id, attempt });
    try {
      const r = await suppliers[pick.supplier].buy({ key, product: { id: pick.sup_product, type: pick.type }, quantity: o.quantity, costUsd: costOf(o, pick), fields: wanted(o) });
      if (move(id, 'FULFILLING', 'DELIVERED', { sup_order_id: r.sup_order_id, delivery: seal(JSON.stringify({ codes: r.codes }), codesKey), done_at: now() })) {
        event(id, 'delivered', { supplier: pick.supplier, sup_order_id: r.sup_order_id });
        invites?.onDelivered(row(id));
      }
    } catch (e) {
      event(id, 'supplier_error', { supplier: pick.supplier, kind: e.kind, said: String(e.message).slice(0, 300) });
      if (e.kind === 'refused') {
        // this way is given up; if another fits, the order goes back to PAID and out again at once
        event(id, 'rerouted', { from: pick.id, supplier: pick.supplier });
        if (fit.some((p) => p.id !== pick.id && !gone.includes(p.id)) && move(id, 'FULFILLING', 'PAID')) return buy(id);
        return failed(id, 'FULFILLING', 'every supplier refused the purchase');
      }
      if (e.kind === 'balance') { move(id, 'FULFILLING', 'PAID'); event(id, 'waiting_balance', {}); return; }
      // no clear answer: the purchase may exist at the supplier. Never resent automatically under a new key.
      if (move(id, 'FULFILLING', 'NEEDS_CHECK', { fail_reason: 'no answer from the supplier: check before retrying' })) tell(o, 'NEEDS CHECK', e.message);
    }
  }

  // Nothing was delivered. The shop gives no cash back, only store credit: an account holder's money goes into the
  // wallet at once (status, refunded_mmk and the credit in ONE transaction); a guest's order waits for staff.
  function failed(id, from, why) {
    const o = row(id), back = o.paid_mmk ?? 0;
    if (o.user_id != null && back > 0 && !o.refunded_mmk) {
      const balance = wallet.move(o.user_id, back, 'refund', { order_id: id, with: () => move(id, from, 'REFUNDED', { fail_reason: why, refunded_mmk: back, done_at: now() }) });
      if (balance != null) { event(id, 'refunded', { to: 'wallet', amount_mmk: back, balance_mmk: balance }); tell(o, 'REFUNDED TO WALLET', why); }
    } else if (move(id, from, 'DELIVERY_FAILED', { fail_reason: why })) {
      event(id, 'delivery_failed', { why });
      tell(o, 'DELIVERY FAILED', why);
    }
  }

  // ── what the buyer sees ───────────────────────────────────────────────────
  function view(id, token) {
    const o = row(id);
    if (!o || !safeEqual(String(token ?? ''), tokenOf(o.id))) throw new ShopError('not_found');   // same answer for both: no probing ids
    return {
      id: o.id, status: o.status, stage: STAGE[o.status], product: o.product_name, price_mmk: o.price_mmk,
      qr: o.status === 'AWAITING_PAYMENT' ? o.qr : null, expires_at: o.expires_at,
      codes: o.status === 'DELIVERED' && o.delivery ? JSON.parse(unseal(o.delivery, codesKey)).codes : [],
      message: o.fail_reason ? o.fail_reason.replace(SUPPLIER_NAME, '') : null,
    };
  }

  // ── jobs ──────────────────────────────────────────────────────────────────
  // Callbacks can be lost: every open QR older than a minute is asked about; expired ones close.
  async function tickPayments() {
    const open = db.prepare(`SELECT * FROM orders WHERE status = 'AWAITING_PAYMENT' AND pay_closed = 0 AND created_at < ?`).all(now(Date.now() - MIN));
    for (const o of open) {
      const g = await mmqr.get(o.id);
      if (g.status) payment(o.id, g, 'poll');
      else if (o.expires_at < now()) move(o.id, 'AWAITING_PAYMENT', 'EXPIRED');
    }
  }
  // Paid orders waiting for a supplier balance go out as soon as it is there.
  const tickPaid = () => Promise.all(db.prepare(`SELECT id FROM orders WHERE status = 'PAID'`).pluck().all().map(fulfil));

  return { create, topup, payment, fulfil, view, tickPayments, tickPaid, row, wallet, tokenOf };
}

module.exports = { createOrders, STAGE };
