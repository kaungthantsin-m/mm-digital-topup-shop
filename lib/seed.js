'use strict';
// A small made-up catalogue across the three fake suppliers. Prices are invented.
const ID_FIELDS = JSON.stringify([{ key: 'player_id', label: 'Player ID', required: true }, { key: 'server_id', label: 'Server ID', required: true }]);
const LOGIN_FIELDS = JSON.stringify([{ key: 'email', label: 'Game account e-mail', required: true }, { key: 'password', label: 'Password', required: true, secret: true }]);

function seed(db) {
  if (db.prepare('SELECT 1 FROM categories').get()) return;
  const line = db.prepare('INSERT INTO categories (id, supplier, type, name, region, fields) VALUES (?, ?, ?, ?, ?, ?)');
  const pack = db.prepare('INSERT INTO products (id, category_id, sup_product, name, price_usd) VALUES (?, ?, ?, ?, ?)');
  line.run(1, 'S1', 'topup', 'Mobile Legends (Global)', 'Global', ID_FIELDS);
  pack.run(11, 1, 'ml-86', '86 Diamonds', 1.40); pack.run(12, 1, 'ml-172', '172 Diamonds', 2.80); pack.run(13, 1, 'ml-257', '257 Diamonds', 4.20);
  line.run(2, 'S2', 'topup', 'MLBB Diamonds Global', 'Global', ID_FIELDS);
  pack.run(21, 2, 'x86', '78+8 Diamonds', 1.37); pack.run(22, 2, 'x172', '156+16 Diamonds', 2.76); pack.run(23, 2, 'x257', '234+23 Diamonds', 4.15);
  line.run(3, 'S3', 'topup', 'Mobile Legends Brazil', 'Brazil', ID_FIELDS);
  pack.run(31, 3, 'br86', '86 Diamantes', 1.10);
  line.run(4, 'S1', 'giftcard', 'Game Store Gift Card (US)', 'US', '[]');
  pack.run(41, 4, 'gc10', '10 USD', 10.30);
  line.run(5, 'S3', 'topup', 'Example RPG (via login)', 'Global', LOGIN_FIELDS);
  pack.run(51, 5, 'rpg-60', '60 Crystals', 0.99);
}

module.exports = { seed };
