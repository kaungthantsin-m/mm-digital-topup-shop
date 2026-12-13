'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { shop } = require('./helpers');
const { quote, agentTier } = require('../lib/pricing');

test('wallet: the ledger always sums to the balance; no overdraft; one top-up credit per order', async () => {
  const x = shop();
  const u = await x.user();
  const w = x.orders.wallet;
  w.move(u.id, 10000, 'adjust');
  assert.throws(() => w.move(u.id, -20000, 'spend'), { code: 'insufficient_balance' });
  w.move(u.id, 5000, 'topup', { order_id: 'TU-1' });
  assert.throws(() => w.move(u.id, 5000, 'topup', { order_id: 'TU-1' }));     // unique index wallet_once
  const sum = x.db.prepare('SELECT sum(amount_mmk) FROM wallet WHERE user_id = ?').pluck().get(u.id);
  assert.equal(sum, x.balance(u.id));
  assert.equal(sum, 15000);
});

test('wallet: when the order move is refused, nothing is written', async () => {
  const x = shop();
  const u = await x.user();
  x.orders.wallet.move(u.id, 10000, 'adjust');
  assert.equal(x.orders.wallet.move(u.id, -1000, 'purchase', { order_id: 'X', with: () => false }), null);
  assert.equal(x.balance(u.id), 10000);
});

test('a wallet top-up credits the price without the MMQR fee', async () => {
  const x = shop();
  const u = await x.user();
  const t = await x.orders.topup(u, 10000);
  assert.equal(t.price_mmk, 10050);                                           // 0.5 % fee inside
  await x.pay(t);
  assert.equal(x.balance(u.id), 10000);
});

test('pricing: margin, rounding up, the MMQR fee only on QR payments, agents cheaper only from the wallet', () => {
  const x = shop();
  const c = x.db.prepare('SELECT * FROM categories WHERE id = 4').get(), p = x.db.prepare('SELECT * FROM products WHERE id = 41').get();
  const retailQr = quote(x.s, c, p, { pay: 'mmqr' });
  const retailWallet = quote(x.s, c, p, { pay: 'wallet' });
  assert.equal(retailWallet.price_mmk % 100, 0);                              // rounded to 100 Ks
  assert.ok(retailWallet.price_mmk >= Math.ceil(10.30 * 4500 * 1.08));
  assert.equal(retailQr.price_mmk - retailWallet.price_mmk, retailQr.fee_mmk);
  const agent = { role: 'agent', sales_mmk: 0 };
  assert.ok(quote(x.s, c, p, { user: agent, pay: 'wallet' }).price_mmk < retailWallet.price_mmk);
  assert.equal(quote(x.s, c, p, { user: agent, pay: 'mmqr' }).price_mmk, retailQr.price_mmk);
  assert.deepEqual([agentTier(x.s, 0).level, agentTier(x.s, 800000).level], [1, 2]);
});

test('invite a friend: discount on the first order, reward once per friend, never for one\'s own code', async () => {
  const x = shop();
  const inviter = await x.user('09111111111');
  assert.equal(x.invites.codeFor(inviter.id), null);                          // no code before a first purchase
  x.orders.wallet.move(inviter.id, 100000, 'adjust');
  const first = await x.orders.create({ productId: 41, user: x.db.prepare('SELECT * FROM users WHERE id = ?').get(inviter.id), pay: 'wallet' });
  await x.orders.fulfil(first.id);
  const code = x.invites.codeFor(inviter.id);
  assert.match(code, /^[2-9A-Z]{6}$/);
  assert.equal(x.invites.discountFor(inviter, code, 50000), 0);               // own code
  const friend = await x.user('friend@example.com');
  const o = await x.orders.create({ productId: 41, user: friend, refCode: code });
  assert.equal(x.orders.row(o.id).ref_off_mmk, 500);
  const before = x.balance(inviter.id);
  await x.pay(o);
  assert.equal(x.balance(inviter.id), before + 800);
  assert.equal(x.invites.onDelivered(x.orders.row(o.id)), 'already');
  const again = await x.orders.create({ productId: 41, user: friend, refCode: code });
  assert.equal(x.orders.row(again.id).ref_off_mmk, 0);                        // not a first order any more
});

test('a wallet order the balance cannot cover is refused and closed, nothing bought', async () => {
  const x = shop();
  const u = await x.user();
  await assert.rejects(x.orders.create({ productId: 41, user: u, pay: 'wallet' }), { code: 'insufficient_balance' });
  assert.equal(x.db.prepare(`SELECT status FROM orders`).pluck().get(), 'CANCELLED');
});
