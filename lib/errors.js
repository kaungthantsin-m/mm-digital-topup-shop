'use strict';
// One error type the routes turn into an HTTP answer; `code` is what the client reads.
class ShopError extends Error {
  constructor(code, extra = {}) { super(code); this.code = code; Object.assign(this, extra); }
}
const HTTP = { bad_input: 400, unauthorized: 401, forbidden: 403, not_found: 404, insufficient_balance: 409, unavailable: 503 };
module.exports = { ShopError, HTTP };
