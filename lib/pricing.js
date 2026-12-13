'use strict';
// The kyat price of `quantity` of a product. `s` = settings; `user` = the buyer's users row, if any: an agent gets the
// agent price, a guest or a customer the retail price. `pay`: an agent's price is for WALLET payments only (at an
// agent margin of 3-4 % the MMQR fee of a small QR order would be a loss), so an agent paying by MMQR pays retail.
const { ShopError } = require('./errors');

const feeFor = (amount, pct) => (pct > 0 ? Math.ceil(amount * pct / 100) : 0);   // the gateway's % of a payment, whole kyat up

function quote(s, category, product, { quantity = 1, user, pay } = {}) {
  const q = Number(quantity);
  if (!Number.isFinite(q) || q <= 0 || (!product.variable && !Number.isInteger(q))) throw new ShopError('bad_input', { field: 'quantity' });
  const rate = s.num('usdt_rate_mmk'), round = s.num('round'), least = s.num('min_profit_mmk');
  const cost_usd = Math.round(product.price_usd * q * 1e7) / 1e7;
  // every pack at least min_profit_mmk above its cost, then rounded UP to `round` kyat
  const at = (margin) => {
    const mmk = (usd) => Math.max(Math.ceil(usd * rate * (1 + margin / 100) / round - 1e-9) * round,
      least > 0 ? Math.ceil((usd * rate + least) / round - 1e-9) * round : 0);
    const unit_mmk = product.variable ? null : mmk(product.price_usd);
    return { price_mmk: product.variable ? mmk(cost_usd) : unit_mmk * q, unit_mmk, cost_usd, margin, rate };
  };
  // the MMQR fee is inside every price but a wallet payment's: once per pack, or once on a typed amount's total
  const withFee = (r) => {
    if (pay === 'wallet') return { ...r, fee_mmk: 0 };
    const each = feeFor(product.variable ? r.price_mmk : r.unit_mmk, s.num('mmqr_fee_pct'));
    const fee_mmk = product.variable ? each : each * q;
    return { ...r, price_mmk: r.price_mmk + fee_mmk, fee_mmk };
  };
  const retail = at(Number(category.margin ?? s.get('margin_default')));
  if (!Number.isSafeInteger(retail.price_mmk) || retail.price_mmk <= 0) throw new ShopError('unavailable'); // a broken rate never sells
  if (user?.role !== 'agent' || pay === 'mmqr') return withFee(retail);
  const own = user.agent_margin ?? agentTier(s, user.sales_mmk).margin;
  const agent = own == null ? retail : at(Math.max(0, Number(own)));             // below 0 would sell below cost
  const best = agent.price_mmk > 0 && agent.price_mmk < retail.price_mmk ? agent : retail;
  return { ...withFee(best), retail_mmk: withFee(retail).price_mmk };
}

// Agent levels: more sales -> a lower margin. -> { level, margin, next }
function agentTier(s, sales) {
  const tiers = [{ level: 1, sales_mmk: 0, margin: s.num('agent_margin_default') }];
  if (s.get('agent_tier2_sales') !== '') tiers.push({ level: 2, sales_mmk: s.num('agent_tier2_sales'), margin: s.num('agent_tier2_margin') });
  const n = Math.max(0, Number(sales) || 0), reached = tiers.filter((t) => n >= t.sales_mmk);
  return { level: reached.at(-1).level, margin: Math.min(...reached.map((t) => t.margin)), next: tiers.find((t) => t.sales_mmk > n) || null };
}

module.exports = { quote, agentTier, feeFor };
