'use strict';
// The whole shop wired together, and its HTTP API. Every dependency is passed in, so the tests and the demo run it
// with fakes (suppliers, payment gateway, Gemini) and an in-memory database.
const express = require('express');
const { open, settings } = require('./db');
const { ShopError, HTTP } = require('./errors');
const { createOrders } = require('./orders');
const { createMMQR } = require('./mmqr');
const { createTwins } = require('./twins');
const { createSecurity } = require('./security');
const { createAccounts } = require('./accounts');
const { createInvites } = require('./invites');
const { quote } = require('./pricing');

function createShop({ dbFile = ':memory:', codesKey, gatewaySdk, gatewaySecret, suppliers, geminiKey = '', fetch, baseUrl = 'http://127.0.0.1:3000', alerts }) {
  const db = open(dbFile), s = settings(db);
  const mmqr = createMMQR({ sdk: gatewaySdk, secretKey: gatewaySecret, callbackUrl: `${baseUrl}/webhooks/mmqr` });
  const security = createSecurity({ db, alerts });
  const invites = createInvites({ db, s });
  const orders = createOrders({ db, s, suppliers, mmqr, codesKey, alerts, invites });
  const accounts = createAccounts({ db, security });
  const twins = createTwins({ db, apiKey: geminiKey, fetch });
  return { db, s, mmqr, security, invites, orders, accounts, twins, app: routes({ db, s, mmqr, security, orders, accounts, twins, invites }) };
}

function routes({ db, s, mmqr, security, orders, accounts, twins, invites }) {
  const app = express();
  app.disable('x-powered-by');
  // the gateway signs the exact bytes: its route reads the raw body, every other route JSON
  app.post('/webhooks/mmqr', express.raw({ type: '*/*', limit: '64kb' }), (req, res) => {
    if (!mmqr.verify(req.body, req.get('X-Pay-Nonce'), req.get('X-Pay-Signature'))) return res.status(401).json({ error: 'bad_signature' });
    let b;
    try { b = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).json({ error: 'bad_json' }); }
    res.json({ ok: true, outcome: orders.payment(String(b.orderId), { status: b.status, amount: b.amount, ref: b.transactionRefId }, 'callback') });
  });
  app.use(express.json({ limit: '32kb' }));
  const cookieOf = (req) => /(?:^|;)\s*sid=([^;\s]+)/.exec(req.get('cookie') || '')?.[1];
  app.use((req, res, next) => {
    req.user = accounts.userOf(cookieOf(req));
    if (req.method === 'POST') security.probe(req.path, req.body, { login: req.user?.login, ip: req.ip });
    next();
  });
  const staff = (req) => { if (req.user?.role !== 'staff') throw new ShopError('forbidden'); };
  const h = (fn) => async (req, res) => {
    try { res.json(await fn(req, res)); } catch (e) {
      if (!(e instanceof ShopError)) { console.error(e); return res.status(500).json({ error: 'internal' }); }
      res.status(HTTP[e.code] || 400).json({ error: e.code, ...(e.field && { field: e.field }) });
    }
  };
  const setCookie = (res, cookie) => res.set('Set-Cookie', `sid=${cookie}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}`);

  app.get('/api/catalog', h((req) => db.prepare(`SELECT c.id AS line_id, c.name AS line, c.type, c.fields, p.id, p.name, p.price_usd, p.variable
    FROM products p JOIN categories c ON c.id = p.category_id WHERE p.active = 1 AND c.active = 1 ORDER BY c.id, p.price_usd`).all()
    .map(({ price_usd, fields, ...r }) => ({ ...r, fields: JSON.parse(fields).map(({ key, label, required }) => ({ key, label, required })),
      price_mmk: quote(s, db.prepare('SELECT * FROM categories WHERE id = ?').get(r.line_id), { price_usd, variable: r.variable, type: r.type }, { user: req.user }).price_mmk }))));
  app.post('/api/orders', h((req) => orders.create({ productId: req.body.product_id, quantity: req.body.quantity, fields: req.body.fields,
    user: req.user, pay: req.body.pay === 'wallet' ? 'wallet' : 'mmqr', refCode: req.body.ref })));
  app.get('/api/orders/:id', h((req) => orders.view(req.params.id, req.query.t)));
  app.post('/api/wallet/topup', h((req) => orders.topup(req.user, req.body.amount_mmk)));
  app.post('/api/register', h(async (req, res) => { const r = await accounts.register(req.body.login, req.body.password, req.ip); setCookie(res, r.cookie); return r.user; }));
  app.post('/api/login', h(async (req, res) => { const r = await accounts.signIn(req.body.login, req.body.password, req.ip); setCookie(res, r.cookie); return r.user; }));
  app.get('/api/me', h((req) => { if (!req.user) throw new ShopError('unauthorized');
    return { ...accounts.publicUser(req.user), invite_code: invites.codeFor(req.user.id), wallet: orders.wallet.history(req.user.id) }; }));
  // staff: the AI matcher and its proposals
  app.post('/api/staff/lines/:id/twins', h((req) => { staff(req); const { done, ...r } = twins.start(req.params.id); return r; }));
  app.get('/api/staff/lines/:id/twins', h((req) => { staff(req); return twins.status(req.params.id); }));
  app.post('/api/staff/twins', h((req) => { staff(req); return { ok: twins.decide(req.body.product_id, req.body.twin_id, req.body.state) }; }));
  app.get('/api/staff/security', h((req) => { staff(req); return security.list(); }));
  return app;
}

module.exports = { createShop };
