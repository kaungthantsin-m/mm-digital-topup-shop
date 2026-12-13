'use strict';
// Offline walkthrough: a guest buys a top-up by MMQR, an account tops up its wallet and buys with it, a supplier
// refuses and the order goes to the next one, every supplier refuses and the money comes back as store credit.
const crypto = require('node:crypto');
const { createShop } = require('./lib/app');
const { fakeGatewaySdk } = require('./lib/mmqr');
const { fakeSupplier } = require('./lib/suppliers');
const { seed } = require('./lib/seed');

(async () => {
  const sdk = fakeGatewaySdk('demo-secret');
  const suppliers = { S1: fakeSupplier('S1'), S2: fakeSupplier('S2'), S3: fakeSupplier('S3') };
  const shop = createShop({ codesKey: crypto.randomBytes(32).toString('hex'), gatewaySdk: sdk, gatewaySecret: 'demo-secret', suppliers, alerts: { send: (t) => console.log('   📣 staff:', t.split('\n')[0]) } });
  seed(shop.db);
  const { orders, accounts, db } = shop;
  const pay = async (o, amount) => { const cb = sdk.paid(o.id, amount); const b = JSON.parse(cb.body); orders.payment(b.orderId, { status: b.status, amount: b.amount, ref: b.transactionRefId }); await orders.fulfil(o.id); };
  const show = (o, t) => { const v = orders.view(o.id, t); console.log(`   -> ${v.status}${v.codes.length ? ' codes ' + v.codes.join(',') : ''}${v.message ? ' (' + v.message + ')' : ''}`); };

  console.log('1. Guest buys 86 Diamonds by MMQR');
  let o = await orders.create({ productId: 11, fields: { player_id: '123456', server_id: '7890' } });
  console.log(`   QR ${o.qr.slice(0, 24)}… ${o.price_mmk} Ks`);
  await pay(o); show(o, o.token);

  console.log('2. Twin confirmed by staff (S2 sells the same pack cheaper): the next order is routed there');
  db.prepare(`INSERT INTO twins (product_id, twin_id, state) VALUES (11, 21, 'on')`).run();
  o = await orders.create({ productId: 11, fields: { player_id: '123456', server_id: '7890' } });
  await pay(o); console.log('   bought at', db.prepare('SELECT data FROM events WHERE order_id = ? AND kind = ?').get(o.id, 'supplier_request').data);

  console.log('3. An account tops up its wallet, then buys a gift card with it');
  const { user } = await accounts.register('09 123 456 789', 'demo-pass');
  const t = await orders.topup(user, 100000); await pay(t);
  console.log('   wallet', db.prepare('SELECT balance_mmk FROM users WHERE id = ?').pluck().get(user.id), 'Ks');
  const me = () => db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  o = await orders.create({ productId: 41, user: me(), pay: 'wallet' });
  await orders.fulfil(o.id); show(o, o.token);

  console.log('4. S2 refuses: rerouted to S1 automatically');
  suppliers.S2.mode = 'refuse';
  o = await orders.create({ productId: 11, fields: { player_id: '1', server_id: '2' } });
  await pay(o); show(o, o.token);

  console.log('5. Every supplier refuses an account holder\'s wallet order: store credit back at once');
  suppliers.S1.mode = 'refuse';
  const before = db.prepare('SELECT balance_mmk FROM users WHERE id = ?').pluck().get(user.id);
  o = await orders.create({ productId: 12, fields: { player_id: '1', server_id: '2' }, user: me(), pay: 'wallet' });
  await orders.fulfil(o.id); show(o, o.token);
  console.log('   wallet back to', db.prepare('SELECT balance_mmk FROM users WHERE id = ?').pluck().get(user.id), 'Ks (was', before + ')');
})();
