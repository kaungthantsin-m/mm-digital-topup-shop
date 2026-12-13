'use strict';
const crypto = require('node:crypto');
const { createShop } = require('../lib/app');
const { fakeGatewaySdk } = require('../lib/mmqr');
const { fakeSupplier } = require('../lib/suppliers');
const { seed } = require('../lib/seed');

// A fresh shop: in-memory database, fake catalogue, fake gateway and suppliers; staff alerts collected.
function shop(opts = {}) {
  const sdk = fakeGatewaySdk('test-secret'), alerts = [];
  const suppliers = { S1: fakeSupplier('S1'), S2: fakeSupplier('S2'), S3: fakeSupplier('S3') };
  const x = createShop({ codesKey: crypto.randomBytes(32).toString('hex'), gatewaySdk: sdk, gatewaySecret: 'test-secret', suppliers,
    alerts: { send: (t) => alerts.push(t) }, ...opts });
  seed(x.db);
  const user = async (login = '09123456789') => { const r = await x.accounts.register(login, 'secret-pass'); return x.db.prepare('SELECT * FROM users WHERE id = ?').get(r.user.id); };
  const pay = async (o, amount) => { const cb = sdk.paid(o.id, amount); const b = JSON.parse(cb.body);
    const out = x.orders.payment(b.orderId, { status: b.status, amount: b.amount, ref: b.transactionRefId }); await x.orders.fulfil(o.id); return out; };
  const balance = (id) => x.db.prepare('SELECT balance_mmk FROM users WHERE id = ?').pluck().get(id);
  const fields = { player_id: '123456', server_id: '7890' };
  return { ...x, sdk, suppliers, alerts, user, pay, balance, fields };
}

// Serve the express app on a free port for HTTP tests.
async function serve(app) {
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

module.exports = { shop, serve };
