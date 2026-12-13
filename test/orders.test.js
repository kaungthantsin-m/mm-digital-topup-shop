'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { shop } = require('./helpers');

test('a paid MMQR order is bought and delivered; the same callback again changes nothing', async () => {
  const x = shop();
  const o = await x.orders.create({ productId: 41 });
  assert.equal(o.status, 'AWAITING_PAYMENT');
  assert.equal(await x.pay(o), 'paid');
  const v = x.orders.view(o.id, o.token);
  assert.equal(v.status, 'DELIVERED');
  assert.equal(v.codes.length, 1);
  const b = x.sdk.orders.get(o.id);
  assert.equal(x.orders.payment(o.id, { status: 'SUCCESS', amount: b.amount, ref: b.transactionRefId }), 'duplicate');
  assert.equal(x.db.prepare(`SELECT count(*) FROM events WHERE order_id = ? AND kind = 'supplier_request'`).pluck().get(o.id), 1);
});

test('a wrong amount is never bought: a person checks it', async () => {
  const x = shop();
  const o = await x.orders.create({ productId: 11, fields: x.fields });
  assert.equal(await x.pay(o, o.price_mmk - 100), 'needs_check');
  assert.equal(x.orders.row(o.id).status, 'NEEDS_CHECK');
  assert.ok(!x.db.prepare(`SELECT 1 FROM events WHERE kind = 'supplier_request'`).get());
});

test('a late payment of an expired order is still honoured (the money is real)', async () => {
  const x = shop();
  const o = await x.orders.create({ productId: 41 });
  x.db.prepare(`UPDATE orders SET status = 'EXPIRED' WHERE id = ?`).run(o.id);
  assert.equal(await x.pay(o), 'paid');
  assert.equal(x.orders.row(o.id).status, 'DELIVERED');
});

test('a lost callback is caught by the polling job', async () => {
  const x = shop();
  const o = await x.orders.create({ productId: 41 });
  x.sdk.paid(o.id);                                             // paid, callback never arrives
  x.db.prepare('UPDATE orders SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 120e3).toISOString(), o.id);
  await x.orders.tickPayments();
  await x.orders.fulfil(o.id);
  assert.equal(x.orders.row(o.id).status, 'DELIVERED');
});

test('the cheapest confirmed twin is used; an AI proposal alone is never used', async () => {
  const x = shop();
  x.db.prepare(`INSERT INTO twins (product_id, twin_id, state) VALUES (11, 21, 'ai')`).run();
  let o = await x.orders.create({ productId: 11, fields: x.fields });
  await x.pay(o);
  assert.equal(x.orders.row(o.id).route_id, null);              // still the listed pack
  x.db.prepare(`UPDATE twins SET state = 'on'`).run();
  o = await x.orders.create({ productId: 11, fields: x.fields });
  await x.pay(o);
  assert.equal(x.orders.row(o.id).route_id, 21);
});

test('a refusal reroutes to the next supplier with a new idempotency key', async () => {
  const x = shop();
  x.db.prepare(`INSERT INTO twins (product_id, twin_id, state) VALUES (11, 21, 'on')`).run();
  x.suppliers.S2.mode = 'refuse';
  const o = await x.orders.create({ productId: 11, fields: x.fields });
  await x.pay(o);
  const r = x.orders.row(o.id);
  assert.equal(r.status, 'DELIVERED');
  assert.equal(r.route_id, null);
  assert.equal(r.attempt, 2);
});

test('every supplier refuses: an account holder gets store credit at once, a guest waits for staff', async () => {
  const x = shop();
  const u = await x.user();
  const t = await x.orders.topup(u, 100000); await x.pay(t);
  const before = x.balance(u.id);
  x.suppliers.S1.mode = 'refuse';
  const o = await x.orders.create({ productId: 41, user: x.db.prepare('SELECT * FROM users WHERE id = ?').get(u.id), pay: 'wallet' });
  await x.orders.fulfil(o.id);
  assert.equal(x.orders.row(o.id).status, 'REFUNDED');
  assert.equal(x.balance(u.id), before);
  const g = await x.orders.create({ productId: 41 });
  await x.pay(g);
  assert.equal(x.orders.row(g.id).status, 'DELIVERY_FAILED');
});

test('never buys at a loss: a supplier price rise after checkout goes to a person', async () => {
  const x = shop();
  const o = await x.orders.create({ productId: 41 });
  x.db.prepare('UPDATE products SET price_usd = 20 WHERE id = 41').run();
  await x.pay(o);
  assert.equal(x.orders.row(o.id).status, 'NEEDS_CHECK');
});

test('no supplier balance: the order waits PAID and goes out after a top-up', async () => {
  const x = shop();
  x.suppliers.S1.balanceUsd = 0;
  const o = await x.orders.create({ productId: 41 });
  await x.pay(o);
  assert.equal(x.orders.row(o.id).status, 'PAID');
  x.suppliers.S1.balanceUsd = 100;
  await x.orders.tickPaid();
  assert.equal(x.orders.row(o.id).status, 'DELIVERED');
});

test('no clear supplier answer: never resent automatically', async () => {
  const x = shop();
  x.suppliers.S1.mode = 'timeout';
  const o = await x.orders.create({ productId: 41 });
  await x.pay(o);
  assert.equal(x.orders.row(o.id).status, 'NEEDS_CHECK');
  await x.orders.tickPaid();
  assert.equal(x.db.prepare(`SELECT count(*) FROM events WHERE order_id = ? AND kind = 'supplier_request'`).pluck().get(o.id), 1);
});

test('a game-account password is sealed at rest and wiped when the order ends; supplier names never reach the buyer', async () => {
  const x = shop();
  const o = await x.orders.create({ productId: 51, fields: { email: 'player@example.com', password: 'hunter2' } });
  const r = x.orders.row(o.id);
  assert.ok(!r.fields.includes('hunter2') && r.secret && !r.secret.includes('hunter2'));
  await x.pay(o);
  assert.equal(x.orders.row(o.id).secret, null);
  x.db.prepare(`UPDATE orders SET fail_reason = 'S3: product temporarily out of stock' WHERE id = ?`).run(o.id);
  assert.equal(x.orders.view(o.id, o.token).message, 'product temporarily out of stock');
});

test('an order page needs its token', async () => {
  const x = shop();
  const o = await x.orders.create({ productId: 41 });
  assert.throws(() => x.orders.view(o.id, 'wrong'), { code: 'not_found' });
  assert.throws(() => x.orders.view('DG-NOPE', o.token), { code: 'not_found' });
});
