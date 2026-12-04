// Self-check for stripe-webhook.js: bad signatures are refused, a repeated delivery records one order,
// and a paid pass is credited once, to the subscription bought later with the same email. Runs against an in-memory
// stand-in for the database and for Stripe.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleStripeWebhook } from './stripe-webhook.js';

const SECRET = 'whsec_test';
const rows = new Map();
const ORDERS = {
  prepare: (sql) => ({
    bind: (...args) => ({
      run: async () => {
        if (sql.startsWith('INSERT') && !rows.has(args[0])) rows.set(args[0], { pass_credited: 0, livemode: args[2], email: args[4], price: args[5], amount_total: args[7], currency: args[8] });
        if (sql.startsWith('UPDATE orders SET pass_credited')) for (const id of args) rows.get(id).pass_credited = 1;
        if (sql.startsWith('UPDATE orders SET paid_amount')) Object.assign(rows.get(args[3]), { paid: args[0], payout: args[1], payoutCurrency: args[2] });
      },
      first: async () => {
        if (!sql.includes("price = 'solo_pass'")) return rows.get(args[0]);
        const [livemode, email, currency] = args;
        const hit = [...rows].find(([, r]) => r.price === 'solo_pass' && r.livemode === livemode && r.email?.toLowerCase() === email.toLowerCase() && r.currency === currency && !r.pass_credited && r.amount_total > 0);
        return hit ? { session_id: hit[0], amount_total: hit[1].amount_total } : null;
      },
    }),
  }),
};
const env = { ORDERS, STRIPE_WEBHOOK_SECRET_TEST: SECRET, STRIPE_KEY_TEST: 'sk_test_x' };

const credits = [];
let chargeReads = 0;
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
let creditFails = false;
globalThis.fetch = async (url, init) => {
  if (String(url).includes('/line_items')) return Response.json({ data: [{ price: { lookup_key: String(url).includes('cs_sub') ? 'solo_monthly' : 'solo_pass' } }] });
  // The first read finds the charge without its balance transaction yet, as Stripe sometimes answers right after a checkout.
  if (String(url).includes('/charges?')) return Response.json({ data: [{ paid: true, amount: 800, balance_transaction: chargeReads++ ? { net: 3150, currency: 'pln' } : null }] });
  if (creditFails) return new Response('down', { status: 500 });
  credits.push([String(url).split('/')[5], init.body.get('amount'), init.headers['Idempotency-Key']]);
  return Response.json({});
};

const checkout = (id, object) => JSON.stringify({ id: `evt_${id}`, type: 'checkout.session.completed', livemode: false, data: { object: { id, payment_status: 'paid', ...object } } });
const subscribe = (id, n, currency, email) => checkout(id, { customer: `cus_${n}`, subscription: `sub_${n}`, amount_total: 900, currency, customer_details: { email } });
const event = checkout('cs_1', { customer: 'cus_1', amount_total: 800, currency: 'eur', customer_details: { email: 'Ann@example.com' } });
const sign = (body, secret = SECRET, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
const post = (body, signature = sign(body)) => handleStripeWebhook(new Request('https://taskcell.dev/stripe/webhook', { method: 'POST', body, headers: { 'stripe-signature': signature } }), env, ctx);

assert.equal((await post(event, sign(event, 'whsec_other'))).status, 400, 'a wrong secret is refused');
assert.equal((await post(event, sign(event, SECRET, 1))).status, 400, 'an old timestamp is refused');
assert.equal((await post(event, sign(event, SECRET, 'NaN'))).status, 400, 'a non-numeric timestamp is refused');
assert.equal((await post(event.replace('800', '1'), sign(event))).status, 400, 'a changed body is refused');
assert.equal((await post(event.replace('false', 'true'), sign(event.replace('false', 'true')))).status, 400, 'a live event is not accepted on the test secret');
assert.equal(rows.size, 0);

assert.equal((await post(event)).status, 200);
assert.equal((await post(event)).status, 200);
assert.equal(rows.size, 1, 'two deliveries, one order');
assert.deepEqual(credits, [], 'the pass alone credits nobody: its customer is not handed to a later checkout');

// A subscription in another currency or with another email does not take the pass.
await post(subscribe('cs_sub_usd', 2, 'usd', 'ann@example.com'));
await post(subscribe('cs_sub_other', 3, 'eur', 'bob@example.com'));
assert.deepEqual(credits, []);

const sub = subscribe('cs_sub_1', 4, 'eur', 'ann@example.com');
creditFails = true;
await assert.rejects(post(sub), 'a failed credit is not swallowed');
creditFails = false;
assert.equal((await post(sub)).status, 200);
assert.equal((await post(sub)).status, 200);
assert.deepEqual(credits, [['cus_4', '-800', 'pass-credit-cs_1']], 'the pass is credited once, to the subscriber with its email');
assert.equal(rows.get('cs_1').pass_credited, 1);
await post(subscribe('cs_sub_2', 5, 'eur', 'ann@example.com'));
assert.equal(credits.length, 1, 'a used pass is not credited again');

await Promise.all(pending);
assert.deepEqual([rows.get('cs_1').paid, rows.get('cs_1').payout, rows.get('cs_1').payoutCurrency], [800, 3150, 'pln'], 'charged and paid-out amounts are kept side by side');
console.log('stripe-webhook-check: ok');
