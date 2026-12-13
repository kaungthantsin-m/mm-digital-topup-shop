# Myanmar digital top-up shop (cleaned demo)

A web shop that sells game top-ups and gift cards to customers in Myanmar. Customers pay by **MMQR** (the national QR
standard) or from a store wallet. Each order is bought automatically from whichever of **three suppliers** is cheapest
and can sell it right now. An **AI matcher** (Gemini, structured JSON output) finds the same pack at the other
suppliers, and staff confirm each match before it can be used.

> This is a cleaned, runnable extract of a production shop, made for a portfolio. The brand, the real supplier APIs,
> the payment provider's name and keys, prices, customer data and the staff panel UI are removed. Suppliers are in-memory
> fakes named S1/S2/S3, the MMQR gateway is a fake with the same call shapes and signatures, and every number is
> made up. Left out for size: support tickets, the accounting books and the HTML front end.

```mermaid
flowchart LR
  B[Buyer] -->|checkout| API[Express API]
  API --> P[pricing: rate x margin,\nMMQR fee inside, agent levels]
  API -->|order row first| DB[(SQLite)]
  API -->|QR| G[MMQR gateway]
  G -->|signed callback| WH[/webhooks/mmqr/]
  POLL[polling job] -->|lost callbacks| G
  WH --> O[order state machine]
  POLL --> O
  O -->|cheapest confirmed twin\nwith balance, no loss| S1[S1] & S2[S2] & S3[S3]
  O -->|all refuse| W[ledger wallet:\nstore credit]
  AI[AI matcher - Gemini JSON] -->|proposals| T[(twins)]
  STAFF[Staff] -->|confirm / reject| T
  T --> O
```

## What it shows

| Area | Where | What |
|---|---|---|
| Order state machine | `lib/orders.js` | Every status change is one atomic `UPDATE … WHERE status IN (…)` checked on `.changes`, so the callback, the polling job and a staff click can race on one order without buying or refunding it twice |
| Supplier routing | `lib/orders.js` | Picks the cheapest staff-confirmed twin whose supplier balance covers it, refuses to buy at a loss, moves to the next supplier on refusal, uses idempotency keys (`order:attempt`), never resends after an unclear answer |
| AI pack matcher | `lib/twins.js` | Two Gemini calls with `responseSchema`; catalogue text treated as data (prompt-injection guard); every returned id checked; packs 8 % or more apart in price rejected; uncertain lines need 3+ matching prices; proposals only, staff decide |
| Payments | `lib/mmqr.js` | SDK wrapped with timeouts, a serial queue and a fail-fast quiet period; HMAC-SHA256 callback check in constant time; a wrong amount goes to a person; late payments honoured; a QR paid twice alerts staff once |
| Wallet | `lib/wallet.js` | Balance UPDATE and ledger row in one transaction; the guard is inside the UPDATE (no overdraft under races); a unique partial index allows only one credit per order |
| Pricing | `lib/pricing.js` | USD cost × rate × margin, rounded up, minimum profit, the 0.5 % MMQR fee inside QR prices only, agent levels by sales volume (agent prices from the wallet only) |
| Security | `lib/crypto.js`, `lib/accounts.js`, `lib/security.js` | AES-256-GCM for game-account passwords and delivered codes (wiped or sealed at rest), order-link tokens derived by HMAC and never stored, scrypt passwords, sessions stored as sha256, a log of hacking attempts in forms with staff alerts |
| Referrals | `lib/invites.js` | Discount on a friend's first order, a store-credit reward after delivery, one reward per friend, a monthly cap, no self-referral |

## Stack

Node.js 20+, Express, better-sqlite3, the built-in `node:test` runner. No other dependencies.

## Run

```bash
npm install
npm run demo        # offline walkthrough: MMQR order, twin routing, wallet, reroute, store-credit refund
npm start           # API on http://127.0.0.1:3000 with a fake catalogue
cp .env.example .env  # optional: GEMINI_API_KEY turns the AI matcher on
```

## Tests

```bash
npm test            # 24 tests, all offline: fake gateway, fake suppliers, fake Gemini
```

The tests cover duplicate callbacks, wrong amounts, late payments, lost callbacks, twin routing, reroutes, refunds,
the no-loss rule, waiting for a supplier balance, unclear supplier answers, sealed secrets, the ledger invariant,
pricing, referrals, the AI matcher's checks (made-up ids, price sanity, staff decisions kept), forged webhooks,
staff-only routes, the security log and gateway timeouts.
