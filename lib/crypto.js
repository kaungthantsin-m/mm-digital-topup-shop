'use strict';
const crypto = require('node:crypto');

// CODES_KEY as 64 hex chars (or the 32 bytes themselves).
function keyOf(key) {
  const k = Buffer.isBuffer(key) ? key : /^[0-9a-f]{64}$/i.test(String(key)) ? Buffer.from(key, 'hex') : null;
  if (!k || k.length !== 32) throw new Error('CODES_KEY must be 64 hex characters');
  return k;
}

// AES-256-GCM -> "iv.tag.ciphertext", each base64. Used for game-account passwords and delivered gift-card codes.
function seal(text, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf(key), iv);
  const ct = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), ct].map((b) => b.toString('base64')).join('.');
}

function unseal(sealed, key) {
  const [iv, tag, ct] = String(sealed).split('.').map((p) => Buffer.from(p, 'base64'));
  // authTagLength: without it Node also accepts a shortened (forgeable) tag
  const d = crypto.createDecipheriv('aes-256-gcm', keyOf(key), iv, { authTagLength: 16 });
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // crockford: no I, L, O, U
const newId = (prefix = 'DG') => prefix + '-' + Array.from(crypto.randomBytes(10), (b) => B32[b & 31]).join('');
// An order's link token, derived from its id: stored nowhere, so a copy of the database opens no order page
const orderToken = (id, key) => crypto.createHmac('sha256', keyOf(key)).update('order-token:' + id).digest('hex').slice(0, 32);
// Hashing first makes the comparison constant-time for any two lengths.
const digest = (v) => crypto.createHash('sha256').update(v).digest();
const safeEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && crypto.timingSafeEqual(digest(a), digest(b));

module.exports = { seal, unseal, newId, orderToken, safeEqual, keyOf };
