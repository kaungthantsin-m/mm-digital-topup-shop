'use strict';
// Runs the shop on 127.0.0.1. This public demo always uses the fake suppliers and the fake MMQR gateway; production
// passes the gateway's SDK and the real supplier adapters to createShop() here (same interfaces).
const crypto = require('node:crypto');
const { createShop } = require('./lib/app');
const { fakeGatewaySdk } = require('./lib/mmqr');
const { fakeSupplier } = require('./lib/suppliers');
const { seed } = require('./lib/seed');

const env = process.env;
const gatewaySecret = env.MMQR_SECRET_KEY || 'demo-gateway-secret';
const shop = createShop({
  dbFile: env.DB_FILE || 'shop.db', codesKey: env.CODES_KEY || crypto.randomBytes(32).toString('hex'),
  gatewaySdk: fakeGatewaySdk(gatewaySecret), gatewaySecret,
  suppliers: { S1: fakeSupplier('S1'), S2: fakeSupplier('S2'), S3: fakeSupplier('S3') },
  geminiKey: env.GEMINI_API_KEY || '', baseUrl: env.BASE_URL, alerts: { send: (t) => console.log('[staff alert]', t) },
});
seed(shop.db);
setInterval(() => { shop.orders.tickPayments(); shop.orders.tickPaid(); }, 30e3).unref();
const port = Number(env.PORT || 3000);
shop.app.listen(port, '127.0.0.1', () => console.log(`shop on http://127.0.0.1:${port}`));
