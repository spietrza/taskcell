-- Orders recorded by stripe-webhook.js. A database made before the payout columns needs, once:
-- ALTER TABLE orders ADD COLUMN paid_amount INTEGER; ALTER TABLE orders ADD COLUMN payout_amount INTEGER; ALTER TABLE orders ADD COLUMN payout_currency TEXT;
-- A database made before the consent columns needs, once:
-- ALTER TABLE orders ADD COLUMN consent_at TEXT; ALTER TABLE orders ADD COLUMN consent_scope TEXT; ALTER TABLE orders ADD COLUMN consent_mail_sent INTEGER NOT NULL DEFAULT 0;
-- (the withdrawals, rate_limits and consents tables below are new). A withdrawals table made before its lang column needs, once:
-- ALTER TABLE withdrawals ADD COLUMN lang TEXT NOT NULL DEFAULT 'en';
-- A database made before the email retry columns needs, once:
-- ALTER TABLE orders ADD COLUMN consent_lang TEXT; ALTER TABLE orders ADD COLUMN consent_mail_tries INTEGER NOT NULL DEFAULT 0; ALTER TABLE orders ADD COLUMN consent_mail_retry_at TEXT;
-- ALTER TABLE withdrawals ADD COLUMN mail_tries INTEGER NOT NULL DEFAULT 0; ALTER TABLE withdrawals ADD COLUMN mail_retry_at TEXT;
-- Apply with: pnpm dlx wrangler@4 d1 execute taskcell-orders --remote --file orders.sql
CREATE TABLE IF NOT EXISTS orders (
  session_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  livemode INTEGER NOT NULL,
  customer TEXT,
  email TEXT,
  price TEXT,
  subscription TEXT,
  amount_total INTEGER,
  currency TEXT,
  status TEXT NOT NULL DEFAULT 'paid',
  -- 0 open, 1 credited to the pass's own customer (before passes were matched by email), 2 used up by a subscription.
  pass_credited INTEGER NOT NULL DEFAULT 0,
  -- Charged after any credit, in `currency`; then what Stripe pays out, after its fee, and in which currency.
  paid_amount INTEGER,
  payout_amount INTEGER,
  payout_currency TEXT,
  -- Set when the buyer accepted the terms at checkout (Stripe consent): when, and what they agreed to: 'start' = asked for the
  -- service to start within the 14-day withdrawal period, 'start+waiver' = also acknowledged losing the right once the pass is fully provided.
  consent_at TEXT,
  consent_scope TEXT,
  -- Language of the consent text shown ('en' or 'pl'), for the confirmation email.
  consent_lang TEXT,
  -- 1 once our consent confirmation email was accepted by Resend; until then the cron sends it again, after
  -- consent_mail_retry_at, which backs off with each failed try (consent_mail_tries).
  consent_mail_sent INTEGER NOT NULL DEFAULT 0,
  consent_mail_tries INTEGER NOT NULL DEFAULT 0,
  consent_mail_retry_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Withdrawals requested on /withdraw (withdraw.js), one per order, for us to process the refund by hand.
CREATE TABLE IF NOT EXISTS withdrawals (
  session_id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  livemode INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested',
  -- Language of the request ('en' or 'pl'), for the confirmation email.
  lang TEXT NOT NULL DEFAULT 'en',
  -- 1 once the confirmation email was accepted by Resend; until then a repeat request and the cron (after mail_retry_at,
  -- which backs off with each failed try, mail_tries) send it again.
  mail_sent INTEGER NOT NULL DEFAULT 0,
  mail_tries INTEGER NOT NULL DEFAULT 0,
  mail_retry_at TEXT,
  requested_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- When the buyer accepted the terms box: the time of the checkout.session.completed event, stored before the payment may have
-- succeeded (a delayed payment succeeds days later); the order's consent_at is taken from here.
CREATE TABLE IF NOT EXISTS consents (
  session_id TEXT PRIMARY KEY,
  consent_at TEXT NOT NULL
);

-- Attempts on /withdraw per hashed client address, for the rate limit; rows older than an hour are deleted by the scheduled cleanup.
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS rate_limits_key ON rate_limits (key, at);
CREATE INDEX IF NOT EXISTS rate_limits_at ON rate_limits (at);
